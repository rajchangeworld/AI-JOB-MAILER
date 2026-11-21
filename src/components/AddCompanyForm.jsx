import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { roleSuggestions } from '../utils/role.js';
import { useToast } from './Toast.jsx';
import Icon from './Icon.jsx';
import { Spinner } from './Feedback.jsx';
import CompanyFields, { EMPTY_COMPANY, validateCompany } from './CompanyFields.jsx';
import { isEmail } from '../utils/validation.js';
import { alreadyAddedText, matchOf } from '../utils/jobs.js';

const CHECK_DELAY = 400;

/** Tab A: add one company → POST /jobs/bulk with a single row */
export default function AddCompanyForm({ onAdded }) {
  const toast = useToast();
  const { jobs } = useApp();
  const roleOptions = useMemo(() => roleSuggestions(jobs), [jobs]);
  const companyRef = useRef(null);
  const [form, setForm] = useState(EMPTY_COMPANY);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [existing, setExisting] = useState(null); // preview row with result 'already_added'

  const onChange = (k, v) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => (e[k] ? { ...e, [k]: '' } : e));
  };

  // Warn while typing if this company (or its email domain) is already in the list
  useEffect(() => {
    const company = form.company.trim();
    const email = isEmail(form.email) ? form.email.trim() : '';
    if (!company && !email) {
      setExisting(null);
      return undefined;
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      api
        .previewJobs([{ company, email, role: form.role }], { signal: ctrl.signal })
        .then(({ rows }) => setExisting(rows[0]?.result === 'already_added' ? rows[0] : null))
        .catch(() => {}); // only a hint; the add itself re-checks
    }, CHECK_DELAY);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [form.company, form.email, form.role]);

  const submit = async (e) => {
    e.preventDefault();
    const errs = validateCompany(form);
    setErrors(errs);
    const firstBad = Object.keys(errs)[0];
    if (firstBad) {
      document.getElementById(`add-${firstBad}`)?.focus();
      return;
    }

    setSaving(true);
    try {
      const row = {
        company: form.company.trim(),
        email: form.email.trim(),
        role: form.role.trim(),
        about: form.about.trim(),
      };
      const { created, jobs, skipped } = await api.createJobs([row]);
      if (created) {
        toast.success(`${jobs[0].company} added`);
        setForm((f) => ({ ...EMPTY_COMPANY, role: f.role })); // keep the role for the next one
        setExisting(null);
        companyRef.current?.focus();
        onAdded?.();
        return;
      }
      const s = skipped[0];
      if (s?.result === 'already_added') setExisting(s);
      else setErrors({ [s?.field || 'company']: s?.message || 'Could not add' });
    } catch (err) {
      if (err.status === 400 && Object.keys(err.fieldErrors).length) setErrors(err.fieldErrors);
      else toast.error(err.message || 'Could not add');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form className="add-form" onSubmit={submit} noValidate>
      <CompanyFields
        idPrefix="add"
        className="form-grid form-grid--3"
        form={form}
        errors={errors}
        onChange={onChange}
        companyRef={companyRef}
        roleOptions={roleOptions}
      />

      <div className="add-form__foot">
        {existing && (
          <div className="notice notice--warning" role="status">
            <Icon name="alert" />
            <span>
              <strong>{alreadyAddedText(existing)}</strong>
              {matchOf(existing) && ` · ${matchOf(existing)}`}. Each company gets only one email.
            </span>
          </div>
        )}
        <button type="submit" className="btn btn--primary" disabled={saving}>
          {saving ? <Spinner /> : <Icon name="plus" size={15} />}
          {saving ? 'Adding…' : 'Add'}
        </button>
      </div>
    </form>
  );
}
