import Icon from './Icon.jsx';

/** Full-screen loader while the session is restored — so the login page never flashes */
export default function Splash({ label = 'Loading your workspace…' }) {
  return (
    <div className="splash" role="status" aria-live="polite">
      <span className="brand-mark brand-mark--lg">
        <Icon name="send" size={24} strokeWidth={2} />
      </span>
      <span className="splash__name">AI Job Mailer</span>
      <span className="spinner spinner--lg splash__spinner" aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </div>
  );
}
