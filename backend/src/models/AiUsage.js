import mongoose from 'mongoose';

// Paid-API usage counters, global (not per user): one doc per month per service.
const aiUsageSchema = new mongoose.Schema(
  {
    month: { type: String, required: true }, // 'YYYY-MM' (server local time)
    service: { type: String, required: true }, // 'tavily'
    credits: { type: Number, default: 0 },
  },
  { timestamps: true }
);
aiUsageSchema.index({ month: 1, service: 1 }, { unique: true });

export const AiUsage = mongoose.model('AiUsage', aiUsageSchema);

export const monthKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

/** Midnight on the 1st of next month (server local time) */
export const firstOfNextMonth = (d = new Date()) => new Date(d.getFullYear(), d.getMonth() + 1, 1);

export async function addCredits(service, credits) {
  if (!credits) return;
  const filter = { month: monthKey(), service };
  try {
    await AiUsage.updateOne(filter, { $inc: { credits } }, { upsert: true });
  } catch (err) {
    if (err?.code !== 11000) throw err;
    await AiUsage.updateOne(filter, { $inc: { credits } }); // two first-of-the-month upserts raced
  }
}

export async function creditsThisMonth(service) {
  const doc = await AiUsage.findOne({ month: monthKey(), service }).lean();
  return doc?.credits || 0;
}
