// Adds SMTP_ENC_KEY to backend/.env: 32 random bytes (base64), the key that encrypts the Gmail App Passwords users
// connect in Profile → "Sending Gmail". The value is NEVER printed.
//   npm run gen-key --prefix backend        (from the frontend folder)
// - makes a backup first (backend/.env.bak-<time>, mode 600), writes atomically, keeps every other line as it is
// - SMTP_ENC_KEY already set → changes nothing and says so (a new key would make saved passwords unreadable)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnvText } from '../src/config/envFile.js';
import { encKeyStatus, newEncKey } from '../src/utils/secretBox.js';
import { applyEnvUpdates } from './lib/mailSetup.mjs';

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// tests point this at a temp file; normally backend/.env
const ENV_PATH = process.env.GEN_KEY_ENV_PATH ? path.resolve(process.env.GEN_KEY_ENV_PATH) : path.resolve(BACKEND_DIR, '.env');

let text;
try {
  text = fs.readFileSync(ENV_PATH, 'utf8');
} catch {
  console.error(`✖ backend/.env not found (${ENV_PATH}) — create it first (copy backend/.env.example). Nothing changed.`);
  process.exit(1);
}

const existing = parseEnvText(text).values.SMTP_ENC_KEY;
if (existing) {
  if (encKeyStatus(existing) === 'set') {
    console.log('✓ SMTP_ENC_KEY is already set in backend/.env — nothing changed.');
    console.log('  (Keep it: with a new key, Gmail accounts connected in Profile would have to connect again.)');
    process.exit(0);
  }
  console.error('✖ SMTP_ENC_KEY in backend/.env is not a valid key (it must be 32 bytes, base64) — nothing changed.');
  console.error('  Delete that line, then run this again. Gmail accounts connected with the old value must connect again.');
  process.exit(1);
}
if ('SMTP_ENC_KEY' in process.env && String(process.env.SMTP_ENC_KEY).trim()) {
  console.log('⚠ Your shell exports SMTP_ENC_KEY — the backend uses that one, not the file. Adding one to the file anyway.');
}

const { backupPath, lines } = applyEnvUpdates({
  envPath: ENV_PATH,
  updates: { SMTP_ENC_KEY: newEncKey() },
  comment: '# Encrypts the Gmail App Passwords connected in Profile (npm run gen-key) — keep it, never share it',
});
console.log('✓ SMTP_ENC_KEY added: 32 random bytes (the value is not shown).');
for (const l of lines) console.log(`  ${l}`);
console.log(`  Backup of the previous file: ${path.basename(backupPath)}`);
console.log('  Keep this key: if it changes, Gmail accounts connected in Profile have to connect again.');
console.log('  The backend restarts on its own (nodemon watches .env); otherwise restart it. Then: Profile → Sending Gmail → Connect.');
