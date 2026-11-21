import mongoose from 'mongoose';

export const JOB_ROLES = ['frontend', 'backend', 'mern', 'react-native'];

// pending → finding → (not_found | drafting) → drafted → queued → sending → (sent | failed | skipped)
export const JOB_STATUSES = [
  'pending',
  'finding',
  'not_found',
  'drafting',
  'drafted',
  'queued',
  'sending',
  'sent',
  'failed',
  'skipped',
];

// In the send pipeline or already delivered: no edit, delete or reorder
export const LOCKED_STATUSES = ['queued', 'sending', 'sent'];

export const JOB_LIMITS = { company: 120, about: 1000, subject: 300, body: 20000 };

const jobSchema = new mongoose.Schema(
  {
    // Indexed through the compound indexes below (both start with `user`)
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    company: { type: String, required: true, trim: true, maxlength: JOB_LIMITS.company },
    companyKey: { type: String, required: true }, // normalizeCompany(company)
    email: { type: String, lowercase: true, trim: true, default: '' },
    role: { type: String, enum: JOB_ROLES, required: true },
    about: { type: String, maxlength: JOB_LIMITS.about, default: '' }, // optional notes, used in the draft
    status: { type: String, enum: JOB_STATUSES, default: 'pending' },
    order: { type: Number, required: true }, // send order, top to bottom
    subject: { type: String, default: '' },
    body: { type: String, default: '' },
    error: { type: String, default: '' },
    emailSource: { type: String, default: '' }, // 'user' when typed in, else where AI found it
    emailConfidence: { type: String, default: '' },
    sentAt: { type: Date },
    draftedAt: { type: Date }, // last time AI wrote subject/body
    draftModel: { type: String, default: '' },
    draftStale: { type: Boolean, default: false }, // company / role / about changed after drafting
    emailFoundAt: { type: Date }, // when the email finder found `email`
    findCheckedAt: { type: Date }, // last time the email finder finished on this row
    // sending
    queuedAt: { type: Date },
    sentMode: { type: String, enum: ['', 'test', 'live'], default: '' }, // test = went to SEND_TEST_TO
    messageId: { type: String, default: '' }, // for matching replies later
    sendAttempts: { type: Number, default: 0 },
    lastSendError: { type: String, default: '' }, // technical detail; `error` has the short Hinglish reason
    // replies
    hasReply: { type: Boolean, default: false },
    replyCategory: { type: String, default: '' },
    replyThreadId: { type: mongoose.Schema.Types.ObjectId, ref: 'Thread', default: null },
    bouncedAt: { type: Date },
  },
  { timestamps: true }
);

jobSchema.index({ user: 1, companyKey: 1 }, { unique: true }); // one company = one row, ever
jobSchema.index({ user: 1, order: 1 });
jobSchema.index({ status: 1, user: 1 }); // send worker: users with queued rows
jobSchema.index({ user: 1, status: 1, sentAt: 1 }); // rolling 24h sent count
jobSchema.index({ messageId: 1 }, { sparse: true }); // reply matching (In-Reply-To / References)

jobSchema.methods.toPublic = function toPublic() {
  return {
    id: this.id,
    company: this.company,
    email: this.email,
    role: this.role,
    about: this.about,
    status: this.status,
    order: this.order,
    subject: this.subject,
    body: this.body,
    error: this.error,
    emailSource: this.emailSource,
    emailConfidence: this.emailConfidence,
    sentAt: this.sentAt || null,
    draftedAt: this.draftedAt || null,
    draftStale: Boolean(this.draftStale),
    emailFoundAt: this.emailFoundAt || null,
    queuedAt: this.queuedAt || null,
    sentMode: this.sentMode || '',
    sendAttempts: this.sendAttempts || 0,
    hasReply: Boolean(this.hasReply),
    replyCategory: this.replyCategory || '',
    replyThreadId: this.replyThreadId ? String(this.replyThreadId) : null,
    bouncedAt: this.bouncedAt || null,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

export const Job = mongoose.model('Job', jobSchema);
