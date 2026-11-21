import { STATUS } from '../utils/constants.js';
import { Spinner } from './Feedback.jsx';
import Icon from './Icon.jsx';

export default function StatusPill({ status }) {
  const s = STATUS[status] || { label: status, tone: 'muted' };
  return (
    <span className={`pill tone-${s.tone}`}>
      {s.spin && <Spinner />}
      {s.icon && <Icon name={s.icon} size={12} strokeWidth={2.2} />}
      {s.label}
    </span>
  );
}
