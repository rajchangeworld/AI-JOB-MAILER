import { useState } from 'react';
import Icon from './Icon.jsx';

/** Type + Enter (or comma) to add a tag. Backspace on empty input removes the last one. */
export default function TagInput({ id, value, onChange, placeholder, suggestions = [] }) {
  const [draft, setDraft] = useState('');

  const add = (raw) => {
    const items = raw
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!items.length) return;
    const have = new Set(value.map((v) => v.toLowerCase()));
    const next = [...value];
    for (const it of items) {
      if (!have.has(it.toLowerCase())) {
        next.push(it);
        have.add(it.toLowerCase());
      }
    }
    onChange(next);
  };

  const onKeyDown = (e) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' || e.key === ',' || (e.key === 'Tab' && draft.trim())) {
      e.preventDefault();
      add(draft);
      setDraft('');
    } else if (e.key === 'Backspace' && !draft && value.length) {
      onChange(value.slice(0, -1));
    }
  };

  const onPaste = (e) => {
    const text = e.clipboardData.getData('text');
    if (/[,\n]/.test(text)) {
      e.preventDefault();
      add(text);
    }
  };

  const remaining = suggestions.filter((s) => !value.some((v) => v.toLowerCase() === s.toLowerCase()));

  return (
    <>
      <div className="tag-input" onClick={(e) => e.currentTarget.querySelector('input')?.focus()}>
        {value.map((tag) => (
          <span key={tag} className="tag-input__tag">
            {tag}
            <button type="button" onClick={() => onChange(value.filter((t) => t !== tag))} aria-label={`Remove ${tag}`}>
              <Icon name="x" size={12} strokeWidth={2.2} />
            </button>
          </span>
        ))}
        <input
          id={id}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onBlur={() => {
            add(draft);
            setDraft('');
          }}
          placeholder={value.length ? 'Add more…' : placeholder}
        />
      </div>
      {remaining.length > 0 && (
        <div className="suggestions">
          <span className="faint text-sm">Quick add:</span>
          {remaining.slice(0, 8).map((s) => (
            <button type="button" key={s} className="suggestion" onClick={() => add(s)}>
              + {s}
            </button>
          ))}
        </div>
      )}
    </>
  );
}
