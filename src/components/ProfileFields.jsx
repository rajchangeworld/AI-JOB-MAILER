// Profile form pieces shared by the onboarding wizard and the Profile page.
import Icon from './Icon.jsx';
import TagInput from './TagInput.jsx';
import FileDrop from './FileDrop.jsx';
import { Spinner } from './Feedback.jsx';
import {
  DAILY_LIMIT_DANGER,
  DAILY_LIMIT_DEFAULT,
  DAILY_LIMIT_MAX,
  DAILY_LIMIT_WARMUP,
  DEFAULT_PROJECTS,
  GAP_DEFAULT,
  GAP_MAX,
  GAP_MIN,
  SKILL_SUGGESTIONS,
} from '../utils/constants.js';
import { formatBytes, maskEmail, normalizeUrl } from '../utils/format.js';
import { replyRoutingText } from '../utils/sendQueue.js';
import { formatDateTime, humanizeMinutes } from '../utils/timeAgo.js';

export const TEXT_FIELDS = ['fullName', 'senderEmail', 'phone', 'portfolio', 'github', 'linkedin', 'summary'];
export const STEP_FIELDS = {
  basic: ['fullName', 'senderEmail', 'phone', 'portfolio', 'github', 'linkedin'],
  about: ['summary', 'skills', 'projects'],
  sending: ['resume', 'dailyLimit', 'gapMinutes'],
};

/** Server profile (+ signup user for prefills) → form state (all strings for inputs) */
export function toProfileForm(profile, user) {
  return {
    fullName: profile?.fullName || user?.name || '',
    senderEmail: profile?.senderEmail || user?.email || '',
    phone: profile?.phone || '',
    portfolio: profile?.portfolio || '',
    github: profile?.github || '',
    linkedin: profile?.linkedin || '',
    summary: profile?.summary || '',
    skills: profile?.skills || [],
    projects: profile?.projects?.length ? profile.projects : DEFAULT_PROJECTS,
    dailyLimit: String(profile?.dailyLimit ?? DAILY_LIMIT_DEFAULT),
    gapMinutes: String(profile?.gapMinutes ?? GAP_DEFAULT),
    replyToProfileEmail: Boolean(profile?.replyToProfileEmail),
  };
}

const cleanProjects = (projects) =>
  projects.map((p) => ({ name: p.name.trim(), description: p.description.trim() })).filter((p) => p.name);

/** Value as it is sent to the server */
function serialize(key, form) {
  if (key === 'skills') return JSON.stringify(form.skills);
  if (key === 'projects') return JSON.stringify(cleanProjects(form.projects));
  if (key === 'dailyLimit' || key === 'gapMinutes') return String(Number(form[key]));
  if (key === 'replyToProfileEmail') return form[key] ? 'true' : 'false';
  if (['portfolio', 'github', 'linkedin'].includes(key)) return normalizeUrl(form[key]);
  if (key === 'senderEmail') return form[key].trim().toLowerCase();
  return String(form[key]).trim();
}

const ALL_KEYS = [...TEXT_FIELDS, 'skills', 'projects', 'dailyLimit', 'gapMinutes', 'replyToProfileEmail'];

/** Keys whose value differs from `initial` (compared as they'd be sent) */
export function changedKeys(form, initial) {
  return ALL_KEYS.filter((k) => serialize(k, form) !== serialize(k, initial));
}

/**
 * FormData for POST /profile. skills/projects go as JSON strings.
 * `only` limits it to some keys (Profile page sends only what changed).
 */
export function buildProfileFormData(form, { only = ALL_KEYS, resumeFile = null } = {}) {
  const fd = new FormData();
  for (const k of only) fd.append(k, serialize(k, form));
  if (resumeFile) fd.append('resume', resumeFile);
  return fd;
}

export function Field({ id, label, required, hint, hintTone, error, children, className = '' }) {
  return (
    <div className={`field ${error ? 'field--error' : ''} ${className}`}>
      {label && (
        <label className="field__label" htmlFor={id}>
          {label}
          {required && <span className="req">*</span>}
        </label>
      )}
      {children}
      {error ? (
        <span className="field__error">{error}</span>
      ) : hint ? (
        <span className={`field__hint ${hintTone ? `is-${hintTone}` : ''}`}>{hint}</span>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ sections

/**
 * Sender Gmail ≠ SMTP_USER → where company replies land + the opt-in Reply-To checkbox (default off).
 * `savedSender` = senderEmail as saved; until a change is saved, the masked addresses are compared.
 */
export function ReplyRoutingField({ form, set, queue, savedSender, idPrefix = 'pf' }) {
  if (!queue?.from) return null;
  const typed = form.senderEmail.trim().toLowerCase();
  const mismatch = typed === savedSender ? queue.senderMismatch : Boolean(typed) && maskEmail(typed) !== queue.from;
  const routing = replyRoutingText(queue, { mismatch, replyTo: form.replyToProfileEmail ? maskEmail(typed) : null });
  if (!routing) return null;
  const id = `${idPrefix}-replyToProfileEmail`;
  return (
    <div className={`notice notice--${routing.tone} reply-routing`} role="status">
      <Icon name={routing.tone === 'warning' ? 'alert' : 'info'} size={16} />
      <div className="reply-routing__body">
        <strong>{routing.text}</strong>
        <label className="check-row" htmlFor={id}>
          <input
            id={id}
            type="checkbox"
            className="checkbox"
            checked={form.replyToProfileEmail}
            onChange={(e) => set('replyToProfileEmail')(e.target.checked)}
          />
          Reply-To me Profile email lagao
        </label>
        <span className="reply-routing__note">
          Default off. On karne par companies ke reply {typed || 'aapke Profile email'} par jayenge — wo reply app ke
          Replies me <strong>NAHI</strong> dikhenge (app sirf SMTP_USER ka inbox padhta hai).
        </span>
      </div>
    </div>
  );
}

export function BasicFields({ form, set, errors, idPrefix = 'pf' }) {
  const id = (k) => `${idPrefix}-${k}`;
  return (
    <div className="form-grid">
      <Field id={id('fullName')} label="Full name" required error={errors.fullName}>
        <input
          id={id('fullName')}
          className="input"
          value={form.fullName}
          onChange={set('fullName')}
          autoComplete="name"
        />
      </Field>
      <Field
        id={id('senderEmail')}
        label="Sender Gmail"
        required
        error={errors.senderEmail}
        hint="Emails SMTP_USER se jaate hain; ye naam/email sirf signature ke liye hai"
      >
        <input
          id={id('senderEmail')}
          className="input"
          type="email"
          value={form.senderEmail}
          onChange={set('senderEmail')}
          placeholder="you@gmail.com"
          autoComplete="email"
        />
      </Field>
      <Field id={id('phone')} label="Phone" error={errors.phone} hint="Added under your name in the sign-off">
        <input
          id={id('phone')}
          className="input"
          type="tel"
          value={form.phone}
          onChange={set('phone')}
          placeholder="+91 98765 43210"
          autoComplete="tel"
        />
      </Field>
      <Field id={id('portfolio')} label="Portfolio URL" error={errors.portfolio}>
        <input
          id={id('portfolio')}
          className="input"
          value={form.portfolio}
          onChange={set('portfolio')}
          placeholder="yourname.dev"
          autoComplete="url"
        />
      </Field>
      <Field id={id('github')} label="GitHub" error={errors.github}>
        <input
          id={id('github')}
          className="input"
          value={form.github}
          onChange={set('github')}
          placeholder="github.com/your-name"
        />
      </Field>
      <Field id={id('linkedin')} label="LinkedIn" error={errors.linkedin}>
        <input
          id={id('linkedin')}
          className="input"
          value={form.linkedin}
          onChange={set('linkedin')}
          placeholder="linkedin.com/in/your-name"
        />
      </Field>
    </div>
  );
}

export function AboutFields({ form, set, setForm, errors, idPrefix = 'pf' }) {
  const id = (k) => `${idPrefix}-${k}`;
  const setProject = (i, key, value) =>
    setForm((f) => ({ ...f, projects: f.projects.map((p, j) => (j === i ? { ...p, [key]: value } : p)) }));
  const addProject = () => setForm((f) => ({ ...f, projects: [...f.projects, { name: '', description: '' }] }));
  const removeProject = (i) => setForm((f) => ({ ...f, projects: f.projects.filter((_, j) => j !== i) }));

  return (
    <div className="stack">
      <Field
        id={id('summary')}
        label="Short summary"
        error={errors.summary}
        hint={`AI will use this in drafts. ${form.summary.length}/400`}
        hintTone={form.summary.length > 400 ? 'warn' : ''}
      >
        <textarea
          id={id('summary')}
          className="textarea"
          rows={3}
          value={form.summary}
          onChange={set('summary')}
          placeholder="I'm strongest at API integration and debugging production issues, and I've shipped apps to both Play Store and App Store."
        />
      </Field>
      <Field
        id={id('skills')}
        label="Skills"
        error={errors.skills}
        hint="Press Enter or comma to add. Paste a comma-separated list to add many."
      >
        <TagInput
          id={id('skills')}
          value={form.skills}
          onChange={set('skills')}
          placeholder="React Native, Node.js…"
          suggestions={SKILL_SUGGESTIONS}
        />
      </Field>
      <div className="field">
        <span className="field__label">Projects</span>
        <div className="project-rows">
          {form.projects.map((p, i) => (
            <div className="project-row" key={i}>
              <input
                className="input"
                value={p.name}
                onChange={(e) => setProject(i, 'name', e.target.value)}
                placeholder="Project name"
                aria-label={`Project ${i + 1} name`}
              />
              <input
                className="input project-row__desc"
                value={p.description}
                onChange={(e) => setProject(i, 'description', e.target.value)}
                placeholder="One-line description"
                aria-label={`Project ${i + 1} description`}
              />
              <button
                type="button"
                className="btn btn--ghost btn--icon btn--danger"
                onClick={() => removeProject(i)}
                aria-label={`Remove project ${p.name || i + 1}`}
              >
                <Icon name="trash" />
              </button>
            </div>
          ))}
        </div>
        {errors.projects && <span className="field__error">{errors.projects}</span>}
        <div>
          <button type="button" className="btn btn--sm btn--ghost" onClick={addProject}>
            <Icon name="plus" size={14} /> Add project
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Resume upload. `current` = { name, size, uploadedAt } from the server (Profile page),
 * `file` = newly picked File (not saved yet).
 */
export function ResumeField({ current, file, onFile, onClearFile, error, onView, viewing, idPrefix = 'pf' }) {
  const shown = file ? { name: file.name, size: file.size } : current?.name ? current : null;
  return (
    <div id={`${idPrefix}-resume`} tabIndex={-1} className="stack" style={{ gap: 8 }}>
      {shown && (
        <div className="file-card">
          <span className="file-card__icon">
            <Icon name="file" size={18} />
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="file-card__name">{shown.name}</div>
            <div className="file-card__meta">
              {formatBytes(shown.size)} · PDF
              {file
                ? ' · new, not saved yet'
                : current?.uploadedAt
                  ? ` · uploaded ${formatDateTime(current.uploadedAt)}`
                  : ''}
            </div>
          </div>
          {!file && onView && (
            <button type="button" className="btn btn--sm" onClick={onView} disabled={viewing}>
              {viewing ? <Spinner /> : <Icon name="external" size={14} />} View
            </button>
          )}
          {file && onClearFile && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={onClearFile}>
              {current?.name ? 'Keep old' : 'Remove'}
            </button>
          )}
        </div>
      )}
      <FileDrop
        accept="application/pdf,.pdf"
        onFiles={([f]) => f && onFile(f)}
        error={error}
        compact={Boolean(shown)}
        label="Upload resume PDF"
      >
        <span className="dropzone__icon">
          <Icon name="upload" size={18} />
        </span>
        <span className="dropzone__text">
          <span className="dropzone__title">
            {shown ? 'Replace resume' : 'Drop your resume PDF here, or click to browse'}
          </span>
          <span className="dropzone__sub" style={{ display: 'block' }}>
            PDF only · max 5 MB · attached to every email
          </span>
        </span>
      </FileDrop>
      {error && <span className="field__error">{error}</span>}
    </div>
  );
}

export function SendingFields({ form, set, errors, idPrefix = 'pf' }) {
  const id = (k) => `${idPrefix}-${k}`;
  const limit = Number(form.dailyLimit);
  const limitHint =
    limit > DAILY_LIMIT_DANGER
      ? { tone: 'error', text: `Gmail limit (${DAILY_LIMIT_MAX}) ke bahut paas — account block ho sakta hai` }
      : limit > DAILY_LIMIT_WARMUP
        ? { tone: 'warn', text: 'Naye Gmail ke liye pehle 50–100/day se warm-up karo' }
        : { tone: '', text: `Max ${DAILY_LIMIT_MAX} — Gmail's limit for personal accounts (rolling 24 hours)` };

  return (
    <div>
      <div className="form-grid">
        <Field
          id={id('dailyLimit')}
          label="Daily send limit"
          error={errors.dailyLimit}
          hint={limitHint.text}
          hintTone={limitHint.tone}
        >
          <input
            id={id('dailyLimit')}
            className="input"
            type="number"
            inputMode="numeric"
            min={1}
            max={DAILY_LIMIT_MAX}
            value={form.dailyLimit}
            onChange={set('dailyLimit')}
          />
        </Field>
        <Field
          id={id('gapMinutes')}
          label="Gap between emails (minutes)"
          error={errors.gapMinutes}
          hint={`${GAP_MIN}–${GAP_MAX} min. One email at a time, only after you approve it.`}
        >
          <input
            id={id('gapMinutes')}
            className="input"
            type="number"
            inputMode="numeric"
            min={GAP_MIN}
            max={GAP_MAX}
            step={1}
            value={form.gapMinutes}
            onChange={set('gapMinutes')}
          />
        </Field>
      </div>
      <SendMath limit={limit} gap={Number(form.gapMinutes)} />
    </div>
  );
}

/** "400 emails × 3 min = ~20 hours to finish" */
export function SendMath({ limit, gap }) {
  if (!Number.isFinite(limit) || !Number.isFinite(gap) || limit < 1 || gap <= 0) return null;
  const minutes = limit * gap;
  const perDay = Math.floor((24 * 60) / gap);
  return (
    <div className="send-math">
      <Icon name="clock" size={15} />
      <div>
        <strong>
          {limit} emails × {gap} min = ~{humanizeMinutes(minutes)}
        </strong>{' '}
        to finish.
        {minutes > 24 * 60 && (
          <span className="send-math__warn">
            {' '}
            At {gap}-min gaps only ~{perDay} can go out in 24 hours, so your daily limit won't be reached.
          </span>
        )}
      </div>
    </div>
  );
}
