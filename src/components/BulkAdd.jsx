import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/index.js';
import { useAuth } from '../auth/useAuth.js';
import { useToast } from './Toast.jsx';
import CodeEditor from './CodeEditor.jsx';
import FileDrop from './FileDrop.jsx';
import Icon from './Icon.jsx';
import { Spinner } from './Feedback.jsx';
import { parseBulkText, stripCsvHeader } from '../utils/parseInput.js';
import { JOB_ROLES, JOB_ROLE_LABEL, SAMPLE_INPUT } from '../utils/constants.js';
import { keys, readLocal, writeLocal } from '../utils/storage.js';
import { plural } from '../utils/format.js';
import { alreadyAddedText, matchOf } from '../utils/jobs.js';

const MAX_ROWS = 500; // backend limit per request
const MAX_CSV_BYTES = 2 * 1024 * 1024;
const PREVIEW_DELAY = 400;

const EXAMPLES = [
  ['Swiggy, careers@swiggy.in, react native', 'email diya hai'],
  ['Zomato, , frontend, food delivery app', 'AI email dhoondega'],
  ['hr@cred.club, mern', 'company = Cred'],
  ['Groww', 'default role lagega'],
];

const toApiRow = ({ company, email, role, about }) => ({ company, email, role, about });

/** "8 add hongi · 1 duplicate · 1 role missing · 1 pehle se hai" */
function summaryText(s) {
  const parts = [`${s.new} add ${s.new === 1 ? 'hogi' : 'hongi'}`];
  if (s.duplicates) parts.push(plural(s.duplicates, 'duplicate'));
  if (s.roleMissing) parts.push(`${s.roleMissing} role missing`);
  if (s.invalid - s.roleMissing) parts.push(`${s.invalid - s.roleMissing} invalid`);
  if (s.alreadyAdded) parts.push(`${s.alreadyAdded} pehle se hai`);
  return parts.join(' · ');
}

/** Tab B: paste / CSV → live preview (POST /jobs/preview) → POST /jobs/bulk */
export default function BulkAdd({ jobs, onAdded }) {
  const { user } = useAuth();
  const toast = useToast();
  const editorRef = useRef(null);
  const draftKey = keys.companiesDraft(user.id);
  const roleKey = keys.companiesDefaultRole(user.id);

  const [text, setText] = useState(() => readLocal(draftKey, '') || '');
  const [defaultRole, setDefaultRole] = useState(() => readLocal(roleKey, '') || '');
  const [preview, setPreview] = useState(null); // { key, rows, summary }
  const [error, setError] = useState(null); // { key, message }
  const [adding, setAdding] = useState(false);

  // draft text + default role survive a reload (per user, this browser only)
  useEffect(() => {
    const t = setTimeout(() => writeLocal(draftKey, text || null), 300);
    return () => clearTimeout(t);
  }, [text, draftKey]);
  useEffect(() => writeLocal(roleKey, defaultRole || null), [defaultRole, roleKey]);

  const parsed = useMemo(() => parseBulkText(text, { defaultRole }), [text, defaultRole]);
  const tooMany = parsed.rows.length > MAX_ROWS;

  // A preview answers one exact input: these rows (with line numbers) checked against this saved list.
  // "Loading" = the preview on screen is for an older key, so nothing is set per keystroke.
  const listSig = useMemo(() => jobs.map((j) => `${j.id}|${j.company}|${j.email}|${j.status}`).join('\n'), [jobs]);
  const requestKey = useMemo(() => `${JSON.stringify(parsed.rows)}\n${listSig}`, [parsed, listSig]);
  const active = parsed.rows.length > 0 && !tooMany;

  useEffect(() => {
    if (!active) {
      setPreview(null);
      setError(null);
      return undefined;
    }
    const meta = parsed.rows;
    const ctrl = new AbortController();
    const t = setTimeout(async () => {
      try {
        const data = await api.previewJobs(meta.map(toApiRow), { signal: ctrl.signal });
        const rows = data.rows.map((r, i) => ({ ...r, line: meta[i].line, roleFromDefault: meta[i].roleFromDefault }));
        setPreview({ key: requestKey, rows, summary: data.summary });
        setError(null);
      } catch (e) {
        if (e.name !== 'AbortError') setError({ key: requestKey, message: e.message || 'Preview nahi ban paya' });
      }
    }, PREVIEW_DELAY);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
    // requestKey covers parsed.rows and the saved list
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, active]);

  const fresh = active && preview?.key === requestKey;
  const errorMsg = active && error?.key === requestKey ? error.message : '';
  const loading = active && !fresh && !errorMsg;
  const shown = active ? preview : null; // the previous preview stays (dimmed) while the next one loads

  // gutter colours: invalid = red, duplicate / already added = yellow
  const { errorLines, warnLines } = useMemo(() => {
    const err = new Set();
    const warn = new Set();
    for (const r of shown?.rows || []) {
      if (r.result === 'invalid') err.add(r.line);
      else if (r.result !== 'new') warn.add(r.line);
    }
    return { errorLines: err, warnLines: warn };
  }, [shown]);

  const appendText = (chunk) =>
    setText((t) => {
      const base = t && !t.endsWith('\n') ? `${t}\n` : t;
      return `${base}${chunk.trim()}\n`;
    });

  const onFiles = async (files) => {
    let added = 0;
    for (const f of files) {
      if (!/\.(csv|tsv|txt)$/i.test(f.name) && !/^text\//.test(f.type)) {
        toast.error(`${f.name}: sirf .csv, .tsv ya .txt file`);
        continue;
      }
      if (f.size > MAX_CSV_BYTES) {
        toast.error(`${f.name} 2 MB se bada hai`);
        continue;
      }
      const content = stripCsvHeader(await f.text());
      if (!content.trim()) continue;
      appendText(content);
      added += content.split(/\r?\n/).filter((l) => l.trim()).length;
    }
    if (added) toast.success(`${plural(added, 'line')} file se add hui`);
  };

  const insertSample = () => {
    appendText(SAMPLE_INPUT);
    editorRef.current?.focus();
  };

  const clearAll = () => {
    const prev = text;
    setText('');
    toast.info('Box khaali kar diya', { action: { label: 'Undo', onClick: () => setText(prev) } });
  };

  const onAdd = async () => {
    const sentText = text;
    const rows = parsed.rows;
    if (!rows.length || tooMany) return;
    setAdding(true);
    try {
      const { created, skipped } = await api.createJobs(rows.map(toApiRow));
      // keep only the invalid lines in the box, so they can be fixed and added again
      const keep = new Set(skipped.filter((s) => s.result === 'invalid').map((s) => rows[s.index]?.line));
      const rest = sentText
        .split(/\r?\n/)
        .filter((_, i) => keep.has(i + 1))
        .join('\n');
      setText((cur) => (cur === sentText ? (rest ? `${rest}\n` : '') : cur));

      const msg = skipped.length ? `${created} added · ${skipped.length} skipped` : `${created} added`;
      const tail = keep.size ? ` — ${plural(keep.size, 'galat line')} box me chhodi, theek karke dobara add karo` : '';
      if (created) toast.success(msg + tail);
      else toast.warning(msg + tail);
      if (created) onAdded?.();
    } catch (e) {
      toast.error(e.message || 'Add nahi ho paya');
    } finally {
      setAdding(false);
    }
  };

  const hasText = text.trim().length > 0;
  const summary = shown?.summary;
  const newCount = summary?.new ?? 0;
  const canAdd = fresh && newCount > 0 && !adding;

  return (
    <div>
      <div className="bulk-grid">
        <div className="bulk-main">
          <div className="composer__controls">
            <div className="field">
              <label className="field__label" htmlFor="default-role">
                Default role
              </label>
              <select
                id="default-role"
                className="select"
                value={defaultRole}
                onChange={(e) => setDefaultRole(e.target.value)}
              >
                <option value="">Koi nahi (line me likho)</option>
                {JOB_ROLES.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>
            <span className="spacer" />
            <button type="button" className="btn btn--sm" onClick={insertSample}>
              <Icon name="plus" size={14} /> Sample
            </button>
            {hasText && (
              <button type="button" className="btn btn--sm btn--ghost" onClick={clearAll}>
                Clear
              </button>
            )}
          </div>

          <CodeEditor
            ref={editorRef}
            value={text}
            onChange={setText}
            errorLines={errorLines}
            warnLines={warnLines}
            onDropFiles={onFiles}
            ariaLabel="Companies, ek line me ek"
            placeholder={'Ek line me ek company:\nCompany, email, role, about\n\nSwiggy, careers@swiggy.in, react native\nZomato, , frontend, food delivery app'}
          />

          <FileDrop accept=".csv,.tsv,.txt,text/csv,text/plain" multiple onFiles={onFiles} compact label="CSV upload">
            <span className="dropzone__icon">
              <Icon name="table" size={18} />
            </span>
            <span className="dropzone__text">
              <span className="dropzone__title">CSV yahan drop karo, ya click karke chuno</span>
              <span className="dropzone__sub" style={{ display: 'block' }}>
                Lines box ke end me judengi. “Company, Email, Role, About” header row skip hoti hai.
              </span>
            </span>
          </FileDrop>
        </div>

        <aside className="help-box help-box--inset">
          <h3 className="card__title">Format</h3>
          <p className="card__desc">
            Ek line me ek company: <span className="mono">Company, email, role, about</span>. Email aur about
            optional hain.
          </p>
          <div className="help-box__examples">
            {EXAMPLES.map(([code, note]) => (
              <div className="help-box__ex" key={code}>
                <code>{code}</code>
                <span>{note}</span>
              </div>
            ))}
          </div>
          <dl>
            <dt>Separators</dt>
            <dd>
              <kbd>,</kbd> <kbd>tab</kbd> <kbd>|</kbd> <kbd>;</kbd>
            </dd>
            <dt>Roles</dt>
            <dd>
              fe · frontend · react → <b>Frontend</b>
              <br />
              be · backend · node → <b>Backend</b>
              <br />
              mern · fullstack → <b>MERN</b>
              <br />
              rn · react native → <b>React Native</b>
            </dd>
            <dt>Ek company = ek email</dt>
            <dd>“Swiggy”, “Swiggy Pvt Ltd”, “swiggy.com” aur @swiggy.in sab ek hi company maane jaate hain.</dd>
          </dl>
        </aside>
      </div>

      {hasText && (
        <>
          <div className="preview-head">
            <h2>Preview</h2>
            {loading && <Spinner className="faint" />}
            {summary && !tooMany && <span className="preview-summary">{summaryText(summary)}</span>}
            <div className="add-bar">
              <button type="button" className="btn btn--primary" disabled={!canAdd} onClick={onAdd}>
                {adding ? <Spinner /> : <Icon name="plus" size={15} />}
                {adding ? 'Adding…' : `Add ${plural(newCount, 'company', 'companies')}`}
              </button>
            </div>
          </div>

          {tooMany && (
            <div className="notice notice--error" role="alert">
              <Icon name="alert" />
              <span>
                {parsed.rows.length} lines hain — ek baar me max {MAX_ROWS}. List ko chhote parts me add karo.
              </span>
            </div>
          )}
          {errorMsg && (
            <div className="notice notice--error" role="alert">
              <Icon name="alert" />
              <span>{errorMsg}</span>
            </div>
          )}
          {parsed.headerLines.length > 0 && (
            <p className="faint text-sm" style={{ marginBottom: 8 }}>
              Line {parsed.headerLines.join(', ')}: CSV header — skip kiya.
            </p>
          )}
          {shown?.rows.length > 0 && <PreviewTable rows={shown.rows} stale={loading} />}
        </>
      )}
    </div>
  );
}

function ResultTag({ row }) {
  switch (row.result) {
    case 'new':
      return row.email ? (
        <span className="pill tone-success">✅ Email diya hai</span>
      ) : (
        <span className="pill tone-info">🔍 AI email dhoondega</span>
      );
    case 'duplicate_in_batch':
      return <span className="pill tone-error">❌ Duplicate</span>;
    case 'already_added':
      return <span className="pill tone-warning">⚠️ {alreadyAddedText(row)}</span>;
    default:
      return (
        <span className="pill tone-error">
          ❌ {row.field === 'role' ? 'Role zaroori hai' : row.field === 'email' ? 'Email galat hai' : 'Invalid'}
        </span>
      );
  }
}

/** Extra line under the company for rows that won't be added */
function skipReason(row, rows) {
  if (row.result === 'duplicate_in_batch') {
    const first = rows[row.duplicateOf];
    return first ? `Line ${first.line} (${first.company}) jaisi hi company` : row.message;
  }
  if (row.result === 'already_added') return matchOf(row) ? `Match: ${matchOf(row)}` : '';
  if (row.result === 'invalid') {
    const short = row.field === 'role' ? 'Role zaroori hai' : row.field === 'email' ? 'Email galat hai' : '';
    return row.message !== short ? row.message : '';
  }
  return '';
}

const PreviewTable = memo(function PreviewTable({ rows, stale }) {
  return (
    <div className={`table-wrap table-wrap--stack ${stale ? 'is-stale' : ''}`}>
      <table className="table table--stack">
        <thead>
          <tr>
            <th className="td-num">Line</th>
            <th>Company</th>
            <th>Email</th>
            <th>Role</th>
            <th>Result</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const skipped = r.result !== 'new';
            const reason = skipped ? skipReason(r, rows) : '';
            return (
              <tr key={r.line} className={skipped ? 'is-dim' : ''}>
                <td className="td-num">{r.line}</td>
                <td className="td-main">
                  <span className="cell-company">
                    <span className="cell-company__name">{r.company || '—'}</span>
                  </span>
                  {r.about && (
                    <div className="cell-sub cell-about" title={r.about}>
                      {r.about}
                    </div>
                  )}
                  {reason && <div className={`cell-error ${r.result === 'invalid' ? '' : 'is-warn'}`}>{reason}</div>}
                </td>
                <td data-label="Email">
                  {r.email ? (
                    <span className="email-cell__addr">{r.email}</span>
                  ) : (
                    <span className="ai-pending">{r.result === 'new' ? '— AI dhoondega' : '—'}</span>
                  )}
                </td>
                <td data-label="Role" className="td-nowrap">
                  {r.role ? (
                    <span>
                      {JOB_ROLE_LABEL[r.role] || r.role}
                      {r.roleFromDefault && <span className="faint text-sm"> (default)</span>}
                    </span>
                  ) : (
                    <span className="faint">—</span>
                  )}
                </td>
                <td data-label="Result">
                  <ResultTag row={r} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
});
