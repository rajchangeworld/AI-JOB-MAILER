import { forwardRef, useState } from 'react';
import Icon from './Icon.jsx';

/** Password field with a show / hide toggle. Pass autoComplete="new-password" or "current-password". */
const PasswordInput = forwardRef(function PasswordInput({ id, invalid, className = '', ...props }, ref) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="password-input">
      <input
        ref={ref}
        id={id}
        type={visible ? 'text' : 'password'}
        className={`input ${invalid ? 'is-error' : ''} ${className}`}
        aria-invalid={invalid || undefined}
        spellCheck={false}
        autoCapitalize="off"
        {...props}
      />
      <button
        type="button"
        className="password-input__toggle"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? 'Hide password' : 'Show password'}
        aria-pressed={visible}
        aria-controls={id}
      >
        <Icon name={visible ? 'eyeOff' : 'eye'} size={17} />
      </button>
    </div>
  );
});

export default PasswordInput;
