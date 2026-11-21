// Bulk "add companies" text → rows for POST /jobs/preview and /jobs/bulk.
// Only splits the text; every rule (valid email, role, duplicates) is checked by the backend.
import { ROLE_ALIASES } from './constants.js';

const SEPARATORS = new Set([',', '\t', '|', ';']);
const HEADER_WORDS = new Set(['company', 'company name', 'name', 'email', 'e-mail', 'email id', 'role', 'position', 'about']);

/** "React Native developer" / "rn" / "Full Stack" → canonical role, or undefined. "auto" is not a role. */
export function normalizeRole(token) {
  const t = String(token || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*\b(developer|dev|engineer|role)$/, '')
    .trim();
  const role = ROLE_ALIASES[t];
  return role === 'auto' ? undefined : role;
}

/** Split on , tab | ; — but keep "quoted, values" together (CSV style) */
function splitLine(line) {
  const parts = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else inQuotes = !inQuotes;
    } else if (!inQuotes && SEPARATORS.has(ch)) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** "Company, Email, Role, About" — a CSV header row, anywhere in the text (CSV files get appended) */
function isHeader(parts) {
  const words = parts.map((p) => p.toLowerCase());
  return words.some((w) => w.startsWith('company')) && words.every((w) => HEADER_WORDS.has(w));
}

/**
 * One company per line:  Company, email, role, about   (email / role / about optional, any order)
 *   - the part with "@" is the email
 *   - the first known role word is the role (frontend, fe, react, backend, node, mern, full stack, rn, …)
 *   - the first other part is the company; everything after that is "about" (it may contain commas)
 * Lines without a role get `defaultRole` (if any) and roleFromDefault = true.
 *
 * @returns {{ rows: Array<{ line, company, email, role, about, roleFromDefault }>, headerLines: number[] }}
 */
export function parseBulkText(text, { defaultRole = '' } = {}) {
  const rows = [];
  const headerLines = [];
  const lines = String(text || '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    const parts = splitLine(raw);
    if (!parts.length) continue;
    if (!raw.includes('@') && isHeader(parts)) {
      headerLines.push(i + 1);
      continue;
    }

    let company = '';
    let email = '';
    let role = '';
    const about = [];
    for (const p of parts) {
      if (!email && p.includes('@') && !/\s/.test(p)) {
        email = p;
        continue;
      }
      const r = !role && normalizeRole(p);
      if (r) {
        role = r;
        continue;
      }
      if (!company) company = p.replace(/\s+/g, ' ');
      else about.push(p);
    }

    rows.push({
      line: i + 1,
      company,
      email,
      role: role || defaultRole,
      about: about.join(', '),
      roleFromDefault: !role && Boolean(defaultRole),
    });
  }
  return { rows, headerLines };
}

/** Drops a leading header row from an uploaded CSV, so it isn't appended to the box */
export function stripCsvHeader(content) {
  const lines = String(content || '').split(/\r?\n/);
  const first = lines.findIndex((l) => l.trim());
  if (first >= 0 && !lines[first].includes('@') && isHeader(splitLine(lines[first]))) lines.splice(first, 1);
  return lines.join('\n');
}
