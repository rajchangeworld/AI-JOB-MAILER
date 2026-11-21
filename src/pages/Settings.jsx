import { useState } from 'react';
import { useAuth } from '../auth/useAuth.js';
import { useToast } from '../components/Toast.jsx';
import { useConfirm } from '../components/ConfirmDialog.jsx';
import PasswordInput from '../components/PasswordInput.jsx';
import StrengthBar from '../components/StrengthBar.jsx';
import { Spinner } from '../components/Feedback.jsx';
import Icon from '../components/Icon.jsx';
import { Field } from '../components/ProfileFields.jsx';
import { passwordError } from '../utils/validation.js';

const EMPTY = { currentPassword: '', newPassword: '', confirm: '' };

export default function Settings() {
  const { user, changePassword, logoutAll } = useAuth();
  const toast = useToast();
  const confirm = useConfirm();

  const [form, setForm] = useState(EMPTY);
  const [errors, setErrors] = useState({});
  const [saving, setSaving] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  // An account made with "Continue with Google" has no password yet → "Set a password" (no current one asked)
  const settingFirst = user.hasPassword === false;

  const set = (key) => (e) => {
    setForm((f) => ({ ...f, [key]: e.target.value }));
    setErrors((er) => ({ ...er, [key]: undefined }));
  };

  const onChangePassword = async (e) => {
    e.preventDefault();
    const errs = {};
    if (!settingFirst && !form.currentPassword) errs.currentPassword = 'Enter your current password';
    const pw = passwordError(form.newPassword);
    if (pw) errs.newPassword = pw;
    else if (!settingFirst && form.newPassword === form.currentPassword)
      errs.newPassword = 'Use a different password from the current one';
    if (form.confirm !== form.newPassword) errs.confirm = "Passwords don't match";
    setErrors(errs);
    if (Object.keys(errs).length) return;

    setSaving(true);
    try {
      await changePassword(settingFirst ? { newPassword: form.newPassword } : { currentPassword: form.currentPassword, newPassword: form.newPassword });
      setForm(EMPTY);
      toast.success(settingFirst ? 'Password set — you can now also log in with email + password' : 'Password changed');
    } catch (err) {
      const fields = err.fieldErrors || {};
      setErrors(fields);
      if (!Object.keys(fields).length) toast.error(err.message);
    } finally {
      setSaving(false);
    }
  };

  const onLogoutAll = async () => {
    const ok = await confirm({
      title: 'Log out from all devices?',
      message: 'You will be logged out everywhere, including this browser. You can log back in any time.',
      confirmLabel: 'Log out everywhere',
      tone: 'danger',
      icon: 'logOut',
    });
    if (!ok) return;
    setLoggingOut(true);
    try {
      await logoutAll();
      toast.success('Logged out from all devices');
    } catch (err) {
      toast.error(err.message);
      setLoggingOut(false);
    }
  };

  const memberSince = user.createdAt
    ? new Date(user.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
    : '—';

  return (
    <div className="stack settings">
      <section className="card">
        <div className="card__head">
          <div>
            <h2 className="card__title">Account</h2>
            <p className="card__desc">
              The account you log in with. Emails go out from the Gmail connected in Profile → Sending Gmail.
            </p>
          </div>
        </div>
        <dl className="kv">
          <dt>Name</dt>
          <dd>{user.name}</dd>
          <dt>Email</dt>
          <dd>{user.email}</dd>
          <dt>Sign-in</dt>
          <dd>{[user.google && 'Google', user.hasPassword !== false && 'Password'].filter(Boolean).join(' + ') || 'Password'}</dd>
          <dt>Member since</dt>
          <dd>{memberSince}</dd>
        </dl>
      </section>

      <section className="card">
        <div className="card__head">
          <div>
            <h2 className="card__title">{settingFirst ? 'Set a password' : 'Change password'}</h2>
            <p className="card__desc">
              {settingFirst
                ? 'You signed up with Google. Add a password to also log in with your email — Google keeps working.'
                : 'Other devices are logged out when your password changes.'}
            </p>
          </div>
        </div>
        <form className="stack settings__form" onSubmit={onChangePassword} noValidate>
          {/* lets password managers know which account this is */}
          <input type="email" name="username" autoComplete="username" value={user.email} readOnly hidden />
          {!settingFirst && (
            <Field id="cp-current" label="Current password" error={errors.currentPassword}>
              <PasswordInput
                id="cp-current"
                autoComplete="current-password"
                value={form.currentPassword}
                onChange={set('currentPassword')}
                invalid={Boolean(errors.currentPassword)}
              />
            </Field>
          )}
          <Field id="cp-new" label="New password" error={errors.newPassword}>
            <PasswordInput
              id="cp-new"
              autoComplete="new-password"
              value={form.newPassword}
              onChange={set('newPassword')}
              invalid={Boolean(errors.newPassword)}
            />
            <StrengthBar password={form.newPassword} />
          </Field>
          <Field id="cp-confirm" label="Confirm new password" error={errors.confirm}>
            <PasswordInput
              id="cp-confirm"
              autoComplete="new-password"
              value={form.confirm}
              onChange={set('confirm')}
              invalid={Boolean(errors.confirm)}
            />
          </Field>
          <div>
            <button type="submit" className="btn btn--primary" disabled={saving}>
              {saving ? <Spinner /> : <Icon name="lock" size={15} />}{' '}
              {saving ? 'Saving…' : settingFirst ? 'Set password' : 'Change password'}
            </button>
          </div>
        </form>
      </section>

      <section className="card card--danger">
        <div className="card__head">
          <div>
            <h2 className="card__title">Sessions</h2>
            <p className="card__desc">
              You stay logged in for 30 days on each device. Lost a laptop or used a shared computer? Log out
              everywhere.
            </p>
          </div>
        </div>
        <button type="button" className="btn btn--danger-outline" onClick={onLogoutAll} disabled={loggingOut}>
          {loggingOut ? <Spinner /> : <Icon name="logOut" size={15} />} Log out from all devices
        </button>
      </section>
    </div>
  );
}
