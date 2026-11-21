import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth/useAuth.js';
import { useToast } from '../components/Toast.jsx';
import Icon from '../components/Icon.jsx';
import { Spinner } from '../components/Feedback.jsx';
import GmailConnect from '../components/GmailConnect.jsx';
import {
  AboutFields,
  BasicFields,
  ResumeField,
  SendingFields,
  STEP_FIELDS,
  buildProfileFormData,
  toProfileForm,
} from '../components/ProfileFields.jsx';
import { keys, readLocal, writeLocal } from '../utils/storage.js';
import { profileErrors, resumeFileError } from '../utils/validation.js';
import { ONBOARDING_STEPS as STEPS, stepAfterGoogle } from '../utils/onboarding.js';
import { connectErrorText, methodLabel } from '../utils/gmail.js';

const pick = (obj, ks) => Object.fromEntries(ks.filter((k) => k in obj).map((k) => [k, obj[k]]));

export default function Onboarding() {
  const { user, profile, saveProfile, logout } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const storageKey = keys.onboarding(user.id);
  const [params, setParams] = useSearchParams();
  const gmailConnected = Boolean(profile?.gmail?.connected);

  // Restore an unfinished wizard (per user). The resume file itself can't be stored.
  const [saved] = useState(() => readLocal(storageKey));
  const [form, setForm] = useState(() => ({ ...toProfileForm(profile, user), ...(saved?.form || {}) }));
  const [step, setStep] = useState(() => stepAfterGoogle(params) ?? Math.min(saved?.step ?? 0, STEPS.length - 1));
  const [resumeFile, setResumeFile] = useState(null);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    writeLocal(storageKey, { form, step });
  }, [storageKey, form, step]);

  useEffect(() => {
    document.title = 'Set up your profile · AI Job Mailer';
  }, []);

  // back from "Connect with Google" (?gmail=connected / ?gmail_error=<code>) — the page reloaded, the profile is fresh
  useEffect(() => {
    const ok = params.get('gmail') === 'connected';
    const err = params.get('gmail_error');
    if (!ok && !err) return;
    if (ok) toast.success(`Connected with ${methodLabel(profile?.gmail?.method) || 'Google'} ✓ ${profile?.gmail?.email || ''}`);
    else toast.error(connectErrorText(err));
    setParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // a connected Gmail IS the sender address (the server keeps it so) → show it in "Basic"
  useEffect(() => {
    if (gmailConnected && profile?.senderEmail) setForm((f) => ({ ...f, senderEmail: profile.senderEmail }));
  }, [gmailConnected, profile?.senderEmail]);

  const set = (key) => (e) => {
    const value = e?.target ? e.target.value : e;
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((er) => ({ ...er, [key]: undefined }));
  };

  const hasResume = Boolean(resumeFile || profile?.resumeName);
  const stepErrors = (i) => {
    const fields = STEP_FIELDS[STEPS[i].key] || []; // the Gmail step has no form fields (it can be skipped)
    return profileErrors(pick(form, fields), { requireResume: fields.includes('resume'), hasResume });
  };

  const focusFirstError = (errs) => {
    requestAnimationFrame(() => {
      const el = document.getElementById(`ob-${Object.keys(errs)[0]}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el?.focus?.({ preventScroll: true });
    });
  };

  const goNext = () => {
    const errs = stepErrors(step);
    setErrors(errs);
    if (Object.keys(errs).length) return focusFirstError(errs);
    setStep((s) => s + 1);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const goBack = () => {
    setErrors({});
    setStep((s) => Math.max(0, s - 1));
  };

  const onPickResume = (file) => {
    const err = resumeFileError(file);
    if (err) {
      setErrors((er) => ({ ...er, resume: err }));
      return;
    }
    setErrors((er) => ({ ...er, resume: undefined }));
    setResumeFile(file);
  };

  const finish = async () => {
    // validate everything, jump to the first step with a problem
    for (let i = 0; i < STEPS.length; i++) {
      const errs = stepErrors(i);
      if (Object.keys(errs).length) {
        setStep(i);
        setErrors(errs);
        return focusFirstError(errs);
      }
    }
    setSaving(true);
    try {
      await saveProfile(buildProfileFormData(form, { resumeFile }));
      writeLocal(storageKey, null);
      toast.success('Setup complete 🎉');
      navigate('/app/companies', { replace: true });
    } catch (err) {
      const fields = err.fieldErrors || {};
      if (Object.keys(fields).length) {
        const first = Object.keys(fields)[0];
        const i = STEPS.findIndex((s) => STEP_FIELDS[s.key].includes(first));
        if (i >= 0) setStep(i);
        setErrors(fields);
        focusFirstError(fields);
      }
      toast.error(err.message || 'Could not save your profile');
      setSaving(false);
    }
  };

  const onSubmit = (e) => {
    e.preventDefault();
    if (step < STEPS.length - 1) goNext();
    else finish();
  };

  const current = STEPS[step];
  const last = step === STEPS.length - 1;
  const skipping = current.key === 'gmail' && !gmailConnected;

  return (
    <div className="onboarding">
      <header className="onboarding__top">
        <div className="auth__brand">
          <span className="brand-mark">
            <Icon name="send" size={17} strokeWidth={2} />
          </span>
          <span className="brand-name">AI Job Mailer</span>
        </div>
        <span className="spacer" />
        <span className="muted text-sm onboarding__email">{user.email}</span>
        <button type="button" className="btn btn--ghost btn--sm" onClick={logout}>
          <Icon name="logOut" size={14} /> Log out
        </button>
      </header>

      <main className="onboarding__main">
        <div className="onboarding__intro">
          <h1>Hi {user.name.split(' ')[0]}, let's set you up</h1>
          <p className="muted">{STEPS.length} quick steps — you only do this once.</p>
        </div>

        <ol className="wizard-steps" aria-label="Setup steps">
          {STEPS.map((s, i) => (
            <li
              key={s.key}
              className={`wizard-step ${i === step ? 'is-active' : ''} ${i < step ? 'is-done' : ''}`}
              aria-current={i === step ? 'step' : undefined}
            >
              <span className="wizard-step__num">
                {i < step ? <Icon name="check" size={13} strokeWidth={2.6} /> : i + 1}
              </span>
              <span className="wizard-step__title">{s.title}</span>
            </li>
          ))}
        </ol>
        <div
          className="progress wizard-progress"
          role="progressbar"
          aria-valuemin={1}
          aria-valuemax={STEPS.length}
          aria-valuenow={step + 1}
          aria-label={`Step ${step + 1} of ${STEPS.length}`}
        >
          <div className="progress__bar" style={{ width: `${((step + 1) / STEPS.length) * 100}%` }} />
        </div>

        <form className="card wizard-card" onSubmit={onSubmit} noValidate>
          <div className="card__head">
            <div>
              <p className="wizard-card__eyebrow">
                Step {step + 1} of {STEPS.length}
              </p>
              <h2 className="card__title">{current.title}</h2>
              <p className="card__desc">{current.desc}</p>
            </div>
          </div>

          {current.key === 'gmail' && <GmailConnect returnTo="onboarding" headless />}
          {current.key === 'basic' && <BasicFields form={form} set={set} errors={errors} idPrefix="ob" senderLocked={gmailConnected} />}
          {current.key === 'about' && (
            <AboutFields form={form} set={set} setForm={setForm} errors={errors} idPrefix="ob" />
          )}
          {current.key === 'sending' && (
            <div className="stack">
              <div className="field">
                <span className="field__label">
                  Resume PDF<span className="req">*</span>
                </span>
                <ResumeField
                  idPrefix="ob"
                  current={
                    profile?.resumeName
                      ? { name: profile.resumeName, size: profile.resumeSize, uploadedAt: profile.resumeUploadedAt }
                      : null
                  }
                  file={resumeFile}
                  onFile={onPickResume}
                  onClearFile={() => setResumeFile(null)}
                  error={errors.resume}
                />
                {!resumeFile && saved?.form && !profile?.resumeName && (
                  <span className="field__hint">
                    Your answers were restored. Pick the resume file again — files can't be saved in the browser.
                  </span>
                )}
              </div>
              <SendingFields form={form} set={set} errors={errors} idPrefix="ob" />
            </div>
          )}

          <div className="wizard-foot">
            {step > 0 ? (
              <button type="button" className="btn" onClick={goBack} disabled={saving}>
                <Icon name="chevronLeft" size={15} /> Back
              </button>
            ) : (
              <span />
            )}
            <span className="spacer" />
            <span className="faint text-sm wizard-foot__saved">Progress is saved on this device</span>
            <button type="submit" className={`btn ${skipping ? '' : 'btn--primary'}`} disabled={saving}>
              {saving && <Spinner />}
              {last ? (saving ? 'Saving…' : 'Finish setup') : skipping ? 'Skip for now' : 'Next'}
              {!last && <Icon name="chevronRight" size={15} />}
            </button>
          </div>
        </form>
      </main>
    </div>
  );
}
