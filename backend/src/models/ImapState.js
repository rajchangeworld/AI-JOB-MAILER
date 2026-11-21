import mongoose from 'mongoose';

// Last seen UID per Gmail mailbox, so each message is looked at once. Keyed by the Gmail account (SMTP_USER):
// all users share that one mailbox, and messages are matched to users by our stored messageIds.
const imapStateSchema = new mongoose.Schema(
  {
    account: { type: String, required: true },
    mailbox: { type: String, required: true },
    uidValidity: { type: String, default: '' },
    lastUid: { type: Number, default: 0 },
    lastCheckAt: { type: Date },
  },
  { timestamps: true }
);
imapStateSchema.index({ account: 1, mailbox: 1 }, { unique: true });

export const ImapState = mongoose.model('ImapState', imapStateSchema);
