import { useEffect, useId, useState } from 'react';
import { api } from '../api/index.js';
import { useAuth } from '../auth/useAuth.js';
import { useToast } from './Toast.jsx';
import { useConfirm } from './ConfirmDialog.jsx';
import PasswordInput from './PasswordInput.jsx';
import Icon from './Icon.jsx';
import { Spinner } from './Feedback.jsx';
import { GoogleG } from './GoogleButton.jsx';
import {
  APP_PASSWORDS_URL,
  APP_PASSWORD_WARNING,
  GEN_KEY_COMMAND,
  TWO_STEP_URL,
  appPasswordError,
  gmailStatusText,
} from '../utils/gmail.js';
import { formatDateTime } from '../utils/timeAgo.js';

/**
 * "Sending Gmail" — the Gmail this user sends from (and reads replies in). Two ways:
 *   A) Connect with Google (recommended): one click, no password; Gmail API with gmail.send (+ gmail.readonly when
 *      "Show replies in the app" is on). The browser goes to Google and comes back (?gmail=connected).
 *   B) App Password: address + 16-letter App Password, checked (SMTP + IMAP login, nothing sent), stored encrypted.
 * Used on the Profile page and as the first onboarding step (`returnTo="onboarding"`). `onRefresh` is called after a
 * change that `applyProfile` alone can't show (e.g. the queue status).
 */
export default function GmailConnect({ returnTo = 'profile', onChange, headless = false }) {
  const { profile, user, applyProfile } = useAuth();
  const toast = useToast();
  const confirm = useConfirm();
  const ids = useId();
  const g = profile?.gmail || { connected: false, keyReady: false, googleReady: false };
  const failed = g.connected && g.status === 'auth_failed';
  const status = gmailStatusText(g);

  const [choosing, setChoosing] = useState(!g.connected); // the two cards are shown
  const [replies, setReplies] = useState(true);
  const [busy, setBusy] = useState(null); // 'google' | 'connect' | 'disconnect'
  const [error, setError] = useState('');

  useEffect(() => {
    if (!g.connected) setChoosing(true);
  }, [g.connected]);

  const changed = (next) => {
    applyProfile(next);
    onChange?.(next);
  };

  const connectGoogle = async () => {
    setBusy('google');
    setError('');
    try {
      const { url } = await api.googleConnectStart({ replies, returnTo });
      window.location.assign(url); // Google, then back to ?gmail=connected
    } catch (err) {
      setError(err.message || 'Could not open Google');
      setBusy(null);
    }
  };

  const disconnect = async () => {
    const ok = await confirm({
      title: 'Disconnect this Gmail?',
      message:
        g.method === 'google'
          ? "The app's access is removed at Google too. Nothing is sent until you connect a Gmail again."
          : 'The saved App Password is deleted. Nothing is sent until you connect a Gmail again (you can also delete the App Password in your Google Account).',
      confirmLabel: 'Disconnect',
      tone: 'danger',
      icon: 'mail',
    });
    if (!ok) return;
    setBusy('disconnect');
    try {
      const { profile: next } = await api.disconnectGmail();
      changed(next);
      setChoosing(true);
      toast.success('Gmail disconnected');
    } catch (err) {
      toast.error(err.message || 'Could not disconnect');
    } finally {
      setBusy(null);
    }
  };

  const googleNote = !g.googleReady ? (g.keyReady ? 'Google login is not set up yet' : `Run ${GEN_KEY_COMMAND} first`) : '';

  return (
    <section className={headless ? 'sendgmail-card' : 'card sendgmail-card'} aria-labelledby={`${ids}-title`}>
      {!headless && (
        <div className="card__head">
          <div>
            <h2 className="card__title" id={`${ids}-title`}>
              Sending Gmail
            </h2>
            <p className="card__desc">Your applications and replies go out from this Gmail — and its replies show in the app.</p>
          </div>
        </div>
      )}

      {g.connected && (
        <div className={`sendgmail-status ${failed ? 'is-failed' : 'is-ok'}`} role="status">
          {g.method === 'google' ? <GoogleG size={16} /> : <Icon name={failed ? 'alert' : 'check'} size={16} />}
          <div>
            <strong>{status.title}</strong>
            <div className="faint text-sm">
              {failed
                ? status.help
                : g.method === 'google' && !g.repliesEnabled
                  ? 'Replies off for this Gmail — reconnect with "Show replies in the app" on to see them here'
                  : g.connectedAt
                    ? `Connected ${formatDateTime(g.connectedAt)}`
                    : ''}
            </div>
          </div>
          <span className="spacer" />
          {g.method === 'google' && (
            <button type="button" className="btn btn--sm" onClick={connectGoogle} disabled={Boolean(busy) || !g.googleReady}>
              {busy === 'google' ? <Spinner /> : <GoogleG size={14} />} {failed ? 'Connect with Google' : 'Reconnect'}
            </button>
          )}
          {!choosing && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={() => setChoosing(true)} disabled={Boolean(busy)}>
              {g.method === 'google' ? 'Use an App Password' : 'Change'}
            </button>
          )}
          <button type="button" className="btn btn--sm btn--ghost btn--danger" onClick={disconnect} disabled={Boolean(busy)}>
            {busy === 'disconnect' ? <Spinner /> : <Icon name="x" size={13} />} Disconnect
          </button>
        </div>
      )}

      {error && (
        <div className="notice notice--error" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
        </div>
      )}

      {choosing && (
        <div className="sendgmail-choices">
          {/* A) Connect with Google */}
          <div className="sendgmail-option is-recommended">
            <div className="sendgmail-option__head">
              <GoogleG size={20} />
              <h3>Connect with Google</h3>
              <span className="tag tone-success">Recommended</span>
            </div>
            <p className="text-sm muted">
              One click, no password to copy. The app can only <strong>send</strong> email
              {replies ? ' and read your inbox (read-only) to show replies' : ''}. You can remove it any time in your Google
              Account.
            </p>
            <label className="check-row">
              <input type="checkbox" className="checkbox" checked={replies} onChange={(e) => setReplies(e.target.checked)} />
              <span>Show replies in the app (read-only access to your inbox)</span>
            </label>
            <button type="button" className="btn btn--primary btn--google-connect" onClick={connectGoogle} disabled={!g.googleReady || Boolean(busy)}>
              {busy === 'google' ? <Spinner /> : <GoogleG size={16} />} {busy === 'google' ? 'Opening Google…' : 'Connect with Google'}
            </button>
            {googleNote && <span className="faint text-sm">{googleNote}</span>}
          </div>

          {/* B) App Password */}
          <AppPasswordOption
            g={g}
            user={user}
            profile={profile}
            busy={busy}
            setBusy={setBusy}
            onConnected={(next) => {
              changed(next);
              setChoosing(false);
              toast.success(`Connected ✓ ${next.gmail.email} — emails now go from this Gmail`);
            }}
            onCancel={g.connected ? () => setChoosing(false) : null}
          />
        </div>
      )}
    </section>
  );
}

/** B) "Use an App Password": the warning, a 3-step guide, then address + password → Connect & test */
function AppPasswordOption({ g, user, profile, busy, setBusy, onConnected, onCancel }) {
  const ids = useId();
  const changing = g.connected && g.method === 'app_password'; // same address, new password
  const suggested = user?.google
    ? user.email
    : /@(gmail|googlemail)\.com$/i.test(profile?.senderEmail || '')
      ? profile.senderEmail
      : user?.email || '';
  const [email, setEmail] = useState(suggested);
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState({});
  const [error, setError] = useState('');

  const connect = async (e) => {
    e?.preventDefault();
    const errs = {};
    if (!changing && !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email.trim())) errs.email = 'Enter your Gmail address';
    const pe = appPasswordError(password);
    if (pe) errs.appPassword = pe;
    setErrors(errs);
    setError('');
    if (Object.keys(errs).length) return;
    setBusy('connect');
    try {
      const { profile: next } = await api.connectGmail({ email: changing ? undefined : email.trim(), appPassword: password });
      setPassword(''); // gone from the page as soon as the server has it
      onConnected(next);
    } catch (err) {
      setErrors(err.fieldErrors?.email ? { email: err.fieldErrors.email } : {});
      setError(err.message || 'Could not connect');
    } finally {
      setBusy(null);
    }
  };

  return (
    // not a <form>: in onboarding this sits inside the wizard's form. Enter in a box connects (not "Next").
    <div
      className="sendgmail-option sendgmail-form"
      role="group"
      aria-labelledby={`${ids}-ap-title`}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
          e.preventDefault();
          connect();
        }
      }}
    >
      <div className="sendgmail-option__head">
        <Icon name="lock" size={18} />
        <h3 id={`${ids}-ap-title`}>Use an App Password</h3>
        <span className="tag">~5 min</span>
      </div>
      <div className="notice notice--warning" role="note">
        <Icon name="alert" />
        <span>{APP_PASSWORD_WARNING}</span>
      </div>
      <ol className="sendgmail-steps text-sm">
        <li>
          Turn on <strong>2-Step Verification</strong>:{' '}
          <a href={TWO_STEP_URL} target="_blank" rel="noreferrer">
            myaccount.google.com/signinoptions/twosv
          </a>
        </li>
        <li>
          Create an <strong>App password</strong> (any name, e.g. “AI Job Mailer”):{' '}
          <a href={APP_PASSWORDS_URL} target="_blank" rel="noreferrer">
            myaccount.google.com/apppasswords
          </a>
        </li>
        <li>Paste the 16 letters here.</li>
      </ol>
      <p className="faint text-sm">
        Why? Gmail doesn't let apps use your normal password — an App Password is a separate key just for this app.
      </p>

      {!g.keyReady && (
        <div className="notice notice--warning" role="status">
          <Icon name="alert" />
          <span>
            <strong>Connect is off:</strong> the server has no encryption key yet. Run <code className="mono">{GEN_KEY_COMMAND}</code>{' '}
            (the backend restarts on its own), then reload this page.
          </span>
        </div>
      )}

      <div className="form-grid">
        <div className={`field ${errors.email ? 'field--error' : ''}`}>
          <label className="field__label" htmlFor={`${ids}-email`}>
            Gmail address
          </label>
          <input
            id={`${ids}-email`}
            className="input"
            type="email"
            value={changing ? g.email : email}
            onChange={(e) => setEmail(e.target.value)}
            readOnly={changing}
            placeholder="you@gmail.com"
            autoComplete="email"
            disabled={Boolean(busy)}
          />
          {errors.email && <span className="field__error">{errors.email}</span>}
        </div>
        <div className={`field ${errors.appPassword ? 'field--error' : ''}`}>
          <label className="field__label" htmlFor={`${ids}-pass`}>
            Gmail App Password
          </label>
          <PasswordInput
            id={`${ids}-pass`}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="abcd efgh ijkl mnop"
            autoComplete="off"
            maxLength={40}
            invalid={Boolean(errors.appPassword)}
            disabled={Boolean(busy)}
          />
          {errors.appPassword ? (
            <span className="field__error">{errors.appPassword}</span>
          ) : (
            <span className="field__hint">16 letters — spaces are fine.</span>
          )}
        </div>
      </div>

      {error && (
        <div className="notice notice--error" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
        </div>
      )}

      <div className="sendgmail-form__foot">
        <span className="faint text-sm">Checks the login only (SMTP + IMAP) — no email is sent.</span>
        <span className="spacer" />
        {onCancel && (
          <button type="button" className="btn btn--ghost" onClick={onCancel} disabled={Boolean(busy)}>
            Cancel
          </button>
        )}
        <button type="button" className="btn" onClick={connect} disabled={!g.keyReady || Boolean(busy)} title={g.keyReady ? '' : `Run ${GEN_KEY_COMMAND} first`}>
          {busy === 'connect' ? <Spinner /> : <Icon name="mail" size={14} />}
          {busy === 'connect' ? 'Checking Gmail…' : changing ? 'Save & test' : 'Connect & test'}
        </button>
      </div>
    </div>
  );
}
