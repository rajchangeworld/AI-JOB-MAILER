import { JOB_ROLES } from '../utils/constants.js';
import { isEmail } from '../utils/validation.js';

export const COMPANY_MAX = 120;
export const ABOUT_MAX = 1000;
export const EMPTY_COMPANY = { company: '', role: '', email: '', about: '' };

/** Same rules as the backend, so most mistakes show before the request */
export function validateCompany(form) {
  const errors = {};
  const company = form.company.trim();
  if (!company) errors.company = 'Company name zaroori hai';
  else if (company.length > COMPANY_MAX) errors.company = `Max ${COMPANY_MAX} characters`;
  if (!form.role) errors.role = 'Role zaroori hai';
  if (form.email.trim() && !isEmail(form.email)) errors.email = 'Email galat hai';
  if (form.about.trim().length > ABOUT_MAX) errors.about = `Max ${ABOUT_MAX} characters`;
  return errors;
}

function Field({ id, label, req, hint, error, className = '', children }) {
  return (
    <div className={`field ${error ? 'field--error' : ''} ${className}`}>
      <label className="field__label" htmlFor={id}>
        {label}
        {req && <span className="req">*</span>}
      </label>
      {children}
      {error ? (
        <span className="field__error" id={`${id}-msg`} role="alert">
          {error}
        </span>
      ) : (
        hint && (
          <span className="field__hint" id={`${id}-msg`}>
            {hint}
          </span>
        )
      )}
    </div>
  );
}

/**
 * Company name*, Role*, Email, "Company ke baare me".
 * Used by the "Ek company" form and the edit drawer. `onChange(key, value)`.
 */
export default function CompanyFields({ idPrefix, form, errors = {}, onChange, disabled, companyRef, className }) {
  const id = (k) => `${idPrefix}-${k}`;
  const bind = (k) => ({
    id: id(k),
    value: form[k],
    onChange: (e) => onChange(k, e.target.value),
    disabled,
    'aria-invalid': errors[k] ? true : undefined,
    'aria-describedby': `${id(k)}-msg`,
  });

  return (
    <div className={className}>
      <Field id={id('company')} label="Company name" req error={errors.company}>
        <input
          ref={companyRef}
          className="input"
          placeholder="e.g. Swiggy"
          maxLength={COMPANY_MAX}
          autoComplete="off"
          {...bind('company')}
        />
      </Field>

      <Field id={id('role')} label="Role" req error={errors.role}>
        <select className={`select ${form.role ? '' : 'is-placeholder'}`} {...bind('role')}>
          <option value="" disabled>
            Role chuno
          </option>
          {JOB_ROLES.map((r) => (
            <option key={r.value} value={r.value}>
              {r.label}
            </option>
          ))}
        </select>
      </Field>

      <Field id={id('email')} label="Email" hint="Optional — khaali chhodo to AI dhoondega" error={errors.email}>
        <input
          type="email"
          inputMode="email"
          className="input"
          placeholder="careers@company.com"
          autoComplete="off"
          spellCheck={false}
          {...bind('email')}
        />
      </Field>

      <Field
        id={id('about')}
        className="span-2"
        label="Company ke baare me"
        hint="Optional · e.g. food delivery app — draft me use hoga"
        error={errors.about}
      >
        <textarea className="textarea" rows={3} maxLength={ABOUT_MAX} {...bind('about')} />
      </Field>
    </div>
  );
}
