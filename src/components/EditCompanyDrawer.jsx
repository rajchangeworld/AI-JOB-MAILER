import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/index.js';
import Drawer from './Drawer.jsx';
import Icon from './Icon.jsx';
import StatusPill from './StatusPill.jsx';
import { Spinner } from './Feedback.jsx';
import { useToast } from './Toast.jsx';
import { useConfirm } from './ConfirmDialog.jsx';
import CompanyFields, { validateCompany } from './CompanyFields.jsx';
import { STATUS } from '../utils/constants.js';
import { isLocked } from '../utils/jobs.js';
import { roleSuggestions, roleTitle } from '../utils/role.js';
import { useApp } from '../context/AppContext.jsx';

const FIELDS = ['company', 'email', 'role', 'about'];

/** Edit company / email / role / about → PATCH /jobs/:id. `job` is the live row from the list. */
export default function EditCompanyDrawer({ job, focusField, onClose, onSaved }) {
  const toast = useToast();
  const confirm = useConfirm();
  const { jobs } = useApp();
  const roleOptions = useMemo(() => roleSuggestions(jobs), [jobs]);
  // snapshot when opened; polling may update `job` underneath without touching the form
  const initial = useMemo(
    () => ({
      company: job.company,
      email: job.email || '',
      role: roleTitle(job.role), // free text; rows saved before show their old title (mern → MERN Stack Developer)
      about: job.about || '',
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [job.id],
  );
  const [form, setForm] = useState(initial);
  const [errors, setErrors] = useState({});
  const [conflict, setConflict] = useState('');
  const [saving, setSaving] = useState(false);

  const locked = isLocked(job);

  // "Add email" opens the drawer straight on the email field (after the drawer focuses itself)
  useEffect(() => {
    if (!focusField) return undefined;
    const t = setTimeout(() => document.getElementById(`edit-${focusField}`)?.focus(), 60);
    return () => clearTimeout(t);
  }, [focusField]);
  const changed = FIELDS.filter((k) => form[k].trim() !== initial[k].trim());
  const dirty = changed.length > 0;

  const onChange = (k, v) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => (e[k] ? { ...e, [k]: '' } : e));
    setConflict('');
  };

  const close = async () => {
    if (saving) return;
    if (dirty && !locked) {
      const ok = await confirm({
        title: 'Unsaved changes',
        message: 'Close without saving? Your changes will be lost.',
        confirmLabel: 'Discard',
        cancelLabel: 'Go back',
        tone: 'danger',
      });
      if (!ok) return;
    }
    onClose();
  };

  const save = async (e) => {
    e.preventDefault();
    if (locked || !dirty) return;
    const errs = validateCompany(form);
    setErrors(errs);
    const firstBad = Object.keys(errs)[0];
    if (firstBad) {
      document.getElementById(`edit-${firstBad}`)?.focus();
      return;
    }

    const data = Object.fromEntries(changed.map((k) => [k, form[k].trim()]));
    setSaving(true);
    setConflict('');
    try {
      const { job: updated } = await api.updateJob(job.id, data);
      onSaved(updated);
      const moved = updated.status !== job.status ? ` — now ${STATUS[updated.status]?.label || updated.status}` : '';
      toast.success(`${updated.company} saved${moved}`);
      onClose();
    } catch (err) {
      if (err.status === 400 && Object.keys(err.fieldErrors).length) setErrors(err.fieldErrors);
      else if (err.status === 409) setConflict(err.message);
      else toast.error(err.message || 'Could not save');
      setSaving(false);
    }
  };

  const willReopen = ['not_found', 'skipped'].includes(job.status) && !initial.email && form.email.trim();

  return (
    <Drawer open onClose={close} labelledBy="edit-company-title">
      <form className="drawer-form" onSubmit={save} noValidate>
        <div className="drawer__head">
          <div className="drawer__title-row">
            <h2 className="drawer__title" id="edit-company-title">
              Edit · {job.company}
            </h2>
            <StatusPill status={job.status} />
            <button type="button" className="btn btn--ghost btn--icon" onClick={close} aria-label="Close">
              <Icon name="x" size={18} />
            </button>
          </div>
        </div>

        <div className="drawer__body">
          {locked && (
            <div className="notice notice--warning" role="status">
              <Icon name="lock" />
              <span>
                <strong>{STATUS[job.status]?.label}</strong> — this company can no longer be edited.
              </span>
            </div>
          )}
          {conflict && (
            <div className="notice notice--error" role="alert">
              <Icon name="alert" />
              <span>{conflict}</span>
            </div>
          )}

          <CompanyFields
            idPrefix="edit"
            className="stack-fields"
            form={form}
            errors={errors}
            onChange={onChange}
            disabled={locked || saving}
            roleOptions={roleOptions}
          />

          {willReopen && (
            <div className="notice notice--info">
              <Icon name="info" />
              <span>
                Once you add an email, this company goes back to <strong>Pending</strong> and AI writes the draft.
              </span>
            </div>
          )}
        </div>

        <div className="drawer__foot">
          <span className="spacer" />
          <button type="button" className="btn" onClick={close} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={locked || !dirty || saving}>
            {saving && <Spinner />}
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </Drawer>
  );
}
