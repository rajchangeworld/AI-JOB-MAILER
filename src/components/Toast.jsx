import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import Icon from './Icon.jsx';

const ToastContext = createContext(null);

const ICONS = { success: 'check', error: 'alert', warning: 'alert', info: 'info' };

/**
 * const toast = useToast();
 * toast.success('Saved');
 * toast.info('Archived', { action: { label: 'Undo', onClick: () => ... } });
 */
export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const timers = useRef(new Map());
  const nextId = useRef(0);

  const dismiss = useCallback((id) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setToasts((ts) => ts.map((t) => (t.id === id ? { ...t, leaving: true } : t)));
    setTimeout(() => setToasts((ts) => ts.filter((t) => t.id !== id)), 200);
  }, []);

  const visible = useRef(new Map()); // "type|message" → id, to drop duplicates already on screen

  const show = useCallback(
    (type, message, opts = {}) => {
      const key = typeof message === 'string' ? `${type}|${message}` : null;
      if (key && visible.current.has(key)) return visible.current.get(key);
      const id = ++nextId.current;
      if (key) {
        visible.current.set(key, id);
        setTimeout(() => visible.current.get(key) === id && visible.current.delete(key), 3000);
      }
      setToasts((ts) => [...ts.slice(-3), { id, type, message, action: opts.action }]);
      const duration = opts.duration ?? (type === 'error' || opts.action ? 6000 : 3500);
      timers.current.set(
        id,
        setTimeout(() => dismiss(id), duration),
      );
      return id;
    },
    [dismiss],
  );

  const api = useMemo(
    () => ({
      success: (m, o) => show('success', m, o),
      error: (m, o) => show('error', m, o),
      warning: (m, o) => show('warning', m, o),
      info: (m, o) => show('info', m, o),
      dismiss,
    }),
    [show, dismiss],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toast-stack" role="region" aria-label="Notifications" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast--${t.type} ${t.leaving ? 'is-leaving' : ''}`} role="status">
            <span className="toast__icon">
              <Icon name={ICONS[t.type]} size={13} strokeWidth={2.4} />
            </span>
            <div className="toast__msg">{t.message}</div>
            {t.action && (
              <button
                className="toast__action"
                onClick={() => {
                  t.action.onClick();
                  dismiss(t.id);
                }}
              >
                {t.action.label}
              </button>
            )}
            <button className="toast__close" onClick={() => dismiss(t.id)} aria-label="Dismiss">
              <Icon name="x" size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>');
  return ctx;
}
