import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { env } from '../config/env.js';
import { ApiError } from '../utils/http.js';

export const RESUME_MAX_BYTES = 5 * 1024 * 1024;
const PDF_TYPES = new Set(['application/pdf', 'application/x-pdf']);

fs.mkdirSync(env.UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, env.UPLOAD_DIR),
  // <userId>-<timestamp>.pdf — the user's original name is never used on disk
  filename: (req, _file, cb) => cb(null, `${req.user.id}-${Date.now()}.pdf`),
});

const upload = multer({
  storage,
  limits: { fileSize: RESUME_MAX_BYTES, files: 1, fields: 20, fieldSize: 64 * 1024, parts: 25 },
  fileFilter: (_req, file, cb) => {
    const isPdf = PDF_TYPES.has(file.mimetype) && /\.pdf$/i.test(file.originalname || '');
    if (isPdf) cb(null, true);
    else cb(ApiError.fields({ resume: 'Only PDF files are allowed' }, 'Resume must be a PDF'));
  },
});

/** Optional single "resume" file field; other fields land in req.body */
export const uploadResume = upload.single('resume');

/** Rejects files that are named .pdf but aren't PDFs (checks the "%PDF-" header). */
export async function assertRealPdf(file) {
  const fh = await fs.promises.open(file.path, 'r');
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(5), 0, 5, 0);
    if (bytesRead < 5 || buffer.toString('latin1') !== '%PDF-') {
      throw ApiError.fields({ resume: "This file isn't a valid PDF" }, 'Resume must be a PDF');
    }
  } finally {
    await fh.close();
  }
}

export const resumePath = (fileName) => path.join(env.UPLOAD_DIR, path.basename(fileName));

export async function removeFile(filePath) {
  if (!filePath) return;
  await fs.promises.unlink(filePath).catch((err) => {
    if (err.code !== 'ENOENT') console.warn(`⚠ Could not delete ${filePath}: ${err.message}`);
  });
}
