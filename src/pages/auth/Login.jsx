import { useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../auth/useAuth.js';
import AuthLayout, { AuthField, FormBanner } from '../../components/AuthLayout.jsx';
import PasswordInput from '../../components/PasswordInput.jsx';
import { Spinner } from '../../components/Feedback.jsx';
import { isEmail } from '../../utils/validation.js';
import { describeAuthError } from './authErrors.js';
import GoogleButton from '../../components/GoogleButton.jsx';
import { loginErrorText } from '../../utils/gmail.js';

export default function Login() {
  const { login, bootError } = useAuth();
  const [params] = useSearchParams();
  const { search } = useLocation();
  const [form, setForm] = useState({ email: params.get('email') || '', password: '' });
  const [errors, setErrors] = useState({});
  const [banner, setBanner] = useState(bootError || loginErrorText(params.get('error')));
  const [submitting, setSubmitting] = useState(false);

  const set = (key) => (e) => {
    setForm((f) => ({ ...f, [key]: e.target.value }));
    setErrors((er) => ({ ...er, [key]: undefined }));
  };

  const onSubmit = async (e) => {
    e.preventDefault();
    const errs = {};
    if (!isEmail(form.email)) errs.email = 'Enter a valid email address';
    if (!form.password) errs.password = 'Enter your password';
    setErrors(errs);
    setBanner('');
    if (Object.keys(errs).length) return;

    setSubmitting(true);
    try {
      await login({ email: form.email.trim(), password: form.password });
      // PublicRoute redirects to ?next / last page / onboarding
    } catch (err) {
      const { fields, banner: msg } = describeAuthError(err);
      setErrors(fields);
      setBanner(msg);
      setSubmitting(false);
    }
  };

  return (
    <AuthLayout
      title="Welcome back"
      subtitle="Log in to keep your applications going."
      footer={
        <>
          New here? <Link to={`/signup${search}`}>Create account</Link>
        </>
      }
    >
      <form className="auth__form" onSubmit={onSubmit} noValidate>
        <FormBanner>{banner}</FormBanner>
        <GoogleButton />
        <AuthField id="login-email" label="Email" error={errors.email}>
          <input
            id="login-email"
            className="input"
            type="email"
            autoComplete="email"
            autoFocus
            value={form.email}
            onChange={set('email')}
            aria-invalid={Boolean(errors.email) || undefined}
            aria-describedby={errors.email ? 'login-email-error' : undefined}
          />
        </AuthField>
        <AuthField
          id="login-password"
          label="Password"
          error={errors.password}
          aside={
            <Link className="field__aside-link" to="/forgot-password">
              Forgot password?
            </Link>
          }
        >
          <PasswordInput
            id="login-password"
            autoComplete="current-password"
            value={form.password}
            onChange={set('password')}
            invalid={Boolean(errors.password)}
            aria-describedby={errors.password ? 'login-password-error' : undefined}
          />
        </AuthField>
        <button type="submit" className="btn btn--primary btn--block btn--lg" disabled={submitting}>
          {submitting && <Spinner />} {submitting ? 'Logging in…' : 'Log in'}
        </button>
        <p className="auth__note">
          <span aria-hidden="true">🔒</span> You stay logged in for 30 days
        </p>
      </form>
    </AuthLayout>
  );
}
