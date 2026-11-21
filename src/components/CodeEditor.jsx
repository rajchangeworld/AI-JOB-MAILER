import { forwardRef, useMemo, useRef, useState } from 'react';

/**
 * Monospace textarea with a line-number gutter. Line numbers in `errorLines` are
 * red, `warnLines` yellow. Files dropped on it go to `onDropFiles`.
 */
const CodeEditor = forwardRef(function CodeEditor(
  { value, onChange, errorLines, warnLines, placeholder, onDropFiles, ariaLabel },
  ref,
) {
  const gutterRef = useRef(null);
  const [over, setOver] = useState(false);

  const lineCount = useMemo(() => {
    let n = 1;
    for (let i = 0; i < value.length; i++) if (value.charCodeAt(i) === 10) n++;
    return n;
  }, [value]);

  const gutter = useMemo(
    () =>
      Array.from({ length: Math.max(lineCount, 1) }, (_, i) => (
        <div key={i} className={errorLines?.has(i + 1) ? 'is-error' : warnLines?.has(i + 1) ? 'is-warn' : undefined}>
          {i + 1}
        </div>
      )),
    [lineCount, errorLines, warnLines],
  );

  return (
    <div
      className={`code-editor ${over ? 'is-over' : ''}`}
      onDragOver={(e) => {
        if (!onDropFiles || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        if (!onDropFiles || !e.dataTransfer.files.length) return;
        e.preventDefault();
        setOver(false);
        onDropFiles(Array.from(e.dataTransfer.files));
      }}
    >
      <div className="code-editor__gutter" ref={gutterRef} aria-hidden="true">
        {gutter}
        <div style={{ height: 40 }} />
      </div>
      <textarea
        ref={ref}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onScroll={(e) => {
          if (gutterRef.current) gutterRef.current.scrollTop = e.currentTarget.scrollTop;
        }}
        placeholder={placeholder}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        wrap="off"
        aria-label={ariaLabel}
      />
    </div>
  );
});

export default CodeEditor;
