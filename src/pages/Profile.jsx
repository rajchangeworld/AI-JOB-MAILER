import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api/index.js';
import { useAuth } from '../auth/useAuth.js';
import { useToast } from '../components/Toast.jsx';
import { Spinner } from '../components/Feedback.jsx';
import GmailConnect from '../components/GmailConnect.jsx';
import {
  AboutFields,
  BasicFields,
  ResumeField,
  SendingFields,
  buildProfileFormData,
  changedKeys,
  toProfileForm,
} from '../components/ProfileFields.jsx';
import { profileErrors, resumeFileError } from '../utils/validation.js';
import { timeAgo } from '../utils/timeAgo.js';
import { connectErrorText, methodLabel } from '../utils/gmail.js';

const pick = (obj, ks) => Object.fromEntries(ks.map((k) => [k, obj[k]]));

export default function Profile() {
  const { user, profile, saveProfile } = useAuth();
  const toast = useToast();
  const senderLocked = Boolean(profile?.gmail?.connected);
  const [params, setParams] = useSearchParams();

  // back from "Connect with Google": ?gmail=connected / ?gmail_error=<code> (the page reloaded, so the profile is fresh)
  useEffect(() => {
    const ok = params.get('gmail') === 'connected';
    const err = params.get('gmail_error');
    if (!ok && !err) return;
    if (ok) toast.success(`Connected with ${methodLabel(profile?.gmail?.method) || 'Google'} ✓ ${profile?.gmail?.email || ''} — emails now go from this Gmail`);
    else toast.error(connectErrorText(err));
    setParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Only the saved profile defines "unchanged" — not `user`, which updates on every token refresh
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const initial = useMemo(() => toProfileForm(profile, user), [profile]);
  const [form, setForm] = useState(initial);
  const [resumeFile, setResumeFile] = useState(null);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [viewing, setViewing] = useState(false);

  // After a save the server copy changes → start from it again
  useEffect(() => {
    setForm(initial);
  }, [initial]);

  const changed = changedKeys(form, initial);
  const dirty = changed.length > 0 || Boolean(resumeFile);

  const set = (key) => (e) => {
    const value = e?.target ? e.target.value : e;
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((er) => ({ ...er, [key]: undefined }));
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

  const viewResume = async () => {
    // open the tab synchronously (inside the click) so popup blockers allow it
    const tab = window.open('', '_blank');
    setViewing(true);
    try {
      const blob = await api.getResume();
      const url = URL.createObjectURL(blob);
      if (tab) tab.location.href = url;
      else window.open(url, '_blank');
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (e) {
      tab?.close();
      toast.error(e.message || 'Could not open the resume');
    } finally {
      setViewing(false);
    }
  };

  const onSubmit = async (e) => {
    e.preventDefault();
    if (!dirty) return;
    const errs = profileErrors(pick(form, changed));
    setErrors(errs);
    if (Object.keys(errs).length) {
      toast.error('Please fix the highlighted fields');
      document.getElementById(`pf-${Object.keys(errs)[0]}`)?.focus();
      return;
    }
    setSaving(true);
    try {
      await saveProfile(buildProfileFormData(form, { only: changed, resumeFile })); // only what changed
      setResumeFile(null);
      toast.success('Profile saved');
    } catch (err) {
      setErrors(err.fieldErrors || {});
      toast.error(err.message || 'Could not save profile');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="stack">
      {/* its own form (Connect / Change password / Disconnect) — not part of "Save changes" */}
      <GmailConnect />
      <form className="stack" onSubmit={onSubmit} noValidate>
        <section className="card">
          <div className="card__head">
            <div>
              <h2 className="card__title">Basic</h2>
              <p className="card__desc">Your name and sender address appear on every email.</p>
            </div>
          </div>
          <BasicFields form={form} set={set} errors={errors} senderLocked={senderLocked} />
        </section>

        <section className="card">
          <div className="card__head">
            <div>
              <h2 className="card__title">About you</h2>
              <p className="card__desc">The more specific you are, the less you'll edit each draft.</p>
            </div>
          </div>
          <AboutFields form={form} set={set} setForm={setForm} errors={errors} />
        </section>

        <section className="card">
          <div className="card__head">
            <div>
              <h2 className="card__title">Resume</h2>
              <p className="card__desc">Attached to every email. PDF only, max 5 MB.</p>
            </div>
          </div>
          <ResumeField
            current={
              profile?.resumeName
                ? { name: profile.resumeName, size: profile.resumeSize, uploadedAt: profile.resumeUploadedAt }
                : null
            }
            file={resumeFile}
            onFile={onPickResume}
            onClearFile={() => setResumeFile(null)}
            onView={viewResume}
            viewing={viewing}
            error={errors.resume}
          />
        </section>

        <section className="card">
          <div className="card__head">
            <div>
              <h2 className="card__title">Sending</h2>
              <p className="card__desc">
                One email at a time, only after you approve it. Changes apply to the queue right away.
              </p>
            </div>
          </div>
          <SendingFields form={form} set={set} errors={errors} />
        </section>

        <div className="save-bar">
          {dirty ? (
            <span className="unsaved">
              <span className="dot" style={{ background: 'var(--warning)' }} />
              {changed.length + (resumeFile ? 1 : 0)} unsaved{' '}
              {changed.length + (resumeFile ? 1 : 0) === 1 ? 'change' : 'changes'}
            </span>
          ) : (
            <span className="muted text-sm">
              All changes saved
              {profile?.resumeUploadedAt ? ` · resume uploaded ${timeAgo(profile.resumeUploadedAt)}` : ''}
            </span>
          )}
          <span className="spacer" />
          {dirty && (
            <button
              type="button"
              className="btn btn--ghost"
              onClick={() => {
                setForm(initial);
                setResumeFile(null);
                setErrors({});
              }}
              disabled={saving}
            >
              Discard
            </button>
          )}
          <button type="submit" className="btn btn--primary" disabled={!dirty || saving}>
            {saving && <Spinner />} {saving ? 'Saving…' : 'Save changes'}
          </button>
        </div>
      </form>
    </div>
  );
}
