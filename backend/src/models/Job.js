import mongoose from 'mongoose';
import { ROLE_MAX, roleTitle } from '../utils/role.js';

// pending → finding → (not_found | drafting) → drafted → queued → sending → (sent | failed | skipped)
// drafting → draft_failed after the automatic retries ran out ("Try again" starts over)
export const JOB_STATUSES = [
  'pending',
  'finding',
  'not_found',
  'drafting',
  'draft_failed',
  'drafted',
  'queued',
  'sending',
  'sent',
  'failed',
  'skipped',
];

// In the send pipeline or already delivered: no edit or reorder
export const LOCKED_STATUSES = ['queued', 'sending', 'sent'];
// On its way out: no delete either (Cancel first). Sent rows can be deleted.
export const BUSY_STATUSES = ['queued', 'sending'];

// Automatic retries (timed on the server through `nextRetryAt`, so a restart doesn't lose them)
export const RETRY_DELAY_MS = 30_000;
export const DRAFT_AUTO_RETRIES = 5; // after the first failed draft; then 'draft_failed'
export const FIND_MAX_TRIES = 3; // the first search + 2 automatic retries
export const FIND_TOTAL_CREDITS = 8; // Tavily credits for all automatic tries of one company together

export const JOB_LIMITS = { company: 120, about: 1000, subject: 300, body: 20000 };

const jobSchema = new mongoose.Schema(
  {
    // Indexed through the compound indexes below (both start with `user`)
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    company: { type: String, required: true, trim: true, maxlength: JOB_LIMITS.company },
    companyKey: { type: String, required: true }, // normalizeCompany(company)
    email: { type: String, lowercase: true, trim: true, default: '' },
    role: { type: String, required: true, trim: true, maxlength: ROLE_MAX }, // free text, used as written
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
    sentFrom: { type: String, lowercase: true, trim: true, default: '' }, // the Gmail it went out from ('' = SMTP_USER, before this field)
    messageId: { type: String, default: '' }, // for matching replies later (our Message-ID)
    messageIdAlt: { type: String, default: '' }, // Gmail API: the Message-ID Gmail actually used, if it replaced ours
    gmailId: { type: String, default: '' }, // Gmail API: Gmail's id of the sent message
    sendAttempts: { type: Number, default: 0 },
    lastSendError: { type: String, default: '' }, // technical detail; `error` has the short readable reason
    // replies
    draftEdited: { type: Boolean, default: false }, // subject/body changed by hand since the last AI draft
    // "Send again": a confirmed copy of a sent row; ONLY these skip the one-email-per-company check
    allowDuplicate: { type: Boolean, default: false },
    copyOf: { type: mongoose.Schema.Types.ObjectId, ref: 'Job', default: null },
    dupConfirmedAt: { type: Date }, // when the user confirmed "Send again"
    // automatic retries: draft failures (status pending) and email not found (status not_found)
    nextRetryAt: { type: Date, default: null },
    draftAttempts: { type: Number, default: 0 }, // failed drafts in a row (automatic cycle)
    findAttempts: { type: Number, default: 0 }, // searches done for this row
    findCredits: { type: Number, default: 0 }, // Tavily credits spent on this row
    findQueries: { type: [String], default: [] }, // searches already run → a retry never repeats one
    findDomain: { type: String, default: '' }, // official domain found by an earlier search (reused, saves credits)
    findManual: { type: Boolean, default: false }, // the running search came from "Find again" (no auto-retry after it)
    hasReply: { type: Boolean, default: false },
    replyCategory: { type: String, default: '' },
    replyThreadId: { type: mongoose.Schema.Types.ObjectId, ref: 'Thread', default: null },
    bouncedAt: { type: Date },
  },
  { timestamps: true }
);

// One company = one row — except confirmed "Send again" copies (allowDuplicate: true), which are left out of it.
// (Replaces the old unique { user, companyKey } index; migrateJobs() drops that one on startup.)
jobSchema.index(
  { user: 1, companyKey: 1, allowDuplicate: 1 },
  { unique: true, partialFilterExpression: { allowDuplicate: false }, name: 'one_row_per_company' },
);
jobSchema.index({ nextRetryAt: 1 }, { partialFilterExpression: { nextRetryAt: { $type: 'date' } } }); // retry worker
jobSchema.index({ user: 1, order: 1 });
jobSchema.index({ status: 1, user: 1 }); // send worker: users with queued rows
jobSchema.index({ user: 1, status: 1, sentAt: 1 }); // rolling 24h sent count
jobSchema.index({ messageId: 1 }, { sparse: true }); // reply matching (In-Reply-To / References)

jobSchema.methods.toPublic = function toPublic() {
  return {
    id: this.id,
    company: this.company,
    email: this.email,
    role: roleTitle(this.role),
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
    draftEdited: Boolean(this.draftEdited),
    allowDuplicate: Boolean(this.allowDuplicate),
    copyOf: this.copyOf ? String(this.copyOf) : null,
    nextRetryAt: this.nextRetryAt || null,
    draftAttempts: this.draftAttempts || 0,
    findAttempts: this.findAttempts || 0,
    hasReply: Boolean(this.hasReply),
    replyCategory: this.replyCategory || '',
    replyThreadId: this.replyThreadId ? String(this.replyThreadId) : null,
    bouncedAt: this.bouncedAt || null,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
  };
};

export const Job = mongoose.model('Job', jobSchema);
