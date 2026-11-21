import { formatBytes } from '../utils/format.js';
import { formatDateTime } from '../utils/timeAgo.js';

const URL_RE = /(https?:\/\/[^\s)]+)/g;

/** Plain text with clickable links */
export function Linkified({ text }) {
  if (!text) return null;
  return text.split(URL_RE).map((part, i) =>
    i % 2 ? (
      <a key={i} href={part} target="_blank" rel="noreferrer">
        {part}
      </a>
    ) : (
      part
    ),
  );
}

export function AttachmentChip({ name, size }) {
  return (
    <span className="attachment" title={name}>
      <span aria-hidden="true">📎</span>
      <span>{name || 'resume.pdf'}</span>
      {size ? <span className="attachment__size">{formatBytes(size)}</span> : null}
    </span>
  );
}

/** Renders an email the way a mail client would */
export default function EmailPreview({ fromName, fromEmail, to, subject, body, attachment, date }) {
  return (
    <div className="email">
      <dl className="email__meta">
        <dt>From</dt>
        <dd>
          {fromName || 'You'} {fromEmail && <span className="muted">&lt;{fromEmail}&gt;</span>}
        </dd>
        <dt>To</dt>
        <dd>{to || <span className="faint">No recipient yet</span>}</dd>
        {date && (
          <>
            <dt>Date</dt>
            <dd>{formatDateTime(date)}</dd>
          </>
        )}
      </dl>
      <div className="email__subject">{subject || <span className="faint">(no subject)</span>}</div>
      <div className="email__body">
        {body ? <Linkified text={body} /> : <span className="faint">(empty body)</span>}
      </div>
      {attachment && (
        <div className="email__attachments">
          <AttachmentChip name={attachment.name} size={attachment.size} />
        </div>
      )}
    </div>
  );
}
