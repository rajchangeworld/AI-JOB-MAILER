// Bulk "add companies" text → rows for POST /jobs/preview and /jobs/bulk.
// Only splits the text; every rule (valid email, role, duplicates) is checked by the backend.
import { isRoleShortcut, looksLikeRole } from './role.js';

const SEPARATORS = new Set([',', '\t', '|', ';']);
const COLUMN_OF = {
  company: 'company',
  'company name': 'company',
  name: 'company',
  email: 'email',
  'e-mail': 'email',
  'email id': 'email',
  role: 'role',
  position: 'role',
  'job title': 'role',
  title: 'role',
  about: 'about',
};

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const isEmailish = (p) => p.includes('@') && !/\s/.test(p);

/** Split on , tab | ; — but keep "quoted, values" together (CSV style). `keepEmpty` keeps ",," as '' */
function splitLine(line, { keepEmpty = false } = {}) {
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
  const trimmed = parts.map((p) => p.trim());
  return keepEmpty ? trimmed : trimmed.filter(Boolean);
}

/** "Company, Email, Role, About" — a CSV header row, anywhere in the text (CSV files get appended) */
function isHeader(parts) {
  const words = parts.map((p) => p.toLowerCase());
  return words.some((w) => w.startsWith('company')) && words.every((w) => w in COLUMN_OF);
}

/**
 * One line → { company, email, role, about }.
 *  1. "Company, email, role, about" in that order (the email may be left empty: "Zomato, , Flutter Developer, …")
 *     → read by position, so ANY role works ("UI/UX Intern", "SDE-1 Backend", …)
 *  2. any other shape: the part with "@" is the email; an old shortcut (fe, rn, full stack …) anywhere, or a part
 *     after the company / email that reads like a job title ("Flutter Developer"), is the role; the first other
 *     part is the company; the rest is "about"
 */
export function parseLine(raw) {
  const all = splitLine(raw, { keepEmpty: true });
  if (all.length >= 3 && all[0] && !isEmailish(all[0]) && (all[1] === '' || isEmailish(all[1]))) {
    return { company: oneLine(all[0]), email: all[1], role: oneLine(all[2]), about: all.slice(3).filter(Boolean).join(', ') };
  }
  let company = '';
  let email = '';
  let role = '';
  const about = [];
  for (const p of all.filter(Boolean)) {
    if (!email && isEmailish(p)) {
      email = p;
      continue;
    }
    if (!role && (isRoleShortcut(p) || ((company || email) && looksLikeRole(p)))) {
      role = oneLine(p);
      continue;
    }
    if (!company) company = oneLine(p);
    else about.push(p);
  }
  return { company, email, role, about: about.join(', ') };
}

/**
 * One company per line (see parseLine). Lines without a role get `defaultRole` (if any) and roleFromDefault = true.
 * @returns {{ rows: Array<{ line, company, email, role, about, roleFromDefault }>, headerLines: number[] }}
 */
export function parseBulkText(text, { defaultRole = '' } = {}) {
  const rows = [];
  const headerLines = [];
  const lines = String(text || '').split(/\r?\n/);
  const fallback = oneLine(defaultRole);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    const parts = splitLine(raw);
    if (!parts.length) continue;
    if (!raw.includes('@') && isHeader(parts)) {
      headerLines.push(i + 1);
      continue;
    }
    const row = parseLine(raw);
    rows.push({ line: i + 1, ...row, role: row.role || fallback, roleFromDefault: !row.role && Boolean(fallback) });
  }
  return { rows, headerLines };
}

const csvValue = (v) => (/[,\t|;"]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/**
 * An uploaded CSV → lines for the box. With a header row ("Email, Company, Position" in any order) every row is
 * rewritten as "Company, email, role, about", so each column lands in the right place — whatever the role says.
 * Without a header the text is returned as it is.
 */
export function normalizeCsv(content) {
  const lines = String(content || '').split(/\r?\n/);
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) return '';
  const head = splitLine(lines[first], { keepEmpty: true });
  if (lines[first].includes('@') || !isHeader(head.filter(Boolean))) return lines.join('\n');
  const col = {};
  head.forEach((h, i) => {
    const k = COLUMN_OF[h.toLowerCase()];
    if (k && !(k in col)) col[k] = i;
  });
  return lines
    .slice(first + 1)
    .filter((l) => l.trim())
    .map((l) => {
      const cells = splitLine(l, { keepEmpty: true });
      const at = (k) => (k in col ? oneLine(cells[col[k]] || '') : '');
      return [at('company'), at('email'), at('role'), at('about')].map(csvValue).join(', ').replace(/(, )+$/, '');
    })
    .join('\n');
}
