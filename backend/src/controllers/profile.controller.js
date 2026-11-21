import fs from 'node:fs';
import { Profile } from '../models/Profile.js';
import { assertRealPdf, removeFile, resumePath } from '../middleware/upload.js';
import { ApiError } from '../utils/http.js';
import { maskEmail } from '../utils/mask.js';
import { encKeyStatus } from '../utils/secretBox.js';
import { isEmail, normalizeEmail, parseProfileBody, throwIfErrors } from '../utils/validate.js';
import { GMAIL_MESSAGES, normalizeAppPassword, sealPassword, storedRefreshToken, testGmailLogin } from '../services/mailAccount.js';
import { revokeToken } from '../services/google.js';
import { accountChanged } from '../services/sendWorker.js';

/** The user's profile; created (prefilled from signup) the first time it's needed */
async function getOrCreateProfile(user) {
  const existing = await Profile.findOne({ user: user._id });
  if (existing) return existing;
  try {
    return await Profile.create({ user: user._id, fullName: user.name, senderEmail: user.email });
  } catch (err) {
    if (err.code === 11000) return Profile.findOne({ user: user._id }); // created by a parallel request
    throw err;
  }
}

/** Keeps a readable, safe display name for the uploaded file */
function cleanFileName(name) {
  const base = String(name || 'resume.pdf')
    .split(/[\\/]/)
    .pop()
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f"<>|]/g, '')
    .trim()
    .slice(0, 150);
  return /\.pdf$/i.test(base) ? base : `${base || 'resume'}.pdf`;
}

/** GET /api/profile 🔒 → { profile, profileCompleted } */
export async function getProfile(req, res) {
  const profile = await getOrCreateProfile(req.user);
  res.json({ profile: profile.toPublic(), profileCompleted: req.user.profileCompleted });
}

/**
 * POST|PUT /api/profile 🔒 multipart/form-data (+ optional "resume" PDF)
 * Partial update: only the fields that are sent change.
 */
export async function saveProfile(req, res) {
  const file = req.file;
  try {
    if (file) await assertRealPdf(file);

    const { updates, errors } = parseProfileBody(req.body ?? {});
    const profile = await getOrCreateProfile(req.user);
    // a connected Gmail IS the sender address (and the signature's) — it changes only by connecting another one
    if (profile.gmail?.address) {
      delete updates.senderEmail;
      delete errors.senderEmail;
    }

    // required on the final result, not just on what was sent
    const finalName = 'fullName' in updates ? updates.fullName : profile.fullName;
    const finalSender = 'senderEmail' in updates ? updates.senderEmail : profile.senderEmail;
    if (!finalName && !errors.fullName) errors.fullName = 'Full name is required';
    if (!finalSender && !errors.senderEmail) errors.senderEmail = 'Sender Gmail is required';
    if (!file && !profile.resume?.fileName) errors.resume = 'Resume PDF is required';
    throwIfErrors(errors);

    const oldFile = file ? profile.resume?.fileName : null;
    profile.set(updates);
    if (file) {
      profile.resume = {
        originalName: cleanFileName(file.originalname),
        fileName: file.filename,
        size: file.size,
        uploadedAt: new Date(),
      };
    }
    await profile.save();

    // the new file is safely referenced now → the old one can go
    if (oldFile && oldFile !== file.filename) await removeFile(resumePath(oldFile));

    if (!req.user.profileCompleted) {
      req.user.profileCompleted = true;
      await req.user.save();
    }
    res.json({ profile: profile.toPublic(), profileCompleted: true });
  } catch (err) {
    if (file) await removeFile(file.path); // nothing saved → don't leave the upload behind
    throw err;
  }
}

/** GET /api/profile/resume 🔒 → the user's own PDF, inline */
export async function getResume(req, res, next) {
  const profile = await Profile.findOne({ user: req.user._id });
  if (!profile?.resume?.fileName) throw ApiError.notFound('No resume uploaded yet');

  const filePath = resumePath(profile.resume.fileName);
  try {
    await fs.promises.access(filePath);
  } catch {
    throw ApiError.notFound('Resume file is missing — please upload it again');
  }

  const name = profile.resume.originalName || 'resume.pdf';
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  res.sendFile(
    filePath,
    {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        'Cache-Control': 'private, no-store',
      },
    },
    (err) => err && !res.headersSent && next(err)
  );
}

// ---------------------------------------------------------------- Sending Gmail (Profile)

const CONNECT_WINDOW_MS = 10 * 60_000;
const CONNECT_MAX_TRIES = 5; // Gmail locks an account for a while after many failed logins
const connectTries = new Map(); // userId → [timestamps]

function throttleConnect(userId) {
  const now = Date.now();
  const key = String(userId);
  const recent = (connectTries.get(key) || []).filter((t) => now - t < CONNECT_WINDOW_MS);
  if (recent.length >= CONNECT_MAX_TRIES) {
    throw new ApiError(429, 'Too many tries — wait a few minutes (Gmail blocks an account after many failed logins)');
  }
  recent.push(now);
  connectTries.set(key, recent);
}

/**
 * POST /api/profile/gmail 🔒 { email?, appPassword } → { profile }
 * "Connect & test" (and "Change password": no email = the connected one). Logs in to Gmail SMTP (verify) and IMAP
 * (login) — no email is sent. Only when both work is the App Password saved, AES-256-GCM encrypted. The Gmail then
 * becomes the sender address. The password is never returned, logged or put in an error.
 */
export async function connectGmail(req, res) {
  if (encKeyStatus() !== 'set') throw new ApiError(503, GMAIL_MESSAGES.noKey);
  const profile = await getOrCreateProfile(req.user);
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  const errors = {};
  const email = normalizeEmail(typeof body.email === 'string' && body.email.trim() ? body.email : profile.gmail?.address || '');
  if (!email) errors.email = 'Gmail address is required';
  else if (!isEmail(email)) errors.email = 'Enter a valid email address';
  const pass = normalizeAppPassword(typeof body.appPassword === 'string' ? body.appPassword : '');
  if (!pass) errors.appPassword = 'App Password = 16 letters (spaces are fine) — create one: Google Account → Security → 2-Step Verification → App passwords';
  throwIfErrors(errors);

  throttleConnect(req.user._id);
  const check = await testGmailLogin({ user: email, pass });
  if (!check.ok) {
    console.log(`[gmail] user ${req.user._id} · connect failed (${check.step} ${check.kind}) · ${maskEmail(email)}`);
    // field error on the password box + a code (the frontend shows the message; `code` isn't a field)
    throw new ApiError(check.kind === 'network' ? 502 : 400, check.message, { appPassword: check.message, code: `GMAIL_${check.kind.toUpperCase()}` });
  }

  // one method at a time: a Google connection (refresh token) goes, and is revoked at Google
  const googleToken = await storedRefreshToken(req.user._id);
  await Profile.updateOne(
    { _id: profile._id },
    {
      $set: {
        'gmail.method': 'app_password',
        'gmail.address': email,
        'gmail.passEnc': sealPassword(req.user._id, pass),
        'gmail.connectedAt': new Date(),
        'gmail.status': 'connected',
        'gmail.lastError': '',
        senderEmail: email,
      },
      $unset: { 'gmail.tokenEnc': 1, 'gmail.scopes': 1, 'gmail.repliesEnabled': 1 },
    },
  );
  if (googleToken) await revokeToken(googleToken);
  accountChanged(req.user._id); // the next email uses the new login
  connectTries.delete(String(req.user._id));
  console.log(`[gmail] user ${req.user._id} · connected ${maskEmail(email)} (App Password)`);
  res.json({ profile: (await Profile.findById(profile._id)).toPublic() });
}

/**
 * DELETE /api/profile/gmail 🔒 → { profile }. Google: the grant is revoked at Google first. Then the address and the
 * encrypted password / token are deleted. (Owner → SMTP_USER again; everyone else must connect a Gmail to send.)
 */
export async function disconnectGmail(req, res) {
  const profile = await getOrCreateProfile(req.user);
  const had = profile.gmail?.address;
  let revoked = null;
  if (profile.gmail?.method === 'google') revoked = await revokeToken(await storedRefreshToken(req.user._id));
  await Profile.updateOne({ _id: profile._id }, { $unset: { gmail: 1 } });
  accountChanged(req.user._id);
  if (had) console.log(`[gmail] user ${req.user._id} · disconnected ${maskEmail(had)}${revoked === null ? '' : revoked ? ' · Google access revoked' : ' · Google revoke failed (removed here anyway)'}`);
  res.json({ profile: (await Profile.findById(profile._id)).toPublic() });
}
