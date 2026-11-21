import { useEffect, useRef, useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { useApp } from '../context/AppContext.jsx';
import { useAuth } from '../auth/useAuth.js';
import Countdown from './Countdown.jsx';
import Icon from './Icon.jsx';
import { offText, pausedText, queueState } from '../utils/sendQueue.js';

const NAV = [
  { to: '/app/companies', label: 'Companies', icon: 'building' },
  { to: '/app/replies', label: 'Replies', icon: 'inbox', badge: 'unread' },
  { to: '/app/profile', label: 'Profile', icon: 'user' },
  { to: '/app/settings', label: 'Settings', icon: 'sliders' },
];

export const initials = (name = '') =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() || '')
    .join('') || '?';

export default function Sidebar({ open, onClose }) {
  const { unread, queue } = useApp();
  const limit = queue?.dailyLimit || 400;
  const sent = queue?.sentLast24h || 0;
  const pct = Math.min(100, Math.round((sent / limit) * 100));
  const queued = queue?.queued || 0;
  const state = queueState(queue);

  let detail;
  if (!queue) detail = '';
  else if (!queue.sendingEnabled) detail = offText(queue).split(' — ')[0];
  else if (queue.paused) detail = pausedText(queue).title;
  else if (queue.sending) detail = 'Bhej raha hai…';
  else if (queued && queue.nextSendAt) {
    detail = (
      <>
        Agla email <Countdown target={queue.nextSendAt} doneText="abhi" /> me · {queued} queue me
      </>
    );
  } else detail = 'Queue khaali — Companies page par "Send" dabao';

  return (
    <aside className={`sidebar ${open ? 'is-open' : ''}`} aria-label="Main navigation">
      <div className="sidebar__brand">
        <span className="brand-mark">
          <Icon name="send" size={17} strokeWidth={2} />
        </span>
        <span className="brand-name">AI Job Mailer</span>
        <button className="btn btn--ghost btn--icon btn--sm sidebar__close" onClick={onClose} aria-label="Close menu">
          <Icon name="x" />
        </button>
      </div>

      <nav className="nav">
        {NAV.map((item) => {
          const badge = item.badge === 'unread' && unread > 0 ? unread : null;
          return (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) => `nav__item ${isActive ? 'is-active' : ''}`}
            >
              <Icon name={item.icon} size={17} className="nav__icon" />
              <span className="nav__text">{item.label}</span>
              {badge && (
                <span className="nav__badge" aria-label={`${badge} unread`}>
                  {badge > 99 ? '99+' : badge}
                </span>
              )}
            </NavLink>
          );
        })}
      </nav>

      <div className="sidebar__footer">
        <div>
          <div className="usage__row">
            <span>
              {queue?.mode === 'test' ? 'Today (test)' : 'Today'}: <strong>{sent}</strong> / {limit} sent
            </span>
            <span>{pct}%</span>
          </div>
          <div
            className="progress"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={limit}
            aria-valuenow={sent}
            aria-label="Emails sent today"
          >
            <div
              className={`progress__bar ${pct >= 100 ? 'is-full' : pct >= 85 ? 'is-warn' : ''}`}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
        <div className="queue-status">
          <span className={`dot dot--${state.key}`} />
          <div className="queue-status__text">
            <div>
              Queue: <strong className={`queue-status__label is-${state.key}`}>{state.label}</strong>
            </div>
            <div className="queue-status__detail">{detail}</div>
            {queue?.mode === 'test' && <div className="queue-status__mock">TEST mode → {queue.testTo}</div>}
          </div>
        </div>
        <UserMenu />
      </div>
    </aside>
  );
}

function UserMenu() {
  const { user, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => !ref.current?.contains(e.target) && setOpen(false);
    const onKey = (e) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="user-menu" ref={ref}>
      {open && (
        <div className="user-menu__pop" role="menu">
          <Link role="menuitem" to="/app/profile" className="user-menu__item" onClick={() => setOpen(false)}>
            <Icon name="user" size={15} /> Profile
          </Link>
          <Link role="menuitem" to="/app/settings" className="user-menu__item" onClick={() => setOpen(false)}>
            <Icon name="sliders" size={15} /> Settings
          </Link>
          <div className="user-menu__sep" />
          <button
            role="menuitem"
            type="button"
            className="user-menu__item is-danger"
            onClick={() => {
              setOpen(false);
              logout();
            }}
          >
            <Icon name="logOut" size={15} /> Log out
          </button>
        </div>
      )}
      <button
        type="button"
        className={`user-menu__trigger ${open ? 'is-open' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span className="avatar avatar--me">{initials(user?.name)}</span>
        <span className="user-menu__who">
          <span className="user-menu__name">{user?.name}</span>
          <span className="user-menu__email">{user?.email}</span>
        </span>
        <Icon name={open ? 'chevronDown' : 'chevronUp'} size={15} className="faint" />
      </button>
    </div>
  );
}
