import mongoose from 'mongoose';

// Last seen UID per Gmail mailbox, so each message is looked at once.
// Key: user + account + mailbox. A user's own Gmail has their user id; a new account gets its own cursor.
// The shared SMTP_USER inbox (backend/.env) has user = null: messages there are matched to users by messageIds.
const imapStateSchema = new mongoose.Schema(
  {
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    account: { type: String, required: true },
    mailbox: { type: String, required: true },
    uidValidity: { type: String, default: '' },
    lastUid: { type: Number, default: 0 },
    lastInternalDate: { type: Number, default: 0 }, // Gmail API inboxes (mailbox 'gmail-api'): newest message seen, ms
    lastCheckAt: { type: Date },
  },
  { timestamps: true }
);
imapStateSchema.index({ user: 1, account: 1, mailbox: 1 }, { unique: true, name: 'user_account_mailbox' });

export const ImapState = mongoose.model('ImapState', imapStateSchema);
