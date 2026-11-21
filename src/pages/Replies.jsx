import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { useAuth } from '../auth/useAuth.js';
import { useToast } from '../components/Toast.jsx';
import { useConfirm } from '../components/ConfirmDialog.jsx';
import EmptyState from '../components/EmptyState.jsx';
import Icon from '../components/Icon.jsx';
import { AttachmentChip, Linkified } from '../components/EmailPreview.jsx';
import { CategoryPill, Skeleton, Spinner } from '../components/Feedback.jsx';
import { CATEGORIES, REPLY_FILTERS } from '../utils/constants.js';
import { roleTitle } from '../utils/role.js';
import { deadlineInfo, formatDateTime, timeAgo } from '../utils/timeAgo.js';

// Unsent reply text per thread — survives switching threads (kept in memory only)
const replyDrafts = new Map();
const FILL = /\[fill this\]/i;
const STATUS_POLL_MS = 60_000;

const initials = (name) =>
  (name || '?')
    .replace(/[^\p{L}\p{N}\s@.]/gu, '') // "Rajat (Alpha Labs)" → RA, not R(
    .split(/[\s@.]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');

/** First meaningful line of an email body (skips "Hi Raj,") */
function snippetOf(body = '') {
  const lines = body
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length > 1 && /^(hi|hello|hey|dear)\b.{0,40},?$/i.test(lines[0])) lines.shift();
  return lines.slice(0, 2).join(' ');
}

const whoReplied = (t) => t.fromEmail || (t.category === 'bounce' ? 'Email bounced' : '');

/** "Gmail last checked 2m ago · Check now" */
function GmailStatus({ onChecked }) {
  const toast = useToast();
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0); // re-render so "2m ago" stays fresh

  const load = useCallback(() => {
    api
      .getReplyStatus()
      .then(setStatus)
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
    const poll = setInterval(load, STATUS_POLL_MS);
    const clock = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => {
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [load]);

  const checkNow = async () => {
    setBusy(true);
    try {
      const r = await api.checkReplies();
      setStatus(r.status);
      if (r.newReplies) toast.success(r.newReplies === 1 ? '1 new reply' : `${r.newReplies} new replies`);
      else toast.info('No new replies');
      onChecked?.();
    } catch (e) {
      toast.error(e.message);
      load();
    } finally {
      setBusy(false);
    }
  };

  if (!status) return <div className="gmail-status" aria-busy="true" />;
  if (!status.enabled) {
    return (
      <div className="gmail-status is-off">
        <span className="dot" />
        Replies OFF — connect your Gmail in Profile → Sending Gmail
      </div>
    );
  }
  if (status.repliesOff) {
    return (
      <div className="gmail-status is-off" role="status">
        <span className="dot" />
        {status.note || 'Replies off for this Gmail'}{' '}
        <Link to="/app/profile" className="link-btn">
          Profile → Sending Gmail
        </Link>
      </div>
    );
  }
  const inbox = status.account ? ` (${status.account})` : ''; // the inbox read for this user, masked
  const text = status.error
    ? `Gmail check failed${inbox} (${status.error})${status.accountSource === 'profile' && /login failed/.test(status.error) ? ' — connect your Gmail again in Profile' : ''}`
    : status.lastCheckAt
      ? `Gmail${inbox} last checked ${timeAgo(status.lastCheckAt)}`
      : `Gmail${inbox} not checked yet`;
  return (
    <div className={`gmail-status ${status.error ? 'is-error' : ''}`} role="status">
      <span className="dot" />
      <span>{text}</span>
      <span aria-hidden="true">·</span>
      <button type="button" className="link-btn" onClick={checkNow} disabled={busy || status.checking}>
        {busy || status.checking ? 'Checking…' : 'Check now'}
      </button>
    </div>
  );
}

export default function Replies() {
  const { threadId } = useParams();
  const { threads, repliesLoaded, refreshReplies } = useApp();
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');

  // Fresh list whenever the inbox is opened (background polling is only every 60s)
  useEffect(() => {
    refreshReplies();
  }, [refreshReplies]);

  const counts = useMemo(() => {
    const c = { all: threads.length, unread: threads.filter((t) => t.unread).length };
    for (const key of Object.keys(CATEGORIES)) c[key] = threads.filter((t) => t.category === key).length;
    return c;
  }, [threads]);

  // Bounce / Unclassified chips only when there is something in them
  const filters = REPLY_FILTERS.filter((f) => !['bounce', 'unclassified'].includes(f.key) || counts[f.key] > 0);

  const q = search.trim().toLowerCase();
  const list = useMemo(
    () =>
      threads.filter((t) => {
        if (filter === 'unread' && !t.unread) return false;
        if (filter !== 'all' && filter !== 'unread' && t.category !== filter) return false;
        if (!q) return true;
        return (
          t.company.toLowerCase().includes(q) ||
          (t.fromEmail || '').toLowerCase().includes(q) ||
          (t.fromName || '').toLowerCase().includes(q)
        );
      }),
    [threads, filter, q],
  );

  if (repliesLoaded && threads.length === 0 && !threadId) {
    return (
      <div className="inbox__placeholder">
        <EmptyState
          icon="inbox"
          title="No replies yet"
          action={
            <>
              <Link to="/app/companies" className="btn">
                Go to Companies
              </Link>
              <GmailStatus onChecked={refreshReplies} />
            </>
          }
        >
          No replies yet — replies to your sent emails will show up here automatically.
        </EmptyState>
      </div>
    );
  }

  return (
    <div className={`inbox ${threadId ? 'has-thread' : ''}`}>
      <section className="inbox__list" aria-label="Conversations">
        <div className="inbox__filters">
          <GmailStatus onChecked={refreshReplies} />
          <label className="input-group">
            <Icon name="search" />
            <span className="sr-only">Search replies</span>
            <input
              className="input"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search company or sender"
            />
          </label>
          <div className="chips" role="tablist" aria-label="Filter conversations">
            {filters.map((f) => (
              <button
                key={f.key}
                role="tab"
                aria-selected={filter === f.key}
                className={`chip ${filter === f.key ? 'is-active' : ''}`}
                onClick={() => setFilter(f.key)}
              >
                {f.label}
                {counts[f.key] > 0 && <span className="chip__count">{counts[f.key]}</span>}
              </button>
            ))}
          </div>
        </div>
        <div className="inbox__items">
          {!repliesLoaded ? (
            <ThreadListSkeleton />
          ) : list.length === 0 ? (
            <EmptyState icon="search" title="No conversations here" compact>
              {q ? `Nothing matches “${search.trim()}”.` : 'Try another filter.'}
            </EmptyState>
          ) : (
            list.map((t) => <ThreadItem key={t.id} thread={t} active={t.id === threadId} />)
          )}
        </div>
      </section>

      <section className="inbox__view" aria-label="Conversation">
        {threadId ? (
          <ThreadView key={threadId} id={threadId} />
        ) : (
          <div className="inbox__placeholder">
            <EmptyState icon="mail" title="Select a conversation">
              {counts.unread
                ? `You have ${counts.unread} unread ${counts.unread === 1 ? 'reply' : 'replies'}.`
                : "You're all caught up."}
            </EmptyState>
          </div>
        )}
      </section>
    </div>
  );
}

function ThreadItem({ thread, active }) {
  const last = thread.messages?.[thread.messages.length - 1];
  const mine = last?.from === 'me';
  return (
    <Link
      to={`/app/replies/${thread.id}`}
      className={`thread-item ${active ? 'is-active' : ''} ${thread.unread ? 'is-unread' : ''}`}
      aria-current={active ? 'page' : undefined}
    >
      {thread.unread && <span className="unread-dot" aria-label="Unread" />}
      <div className="thread-item__top">
        <span className="thread-item__company">{thread.company}</span>
        <span className="thread-item__time">{timeAgo(thread.updatedAt, { short: true })}</span>
      </div>
      <div className="thread-item__from">{whoReplied(thread)}</div>
      <div className="thread-item__bottom">
        <span className="thread-item__snippet">
          {mine && 'You: '}
          {snippetOf(last?.body)}
        </span>
        <CategoryPill category={thread.category} />
      </div>
    </Link>
  );
}

function ThreadView({ id }) {
  const { threads, patchThread, setUnread, refreshReplies, queue } = useApp();
  const { profile } = useAuth();
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const fromList = threads.find((t) => t.id === id);

  const [thread, setThread] = useState(fromList || null);
  const [state, setState] = useState(fromList ? 'ready' : 'loading'); // loading | ready | missing
  const [busy, setBusy] = useState(null); // 'read' | 'archive' | 'ai' | 'send'
  const [draft, setDraft] = useState(() => replyDrafts.get(id) || '');
  const replyRef = useRef(null);

  // Load the full thread; opening an unread thread marks it read
  useEffect(() => {
    let alive = true;
    api
      .getThread(id)
      .then(({ thread: t }) => {
        if (!alive) return;
        setThread(t);
        setState('ready');
        if (t.unread) {
          const read = { ...t, unread: false };
          setThread(read);
          patchThread(read);
          setUnread((u) => Math.max(0, u - 1));
          api
            .markRead(id, true)
            .then((r) => r.unread !== undefined && setUnread(r.unread))
            .catch(() => {});
        }
      })
      .catch(() => alive && setState('missing'));
    return () => {
      alive = false;
    };
  }, [id, patchThread, setUnread]);

  useEffect(() => {
    if (draft) replyDrafts.set(id, draft);
    else replyDrafts.delete(id);
  }, [id, draft]);

  if (state === 'missing') {
    return (
      <div className="inbox__placeholder">
        <EmptyState
          icon="mail"
          title="Conversation not found"
          action={
            <Link to="/app/replies" className="btn">
              Back to inbox
            </Link>
          }
        >
          It may have been archived.
        </EmptyState>
      </div>
    );
  }
  if (!thread) return <ThreadSkeleton />;

  const toggleRead = async () => {
    const nextRead = thread.unread; // unread -> mark read, and vice versa
    setBusy('read');
    try {
      const r = await api.markRead(id, nextRead);
      setThread(r.thread);
      patchThread(r.thread);
      if (r.unread !== undefined) setUnread(r.unread);
      else setUnread((u) => Math.max(0, u + (nextRead ? -1 : 1)));
      toast.success(nextRead ? 'Marked as read' : 'Marked as unread');
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy(null);
    }
  };

  const archive = async () => {
    setBusy('archive');
    try {
      await api.archiveThread(id, true);
      await refreshReplies();
      navigate('/app/replies');
      toast.info(`Archived ${thread.company}`, {
        action: {
          label: 'Undo',
          onClick: async () => {
            await api.archiveThread(id, false);
            await refreshReplies();
          },
        },
      });
    } catch (e) {
      toast.error(e.message);
      setBusy(null);
    }
  };

  const aiDraft = async () => {
    if (draft.trim()) {
      const ok = await confirm({
        title: 'Replace your reply?',
        message: 'The AI draft will replace what you have written.',
        confirmLabel: 'Replace',
        icon: 'sparkles',
      });
      if (!ok) return;
    }
    setBusy('ai');
    try {
      const { body } = await api.aiDraftReply(id);
      setDraft(body);
      requestAnimationFrame(() => replyRef.current?.focus());
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy(null);
    }
  };

  const needsFill = FILL.test(draft);
  const send = async () => {
    if (!draft.trim() || needsFill) return;
    setBusy('send');
    try {
      const { thread: t } = await api.sendReply(id, draft);
      setThread(t);
      patchThread(t);
      setDraft('');
      toast.success(queue?.mode === 'test' ? `TEST reply sent to ${queue.testTo}` : `Reply sent to ${thread.company}`);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setBusy(null);
    }
  };

  const deadline = deadlineInfo(thread.deadline);
  const messages = thread.messages || [];
  const lastTheirs = [...messages].reverse().find((m) => m.from === 'them' && !m.isBounce);
  const replyTo = lastTheirs?.fromEmail || thread.fromEmail;
  const isBounce = thread.category === 'bounce' || thread.canReply === false;
  const testMode = queue?.mode === 'test';

  return (
    <article className="thread">
      <header className="thread-head">
        <Link to="/app/replies" className="btn btn--ghost btn--icon thread-back" aria-label="Back to inbox">
          <Icon name="chevronLeft" size={20} />
        </Link>
        <div className="thread-head__titles">
          <h2>
            {thread.company} <CategoryPill category={thread.category} />
          </h2>
          <p>
            {roleTitle(thread.role) || 'Application'} · {thread.fromName ? `${thread.fromName} · ` : ''}
            {whoReplied(thread)}
          </p>
        </div>
        <div className="row">
          <button className="btn btn--sm" onClick={toggleRead} disabled={Boolean(busy)}>
            {busy === 'read' ? <Spinner /> : <Icon name={thread.unread ? 'mailOpen' : 'mail'} size={15} />}
            {thread.unread ? 'Mark as read' : 'Mark as unread'}
          </button>
          <button className="btn btn--sm" onClick={archive} disabled={Boolean(busy)}>
            {busy === 'archive' ? <Spinner /> : <Icon name="archive" size={15} />}
            Archive
          </button>
        </div>
      </header>

      {thread.category === 'unclassified' ? (
        <section className="ai-card ai-card--waiting" aria-label="AI summary">
          <div className="ai-card__label">
            <Icon name="sparkles" size={14} /> AI summary
          </div>
          <p className="ai-card__summary faint">
            AI has not classified this reply yet (Groq limit / error) — it will happen on its own shortly.
          </p>
        </section>
      ) : (
        (thread.summary || thread.nextStep) && (
          <section className="ai-card" aria-label="AI summary">
            <div className="ai-card__label">
              <Icon name={isBounce ? 'alert' : 'sparkles'} size={14} /> {isBounce ? 'Bounce' : 'AI summary'}
            </div>
            {thread.summary && <p className="ai-card__summary">{thread.summary}</p>}
            <div className="ai-card__row">
              {thread.nextStep && (
                <p className="ai-card__next">
                  <strong>Suggested next step:</strong> {thread.nextStep}
                </p>
              )}
              {deadline && (
                <span className={`deadline ${deadline.overdue ? 'is-overdue' : ''}`}>
                  <Icon name="calendar" size={14} />
                  {deadline.label}
                  <span className="deadline__hint">· {deadline.hint}</span>
                </span>
              )}
            </div>
          </section>
        )
      )}

      <div className="msgs">
        {messages.map((m) => (
          <Message key={m.id} message={m} thread={thread} profile={profile} original={m.kind === 'original'} />
        ))}
      </div>

      {isBounce ? (
        <section className="bounce-note" aria-label="Bounce">
          <Icon name="alert" size={18} />
          <div>
            <strong>This email was not delivered</strong> — Gmail says this address does not exist, so there is no
            reply option. Add the correct email for this row on <Link to="/app/companies">Companies</Link> and Retry.
          </div>
        </section>
      ) : (
        <section className="reply-box" aria-label="Reply">
          <div className="reply-box__to">
            <span>
              Reply to <strong style={{ color: 'var(--text)' }}>{thread.fromName || thread.company}</strong> &lt;
              {replyTo}&gt;
              {thread.category === 'auto_reply' && (
                <span className="faint"> · this was an automated message, a follow-up may not reach a person</span>
              )}
            </span>
            {testMode && (
              <span
                className="mode-badge mode-badge--test"
                data-tip={`TEST mode: the reply goes to ${queue.testTo}, not to the company`}
                data-tip-pos="bottom-end"
              >
                <span className="dot" />
                TEST → {queue.testTo}
              </span>
            )}
          </div>
          <textarea
            ref={replyRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') send();
            }}
            placeholder="Write your reply… or let AI draft one"
            disabled={busy === 'ai' || busy === 'send'}
            aria-label="Reply message"
          />
          {needsFill && (
            <div className="reply-box__warn" role="note">
              Replace <strong>[fill this]</strong> with your info (CTC, notice period…) — Send stays off until then.
            </div>
          )}
          <div className="reply-box__foot">
            <button className="btn btn--sm" onClick={aiDraft} disabled={Boolean(busy)}>
              {busy === 'ai' ? <Spinner /> : <span aria-hidden="true">✨</span>} AI draft reply
            </button>
            <span className="spacer" />
            <span className="faint text-sm">⌘/Ctrl + Enter</span>
            <button
              className="btn btn--primary btn--sm"
              onClick={send}
              disabled={!draft.trim() || needsFill || Boolean(busy)}
            >
              {busy === 'send' ? <Spinner /> : <Icon name="send" size={14} />} Send
            </button>
          </div>
        </section>
      )}
    </article>
  );
}

function Message({ message: m, thread, profile, original }) {
  const [open, setOpen] = useState(!original); // my original application starts collapsed
  const mine = m.from === 'me';
  const name = mine ? 'You' : m.fromName || (m.isBounce ? 'Mail Delivery (Gmail)' : thread.fromName || thread.company);
  const addr = mine ? m.fromEmail || profile?.senderEmail : m.fromEmail || thread.fromEmail;

  const head = (
    <>
      <span className={`avatar ${mine ? 'avatar--me' : ''}`} aria-hidden="true">
        {mine ? initials(profile?.fullName || 'Me') : initials(m.fromName || thread.fromName || thread.company)}
      </span>
      <span className="msg__who">
        <span className="msg__line">
          <span className="msg__name">{name}</span>
          {addr && <span className="msg__addr">{addr}</span>}
          {mine && m.sentMode === 'test' && (
            <span className="tag tone-warning msg__tag" data-tip="TEST mode: went to SEND_TEST_TO — not to the company">
              TEST
            </span>
          )}
        </span>
        <span className="msg__preview" style={{ display: 'block' }}>
          {open ? (mine ? `to ${thread.company}` : 'to you') : `${m.subject} — ${snippetOf(m.body)}`}
        </span>
      </span>
      <span className="msg__time">
        <span className="only-desktop">{formatDateTime(m.at)}</span>
        <span className="only-mobile">{timeAgo(m.at, { short: true })}</span>
      </span>
      {original && <Icon name={open ? 'chevronDown' : 'chevronRight'} size={16} className="faint" />}
    </>
  );

  return (
    <div className={`msg msg--${mine ? 'me' : 'them'}`}>
      {original ? (
        <button className="msg__head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          {head}
        </button>
      ) : (
        <div className="msg__head">{head}</div>
      )}
      {open && (
        <>
          <div className="msg__subject">{m.subject}</div>
          <div className="msg__body">
            <Linkified text={m.body} />
          </div>
          {original && (
            <div className="msg__attach">
              <AttachmentChip name={profile?.resumeName} size={profile?.resumeSize} />
            </div>
          )}
        </>
      )}
    </div>
  );
}

function ThreadListSkeleton() {
  return (
    <div aria-busy="true">
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} style={{ padding: '14px 16px 14px 24px', borderBottom: '1px solid var(--border)' }}>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <Skeleton width="40%" height={13} />
            <Skeleton width={28} height={10} />
          </div>
          <Skeleton width="55%" height={11} style={{ marginTop: 8 }} />
          <Skeleton width="85%" height={11} style={{ marginTop: 8 }} />
        </div>
      ))}
    </div>
  );
}

function ThreadSkeleton() {
  return (
    <div className="thread" aria-busy="true">
      <Skeleton width="45%" height={24} />
      <Skeleton height={110} radius={12} />
      <Skeleton height={64} radius={12} />
      <Skeleton height={220} radius={12} />
    </div>
  );
}
