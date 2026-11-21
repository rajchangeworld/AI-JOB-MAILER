import mongoose from 'mongoose';

export const REPLY_CATEGORIES = ['interview', 'positive', 'need_info', 'rejected', 'auto_reply', 'bounce', 'unclassified'];

// One conversation per sent job (only replies that MATCH one of our sent emails are ever stored)
const threadSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    job: { type: mongoose.Schema.Types.ObjectId, ref: 'Job', required: true, unique: true },
    company: { type: String, default: '' },
    role: { type: String, default: '' },
    fromEmail: { type: String, default: '' }, // who replied
    fromName: { type: String, default: '' },
    category: { type: String, enum: REPLY_CATEGORIES, default: 'unclassified' },
    unread: { type: Boolean, default: true },
    archived: { type: Boolean, default: false },
    summary: { type: String, default: '' },
    nextStep: { type: String, default: '' },
    deadline: { type: Date, default: null },
    lastMessageAt: { type: Date },
    // internal: a new reply waits for AI classification (retried after Groq's daily limit / errors)
    classifyPending: { type: Boolean, default: false },
    classifyAttempts: { type: Number, default: 0 },
  },
  { timestamps: true }
);
threadSchema.index({ user: 1, lastMessageAt: -1 });
threadSchema.index({ classifyPending: 1 }, { partialFilterExpression: { classifyPending: true } });

export const Thread = mongoose.model('Thread', threadSchema);
