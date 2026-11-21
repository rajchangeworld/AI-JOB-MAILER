import fs from 'node:fs';
import { Profile } from '../models/Profile.js';
import { assertRealPdf, removeFile, resumePath } from '../middleware/upload.js';
import { ApiError } from '../utils/http.js';
import { parseProfileBody, throwIfErrors } from '../utils/validate.js';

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
