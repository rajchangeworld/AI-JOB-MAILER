import { useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../../auth/useAuth.js';
import AuthLayout, { AuthField, FormBanner } from '../../components/AuthLayout.jsx';
import GoogleButton from '../../components/GoogleButton.jsx';
import PasswordInput from '../../components/PasswordInput.jsx';
import StrengthBar from '../../components/StrengthBar.jsx';
import { Spinner } from '../../components/Feedback.jsx';
import { isEmail, passwordError } from '../../utils/validation.js';
import { describeAuthError } from './authErrors.js';

export default function Signup() {
  const { signup } = useAuth();
  const { search } = useLocation();
  const [form, setForm] = useState({ name: '', email: '', password: '', confirm: '', agree: false });
  const [errors, setErrors] = useState({});
  const [banner, setBanner] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  const set = (key) => (e) => {
    const value = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((er) => ({ ...er, [key]: undefined }));
  };

  const onSubmit = async (e) => {
    e.preventDefault();
    const errs = {};
    if (form.name.trim().length < 2) errs.name = 'Enter your full name';
    if (!isEmail(form.email)) errs.email = 'Enter a valid email address';
    const pw = passwordError(form.password);
    if (pw) errs.password = pw;
    if (!form.confirm) errs.confirm = 'Type the password again';
    else if (form.confirm !== form.password) errs.confirm = "Passwords don't match";
    if (!form.agree) errs.agree = 'Please confirm to continue';
    setErrors(errs);
    setBanner(null);
    if (Object.keys(errs).length) return;

    setSubmitting(true);
    try {
      await signup({ name: form.name.trim(), email: form.email.trim(), password: form.password });
      // PublicRoute sends new accounts to /onboarding
    } catch (err) {
      if (err.status === 409) {
        setErrors({ email: err.message || 'This email is already registered' });
        setBanner(
          <>
            An account with this email already exists.{' '}
            <Link to={`/login?email=${encodeURIComponent(form.email.trim())}`}>Log in instead</Link>
          </>,
        );
      } else {
        const { fields, banner: msg } = describeAuthError(err);
        setErrors(fields);
        setBanner(msg || null);
      }
      setSubmitting(false);
    }
  };

  return (
    <AuthLayout
      title="Create your account"
      subtitle="One-time setup. Then paste companies and let AI do the rest."
      footer={
        <>
          Already have an account? <Link to={`/login${search}`}>Log in</Link>
        </>
      }
    >
      <form className="auth__form" onSubmit={onSubmit} noValidate>
        <FormBanner>{banner}</FormBanner>
        <GoogleButton label="Sign up with Google" />
        <AuthField id="su-name" label="Full name" error={errors.name}>
          <input
            id="su-name"
            className="input"
            autoComplete="name"
            autoFocus
            value={form.name}
            onChange={set('name')}
            aria-invalid={Boolean(errors.name) || undefined}
          />
        </AuthField>
        <AuthField id="su-email" label="Email" error={errors.email}>
          <input
            id="su-email"
            className="input"
            type="email"
            autoComplete="email"
            value={form.email}
            onChange={set('email')}
            aria-invalid={Boolean(errors.email) || undefined}
          />
        </AuthField>
        <AuthField id="su-password" label="Password" error={errors.password}>
          <PasswordInput
            id="su-password"
            autoComplete="new-password"
            value={form.password}
            onChange={set('password')}
            invalid={Boolean(errors.password)}
          />
          <StrengthBar password={form.password} />
        </AuthField>
        <AuthField id="su-confirm" label="Confirm password" error={errors.confirm}>
          <PasswordInput
            id="su-confirm"
            autoComplete="new-password"
            value={form.confirm}
            onChange={set('confirm')}
            invalid={Boolean(errors.confirm)}
          />
        </AuthField>
        <div className={`field ${errors.agree ? 'field--error' : ''}`}>
          <label className="check-row">
            <input type="checkbox" className="checkbox" checked={form.agree} onChange={set('agree')} />
            <span>I agree to send emails responsibly</span>
          </label>
          {errors.agree && <span className="field__error">{errors.agree}</span>}
        </div>
        <button type="submit" className="btn btn--primary btn--block btn--lg" disabled={submitting}>
          {submitting && <Spinner />} {submitting ? 'Creating account…' : 'Create account'}
        </button>
      </form>
    </AuthLayout>
  );
}
