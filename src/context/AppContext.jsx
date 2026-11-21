import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/index.js';
import { useToast } from '../components/Toast.jsx';
import { useAuth } from '../auth/useAuth.js';

const AppContext = createContext(null);

const JOBS_POLL_FAST_MS = 1500; // finding / drafting / sending
const JOBS_POLL_QUEUED_MS = 5000; // only queued rows (they change once per gap)
const QUEUE_POLL_ACTIVE_MS = 5000; // send queue running
const QUEUE_POLL_IDLE_MS = 30000;
const REPLIES_POLL_MS = 60000; // the backend itself checks Gmail every few minutes

/**
 * State for the logged-in app: jobs + send queue, reply threads. (Profile lives in AuthProvider.)
 * - listJobs is polled every 1.5s while any job is finding/drafting/queued/sending
 * - listReplies is polled every 60s (drives the sidebar unread badge and the reply dots on company rows)
 */
export function AppProvider({ children }) {
  const toast = useToast();
  // useNavigate changes identity on every route change — keep it in a ref so callbacks stay stable
  const navigate = useNavigate();
  const navRef = useRef(navigate);
  navRef.current = navigate;

  const { profile } = useAuth();

  const [jobs, setJobs] = useState([]);
  const [queue, setQueue] = useState(null); // GET /jobs/queue-status
  const [jobsLoaded, setJobsLoaded] = useState(false);

  const [threads, setThreads] = useState([]);
  const [unread, setUnread] = useState(0);
  const [repliesLoaded, setRepliesLoaded] = useState(false);

  const [connError, setConnError] = useState('');

  // ---- jobs
  const jobsSeq = useRef(0);
  const refreshJobs = useCallback(async () => {
    const seq = ++jobsSeq.current;
    try {
      const data = await api.listJobs();
      if (seq !== jobsSeq.current) return; // a newer request already answered
      setJobs(data.jobs || []);
      setConnError('');
    } catch (e) {
      if (seq === jobsSeq.current && e.status !== 401) setConnError(e.message); // 401 → being logged out
    } finally {
      if (seq === jobsSeq.current) setJobsLoaded(true);
    }
  }, []);

  // ---- send queue (real backend)
  const refreshQueue = useCallback(async () => {
    try {
      setQueue(await api.getQueueStatus());
    } catch {
      /* the jobs request shows connection problems */
    }
  }, []);

  /** Replace one job locally (after updateJob / regenerateDraft) without waiting for a poll */
  const patchJob = useCallback((job) => {
    setJobs((list) => list.map((j) => (j.id === job.id ? { ...j, ...job } : j)));
  }, []);
  const removeJob = useCallback((id) => setJobs((list) => list.filter((j) => j.id !== id)), []);
  /** Swap in a whole new list (e.g. after a reorder). Any listJobs already in flight is ignored. */
  const replaceJobs = useCallback((list) => {
    jobsSeq.current++;
    setJobs(list);
  }, []);

  // ---- replies
  const knownThreadIds = useRef(null); // null until the first load, so existing threads don't toast
  const threadsSig = useRef(''); // id:category of every thread → company rows refresh when it changes
  const refreshReplies = useCallback(async () => {
    try {
      const data = await api.listReplies();
      const list = data.threads || [];
      setThreads(list);
      setUnread(data.unread ?? list.filter((t) => t.unread).length);

      if (knownThreadIds.current) {
        const fresh = list.filter((t) => !knownThreadIds.current.has(t.id));
        if (fresh.length) {
          toast.info(fresh.length === 1 ? `New reply from ${fresh[0].company}` : `${fresh.length} new replies`, {
            action: { label: 'Open', onClick: () => navRef.current(`/app/replies/${fresh[0].id}`) },
          });
        }
      } else {
        knownThreadIds.current = new Set();
      }
      list.forEach((t) => knownThreadIds.current.add(t.id));
      // a new reply, a bounce or an AI category → the reply dots / Failed status on company rows
      const sig = list.map((t) => `${t.id}:${t.category}`).join('|');
      if (threadsSig.current && sig !== threadsSig.current) refreshJobs();
      threadsSig.current = sig;
    } catch (e) {
      if (e.status !== 401) setConnError(e.message);
    } finally {
      setRepliesLoaded(true);
    }
  }, [toast, refreshJobs]);

  const patchThread = useCallback((thread) => {
    setThreads((list) => list.map((t) => (t.id === thread.id ? { ...t, ...thread } : t)));
  }, []);

  // ---- initial load
  const retry = useCallback(() => {
    setConnError('');
    refreshJobs();
    refreshQueue();
    refreshReplies();
  }, [refreshJobs, refreshQueue, refreshReplies]);

  useEffect(() => {
    refreshJobs();
    refreshReplies();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Daily limit / gap changed on the Profile page → the queue numbers change too
  useEffect(() => {
    refreshQueue();
  }, [profile?.dailyLimit, profile?.gapMinutes, profile?.resumeName, profile?.senderEmail, profile?.replyToProfileEmail, refreshQueue]);

  // ---- polling: jobs fast while AI / a send is in progress, slower while rows only wait in the queue
  const fast = jobs.some((j) => ['finding', 'drafting', 'sending'].includes(j.status));
  const waiting = jobs.some((j) => j.status === 'queued');
  const jobsPollMs = fast ? JOBS_POLL_FAST_MS : waiting ? JOBS_POLL_QUEUED_MS : null;
  useEffect(() => {
    if (!jobsPollMs) return undefined;
    let stopped = false;
    let timer;
    const tick = async () => {
      await refreshJobs();
      if (!stopped) timer = setTimeout(tick, jobsPollMs);
    };
    timer = setTimeout(tick, jobsPollMs);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [jobsPollMs, refreshJobs]);

  // ---- polling: queue status every 5s while sending, else 30s
  const queueActive = Boolean(queue && (queue.running || queue.sending > 0));
  useEffect(() => {
    const t = setInterval(refreshQueue, queueActive ? QUEUE_POLL_ACTIVE_MS : QUEUE_POLL_IDLE_MS);
    return () => clearInterval(t);
  }, [queueActive, refreshQueue]);

  // the queue moved (an email went out / a row was queued) → refresh the rows
  const queueSig = queue ? `${queue.sentLast24h}|${queue.queued}|${queue.sending}|${queue.paused}` : '';
  useEffect(() => {
    if (queueSig) refreshJobs();
  }, [queueSig, refreshJobs]);

  // ---- polling: replies every 60s
  useEffect(() => {
    const t = setInterval(refreshReplies, REPLIES_POLL_MS);
    return () => clearInterval(t);
  }, [refreshReplies]);

  const value = useMemo(
    () => ({
      jobs,
      jobsLoaded,
      queue,
      refreshQueue,
      refreshJobs,
      patchJob,
      removeJob,
      replaceJobs,
      threads,
      unread,
      setUnread,
      repliesLoaded,
      refreshReplies,
      patchThread,
      connError,
      retry,
    }),
    [
      jobs,
      jobsLoaded,
      queue,
      refreshQueue,
      refreshJobs,
      patchJob,
      removeJob,
      replaceJobs,
      threads,
      unread,
      repliesLoaded,
      refreshReplies,
      patchThread,
      connError,
      retry,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp() {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside <AppProvider>');
  return ctx;
}
