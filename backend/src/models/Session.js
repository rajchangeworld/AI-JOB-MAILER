import mongoose from 'mongoose';

/**
 * One document per logged-in browser / device.
 * The refresh cookie is "<sessionId>.<secret>"; only sha256(secret) is stored.
 */
const sessionSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    tokenHash: { type: String, required: true },
    // Previous hash, kept briefly after a rotation: two tabs refreshing at the same moment
    // both send the old secret — the loser is answered without tripping reuse detection.
    prevTokenHash: { type: String },
    rotatedAt: { type: Date },
    userAgent: { type: String, maxlength: 300 },
    ip: { type: String, maxlength: 64 },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    lastUsedAt: { type: Date },
  },
  { timestamps: true }
);

// MongoDB deletes the document once expiresAt has passed
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const Session = mongoose.model('Session', sessionSchema);
