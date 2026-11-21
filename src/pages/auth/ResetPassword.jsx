import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../auth/useAuth.js';
import AuthLayout, { AuthField, FormBanner } from '../../components/AuthLayout.jsx';
import PasswordInput from '../../components/PasswordInput.jsx';
import StrengthBar from '../../components/StrengthBar.jsx';
import { Spinner } from '../../components/Feedback.jsx';
import { passwordError } from '../../utils/validation.js';
import { describeAuthError } from './authErrors.js';

export default function ResetPassword() {
  const { resetPassword } = useAuth();
  const [params] = useSearchParams();
  const token = params.get('token') || '';
  const [form, setForm] = useState({ password: '', confirm: '' });
  const [errors, setErrors] = useState({});
  const [banner, setBanner] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  const set = (key) => (e) => {
    setForm((f) => ({ ...f, [key]: e.target.value }));
    setErrors((er) => ({ ...er, [key]: undefined }));
  };

  if (!token) {
    return (
      <AuthLayout title="Link not valid" footer={<Link to="/login">Back to login</Link>}>
        <FormBanner>This reset link is missing its token. Open the link from your email again.</FormBanner>
        <Link to="/forgot-password" className="btn btn--primary btn--block">
          Request a new link
        </Link>
      </AuthLayout>
    );
  }

  const onSubmit = async (e) => {
    e.preventDefault();
    const errs = {};
    const pw = passwordError(form.password);
    if (pw) errs.password = pw;
    if (!form.confirm) errs.confirm = 'Type the password again';
    else if (form.confirm !== form.password) errs.confirm = "Passwords don't match";
    setErrors(errs);
    setBanner(null);
    if (Object.keys(errs).length) return;

    setSubmitting(true);
    try {
      await resetPassword({ token, password: form.password });
      // logged in → PublicRoute redirects to /app or /onboarding
    } catch (err) {
      const { fields, banner: msg } = describeAuthError(err);
      setErrors(fields);
      setBanner(
        msg ? (
          <>
            {msg} <Link to="/forgot-password">Request a new link</Link>
          </>
        ) : null,
      );
      setSubmitting(false);
    }
  };

  return (
    <AuthLayout
      title="Set a new password"
      subtitle="You'll be logged in right after."
      footer={<Link to="/login">Back to login</Link>}
    >
      <form className="auth__form" onSubmit={onSubmit} noValidate>
        <FormBanner>{banner}</FormBanner>
        <AuthField id="rp-password" label="New password" error={errors.password}>
          <PasswordInput
            id="rp-password"
            autoComplete="new-password"
            autoFocus
            value={form.password}
            onChange={set('password')}
            invalid={Boolean(errors.password)}
          />
          <StrengthBar password={form.password} />
        </AuthField>
        <AuthField id="rp-confirm" label="Confirm new password" error={errors.confirm}>
          <PasswordInput
            id="rp-confirm"
            autoComplete="new-password"
            value={form.confirm}
            onChange={set('confirm')}
            invalid={Boolean(errors.confirm)}
          />
        </AuthField>
        <button type="submit" className="btn btn--primary btn--block btn--lg" disabled={submitting}>
          {submitting && <Spinner />} {submitting ? 'Saving…' : 'Save password & log in'}
        </button>
      </form>
    </AuthLayout>
  );
}
