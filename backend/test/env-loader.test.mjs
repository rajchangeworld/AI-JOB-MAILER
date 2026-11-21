// .env loader (src/config/envFile.js) + scripts/check-env.mjs, on FAKE files in a temp dir.
// Never reads the real backend/.env.   node test/env-loader.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { keyStatus, loadEnvFile, parseEnvText } from '../src/config/envFile.js';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ajm-env-test-'));
const SECRET = 'tvly-SECRETVALUE123abc';
const GSECRET = 'gsk_GROQSECRET456xyz';

/** Writes a fake <tmp>/<name>/backend/.env (+ optional frontend .env) and returns the backend dir */
function fakeProject(name, backendEnv, frontendEnv) {
  const root = path.join(tmp, name);
  fs.mkdirSync(path.join(root, 'backend'), { recursive: true });
  if (backendEnv !== null) fs.writeFileSync(path.join(root, 'backend', '.env'), backendEnv);
  if (frontendEnv) fs.writeFileSync(path.join(root, '.env'), frontendEnv);
  return path.join(root, 'backend');
}
const load = (text, target = {}) => {
  const f = path.join(tmp, `env-${Math.random().toString(36).slice(2)}`);
  fs.writeFileSync(f, text);
  const loaded = loadEnvFile(f, target);
  return { target, loaded };
};

console.log('── loader');
{
  check(load(`TAVILY_API_KEY=${SECRET}\nTAVILY_API_KEY=\n`).target.TAVILY_API_KEY === SECRET, 'empty line BELOW a real one never blanks it');
  check(load(`TAVILY_API_KEY=\nTAVILY_API_KEY=${SECRET}\n`).target.TAVILY_API_KEY === SECRET, 'empty line ABOVE a real one');
  check(load('A=one\nA=two\nA=\n').target.A === 'two', 'duplicate non-empty → the last non-empty wins');
  const q = load('A="x y"\nB=\'z\'\nC=`w`\nD="has # hash"\nE=val # comment\nF="line\\nbreak"\n').target;
  check(q.A === 'x y' && q.B === 'z' && q.C === 'w' && q.D === 'has # hash' && q.E === 'val' && q.F === 'line\nbreak', 'quotes ("", \'\', ``) removed; # inside quotes kept; inline comment dropped');
  check(load('export A=1\nexport   B = 2\n').target.A === '1' && load('export B = 2').target.B === '2', 'leading "export "');
  const s = load('A = 1\n  B=  2  \nC =3\n').target;
  check(s.A === '1' && s.B === '2' && s.C === '3', 'spaces around "=" and around the line');
  const crlf = load('A=1\r\nB=two\r\n');
  check(crlf.target.A === '1' && crlf.target.B === 'two' && crlf.loaded.parsed.hasCrlf, 'Windows line endings (CRLF): no stray \\r in values');
  const bom = load(`﻿TAVILY_API_KEY=${SECRET}\n`);
  check(bom.target.TAVILY_API_KEY === SECRET && !Object.keys(bom.target).some((k) => k.includes('﻿')) && bom.loaded.parsed.hasBom, 'UTF-8 BOM: the first key is still TAVILY_API_KEY');
  const nl = load(`A=1\nTAVILY_API_KEY=${SECRET}`);
  check(nl.target.TAVILY_API_KEY === SECRET && !nl.loaded.parsed.endsWithNewline, 'no final newline: the last line still loads');
  const empty = load('A=\nA=\n');
  check(empty.target.A === '' && keyStatus('A', empty.loaded, empty.target).status === 'empty', 'only empty lines → key present but empty');
  const shell = load(`A=file\nB=file\nC=file\n`, { A: 'from-shell', B: '' });
  check(shell.target.A === 'from-shell' && shell.target.B === '' && shell.target.C === 'file', 'shell variables win (even empty — that is how `GROQ_API_KEY= npm start` turns AI off)');
  const st = keyStatus('A', shell.loaded, shell.target);
  check(st.status === 'set' && st.source === 'shell' && keyStatus('Z', shell.loaded, shell.target).status === 'missing', 'keyStatus: set / empty / missing + source');
  check(keyStatus('TAVILY_API_KEY', load(`TAVILY_API_KEY=\nTAVILY_API_KEY=${SECRET}\n`).loaded, {}).count === 2, 'keyStatus counts duplicates (for the startup warning)');
  check(loadEnvFile(path.join(tmp, 'does-not-exist')).found === false, 'missing file → found: false (no crash)');
  const kinds = parseEnvText('# c\n\nA=1\nB=\nnot a pair\n').lines.map((l) => l.kind).join();
  check(kinds === 'comment,blank,value,empty,invalid,blank', 'line kinds: comment / blank / value / empty / invalid', kinds);
  const envJs = fs.readFileSync(path.join(BACKEND, 'src/config/env.js'), 'utf8');
  check(/path\.resolve\(ROOT_DIR, '\.env'\)/.test(envJs) && /fileURLToPath\(import\.meta\.url\)/.test(envJs) && !/process\.cwd\(\)/.test(envJs), 'env.js loads <backend>/.env by absolute path from import.meta.url (not cwd)');
}

console.log('\n── scripts/check-env.mjs (fake projects, run from another folder)');
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !['GROQ_API_KEY', 'TAVILY_API_KEY', 'SMTP_USER', 'SMTP_PASS'].includes(k)));
function runCheck(backendDir, extraEnv = {}) {
  const r = spawnSync('node', [path.join(BACKEND, 'scripts/check-env.mjs')], {
    cwd: os.tmpdir(), // not the backend folder
    encoding: 'utf8',
    env: { ...cleanEnv, CHECK_ENV_BACKEND_DIR: backendDir, ...extraEnv },
  });
  const out = r.stdout + r.stderr;
  const leaked = ['SECRETVALUE', 'GROQSECRET', 'SMTPPASSVALUE', '456xyz', '123abc'].filter((s) => out.includes(s));
  return { code: r.status, out, leaked };
}
const line = (out, key) => out.split('\n').find((l) => l.trim().startsWith(`${key}:`)) || '';
const allLeaks = [];
{
  const good = runCheck(fakeProject('good', `# keys\nGROQ_API_KEY=${GSECRET}\nTAVILY_API_KEY=${SECRET}\nSMTP_USER=me@x.com\nSMTP_PASS=SMTPPASSVALUE\nTAVILY_API_KEY=\n`));
  allLeaks.push(...good.leaked);
  check(good.code === 0 && /will load ✓ \(line 3\)/.test(line(good.out, 'TAVILY_API_KEY')) && /will load ✓ \(line 2\)/.test(line(good.out, 'GROQ_API_KEY')), 'good file (+ an empty duplicate below) → both "will load ✓", exit 0');
  check(/TAVILY_API_KEY appears 2 times \(lines 3, 6\) — the app uses the last NON-EMPTY one \(line 3\)/.test(good.out), 'warns about the duplicate and says which line is used');
  check(/\n {2}3 {4}TAVILY_API_KEY +has value/.test(good.out) && /\n {2}6 {4}TAVILY_API_KEY +EMPTY/.test(good.out) && /\n {2}1 {4}comment/.test(good.out), 'per line: number + key + has value / EMPTY / comment');

  const typo = runCheck(fakeProject('typo', `GROQ_API_KEY=${GSECRET}\nTAVILLY_API_KEY=${SECRET}\n`));
  allLeaks.push(...typo.leaked);
  check(typo.code === 1 && /typo\? should be TAVILY_API_KEY/.test(typo.out) && /won't load — line 2 says TAVILLY_API_KEY — rename it to TAVILY_API_KEY/.test(line(typo.out, 'TAVILY_API_KEY')), 'typo TAVILLY_API_KEY → named, exact fix, exit 1');
  const short = runCheck(fakeProject('short', `GROQ_API_KEY=${GSECRET}\nTAVILY_KEY=${SECRET}\n`));
  allLeaks.push(...short.leaked);
  check(/rename it to TAVILY_API_KEY/.test(line(short.out, 'TAVILY_API_KEY')), 'TAVILY_KEY → "rename it to TAVILY_API_KEY"');
  const lower = runCheck(fakeProject('lower', `GROQ_API_KEY=${GSECRET}\ntavily_api_key=${SECRET}\n`));
  allLeaks.push(...lower.leaked);
  check(/rename it to TAVILY_API_KEY/.test(line(lower.out, 'TAVILY_API_KEY')), 'lowercase tavily_api_key → rename hint');

  const commented = runCheck(fakeProject('commented', `GROQ_API_KEY=${GSECRET}\n# TAVILY_API_KEY=${SECRET}\n`));
  allLeaks.push(...commented.leaked);
  check(/line 2 is commented out — remove the #/.test(line(commented.out, 'TAVILY_API_KEY')), 'commented-out key → "remove the #"');

  const spaced = runCheck(fakeProject('spaced', `GROQ_API_KEY=${GSECRET}\nTAVILY API KEY = ${SECRET}\n`));
  allLeaks.push(...spaced.leaked);
  check(/spaces in the key name — should be TAVILY_API_KEY/.test(spaced.out) && /has spaces in the name/.test(line(spaced.out, 'TAVILY_API_KEY')), 'spaces in the key name → warned + fix');

  const noEq = runCheck(fakeProject('noeq', `GROQ_API_KEY=${GSECRET}\nTAVILY_API_KEY ${SECRET}\n`));
  allLeaks.push(...noEq.leaked);
  check(/has TAVILY_API_KEY but no "="/.test(line(noEq.out, 'TAVILY_API_KEY')), 'key without "=" → told to add it');

  const nonl = runCheck(fakeProject('nonl', `GROQ_API_KEY=${GSECRET}\nTAVILY_API_KEY=${SECRET}`));
  allLeaks.push(...nonl.leaked);
  check(nonl.code === 0 && /no newline at the end of the file/.test(nonl.out), 'missing final newline → warning (still loads)');

  const wrong = runCheck(fakeProject('wrongfile', `GROQ_API_KEY=${GSECRET}\n`, `VITE_API_URL=/api\nTAVILY_API_KEY=${SECRET}\n`));
  allLeaks.push(...wrong.leaked);
  check(wrong.code === 1 && /FRONTEND folder has TAVILY_API_KEY on line 2 — wrong file/.test(wrong.out) && /move that line to backend\/\.env/.test(line(wrong.out, 'TAVILY_API_KEY')), 'key in frontend/.env → "wrong file, move it"');

  const allEmpty = runCheck(fakeProject('allempty', `GROQ_API_KEY=${GSECRET}\nTAVILY_API_KEY=\nTAVILY_API_KEY=""\n`));
  allLeaks.push(...allEmpty.leaked);
  check(/every TAVILY_API_KEY line is EMPTY \(line 2, 3\)/.test(line(allEmpty.out, 'TAVILY_API_KEY')), 'only empty lines → says so, with line numbers');

  const shellEmpty = runCheck(fakeProject('shell', `GROQ_API_KEY=${GSECRET}\nTAVILY_API_KEY=${SECRET}\n`), { TAVILY_API_KEY: '' });
  allLeaks.push(...shellEmpty.leaked);
  check(shellEmpty.code === 1 && /your shell exports an EMPTY TAVILY_API_KEY/.test(line(shellEmpty.out, 'TAVILY_API_KEY')) && /unset TAVILY_API_KEY/.test(shellEmpty.out), 'empty TAVILY_API_KEY exported in the shell → "unset TAVILY_API_KEY"');

  const wrongKey = runCheck(fakeProject('wrongkey', `GROQ_API_KEY=${GSECRET}\nTAVILY_API_KEY=${GSECRET}\n`));
  allLeaks.push(...wrongKey.leaked);
  check(/will load ✓ .*doesn't start with "tvly-"/.test(line(wrongKey.out, 'TAVILY_API_KEY')), 'a Groq key pasted as TAVILY_API_KEY → "doesn\'t start with tvly-"');

  const winBom = runCheck(fakeProject('winbom', `﻿GROQ_API_KEY = "${GSECRET}"\r\nexport TAVILY_API_KEY='${SECRET}'\r\n`));
  allLeaks.push(...winBom.leaked);
  check(winBom.code === 0 && /UTF-8 BOM \(handled\) · Windows line endings \(handled\)/.test(winBom.out), 'BOM + CRLF + quotes + export → loads, exit 0');

  const missing = runCheck(fakeProject('missing', null));
  check(missing.code === 1 && /file not found/.test(missing.out), 'no backend/.env → "file not found", exit 1');

  const noTavily = runCheck(fakeProject('notav', `GROQ_API_KEY=${GSECRET}\n`));
  allLeaks.push(...noTavily.leaked);
  check(/no TAVILY_API_KEY line in backend\/\.env\. Add: TAVILY_API_KEY=tvly-…/.test(line(noTavily.out, 'TAVILY_API_KEY')), 'not there at all → "Add: TAVILY_API_KEY=tvly-…"');

  check(allLeaks.length === 0, 'no run printed any value or part of a value', allLeaks.join(', '));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass}/${pass + fail} passed (fake files only)`);
process.exit(fail ? 1 : 0);
