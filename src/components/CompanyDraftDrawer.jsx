import { useEffect, useState } from 'react';
import { api } from '../api/index.js';
import { useAuth } from '../auth/useAuth.js';
import Drawer from './Drawer.jsx';
import EmailPreview, { AttachmentChip } from './EmailPreview.jsx';
import Icon from './Icon.jsx';
import StatusPill from './StatusPill.jsx';
import { Spinner } from './Feedback.jsx';
import { useToast } from './Toast.jsx';
import { useConfirm } from './ConfirmDialog.jsx';
import { CONFIDENCE } from '../utils/constants.js';
import { roleTitle } from '../utils/role.js';
import { isOlderVersion } from '../utils/jobs.js';
import { prettyUrl } from '../utils/format.js';
import { formatDateTime } from '../utils/timeAgo.js';

const pick = (job) => ({ subject: job.subject || '', body: job.body || '', at: job.updatedAt || '' });
const textOf = ({ subject, body }) => ({ subject, body });
const words = (text) => text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

/**
 * View / edit / regenerate one AI draft from the Companies list. `job` is the live row.
 * No Approve / Send here — that comes with the send queue.
 */
export default function CompanyDraftDrawer({ job, onClose, onSaved }) {
  const { profile } = useAuth();
  const toast = useToast();
  const confirm = useConfirm();

  // `base` = the server text the form started from (+ its updatedAt); dirty = the form differs from it
  const [base, setBase] = useState(() => pick(job));
  const [form, setForm] = useState(() => textOf(base));
  const [mode, setMode] = useState('edit');
  const [busy, setBusy] = useState(null); // 'save' | 'regen'
  const [error, setError] = useState('');

  const dirty = form.subject !== base.subject || form.body !== base.body;
  const editable = job.status === 'drafted';

  const follow = (j) => {
    const next = pick(j);
    setBase(next);
    setForm(textOf(next));
  };

  // The server text changed (regenerated elsewhere, polling) and nothing is typed here → show it.
  // Never step back to an OLDER version (a slow poll that was read before the new draft was saved).
  useEffect(() => {
    const next = pick(job);
    if (next.subject === base.subject && next.body === base.body) return;
    if (isOlderVersion(next.at, base.at)) return;
    if (!dirty) follow(job);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job.subject, job.body, job.updatedAt]);

  const close = async () => {
    if (busy) return;
    if (dirty) {
      const ok = await confirm({
        title: 'Unsaved changes',
        message: 'Your changes to the draft will be lost. Close?',
        confirmLabel: 'Discard',
        cancelLabel: 'Go back',
        tone: 'danger',
      });
      if (!ok) return;
    }
    onClose();
  };

  const save = async () => {
    if (!form.subject.trim() || !form.body.trim()) {
      setError('Subject and body cannot be empty');
      setMode('edit');
      return;
    }
    const data = {};
    if (form.subject !== base.subject) data.subject = form.subject.trim();
    if (form.body !== base.body) data.body = form.body;
    if (!Object.keys(data).length) return;
    setBusy('save');
    setError('');
    try {
      const { job: updated } = await api.updateJob(job.id, data);
      onSaved(updated);
      follow(updated);
      toast.success('Draft saved');
    } catch (e) {
      setError(e.message || 'Could not save');
    } finally {
      setBusy(null);
    }
  };

  const regenerate = async () => {
    // typed here (unsaved) or saved earlier by hand: either way the AI text replaces it
    if (dirty || job.draftEdited) {
      const ok = await confirm({
        title: 'Write a new draft?',
        message: 'Your edits will be lost — the AI writes a new version from scratch.',
        confirmLabel: 'Regenerate',
        icon: 'sparkles',
      });
      if (!ok) return;
    }
    setBusy('regen');
    setError('');
    try {
      const { job: updated, unchanged } = await api.regenerateDraft(job.id);
      onSaved(updated); // also drops any list refresh that was already on its way with the old text
      follow(updated);
      if (unchanged) toast.warning('The AI wrote the same text again — try once more, or edit it yourself');
      else toast.success('New draft ready');
    } catch (e) {
      setError(e.message || 'Could not regenerate');
    } finally {
      setBusy(null);
    }
  };

  const attachment = profile?.resumeName ? { name: profile.resumeName, size: profile.resumeSize } : null;
  const wc = words(form.body);

  return (
    <Drawer open onClose={close} labelledBy="company-draft-title">
      <div className="drawer__head">
        <div className="drawer__title-row">
          <h2 className="drawer__title" id="company-draft-title">
            {job.company}
          </h2>
          <StatusPill status={job.status} />
          <button type="button" className="btn btn--ghost btn--icon btn--sm" onClick={close} aria-label="Close">
            <Icon name="x" />
          </button>
        </div>
        <div className="source-line">
          <span>{roleTitle(job.role) || 'No role'}</span>
          {job.draftedAt && (
            <>
              <span aria-hidden="true">·</span>
              <span>
                <Icon name="sparkles" size={13} /> AI draft · {formatDateTime(job.draftedAt)}
              </span>
            </>
          )}
        </div>
      </div>

      <div className="drawer__body">
        {/^https?:\/\//.test(job.emailSource || '') && (
          <div className={`notice ${job.emailConfidence === 'low' ? 'notice--warning' : 'notice--info'}`} role="status">
            <Icon name={job.emailConfidence === 'low' ? 'alert' : 'search'} />
            <span>
              Email found by AI:{' '}
              <a href={job.emailSource} target="_blank" rel="noreferrer">
                {prettyUrl(job.emailSource)}
              </a>{' '}
              · {CONFIDENCE[job.emailConfidence]?.label || 'Low'}
              {job.emailConfidence === 'low' && (
                <>
                  <br />
                  <strong>Check the email before sending.</strong>
                </>
              )}
            </span>
          </div>
        )}
        {job.draftStale && editable && (
          <div className="notice notice--warning" role="status">
            <Icon name="alert" />
            <span>
              <strong>Role/info changed</strong> — Regenerate, or keep it as is.
            </span>
          </div>
        )}
        {!editable && (
          <div className="notice notice--info" role="status">
            {job.status === 'drafting' ? <Spinner /> : <Icon name="info" />}
            <span>
              {job.status === 'drafting'
                ? 'AI is writing a new draft…'
                : 'This row is no longer “Draft ready” — it cannot be edited here.'}
            </span>
          </div>
        )}
        {error && (
          <div className="notice notice--error" role="alert">
            <Icon name="alert" />
            <span>{error}</span>
          </div>
        )}

        <div className="seg" role="tablist" aria-label="Edit or preview">
          {[
            ['edit', 'Edit'],
            ['preview', 'Preview'],
          ].map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={mode === key}
              className={mode === key ? 'is-active' : ''}
              onClick={() => setMode(key)}
            >
              {label}
            </button>
          ))}
        </div>

        {mode === 'edit' ? (
          <div className={`stack-fields draft-form ${busy === 'regen' ? 'is-busy' : ''}`}>
            <div className="field">
              <label className="field__label" htmlFor="draft-to">
                To
              </label>
              <input id="draft-to" className="input" value={job.email || ''} readOnly />
            </div>
            <div className="field">
              <label className="field__label" htmlFor="draft-subject">
                Subject
              </label>
              <input
                id="draft-subject"
                className="input"
                value={form.subject}
                maxLength={300}
                disabled={!editable || Boolean(busy)}
                onChange={(e) => setForm((f) => ({ ...f, subject: e.target.value }))}
              />
            </div>
            <div className="field">
              <label className="field__label" htmlFor="draft-body">
                Body
              </label>
              <textarea
                id="draft-body"
                className="textarea textarea--body"
                value={form.body}
                disabled={!editable || Boolean(busy)}
                onChange={(e) => setForm((f) => ({ ...f, body: e.target.value }))}
              />
              <span className={`field__hint ${wc && (wc < 100 || wc > 220) ? 'is-warn' : ''}`}>
                {wc} words · 120–180 best
              </span>
            </div>
            <div className="row" style={{ gap: 8 }}>
              <span className="faint text-sm">Attached:</span>
              {attachment ? (
                <AttachmentChip name={attachment.name} size={attachment.size} />
              ) : (
                <span className="faint text-sm">no resume — upload one in Profile</span>
              )}
            </div>
            {busy === 'regen' && (
              <div className="draft-form__overlay" role="status">
                <Spinner /> AI is writing a new draft…
              </div>
            )}
          </div>
        ) : (
          <EmailPreview
            fromName={profile?.fullName}
            fromEmail={profile?.senderEmail}
            to={job.email}
            subject={form.subject}
            body={form.body}
            attachment={attachment}
          />
        )}
      </div>

      <div className="drawer__foot">
        <button type="button" className="btn" onClick={regenerate} disabled={!editable || Boolean(busy)}>
          {busy === 'regen' ? <Spinner /> : <span aria-hidden="true">✨</span>}
          {busy === 'regen' ? 'Writing…' : 'Regenerate'}
        </button>
        <span className="spacer" />
        <button type="button" className="btn btn--ghost" onClick={close} disabled={Boolean(busy)}>
          Close
        </button>
        <button type="button" className="btn btn--primary" onClick={save} disabled={!editable || !dirty || Boolean(busy)}>
          {busy === 'save' && <Spinner />}
          {busy === 'save' ? 'Saving…' : 'Save'}
        </button>
      </div>
    </Drawer>
  );
}
