import { useEffect } from 'react';
import { MOCK_AUTH } from '../api/index.js';
import Icon from './Icon.jsx';

const FEATURES = [
  { icon: '🔍', title: 'Finds HR emails', text: 'Paste company names — AI looks up the careers email for you.' },
  {
    icon: '✍️',
    title: 'Role-wise drafts',
    text: 'Frontend, backend, MERN or React Native — each draft fits the role.',
  },
  { icon: '⏱', title: '1 email / 3 min, 400/day', text: 'Gmail-safe pace, one email per company, with your resume.' },
];

/** Split screen: product story on the left (hidden on mobile), form card on the right */
export default function AuthLayout({ title, subtitle, children, footer }) {
  useEffect(() => {
    document.title = `${title} · AI Job Mailer`;
  }, [title]);

  return (
    <div className="auth">
      <aside className="auth__story">
        <div className="auth__brand">
          <span className="brand-mark">
            <Icon name="send" size={17} strokeWidth={2} />
          </span>
          <span className="brand-name">AI Job Mailer</span>
        </div>
        <div className="auth__pitch">
          <h2>Add a company. AI finds the email, writes the draft and sends it with your resume.</h2>
          <ul className="auth__features">
            {FEATURES.map((f) => (
              <li key={f.title}>
                <span className="auth__feature-icon" aria-hidden="true">
                  {f.icon}
                </span>
                <span>
                  <strong>{f.title}</strong>
                  <span>{f.text}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
        <p className="auth__fineprint">Nothing is sent until you approve it.</p>
      </aside>

      <main className="auth__main">
        <div className="auth__mobile-brand">
          <span className="brand-mark">
            <Icon name="send" size={17} strokeWidth={2} />
          </span>
          <span className="brand-name">AI Job Mailer</span>
        </div>
        <div className="auth__card">
          <h1 className="auth__title">{title}</h1>
          {subtitle && <p className="auth__subtitle">{subtitle}</p>}
          {children}
        </div>
        {footer && <div className="auth__footer">{footer}</div>}
        {MOCK_AUTH && (
          <span className="badge-mock auth__mock" title="Auth runs in the browser (VITE_MOCK_AUTH=true)">
            <span className="dot" style={{ background: 'var(--warning)' }} /> Mock auth
          </span>
        )}
      </main>
    </div>
  );
}

/** Red error banner for the top of a form */
export function FormBanner({ children, tone = 'error' }) {
  if (!children) return null;
  return (
    <div className={`form-banner form-banner--${tone}`} role="alert">
      <Icon name={tone === 'success' ? 'check' : 'alert'} size={16} />
      <div>{children}</div>
    </div>
  );
}

/** Label + input + inline error */
export function AuthField({ id, label, error, hint, aside, children }) {
  return (
    <div className={`field ${error ? 'field--error' : ''}`}>
      <div className="field__label-row">
        <label className="field__label" htmlFor={id}>
          {label}
        </label>
        {aside}
      </div>
      {children}
      {error ? (
        <span className="field__error" id={`${id}-error`}>
          {error}
        </span>
      ) : hint ? (
        <span className="field__hint">{hint}</span>
      ) : null}
    </div>
  );
}
