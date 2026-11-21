import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { useToast } from './Toast.jsx';
import { useConfirm } from './ConfirmDialog.jsx';
import StatusPill from './StatusPill.jsx';
import EmptyState from './EmptyState.jsx';
import Icon from './Icon.jsx';
import { AiEmailTags, SkeletonRows, Spinner } from './Feedback.jsx';
import EditCompanyDrawer from './EditCompanyDrawer.jsx';
import CompanyDraftDrawer from './CompanyDraftDrawer.jsx';
import AiStatusLine from './AiStatusLine.jsx';
import { CATEGORIES, JOB_ROLE_LABEL, STATUS } from '../utils/constants.js';
import { formatSentTime, queuedRowText } from '../utils/sendQueue.js';
import { isLocked, movableIds, moveJob } from '../utils/jobs.js';

const STATUS_KEYS = Object.keys(STATUS);

/**
 * The user's companies in send order (top → bottom).
 * Drag the handle (or focus it and press ↑ / ↓) to reorder. Queued / sending / sent rows are locked.
 */
export default function CompanyList({ filter, onFilter }) {
  const { jobs, jobsLoaded, refreshJobs, patchJob, removeJob, replaceJobs, queue, refreshQueue } = useApp();
  const toast = useToast();
  const confirm = useConfirm();

  const [q, setQ] = useState('');
  const [editId, setEditId] = useState(null);
  const [editFocus, setEditFocus] = useState(null); // field to focus when the edit drawer opens
  const [draftId, setDraftId] = useState(null);
  const [retryingId, setRetryingId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [drag, setDrag] = useState(null); // { id, over, after }
  const [savingOrder, setSavingOrder] = useState(false);

  const query = q.trim().toLowerCase();
  const counts = useMemo(() => {
    const c = {};
    for (const j of jobs) c[j.status] = (c[j.status] || 0) + 1;
    return c;
  }, [jobs]);
  const position = useMemo(() => new Map(jobs.map((j, i) => [j.id, i + 1])), [jobs]);
  const visible = useMemo(
    () =>
      jobs.filter(
        (j) =>
          (filter === 'all' || j.status === filter) &&
          (!query || `${j.company}\n${j.email}\n${j.about}`.toLowerCase().includes(query)),
      ),
    [jobs, filter, query],
  );
  const canReorder = filter === 'all' && !query;
  const editJob = editId ? jobs.find((j) => j.id === editId) : null;
  const draftJob = draftId ? jobs.find((j) => j.id === draftId) : null;

  // "Dobara try karo" on a pending row with an error → find the email / draft again
  const retryDraft = async (job) => {
    setRetryingId(job.id);
    try {
      const { started, message } = await api.processJobs([job.id]);
      if (!started) toast.warning(message || 'Ye row abhi process nahi ho sakti');
      await refreshJobs();
    } catch (e) {
      toast.error(e.message || 'Dobara try nahi ho paya');
    } finally {
      setRetryingId(null);
    }
  };

  // "Dobara dhoondo" on a not_found row → POST /jobs/:id/find
  const findAgain = async (job) => {
    setRetryingId(job.id);
    try {
      const { job: updated, message } = await api.findEmail(job.id);
      patchJob(updated);
      if (message) toast.warning(message);
      await refreshJobs();
    } catch (e) {
      toast.error(e.message || 'Dobara dhoond nahi paya');
    } finally {
      setRetryingId(null);
    }
  };

  // queue position of each queued row (top-to-bottom = send order)
  const queuePos = useMemo(() => {
    const m = new Map();
    jobs.filter((j) => j.status === 'queued').forEach((j, i) => m.set(j.id, i + 1));
    return m;
  }, [jobs]);

  /** Cancel (queued → drafted) / Retry (failed → queued) */
  const sendAction = async (job, kind) => {
    setRetryingId(job.id);
    try {
      const { job: updated } = await (kind === 'cancel' ? api.cancelQueued(job.id) : api.retryJob(job.id));
      patchJob(updated);
      toast.success(kind === 'cancel' ? `${job.company} queue se hata — wapas Draft ready` : `${job.company} phir se queue me`);
      await refreshQueue();
    } catch (e) {
      toast.error(e.message || 'Nahi ho paya');
      refreshJobs();
    } finally {
      setRetryingId(null);
    }
  };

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
      toast.error(e.message || 'Order save nahi hua');
      refreshJobs();
    } finally {
      setSavingOrder(false);
    }
  };

  const moveBy = (job, dir) => {
    const movable = jobs.filter((j) => !isLocked(j));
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

  // ---- delete
  const onDelete = async (job) => {
    const ok = await confirm({
      title: `${job.company} delete karein?`,
      message: 'Ye company list se hat jayegi. Baad me dobara add kar sakte ho.',
      confirmLabel: 'Delete',
      tone: 'danger',
      icon: 'trash',
    });
    if (!ok) return;
    setDeletingId(job.id);
    try {
      await api.deleteJob(job.id);
      removeJob(job.id);
      toast.success(`${job.company} delete ho gayi`);
    } catch (e) {
      toast.error(e.message || 'Delete nahi hua');
      refreshJobs();
    } finally {
      setDeletingId(null);
    }
  };

  const chips = [
    { key: 'all', label: 'All', count: jobs.length },
    ...STATUS_KEYS.filter((s) => counts[s] || filter === s).map((s) => ({
      key: s,
      label: STATUS[s].label,
      count: counts[s] || 0,
    })),
  ];

  return (
    <section className="company-list" aria-labelledby="company-list-title">
      <div className="list-head">
        <h2 id="company-list-title">
          Aapki list <span className="faint">({jobs.length})</span>
        </h2>
        <span className="order-hint">
          <Icon name="grip" size={14} />
          Email isi order me jayenge (upar se neeche)
        </span>
        {savingOrder && <Spinner className="faint" />}
      </div>
      {jobs.length > 0 && <AiStatusLine jobs={jobs} />}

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
                {c.label} <span className="chip__count">{c.count}</span>
              </button>
            ))}
          </div>
          <div className="input-group">
            <Icon name="search" size={15} />
            <input
              type="search"
              className="input"
              placeholder="Company ya email dhoondo"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              aria-label="Search companies"
            />
          </div>
        </div>
      )}

      {!jobsLoaded ? (
        <SkeletonRows rows={4} />
      ) : !jobs.length ? (
        <div className="card">
          <EmptyState icon="building" title="Abhi list khaali hai">
            Upar se ek company add karo, ya “Bulk add” me poori list paste karo.
          </EmptyState>
        </div>
      ) : !visible.length ? (
        <div className="card">
          <EmptyState
            icon="search"
            title="Kuch nahi mila"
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
                Filter hatao
              </button>
            }
          >
            Is filter / search se koi company match nahi hui.
          </EmptyState>
        </div>
      ) : (
        <div className="table-wrap table-wrap--stack">
          <table className="table table--stack company-table">
            <thead>
              <tr>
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
                  onEdit={() => openEdit(job)}
                  onAddEmail={() => openEdit(job, 'email')}
                  onFindAgain={() => findAgain(job)}
                  onCancel={() => sendAction(job, 'cancel')}
                  onRetrySend={() => sendAction(job, 'retry')}
                  queueText={job.status === 'queued' ? queuedRowText(queuePos.get(job.id), queue) : ''}
                  onDraft={() => setDraftId(job.id)}
                  onRetry={() => retryDraft(job)}
                  onDelete={() => onDelete(job)}
                  deleting={deletingId === job.id}
                  retrying={retryingId === job.id}
                />
              ))}
            </tbody>
          </table>
          {!canReorder && (
            <div className="table-footer">
              <span>
                Showing {visible.length} of {jobs.length}
              </span>
              <span>Order badalne ke liye filter / search hatao</span>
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

function CompanyRow({
  job,
  n,
  canReorder,
  drag,
  dnd,
  onMove,
  onEdit,
  onAddEmail,
  onFindAgain,
  onDraft,
  onRetry,
  onDelete,
  deleting,
  retrying,
  onCancel,
  onRetrySend,
  queueText,
}) {
  const locked = isLocked(job);
  const movable = canReorder && !locked;
  const dropping = drag && drag.over === job.id && drag.id !== job.id;
  const cls = [drag?.id === job.id && 'is-dragging', dropping && (drag.after ? 'drop-after' : 'drop-before')]
    .filter(Boolean)
    .join(' ');

  const handleTip = locked
    ? `${STATUS[job.status].label} — ye move nahi hogi`
    : canReorder
      ? 'Drag karo, ya ↑ ↓ dabao'
      : 'Order badalne ke liye filter hatao';

  return (
    <tr className={cls} onDragOver={(e) => dnd.over(e, job)} onDrop={(e) => dnd.drop(e, job)}>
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
          {job.replyThreadId && <ReplyLink job={job} />}
        </span>
        {job.about && (
          <div className="cell-sub cell-about" title={job.about}>
            {job.about}
          </div>
        )}
        {job.error &&
          (job.status === 'pending' ? (
            // draft / search failed, AI or finder off, a limit: yellow, with a retry
            <div className="cell-error is-warn">
              {job.error}{' '}
              <button type="button" className="link-btn" onClick={onRetry} disabled={retrying}>
                {retrying ? 'Bhej rahe…' : 'Dobara try karo'}
              </button>
            </div>
          ) : job.status === 'not_found' ? (
            <div className="cell-error is-warn">{job.error}</div>
          ) : job.status === 'skipped' ? (
            <div className="cell-sub">{job.error}</div>
          ) : (
            <div className="cell-error">{job.error}</div>
          ))}
        {job.status === 'drafted' && job.draftStale && (
          <div className="cell-error is-warn">Role/info badla — Regenerate karo</div>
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
          <span className="ai-pending">— AI dhoondega</span>
        )}
      </td>
      <td data-label="Role" className="td-nowrap">
        {JOB_ROLE_LABEL[job.role] || <span className="faint">Role chuno</span>}
      </td>
      <td data-label="Status">
        <span className="row" style={{ gap: 6 }}>
          <StatusPill status={job.status} />
          {job.status === 'sent' && job.sentMode === 'test' && (
            <span className="tag tone-warning" data-tip="TEST mode me SEND_TEST_TO par gaya — company ko nahi">
              TEST
            </span>
          )}
        </span>
        {job.status === 'sent' && job.sentAt && <div className="cell-sub">{formatSentTime(job.sentAt)}</div>}
        {job.status === 'queued' && queueText && <div className="cell-sub">{queueText}</div>}
      </td>
      <td className="td-actions">
        {job.status === 'queued' && (
          <div className="row-actions">
            <button type="button" className="btn btn--sm" onClick={onCancel} disabled={retrying}>
              {retrying ? <Spinner /> : <Icon name="x" size={13} />} Cancel
            </button>
          </div>
        )}
        {!locked && (
          <div className="row-actions">
            {job.status === 'failed' && (
              <button type="button" className="btn btn--sm btn--primary" onClick={onRetrySend} disabled={retrying}>
                {retrying ? <Spinner /> : <span aria-hidden="true">↻</span>} Retry
              </button>
            )}
            {job.status === 'not_found' && (
              <>
                <button type="button" className="btn btn--sm btn--warning" onClick={onAddEmail}>
                  <Icon name="plus" size={13} /> Email daalo
                </button>
                <button type="button" className="btn btn--sm" onClick={onFindAgain} disabled={retrying}>
                  {retrying ? <Spinner /> : <Icon name="search" size={13} />} Dobara dhoondo
                </button>
              </>
            )}
            {job.status === 'drafted' && (
              <button type="button" className="btn btn--sm" onClick={onDraft}>
                <Icon name="mail" size={13} /> Draft dekho
              </button>
            )}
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
            {deleting ? (
              <span className="btn btn--sm btn--ghost btn--icon" aria-label="Deleting">
                <Spinner />
              </span>
            ) : (
              <button
                type="button"
                className="btn btn--sm btn--ghost btn--icon btn--danger"
                onClick={onDelete}
                aria-label={`Delete ${job.company}`}
                data-tip="Delete"
                data-tip-pos="end"
              >
                <Icon name="trash" size={15} />
              </button>
            )}
          </div>
        )}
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
      data-tip={cat === 'bounce' ? 'Gmail ne bounce bheja — details dekho' : `Reply aaya (${label}) — kholo`}
      aria-label={`${cat === 'bounce' ? 'Bounce' : 'Reply'} from ${job.company}: ${label}. Open conversation`}
    >
      <span className={`reply-dot reply-dot--${cat}`} aria-hidden="true" />
      {cat === 'bounce' ? 'Bounce' : 'Reply'}
    </Link>
  );
}
