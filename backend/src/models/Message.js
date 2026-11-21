import mongoose from 'mongoose';

// A message in a reply thread: their replies ('in') and my emails ('out': the original application + replies sent
// from the app). Text is plain, with quoted history stripped.
const messageSchema = new mongoose.Schema(
  {
    thread: { type: mongoose.Schema.Types.ObjectId, ref: 'Thread', required: true, index: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    direction: { type: String, enum: ['in', 'out'], required: true },
    kind: { type: String, enum: ['original', 'reply', 'inbound'], default: 'inbound' },
    from: { type: String, default: '' },
    fromName: { type: String, default: '' },
    to: { type: String, default: '' },
    replyTo: { type: String, default: '' }, // their Reply-To header, if any (where my answer goes)
    subject: { type: String, default: '' },
    text: { type: String, default: '' },
    date: { type: Date },
    messageId: { type: String, required: true },
    inReplyTo: { type: String, default: '' },
    references: { type: [String], default: [] },
    gmailUid: { type: Number },
    mailbox: { type: String, default: '' },
    isBounce: { type: Boolean, default: false },
    sentMode: { type: String, enum: ['', 'test', 'live'], default: '' }, // replies sent from the app
    messageIdAlt: { type: String, default: '' }, // Gmail API: the Message-ID Gmail actually used, if it replaced ours
    gmailId: { type: String, default: '' }, // Gmail API: Gmail's id (sent replies) / the inbox message's id
  },
  { timestamps: true }
);
messageSchema.index({ user: 1, messageId: 1 }, { unique: true });
messageSchema.index({ user: 1, direction: 1, kind: 1, date: 1 }); // rolling 24h count of app replies

export const Message = mongoose.model('Message', messageSchema);
