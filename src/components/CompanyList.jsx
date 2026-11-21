import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { useToast } from './Toast.jsx';
import { useConfirm } from './ConfirmDialog.jsx';
import StatusPill from './StatusPill.jsx';
import EmptyState from './EmptyState.jsx';
import Icon from './Icon.jsx';
import Countdown from './Countdown.jsx';
import { AiEmailTags, SkeletonRows, Spinner } from './Feedback.jsx';
import EditCompanyDrawer from './EditCompanyDrawer.jsx';
import CompanyDraftDrawer from './CompanyDraftDrawer.jsx';
import AiStatusLine from './AiStatusLine.jsx';
import { CATEGORIES, DRAFT_AUTO_RETRIES, FIND_MAX_TRIES, STATUS } from '../utils/constants.js';
import { formatSentTime, queuedRowText } from '../utils/sendQueue.js';
import { busyReason, isLocked, movableIds, moveJob, retryInfo, sentDate } from '../utils/jobs.js';
import { plural } from '../utils/format.js';
import { roleTitle } from '../utils/role.js';

const STATUS_KEYS = Object.keys(STATUS);

/** Delete-confirm text. A sent row: the one-email-per-company check forgets the company. */
function deleteMessage(list) {
  const sent = list.filter((j) => j.status === 'sent');
  const threads = list.filter((j) => j.replyThreadId).length;
  const parts = [list.length === 1 ? 'This company is deleted permanently.' : `${list.length} companies are deleted permanently.`];
  if (sent.length) {
    parts.push(
      sent.length === list.length && list.length === 1
        ? "Deleting this company's record means the one-email-per-company check will no longer remember it — it could be emailed again later."
        : `${plural(sent.length, 'of them was', 'of them were')} already sent: the one-email-per-company check will no longer remember ${sent.length === 1 ? 'it' : 'them'}.`,
    );
  }
  if (threads) parts.push(threads === 1 ? 'Its reply conversation is deleted too.' : `${threads} reply conversations are deleted too.`);
  if (!sent.length) parts.push('To only hide a row, Archive it instead.');
  return parts.join(' ');
}

/**
 * The user's companies in send order (top → bottom).
 * Drag the handle (or focus it and press ↑ / ↓) to reorder. Queued / sending / sent rows are locked.
 * Tick rows to archive / unarchive / delete several at once. "Archived" only hides rows here.
 */
export default function CompanyList({ filter, onFilter }) {
  const { jobs, jobsLoaded, refreshJobs, patchJob, removeJob, removeJobs, replaceJobs, queue, refreshQueue } = useApp();
  const toast = useToast();
  const confirm = useConfirm();

  const [q, setQ] = useState('');
  const [editId, setEditId] = useState(null);
  const [editFocus, setEditFocus] = useState(null); // field to focus when the edit drawer opens
  const [draftId, setDraftId] = useState(null);
  const [rowBusy, setRowBusy] = useState(null); // { id, kind: 'retry' | 'delete' | 'archive' | 'again' }
  const [selected, setSelected] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(null); // 'archive' | 'unarchive' | 'delete'
  const [drag, setDrag] = useState(null); // { id, over, after }
  const [savingOrder, setSavingOrder] = useState(false);

  const showArchived = filter === 'archived';
  const query = q.trim().toLowerCase();
  const active = useMemo(() => jobs.filter((j) => !j.archived), [jobs]);
  const archivedCount = jobs.length - active.length;
  const scope = useMemo(() => (showArchived ? jobs.filter((j) => j.archived) : active), [jobs, active, showArchived]);
  const counts = useMemo(() => {
    const c = {};
    for (const j of active) c[j.status] = (c[j.status] || 0) + 1;
    return c;
  }, [active]);
  // # = place in the send order among the rows shown (archived rows are numbered on their own)
  const position = useMemo(() => new Map(scope.map((j, i) => [j.id, i + 1])), [scope]);
  const visible = useMemo(
    () =>
      scope.filter(
        (j) =>
          (filter === 'all' || showArchived || j.status === filter) &&
          (!query || `${j.company}\n${j.email}\n${j.about}\n${roleTitle(j.role)}`.toLowerCase().includes(query)),
      ),
    [scope, filter, showArchived, query],
  );
  const canReorder = filter === 'all' && !query;
  const editJob = editId ? jobs.find((j) => j.id === editId) : null;
  const draftJob = draftId ? jobs.find((j) => j.id === draftId) : null;

  // selection: only rows that are on screen and can be archived / deleted right now
  const selectable = useMemo(() => visible.filter((j) => !busyReason(j)), [visible]);
  useEffect(() => {
    const ok = new Set(selectable.map((j) => j.id));
    setSelected((s) => {
      const next = new Set([...s].filter((id) => ok.has(id)));
      return next.size === s.size ? s : next;
    });
  }, [selectable]);
  const selectedJobs = selectable.filter((j) => selected.has(j.id));
  const allSelected = selectable.length > 0 && selectedJobs.length === selectable.length;
  const toggle = (id) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(selectable.map((j) => j.id)));

  const busyFor = (job) => (rowBusy?.id === job.id ? rowBusy.kind : null);
  const run = async (job, kind, fn) => {
    setRowBusy({ id: job.id, kind });
    try {
      await fn();
    } catch (e) {
      toast.error(e.message || 'Something went wrong');
      refreshJobs();
    } finally {
      setRowBusy(null);
    }
  };

  // "Try again" on a pending row with an error / a "Draft failed" row → find the email / draft again
  const retryDraft = (job) =>
    run(job, 'retry', async () => {
      const { started, message } = await api.processJobs([job.id]);
      if (!started) toast.warning(message || 'This row cannot be processed right now');
      await refreshJobs();
    });

  // "Find again" on a not_found row → POST /jobs/:id/find (one more search, new search words)
  const findAgain = (job) =>
    run(job, 'retry', async () => {
      const { job: updated, message } = await api.findEmail(job.id);
      patchJob(updated);
      if (message) toast.warning(message);
      await refreshJobs();
    });

  // queue position of each queued row (top-to-bottom = send order)
  const queuePos = useMemo(() => {
    const m = new Map();
    jobs.filter((j) => j.status === 'queued').forEach((j, i) => m.set(j.id, i + 1));
    return m;
  }, [jobs]);

  /** Cancel (queued → drafted) / Retry (failed → queued) */
  const sendAction = (job, kind) =>
    run(job, 'retry', async () => {
      const { job: updated } = await (kind === 'cancel' ? api.cancelQueued(job.id) : api.retryJob(job.id));
      patchJob(updated);
      toast.success(kind === 'cancel' ? `${job.company} removed from the queue — back to Draft ready` : `${job.company} queued again`);
      await refreshQueue();
    });

  const openEdit = (job, focus = null) => {
    setEditFocus(focus);
    setEditId(job.id);
  };

  // ---- reorder (optimistic; the server answers with the saved order)
  const commitOrder = async (next) => {
    const before = jobs;
    const ids = movableIds(next);
    if (ids.join() === movableIds(before).join()) return;
    replaceJobs(next);
    setSavingOrder(true);
    try {
      const { jobs: saved } = await api.reorderJobs(ids);
      replaceJobs(saved);
    } catch (e) {
      replaceJobs(before);
      toast.error(e.message || 'Could not save the order');
      refreshJobs();
    } finally {
      setSavingOrder(false);
    }
  };

  const moveBy = (job, dir) => {
    const movable = active.filter((j) => !isLocked(j));
    const target = movable[movable.findIndex((j) => j.id === job.id) + dir];
    if (!target) return;
    commitOrder(moveJob(jobs, job.id, target.id, dir > 0));
    // keep keyboard focus on the moved row's handle
    requestAnimationFrame(() => document.querySelector(`[data-handle="${job.id}"]`)?.focus());
  };

  const dnd = {
    start(e, job) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', job.id); // Firefox needs data to start a drag
      const row = e.currentTarget.closest('tr');
      if (row) e.dataTransfer.setDragImage(row, 24, row.offsetHeight / 2);
      setDrag({ id: job.id, over: null, after: false });
    },
    over(e, job) {
      if (!drag) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const rect = e.currentTarget.getBoundingClientRect();
      const after = e.clientY > rect.top + rect.height / 2;
      if (drag.over !== job.id || drag.after !== after) setDrag((d) => d && { ...d, over: job.id, after });
    },
    drop(e, job) {
      e.preventDefault();
      // target comes from the drop event itself, not from the last dragover render
      if (drag && drag.id !== job.id) {
        const rect = e.currentTarget.getBoundingClientRect();
        commitOrder(moveJob(jobs, drag.id, job.id, e.clientY > rect.top + rect.height / 2));
      }
      setDrag(null);
    },
    end() {
      setDrag(null);
    },
  };

  // ---- delete / archive (one row)
  const onDelete = async (job) => {
    const ok = await confirm({
      title: `Delete ${job.company}?`,
      message: deleteMessage([job]),
      confirmLabel: 'Delete',
      tone: 'danger',
      icon: 'trash',
    });
    if (!ok) return;
    run(job, 'delete', async () => {
      await api.deleteJob(job.id);
      removeJob(job.id);
      toast.success(`${job.company} deleted`);
      if (job.status === 'sent') refreshQueue();
    });
  };

  const onArchive = (job, archived) =>
    run(job, 'archive', async () => {
      const { job: updated } = await api.archiveJob(job.id, archived);
      patchJob(updated);
      toast.success(archived ? `${job.company} archived — see the Archived filter` : `${job.company} is back in the list`, {
        action: { label: 'Undo', onClick: () => api.archiveJob(job.id, !archived).then(({ job: j }) => patchJob(j), () => refreshJobs()) },
      });
    });

  // ---- Send again (a sent row → a confirmed copy with a new AI draft)
  const onSendAgain = async (job) => {
    const when = job.sentAt ? sentDate(job.sentAt) : 'an earlier date';
    const ok = await confirm({
      title: `Email ${job.company} again?`,
      message: `This company was already emailed on ${when}${job.sentMode === 'test' ? ' (TEST mode — it went to your test inbox)' : ''}. Send again?`,
      details:
        'A new copy is added at the bottom of the list and AI writes a new draft for it. It goes out only when you press "Send all drafts" — the daily limit and the gap between emails apply as usual.',
      confirmLabel: 'Yes, add it again',
      icon: 'send',
    });
    if (!ok) return;
    run(job, 'again', async () => {
      await api.sendAgain(job.id);
      toast.success(`${job.company}: new copy added at the bottom — AI is writing the draft`);
      await refreshJobs();
    });
  };

  // ---- bulk
  const onBulk = async (action) => {
    const list = selectedJobs;
    if (!list.length) return;
    if (action === 'delete') {
      const ok = await confirm({
        title: `Delete ${plural(list.length, 'company', 'companies')}?`,
        message: deleteMessage(list),
        confirmLabel: 'Delete',
        tone: 'danger',
        icon: 'trash',
      });
      if (!ok) return;
    }
    setBulkBusy(action);
    try {
      const { done, skipped } = await api.bulkJobAction(
        list.map((j) => j.id),
        action,
      );
      if (action === 'delete') removeJobs(done);
      else await refreshJobs();
      setSelected(new Set());
      const verb = { archive: 'archived', unarchive: 'back in the list', delete: 'deleted' }[action];
      const msg = `${plural(done.length, 'company', 'companies')} ${verb}`;
      if (skipped.length) toast.warning(`${msg} · ${skipped.length} skipped: ${skipped[0].reason}`);
      else toast.success(msg);
      if (action === 'delete' && list.some((j) => j.status === 'sent')) refreshQueue();
    } catch (e) {
      toast.error(e.message || 'Could not do that');
      refreshJobs();
    } finally {
      setBulkBusy(null);
    }
  };

  const chips = [
    { key: 'all', label: 'All', count: active.length },
    ...STATUS_KEYS.filter((s) => counts[s] || filter === s).map((s) => ({
      key: s,
      label: STATUS[s].label,
      count: counts[s] || 0,
    })),
    ...(archivedCount || showArchived ? [{ key: 'archived', label: 'Archived', count: archivedCount, icon: 'archive' }] : []),
  ];

  return (
    <section className="company-list" aria-labelledby="company-list-title">
      <div className="list-head">
        <h2 id="company-list-title">
          Your list <span className="faint">({active.length})</span>
        </h2>
        <span className="order-hint">
          <Icon name="grip" size={14} />
          Emails go out in this order (top to bottom)
        </span>
        {savingOrder && <Spinner className="faint" />}
      </div>
      {jobs.length > 0 && <AiStatusLine jobs={active} />}

      {jobs.length > 0 && (
        <div className="toolbar">
          <div className="chips chips--scroll" role="group" aria-label="Status filter">
            {chips.map((c) => (
              <button
                key={c.key}
                type="button"
                className={`chip ${filter === c.key ? 'is-active' : ''}`}
                aria-pressed={filter === c.key}
                onClick={() => onFilter(c.key)}
              >
                {c.icon && <Icon name={c.icon} size={13} />}
                {c.label} <span className="chip__count">{c.count}</span>
              </button>
            ))}
          </div>
          <div className="input-group">
            <Icon name="search" size={15} />
            <input
              type="search"
              className="input"
              placeholder="Search company, email or role"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              aria-label="Search companies"
            />
          </div>
        </div>
      )}

      {showArchived && (
        <p className="faint text-sm archive-note">
          <Icon name="archive" size={13} /> Archived rows are only hidden from the list. They still count for the
          one-email-per-company check, and an archived draft still goes out with “Send all drafts”.
        </p>
      )}

      {selectedJobs.length > 0 && (
        <div className="bulk-bar" role="region" aria-label="Selected companies">
          <strong>{selectedJobs.length} selected</strong>
          <span className="spacer" />
          {showArchived ? (
            <button type="button" className="btn btn--sm" onClick={() => onBulk('unarchive')} disabled={Boolean(bulkBusy)}>
              {bulkBusy === 'unarchive' ? <Spinner /> : <Icon name="archive" size={13} />} Unarchive
            </button>
          ) : (
            <button type="button" className="btn btn--sm" onClick={() => onBulk('archive')} disabled={Boolean(bulkBusy)}>
              {bulkBusy === 'archive' ? <Spinner /> : <Icon name="archive" size={13} />} Archive
            </button>
          )}
          <button type="button" className="btn btn--sm btn--danger-outline" onClick={() => onBulk('delete')} disabled={Boolean(bulkBusy)}>
            {bulkBusy === 'delete' ? <Spinner /> : <Icon name="trash" size={13} />} Delete
          </button>
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => setSelected(new Set())} disabled={Boolean(bulkBusy)}>
            Clear
          </button>
        </div>
      )}

      {!jobsLoaded ? (
        <SkeletonRows rows={4} />
      ) : !jobs.length ? (
        <div className="card">
          <EmptyState icon="building" title="The list is empty">
            Add a company above, or paste a whole list in “Bulk add”.
          </EmptyState>
        </div>
      ) : !visible.length ? (
        <div className="card">
          <EmptyState
            icon={showArchived ? 'archive' : 'search'}
            title={showArchived && !query ? 'Nothing archived' : 'Nothing found'}
            compact
            action={
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => {
                  setQ('');
                  onFilter('all');
                }}
              >
                {showArchived ? 'Back to the list' : 'Clear filter'}
              </button>
            }
          >
            {showArchived && !query ? 'Archived companies show up here.' : 'No company matches this filter / search.'}
          </EmptyState>
        </div>
      ) : (
        <div className="table-wrap table-wrap--stack">
          <table className="table table--stack company-table">
            <thead>
              <tr>
                <th className="th-check">
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={allSelected}
                    ref={(el) => {
                      if (el) el.indeterminate = selectedJobs.length > 0 && !allSelected;
                    }}
                    onChange={toggleAll}
                    disabled={!selectable.length}
                    aria-label="Select all shown companies"
                  />
                </th>
                <th className="td-handle">
                  <span className="sr-only">Move</span>
                </th>
                <th className="td-num">#</th>
                <th>Company</th>
                <th>Email</th>
                <th>Role</th>
                <th>Status</th>
                <th className="td-actions">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {visible.map((job) => (
                <CompanyRow
                  key={job.id}
                  job={job}
                  n={position.get(job.id)}
                  canReorder={canReorder && !savingOrder}
                  drag={drag}
                  dnd={dnd}
                  onMove={moveBy}
                  checked={selected.has(job.id)}
                  onCheck={() => toggle(job.id)}
                  onEdit={() => openEdit(job)}
                  onAddEmail={() => openEdit(job, 'email')}
                  onFindAgain={() => findAgain(job)}
                  onCancel={() => sendAction(job, 'cancel')}
                  onRetrySend={() => sendAction(job, 'retry')}
                  queueText={job.status === 'queued' ? queuedRowText(queuePos.get(job.id), queue) : ''}
                  onDraft={() => setDraftId(job.id)}
                  onRetry={() => retryDraft(job)}
                  onDelete={() => onDelete(job)}
                  onArchive={(archived) => onArchive(job, archived)}
                  onSendAgain={() => onSendAgain(job)}
                  busy={busyFor(job)}
                />
              ))}
            </tbody>
          </table>
          {!canReorder && !showArchived && (
            <div className="table-footer">
              <span>
                Showing {visible.length} of {active.length}
              </span>
              <span>Clear the filter / search to reorder</span>
            </div>
          )}
        </div>
      )}

      {editJob && (
        <EditCompanyDrawer
          job={editJob}
          focusField={editFocus}
          onClose={() => setEditId(null)}
          onSaved={(updated) => patchJob(updated)}
        />
      )}
      {draftJob && (
        <CompanyDraftDrawer
          key={draftJob.id}
          job={draftJob}
          onClose={() => setDraftId(null)}
          onSaved={(updated) => patchJob(updated)}
        />
      )}
    </section>
  );
}

/** A disabled button still needs its tooltip: the wrapper shows it (disabled buttons get no hover) */
function TipWrap({ tip, children }) {
  return tip ? (
    <span className="tip-wrap" data-tip={tip} data-tip-pos="end" tabIndex={0}>
      {children}
    </span>
  ) : (
    children
  );
}

/** "Retrying in 0:27 · retry 2 of 5" / "Searching again in 0:27 · search 2 of 3" / "Next try in 1:58:10" */
function RetryLine({ retry }) {
  const lead = retry.limit ? 'Next try in' : retry.kind === 'find' ? 'Searching again in' : 'Retrying in';
  return (
    <div className="cell-sub retry-line" role="status">
      <Icon name="clock" size={12} /> {lead} <Countdown target={retry.at} doneText="a moment" />
      {retry.label && ` · ${retry.label}`}
    </div>
  );
}

function CompanyRow({
  job,
  n,
  canReorder,
  drag,
  dnd,
  onMove,
  checked,
  onCheck,
  onEdit,
  onAddEmail,
  onFindAgain,
  onDraft,
  onRetry,
  onDelete,
  onArchive,
  onSendAgain,
  busy,
  onCancel,
  onRetrySend,
  queueText,
}) {
  const locked = isLocked(job);
  const movable = canReorder && !locked && !job.archived;
  const busyTip = busyReason(job); // queued / sending: no delete / archive
  const retry = retryInfo(job);
  const dropping = drag && drag.over === job.id && drag.id !== job.id;
  const cls = [
    drag?.id === job.id && 'is-dragging',
    dropping && (drag.after ? 'drop-after' : 'drop-before'),
    checked && 'is-selected',
  ]
    .filter(Boolean)
    .join(' ');

  const handleTip = job.archived
    ? 'Archived — unarchive to move it'
    : locked
      ? `${STATUS[job.status].label} — cannot be moved`
      : canReorder
        ? 'Drag, or press ↑ ↓'
        : 'Clear the filter to reorder';

  const role = roleTitle(job.role);
  const pill =
    retry && !retry.limit && retry.kind === 'draft' ? <StatusPill status={job.status} label="Retrying" tone="warning" /> : <StatusPill status={job.status} />;

  return (
    <tr className={cls} onDragOver={(e) => dnd.over(e, job)} onDrop={(e) => dnd.drop(e, job)}>
      <td className="td-check">
        <TipWrap tip={busyTip}>
          <input
            type="checkbox"
            className="checkbox"
            checked={checked}
            onChange={onCheck}
            disabled={Boolean(busyTip)}
            aria-label={busyTip ? `${job.company}: ${busyTip}` : `Select ${job.company}`}
          />
        </TipWrap>
      </td>
      <td className="td-handle">
        <span
          className={`drag-handle ${movable ? '' : 'is-disabled'}`}
          role="button"
          tabIndex={movable ? 0 : -1}
          draggable={movable}
          data-handle={job.id}
          aria-label={`${job.company}: ${handleTip}`}
          aria-disabled={!movable}
          data-tip={handleTip}
          data-tip-pos="start"
          onDragStart={movable ? (e) => dnd.start(e, job) : undefined}
          onDragEnd={dnd.end}
          onKeyDown={
            movable
              ? (e) => {
                  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                    e.preventDefault();
                    onMove(job, e.key === 'ArrowUp' ? -1 : 1);
                  }
                }
              : undefined
          }
        >
          <Icon name={locked ? 'lock' : 'grip'} size={14} />
        </span>
      </td>
      <td className="td-num">{n}</td>
      <td className="td-main">
        <span className="cell-company">
          <span className="cell-company__name">{job.company}</span>
          {job.allowDuplicate && (
            <span className="tag tone-warning" data-tip="Send again: you confirmed emailing this company a second time">
              Send again
            </span>
          )}
          {job.replyThreadId && <ReplyLink job={job} />}
        </span>
        {job.about && (
          <div className="cell-sub cell-about" title={job.about}>
            {job.about}
          </div>
        )}
        {job.archived && job.archivedAt && <div className="cell-sub">Archived {sentDate(job.archivedAt)}</div>}
        {job.error &&
          (job.status === 'pending' ? (
            // draft / search failed, AI or finder off, a limit: yellow; a retry is either scheduled or one click away
            <div className="cell-error is-warn">
              {job.error}
              {!retry && (
                <>
                  {' '}
                  <button type="button" className="link-btn" onClick={onRetry} disabled={busy === 'retry'}>
                    {busy === 'retry' ? 'Retrying…' : 'Try again'}
                  </button>
                </>
              )}
            </div>
          ) : job.status === 'not_found' ? (
            <div className="cell-error is-warn">
              {job.error}
              {!retry && job.findAttempts >= FIND_MAX_TRIES && ` · searched ${job.findAttempts} times`}
            </div>
          ) : job.status === 'draft_failed' ? (
            <div className="cell-error">
              {job.error} · gave up after {DRAFT_AUTO_RETRIES} automatic retries{' '}
              <button type="button" className="link-btn" onClick={onRetry} disabled={busy === 'retry'}>
                {busy === 'retry' ? 'Retrying…' : 'Try again'}
              </button>
            </div>
          ) : job.status === 'skipped' ? (
            <div className="cell-sub">{job.error}</div>
          ) : (
            <div className="cell-error">{job.error}</div>
          ))}
        {job.status === 'drafted' && job.draftStale && (
          <div className="cell-error is-warn">Role/info changed — Regenerate</div>
        )}
      </td>
      <td data-label="Email">
        {job.email ? (
          <span className="email-cell">
            <span className="email-cell__addr">{job.email}</span>
            <AiEmailTags job={job} />
          </span>
        ) : job.status === 'not_found' || job.status === 'skipped' ? (
          <span className="faint">—</span>
        ) : (
          <span className="ai-pending">— AI will find it</span>
        )}
      </td>
      <td data-label="Role" className="td-role">
        {role ? <span title={role}>{role}</span> : <span className="faint">No role</span>}
      </td>
      <td data-label="Status">
        <span className="row" style={{ gap: 6 }}>
          {pill}
          {job.status === 'sent' && job.sentMode === 'test' && (
            <span className="tag tone-warning" data-tip="TEST mode: went to SEND_TEST_TO — not to the company">
              TEST
            </span>
          )}
        </span>
        {retry && <RetryLine retry={retry} />}
        {job.status === 'sent' && job.sentAt && <div className="cell-sub">{formatSentTime(job.sentAt)}</div>}
        {job.status === 'queued' && queueText && <div className="cell-sub">{queueText}</div>}
      </td>
      <td className="td-actions">
        <div className="row-actions">
          {job.status === 'queued' && (
            <button type="button" className="btn btn--sm" onClick={onCancel} disabled={busy === 'retry'}>
              {busy === 'retry' ? <Spinner /> : <Icon name="x" size={13} />} Cancel
            </button>
          )}
          {job.status === 'failed' && (
            <button type="button" className="btn btn--sm btn--primary" onClick={onRetrySend} disabled={busy === 'retry'}>
              {busy === 'retry' ? <Spinner /> : <span aria-hidden="true">↻</span>} Retry
            </button>
          )}
          {job.status === 'not_found' && (
            <>
              <button type="button" className="btn btn--sm btn--warning" onClick={onAddEmail}>
                <Icon name="plus" size={13} /> Add email
              </button>
              {!retry && (
                <button type="button" className="btn btn--sm" onClick={onFindAgain} disabled={busy === 'retry'}>
                  {busy === 'retry' ? <Spinner /> : <Icon name="search" size={13} />} Find again
                </button>
              )}
            </>
          )}
          {job.status === 'draft_failed' && (
            <button type="button" className="btn btn--sm btn--primary" onClick={onRetry} disabled={busy === 'retry'}>
              {busy === 'retry' ? <Spinner /> : <span aria-hidden="true">↻</span>} Try again
            </button>
          )}
          {job.status === 'drafted' && (
            <button type="button" className="btn btn--sm" onClick={onDraft}>
              <Icon name="mail" size={13} /> View draft
            </button>
          )}
          {job.status === 'sent' && (
            <button type="button" className="btn btn--sm" onClick={onSendAgain} disabled={busy === 'again'}>
              {busy === 'again' ? <Spinner /> : <Icon name="send" size={13} />} Send again
            </button>
          )}
          {!locked && (
            <button
              type="button"
              className="btn btn--sm btn--ghost btn--icon"
              onClick={onEdit}
              aria-label={`Edit ${job.company}`}
              data-tip="Edit"
              data-tip-pos="end"
            >
              <Icon name="pencil" size={14} />
            </button>
          )}
          <TipWrap tip={busyTip}>
            <button
              type="button"
              className="btn btn--sm btn--ghost btn--icon"
              onClick={() => onArchive(!job.archived)}
              disabled={Boolean(busyTip) || Boolean(busy)}
              aria-label={busyTip ? `${job.company}: ${busyTip}` : `${job.archived ? 'Unarchive' : 'Archive'} ${job.company}`}
              data-tip={busyTip ? undefined : job.archived ? 'Unarchive' : 'Archive (hide from the list)'}
              data-tip-pos="end"
            >
              {busy === 'archive' ? <Spinner /> : <Icon name="archive" size={14} />}
            </button>
          </TipWrap>
          <TipWrap tip={busyTip}>
            <button
              type="button"
              className="btn btn--sm btn--ghost btn--icon btn--danger"
              onClick={onDelete}
              disabled={Boolean(busyTip) || Boolean(busy)}
              aria-label={busyTip ? `${job.company}: ${busyTip}` : `Delete ${job.company}`}
              data-tip={busyTip ? undefined : 'Delete'}
              data-tip-pos="end"
            >
              {busy === 'delete' ? <Spinner /> : <Icon name="trash" size={15} />}
            </button>
          </TipWrap>
        </div>
      </td>
    </tr>
  );
}

/** Colored dot by reply category → opens the conversation */
function ReplyLink({ job }) {
  const cat = CATEGORIES[job.replyCategory] ? job.replyCategory : 'unclassified';
  const label = cat === 'bounce' ? 'Bounce' : CATEGORIES[cat].label;
  return (
    <Link
      to={`/app/replies/${job.replyThreadId}`}
      className="reply-link"
      data-tip={cat === 'bounce' ? 'Gmail sent a bounce — see details' : `Reply received (${label}) — open`}
      aria-label={`${cat === 'bounce' ? 'Bounce' : 'Reply'} from ${job.company}: ${label}. Open conversation`}
    >
      <span className={`reply-dot reply-dot--${cat}`} aria-hidden="true" />
      {cat === 'bounce' ? 'Bounce' : 'Reply'}
    </Link>
  );
}
