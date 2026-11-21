import mongoose from 'mongoose';

// When a SENT company row is deleted, its send still happened through the same Gmail account: this keeps it in the
// rolling 24h daily-limit count. Only a time and a mode — nothing about the company. Removed by MongoDB after 2 days.
const sendLogSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  sentAt: { type: Date, required: true },
  sentMode: { type: String, enum: ['test', 'live'], required: true },
});
sendLogSchema.index({ user: 1, sentAt: 1 });
sendLogSchema.index({ sentAt: 1 }, { expireAfterSeconds: 2 * 24 * 60 * 60 });

export const SendLog = mongoose.model('SendLog', sendLogSchema);
