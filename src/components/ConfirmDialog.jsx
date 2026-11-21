import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Icon from './Icon.jsx';

const ConfirmContext = createContext(null);

/**
 * const confirm = useConfirm();
 * if (await confirm({ title, message, confirmLabel, tone: 'danger' })) { ... }
 */
export function ConfirmProvider({ children }) {
  const [dialog, setDialog] = useState(null);
  const resolveRef = useRef(null);

  const confirm = useCallback(
    (opts) =>
      new Promise((resolve) => {
        resolveRef.current?.(false); // a newer dialog replaces an open one
        resolveRef.current = resolve;
        setDialog(opts);
      }),
    [],
  );

  const close = useCallback((value) => {
    resolveRef.current?.(value);
    resolveRef.current = null;
    setDialog(null);
  }, []);

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      {dialog && <ConfirmDialog {...dialog} onConfirm={() => close(true)} onCancel={() => close(false)} />}
    </ConfirmContext.Provider>
  );
}

export function useConfirm() {
  const ctx = useContext(ConfirmContext);
  if (!ctx) throw new Error('useConfirm must be used inside <ConfirmProvider>');
  return ctx;
}

/** Modal yes/no dialog. Esc or clicking outside cancels. */
export default function ConfirmDialog({
  title = 'Are you sure?',
  message,
  details,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'primary',
  icon = 'alert',
  onConfirm,
  onCancel,
}) {
  const confirmRef = useRef(null);
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;

  useEffect(() => {
    const last = document.activeElement;
    confirmRef.current?.focus();
    // capture phase so an open Drawer underneath doesn't also close on Esc
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        cancelRef.current?.();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      last?.focus?.();
    };
  }, []);

  return createPortal(
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div
        className="modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-msg"
      >
        <div className={`modal__icon modal__icon--${tone}`}>
          <Icon name={icon} size={20} />
        </div>
        <div className="modal__content">
          <h2 className="modal__title" id="confirm-title">
            {title}
          </h2>
          {message && (
            <p className="modal__message" id="confirm-msg">
              {message}
            </p>
          )}
          {details && <div className="modal__details">{details}</div>}
        </div>
        <div className="modal__actions">
          <button className="btn" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            className={`btn ${tone === 'danger' ? 'btn--danger-solid' : 'btn--primary'}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
