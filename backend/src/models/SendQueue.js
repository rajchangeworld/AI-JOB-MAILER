import mongoose from 'mongoose';

// One per user: the send queue's state, persisted so a restart continues where it stopped.
export const PAUSE_REASONS = ['manual', 'daily_limit', 'smtp_auth', 'gmail_limit', 'no_resume'];

const sendQueueSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    paused: { type: Boolean, default: false },
    pausedReason: { type: String, enum: [null, ...PAUSE_REASONS], default: null },
    pausedUntil: { type: Date, default: null }, // auto-resume time (daily / Gmail limit)
    nextSendAt: { type: Date, default: null }, // earliest time for the next email (gap)
    batchStartedAt: { type: Date, default: null }, // for "Sent 3/25" progress
  },
  { timestamps: true }
);

export const SendQueue = mongoose.model('SendQueue', sendQueueSchema);

/** The user's queue doc, created on first use */
export async function queueFor(userId) {
  return SendQueue.findOneAndUpdate({ user: userId }, { $setOnInsert: { user: userId } }, { upsert: true, returnDocument: 'after' });
}
