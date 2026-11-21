// backend/.env parser shared by the app (config/env.js), scripts/check-env.mjs and the tests.
// Forgiving on purpose: UTF-8 BOM, CRLF / CR line endings, a leading "export ", spaces around "=",
// surrounding quotes, inline "# comments" after unquoted values, no final newline.
// Duplicate keys: the LAST NON-EMPTY value wins — an empty `KEY=` line never blanks a real value.
// Nothing here ever prints or logs a value.
import fs from 'node:fs';

const KEY_LINE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/;

/** Value text → the value, with matching quotes removed and inline comments dropped */
function cleanValue(raw) {
  const v = raw.trim();
  const q = v[0];
  if ((q === '"' || q === "'" || q === '`') && v.length >= 2) {
    const end = v.indexOf(q, 1);
    if (end > 0) {
      const inner = v.slice(1, end);
      return q === '"' ? inner.replace(/\\n/g, '\n').replace(/\\"/g, '"') : inner;
    }
  }
  return v.replace(/\s+#.*$/, '').trim(); // "value # comment" → "value"
}

/**
 * @returns {{
 *   lines: Array<{ line: number, kind: 'blank'|'comment'|'value'|'empty'|'invalid', key?: string }>,
 *   values: Record<string, string>,      // last non-empty value per key ('' if every line was empty)
 *   occurrences: Record<string, number[]>, // line numbers per key
 *   hasBom: boolean, hasCrlf: boolean, endsWithNewline: boolean
 * }}
 */
export function parseEnvText(text) {
  let src = String(text ?? '');
  const hasBom = src.charCodeAt(0) === 0xfeff;
  if (hasBom) src = src.slice(1);
  const hasCrlf = /\r\n/.test(src);
  const endsWithNewline = src === '' || /[\r\n]$/.test(src);

  const lines = [];
  const values = {};
  const occurrences = {};
  src.split(/\r\n|\r|\n/).forEach((rawLine, i) => {
    const line = i + 1;
    const t = rawLine.trim();
    if (!t) return lines.push({ line, kind: 'blank' });
    if (t.startsWith('#')) return lines.push({ line, kind: 'comment' });
    const m = KEY_LINE.exec(t);
    if (!m) return lines.push({ line, kind: 'invalid' });
    const key = m[1];
    const value = cleanValue(m[2]);
    (occurrences[key] ||= []).push(line);
    lines.push({ line, kind: value ? 'value' : 'empty', key });
    if (value) values[key] = value;
    else if (!(key in values)) values[key] = '';
  });
  return { lines, values, occurrences, hasBom, hasCrlf, endsWithNewline };
}

/**
 * Reads `filePath` and copies its values into `target` for keys the shell has NOT already set
 * (a variable exported in the shell — even an empty one — wins, so `GROQ_API_KEY= npm start` turns AI off).
 * @returns {{ found: boolean, path: string, parsed?: object, fromShell: Set<string> }}
 */
export function loadEnvFile(filePath, target = process.env) {
  const fromShell = new Set(Object.keys(target));
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { found: false, path: filePath, fromShell };
  }
  const parsed = parseEnvText(text);
  for (const [key, value] of Object.entries(parsed.values)) {
    if (!fromShell.has(key)) target[key] = value;
  }
  return { found: true, path: filePath, parsed, fromShell };
}

/** 'set' | 'empty' | 'missing' for one key, where it came from, and how often the file defines it */
export function keyStatus(key, loaded, target = process.env) {
  const count = loaded.parsed?.occurrences[key]?.length || 0;
  if (loaded.fromShell.has(key)) {
    return { key, status: String(target[key]).trim() ? 'set' : 'empty', source: 'shell', count };
  }
  if (!(key in (loaded.parsed?.values || {}))) return { key, status: 'missing', source: 'file', count };
  return { key, status: loaded.parsed.values[key].trim() ? 'set' : 'empty', source: 'file', count };
}
