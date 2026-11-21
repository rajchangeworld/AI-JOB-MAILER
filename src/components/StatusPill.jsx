import { STATUS } from '../utils/constants.js';
import { Spinner } from './Feedback.jsx';
import Icon from './Icon.jsx';

/** `label` / `tone` override the status' own (e.g. "Retrying" while an automatic retry waits) */
export default function StatusPill({ status, label, tone }) {
  const base = STATUS[status] || { label: status, tone: 'muted' };
  const s = { ...base, ...(label && { label, spin: false, icon: 'clock' }), ...(tone && { tone }) };
  return (
    <span className={`pill tone-${s.tone}`}>
      {s.spin && <Spinner />}
      {s.icon && <Icon name={s.icon} size={12} strokeWidth={2.2} />}
      {s.label}
    </span>
  );
}
