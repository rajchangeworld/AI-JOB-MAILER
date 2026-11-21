import { MOCK_AUTH } from '../api/index.js';
import Icon from './Icon.jsx';

export default function Topbar({ title, subtitle, onMenu }) {
  return (
    <header className="topbar">
      <button className="btn btn--ghost btn--icon topbar__menu" onClick={onMenu} aria-label="Open menu">
        <Icon name="menu" size={20} />
      </button>
      <div className="topbar__titles">
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {MOCK_AUTH && (
        <span
          className="badge-mock"
          data-tip="Fake login and profile (VITE_MOCK_AUTH=true in .env)"
          data-tip-pos="bottom-end"
          tabIndex={0}
        >
          <span className="dot" style={{ background: 'var(--warning)' }} />
          Mock mode
        </span>
      )}
    </header>
  );
}
