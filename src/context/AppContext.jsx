import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/index.js';
import { useToast } from '../components/Toast.jsx';
import { useAuth } from '../auth/useAuth.js';
import { createRequestGate } from '../utils/requestGate.js';

const AppContext = createContext(null);

const JOBS_POLL_FAST_MS = 1500; // finding / drafting / sending
const JOBS_POLL_QUEUED_MS = 5000; // only queued rows (they change once per gap)
const JOBS_POLL_RETRY_MS = 3000; // an automatic retry (draft / email search) is due now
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
  const jobsGate = useRef(null);
  if (!jobsGate.current) jobsGate.current = createRequestGate();
  const refreshJobs = useCallback(async () => {
    const gate = jobsGate.current;
    const ticket = gate.start();
    try {
      const data = await api.listJobs();
      if (!gate.isCurrent(ticket)) return; // a newer request answered, or the list was changed locally since
      setJobs(data.jobs || []);
      setConnError('');
    } catch (e) {
      if (gate.isCurrent(ticket) && e.status !== 401) setConnError(e.message); // 401 → being logged out
    } finally {
      if (gate.isCurrent(ticket)) setJobsLoaded(true);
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

  /**
   * Replace one job locally (after updateJob / regenerateDraft) without waiting for a poll.
   * A listJobs already in flight was answered from the DB BEFORE this change → it is ignored, so a poll can
   * never put the old draft back.
   */
  const patchJob = useCallback((job) => {
    jobsGate.current.invalidate();
    setJobs((list) => list.map((j) => (j.id === job.id ? { ...j, ...job } : j)));
  }, []);
  const removeJobs = useCallback((ids) => {
    jobsGate.current.invalidate();
    const gone = new Set(ids);
    setJobs((list) => list.filter((j) => !gone.has(j.id)));
  }, []);
  const removeJob = useCallback((id) => removeJobs([id]), [removeJobs]);
  /** Swap in a whole new list (e.g. after a reorder). Any listJobs already in flight is ignored. */
  const replaceJobs = useCallback((list) => {
    jobsGate.current.invalidate();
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
  }, [profile?.dailyLimit, profile?.gapMinutes, profile?.resumeName, profile?.senderEmail, profile?.gmail?.email, profile?.gmail?.status, refreshQueue]);

  // ---- polling: jobs fast while AI / a send is in progress, slower while rows only wait in the queue
  const fast = jobs.some((j) => ['finding', 'drafting', 'sending'].includes(j.status));
  const waiting = jobs.some((j) => j.status === 'queued');
  // the server runs automatic retries at job.nextRetryAt; around that time, look again until the row moves on
  const retryTimes = jobs.filter((j) => j.nextRetryAt).map((j) => new Date(j.nextRetryAt).getTime());
  const nextRetry = retryTimes.length ? Math.min(...retryTimes) : null;
  const retryDue = nextRetry !== null && nextRetry - Date.now() < 5000;
  const jobsPollMs = fast ? JOBS_POLL_FAST_MS : retryDue ? JOBS_POLL_RETRY_MS : waiting ? JOBS_POLL_QUEUED_MS : null;
  useEffect(() => {
    if (nextRetry === null) return undefined;
    const t = setTimeout(refreshJobs, Math.min(Math.max(1000, nextRetry - Date.now() + 2500), 2 ** 31 - 1));
    return () => clearTimeout(t);
  }, [nextRetry, refreshJobs]);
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
      removeJobs,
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
      removeJobs,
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
