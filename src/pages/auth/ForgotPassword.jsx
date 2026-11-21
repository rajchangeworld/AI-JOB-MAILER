import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/index.js';
import AuthLayout, { AuthField, FormBanner } from '../../components/AuthLayout.jsx';
import Icon from '../../components/Icon.jsx';
import { Spinner } from '../../components/Feedback.jsx';
import { isEmail } from '../../utils/validation.js';
import { describeAuthError } from './authErrors.js';

export default function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [error, setError] = useState('');
  const [banner, setBanner] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(null); // { devResetUrl? }

  const onSubmit = async (e) => {
    e.preventDefault();
    if (!isEmail(email)) {
      setError('Enter a valid email address');
      return;
    }
    setBanner('');
    setSubmitting(true);
    try {
      const res = await api.forgotPassword(email.trim());
      setSent({ devResetUrl: res.devResetUrl }); // same success screen whether or not the account exists
    } catch (err) {
      const { fields, banner: msg } = describeAuthError(err);
      setError(fields.email || '');
      setBanner(msg);
    } finally {
      setSubmitting(false);
    }
  };

  if (sent) {
    return (
      <AuthLayout title="Check your email" footer={<Link to="/login">Back to login</Link>}>
        <div className="auth__success">
          <span className="auth__success-icon">
            <Icon name="mail" size={22} />
          </span>
          <p>
            If an account exists for <strong>{email.trim()}</strong>, we've sent a reset link. The link is valid for
            30 minutes.
          </p>
          <p className="muted text-sm">Didn't get it? Check spam, or try again in a minute.</p>
          {sent.devResetUrl && (
            <div className="notice notice--warning text-sm">
              <Icon name="info" />
              <div>
                <strong>Mock auth:</strong> no real email is sent. <a href={sent.devResetUrl}>Open the reset link</a>
              </div>
            </div>
          )}
          <Link to="/login" className="btn btn--block">
            Back to login
          </Link>
        </div>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout
      title="Forgot password?"
      subtitle="Enter your account email and we'll send you a link to set a new password."
      footer={
        <>
          Remembered it? <Link to="/login">Back to login</Link>
        </>
      }
    >
      <form className="auth__form" onSubmit={onSubmit} noValidate>
        <FormBanner>{banner}</FormBanner>
        <AuthField id="fp-email" label="Email" error={error}>
          <input
            id="fp-email"
            className="input"
            type="email"
            autoComplete="email"
            autoFocus
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setError('');
            }}
            aria-invalid={Boolean(error) || undefined}
          />
        </AuthField>
        <button type="submit" className="btn btn--primary btn--block btn--lg" disabled={submitting}>
          {submitting && <Spinner />} {submitting ? 'Sending…' : 'Send reset link'}
        </button>
      </form>
    </AuthLayout>
  );
}
