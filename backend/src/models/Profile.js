import mongoose from 'mongoose';
import { maskEmail } from '../utils/mask.js';
import { encKeyStatus } from '../utils/secretBox.js';
import { env } from '../config/env.js';

const sealedSchema = new mongoose.Schema({ v: Number, iv: String, tag: String, data: String }, { _id: false });

const projectSchema = new mongoose.Schema(
  {
    name: { type: String, trim: true, maxlength: 80, required: true },
    description: { type: String, trim: true, maxlength: 300, default: '' },
  },
  { _id: false }
);

const profileSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    fullName: { type: String, trim: true, maxlength: 80, default: '' },
    senderEmail: { type: String, trim: true, lowercase: true, maxlength: 254, default: '' },
    phone: { type: String, trim: true, maxlength: 30, default: '' },
    portfolio: { type: String, trim: true, maxlength: 300, default: '' },
    github: { type: String, trim: true, maxlength: 300, default: '' },
    linkedin: { type: String, trim: true, maxlength: 300, default: '' },
    summary: { type: String, trim: true, maxlength: 1500, default: '' },
    skills: { type: [String], default: [] },
    projects: { type: [projectSchema], default: [] },
    dailyLimit: { type: Number, default: 400, min: 1, max: 500 },
    gapMinutes: { type: Number, default: 3, min: 1, max: 30 },
    // The Gmail this user sends from and reads replies in (Profile → "Sending Gmail"). Not connected → SMTP_USER
    // (only for SMTP_FALLBACK_USERS). One method at a time: 'google' (Connect with Google) or 'app_password'.
    gmail: {
      method: { type: String, enum: ['', 'app_password', 'google'], default: '' },
      address: { type: String, trim: true, lowercase: true, maxlength: 254, default: '' },
      // the App Password / the Google refresh token, AES-256-GCM encrypted (utils/secretBox.js). select: false → no
      // query returns them unless it asks for '+gmail.passEnc' / '+gmail.tokenEnc' (only services/mailAccount.js
      // does), and toJSON drops them too
      passEnc: { type: sealedSchema, select: false },
      tokenEnc: { type: sealedSchema, select: false },
      scopes: { type: [String], default: undefined }, // Google scopes granted (gmail.send, maybe gmail.readonly)
      repliesEnabled: { type: Boolean }, // Google: gmail.readonly granted → replies are read through the Gmail API
      connectedAt: { type: Date },
      status: { type: String, enum: ['', 'connected', 'auth_failed'], default: '' },
      lastError: { type: String, default: '' }, // short readable reason, never server text
    },
    resume: {
      originalName: String,
      fileName: String, // name on disk — never sent to clients
      size: Number,
      uploadedAt: Date,
    },
  },
  { timestamps: true }
);

profileSchema.methods.toPublic = function toPublic() {
  return {
    fullName: this.fullName,
    senderEmail: this.senderEmail,
    phone: this.phone,
    portfolio: this.portfolio,
    github: this.github,
    linkedin: this.linkedin,
    summary: this.summary,
    skills: [...this.skills],
    projects: this.projects.map((p) => ({ name: p.name, description: p.description })),
    dailyLimit: this.dailyLimit,
    gapMinutes: this.gapMinutes,
    gmail: gmailPublic(this.gmail),
    resumeName: this.resume?.originalName || null,
    resumeSize: this.resume?.size ?? null,
    resumeUploadedAt: this.resume?.uploadedAt || null,
    updatedAt: this.updatedAt,
  };
};

/** 'google' | 'app_password' | '' — profiles connected before `method` existed used an App Password */
export const gmailMethod = (g) => (g?.address ? g.method || 'app_password' : '');

/** What the app may know about the connected Gmail: never a password, a token or their encrypted form */
export function gmailPublic(g) {
  const keyStatus = encKeyStatus();
  const method = gmailMethod(g);
  return {
    connected: Boolean(g?.address),
    method,
    email: maskEmail(g?.address),
    status: g?.address ? g.status || 'connected' : '',
    connectedAt: g?.address ? g.connectedAt || null : null,
    error: g?.address ? g.lastError || '' : '',
    // Google: replies are read only when gmail.readonly was granted ("Show replies in the app")
    repliesEnabled: method === 'google' ? Boolean(g.repliesEnabled) : method === 'app_password',
    keyReady: keyStatus === 'set', // SMTP_ENC_KEY there → "Connect" can work
    keyStatus,
    googleReady: env.GOOGLE_ENABLED && keyStatus === 'set', // "Connect with Google" can work
  };
}

// belt and braces: even a whole profile sent with res.json() never carries the encrypted password
profileSchema.set('toJSON', {
  transform: (_doc, ret) => {
    if (ret.gmail) {
      delete ret.gmail.passEnc;
      delete ret.gmail.tokenEnc;
    }
    if (ret.resume) delete ret.resume.fileName;
    return ret;
  },
});

export const Profile = mongoose.model('Profile', profileSchema);
