import { passwordStrength } from '../utils/validation.js';

/** 3-segment bar: weak / okay / strong, plus the rule hint */
export default function StrengthBar({ password }) {
  const { level, label } = passwordStrength(password);
  return (
    <div className="strength" aria-live="polite">
      <div className={`strength__bars is-${label || 'empty'}`} aria-hidden="true">
        {[1, 2, 3].map((i) => (
          <span key={i} className={i <= level ? 'is-on' : ''} />
        ))}
      </div>
      <div className="strength__text">
        <span>8+ characters, 1 letter, 1 number</span>
        {label && <span className={`strength__label is-${label}`}>{label}</span>}
      </div>
    </div>
  );
}
