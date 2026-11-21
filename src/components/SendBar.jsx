import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { useToast } from './Toast.jsx';
import { useConfirm } from './ConfirmDialog.jsx';
import Countdown from './Countdown.jsx';
import Icon from './Icon.jsx';
import { Spinner } from './Feedback.jsx';
import { plural } from '../utils/format.js';
import { humanizeMinutes } from '../utils/timeAgo.js';
import { offText, pausedText, untilText, replyRoutingText } from '../utils/sendQueue.js';

const gapText = (s) => (s.gapSeconds < 60 ? `${s.gapSeconds} sec` : `${humanizeMinutes(s.gapSeconds / 60)}`);

/**
 * Top of the Companies page: mode badge, "Send all drafts", progress, Pause / Resume, Reset test sends.
 * Emails go top-to-bottom (by order), one per gap, within the daily limit — all on the server.
 */
export default function SendBar() {
  const { jobs, queue, refreshJobs, refreshQueue } = useApp();
  const toast = useToast();
  const confirm = useConfirm();
  const [dialog, setDialog] = useState(false);
  const [busy, setBusy] = useState(null); // 'pause' | 'resume' | 'reset'

  if (!queue) return null;
  const drafted = jobs.filter((j) => j.status === 'drafted').length;
  const testSent = jobs.filter((j) => j.status === 'sent' && j.sentMode === 'test').length;
  const active = queue.queued + queue.sending > 0;
  const live = queue.mode === 'live';

  const act = async (key, fn, done) => {
    setBusy(key);
    try {
      const r = await fn();
      await Promise.all([refreshQueue(), refreshJobs()]);
      done?.(r);
    } catch (e) {
      toast.error(e.message || 'Kuch gadbad hui');
    } finally {
      setBusy(null);
    }
  };

  const resetTests = async () => {
    const ok = await confirm({
      title: `${plural(testSent, 'test send')} reset karein?`,
      message: 'TEST mode me bheji gayi rows wapas "Draft ready" ho jayengi. Live (real) sends ko kuch nahi hoga.',
      confirmLabel: 'Reset',
      icon: 'clock',
    });
    if (ok) act('reset', () => api.resetTestSends(), (r) => toast.success(`${plural(r.reset, 'row')} wapas Draft ready`));
  };

  const pr = pausedText(queue);
  return (
    <section className={`send-bar ${live ? 'is-live' : 'is-test'}`} aria-label="Sending">
      <div className="send-bar__row">
        <span className={`mode-badge ${live ? 'mode-badge--live' : 'mode-badge--test'}`} role="status">
          <span className="dot" />
          {live ? 'LIVE — emails companies ko ja rahe hain' : `TEST mode — emails ${queue.testTo || 'SEND_TEST_TO'} par aa rahe hain`}
        </span>

        <div className="send-bar__status">
          {!queue.sendingEnabled ? (
            <span className="send-bar__off">
              <Icon name="alert" size={14} /> {offText(queue)}
            </span>
          ) : queue.paused ? (
            <span className="send-bar__paused">
              <Icon name="clock" size={14} /> <strong>{pr.title}</strong>
              {pr.help && ` — ${pr.help}`}
              {active && ` · ${queue.queued} queue me`}
            </span>
          ) : active ? (
            <span className="send-bar__progress">
              <Spinner /> Sent {queue.batchSent}/{queue.batchTotal}
              {queue.sending ? ' · abhi bhej raha' : queue.nextSendAt && (
                <>
                  {' '}· agla <Countdown target={queue.nextSendAt} doneText="abhi" /> me
                </>
              )}
              {queue.etaFinish && ` · khatam ~${untilText(queue.etaFinish)}`}
              {queue.queued > queue.remainingToday && ` · ${queue.queued - queue.remainingToday} kal (daily limit)`}
            </span>
          ) : (
            <span className="faint">
              Aaj {queue.sentLast24h}/{queue.dailyLimit} gaye · har {gapText(queue)} me ek email
            </span>
          )}
        </div>

        <div className="send-bar__actions">
          {queue.sendingEnabled && active && !queue.paused && (
            <button type="button" className="btn btn--sm" onClick={() => act('pause', () => api.pauseQueue())} disabled={Boolean(busy)}>
              {busy === 'pause' ? <Spinner /> : <Icon name="clock" size={13} />} Pause
            </button>
          )}
          {queue.paused && (
            <button
              type="button"
              className="btn btn--sm btn--primary"
              onClick={() => act('resume', () => api.resumeQueue(), () => toast.success('Queue phir chal raha hai'))}
              disabled={Boolean(busy)}
            >
              {busy === 'resume' && <Spinner />} Resume
            </button>
          )}
          {!live && testSent > 0 && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={resetTests} disabled={Boolean(busy)}>
              {busy === 'reset' && <Spinner />} Reset test sends ({testSent})
            </button>
          )}
          <button
            type="button"
            className={`btn ${live ? 'btn--danger-solid' : 'btn--primary'}`}
            onClick={() => setDialog(true)}
            disabled={!drafted || !queue.sendingEnabled}
            title={!queue.sendingEnabled ? 'Gmail sending OFF hai' : !drafted ? 'Koi "Draft ready" row nahi hai' : ''}
          >
            <span aria-hidden="true">✉</span> Send all drafts ({drafted})
          </button>
        </div>
      </div>

      {(queue.senderMismatch || !queue.hasResume) && (
        <div className="send-bar__notes">
          {!queue.hasResume && (
            <span className="send-bar__warn">
              <Icon name="alert" size={13} /> Resume nahi hai — Profile me upload karo, uske bina email nahi jayega
            </span>
          )}
          {replyRoutingText(queue) && (
            <span className={replyRoutingText(queue).tone === 'warning' ? 'send-bar__warn' : 'faint'}>
              {replyRoutingText(queue).text}
            </span>
          )}
        </div>
      )}

      {dialog && (
        <SendDialog
          live={live}
          onClose={() => setDialog(false)}
          onSent={async (r) => {
            setDialog(false);
            await Promise.all([refreshQueue(), refreshJobs()]);
            toast.success(r.queued ? `${plural(r.queued, 'email')} queue me — pehla abhi ja raha hai` : 'Koi email queue nahi hua');
          }}
        />
      )}
    </section>
  );
}

function SendDialog({ live, onClose, onSent }) {
  const [includeLow, setIncludeLow] = useState(false);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const sendRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    let alive = true;
    setPreview(null);
    api
      .sendPreview(includeLow)
      .then((p) => alive && setPreview(p))
      .catch((e) => alive && setError(e.message || 'Preview nahi mila'));
    return () => {
      alive = false;
    };
  }, [includeLow]);

  useEffect(() => {
    const onKey = (e) => e.key === 'Escape' && closeRef.current();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    if (preview) sendRef.current?.focus();
  }, [preview]);

  const send = async () => {
    setSending(true);
    setError('');
    try {
      onSent(await api.startSending({ includeLow }));
    } catch (e) {
      setError(e.message || 'Send shuru nahi hua');
      setSending(false);
    }
  };

  const n = preview?.willQueue ?? 0;
  const gap = preview && (preview.gapMinutes < 1 ? `${Math.round(preview.gapMinutes * 60)} sec` : humanizeMinutes(preview.gapMinutes));
  return createPortal(
    <div className="modal-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal send-dialog" role="dialog" aria-modal="true" aria-labelledby="send-title">
        <div className={`modal__icon ${live ? 'modal__icon--danger' : ''}`}>
          <Icon name="send" size={20} />
        </div>
        <div className="modal__content">
          <h2 className="modal__title" id="send-title">
            {preview ? `${plural(n, 'email')} bhejein?` : 'Check kar rahe hain…'}
          </h2>
          {preview && (
            <>
              <p className="modal__message">
                {n} emails upar se neeche jayenge, har {gap} me ek
                {n > 1 && ` (~${humanizeMinutes(Math.max(1, preview.etaMinutes))})`}. Aaj bache: {preview.remainingToday}.
                {live ? ' Ye REAL emails companies ko jayenge.' : ` TEST mode: sab ${preview.testTo} par jayenge.`}
              </p>
              {preview.lowConfidence > 0 && (
                <label className="check-row send-dialog__low">
                  <input
                    type="checkbox"
                    className="checkbox"
                    checked={includeLow}
                    onChange={(e) => setIncludeLow(e.target.checked)}
                  />
                  Low confidence wale bhi bhejo ({preview.lowConfidence})
                </label>
              )}
              {preview.warnings.length > 0 && (
                <ul className="send-dialog__warnings">
                  {preview.warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              )}
            </>
          )}
          {!preview && !error && <Spinner />}
          {error && (
            <div className="notice notice--error" role="alert">
              <Icon name="alert" />
              <span>{error}</span>
            </div>
          )}
        </div>
        <div className="modal__actions">
          <button type="button" className="btn" onClick={onClose} disabled={sending}>
            Cancel
          </button>
          <button
            ref={sendRef}
            type="button"
            className={`btn ${live ? 'btn--danger-solid' : 'btn--primary'}`}
            onClick={send}
            disabled={!preview || !n || sending}
          >
            {sending && <Spinner />} {live ? `Send ${n} (LIVE)` : `Send ${n} (test)`}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
