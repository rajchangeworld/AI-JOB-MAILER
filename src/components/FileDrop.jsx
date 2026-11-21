import { useRef, useState } from 'react';

/** Click or drag files onto it. Calls onFiles(File[]). Validation is up to the caller. */
export default function FileDrop({ accept, multiple = false, onFiles, error, compact, label, children }) {
  const [over, setOver] = useState(false);
  const inputRef = useRef(null);
  const depth = useRef(0);

  const open = () => inputRef.current?.click();
  const take = (list) => {
    const files = Array.from(list || []);
    if (files.length) onFiles(multiple ? files : files.slice(0, 1));
  };

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={label}
      className={`dropzone ${compact ? 'dropzone--compact' : ''} ${over ? 'is-over' : ''} ${error ? 'is-error' : ''}`}
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      }}
      onDragEnter={(e) => {
        e.preventDefault();
        depth.current++;
        setOver(true);
      }}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={() => {
        depth.current = Math.max(0, depth.current - 1);
        if (!depth.current) setOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        depth.current = 0;
        setOver(false);
        take(e.dataTransfer.files);
      }}
    >
      {children}
      <input
        ref={inputRef}
        type="file"
        hidden
        accept={accept}
        multiple={multiple}
        onChange={(e) => {
          take(e.target.files);
          e.target.value = '';
        }}
      />
    </div>
  );
}
