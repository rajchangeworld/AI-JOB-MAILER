import { isEmail } from '../utils/validation.js';
import { cleanRole, ROLE_MAX, ROLE_SUGGESTIONS } from '../utils/role.js';

export const COMPANY_MAX = 120;
export const ABOUT_MAX = 1000;
export const EMPTY_COMPANY = { company: '', role: '', email: '', about: '' };

/** Same rules as the backend, so most mistakes show before the request */
export function validateCompany(form) {
  const errors = {};
  const company = form.company.trim();
  if (!company) errors.company = 'Company name is required';
  else if (company.length > COMPANY_MAX) errors.company = `Max ${COMPANY_MAX} characters`;
  const role = cleanRole(form.role);
  if (role.error) errors.role = role.error;
  if (form.email.trim() && !isEmail(form.email)) errors.email = 'Invalid email';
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
 * Company name*, Role* (free text + suggestions), Email, "About the company".
 * Used by the "One company" form and the edit drawer. `onChange(key, value)`.
 */
export default function CompanyFields({ idPrefix, form, errors = {}, onChange, disabled, companyRef, className, roleOptions = ROLE_SUGGESTIONS }) {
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

      <Field id={id('role')} label="Role" req hint="Any role — e.g. Flutter Developer, SDE-1 Backend, UI/UX Intern" error={errors.role}>
        <input
          className="input"
          placeholder="e.g. Flutter Developer"
          maxLength={ROLE_MAX}
          autoComplete="off"
          list={id('role-list')}
          {...bind('role')}
        />
        <datalist id={id('role-list')}>
          {roleOptions.map((r) => (
            <option key={r} value={r} />
          ))}
        </datalist>
      </Field>

      <Field id={id('email')} label="Email" hint="Optional — leave empty and AI will find it" error={errors.email}>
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
        label="About the company"
        hint="Optional · e.g. food delivery app — used in the draft"
        error={errors.about}
      >
        <textarea className="textarea" rows={3} maxLength={ABOUT_MAX} {...bind('about')} />
      </Field>
    </div>
  );
}
