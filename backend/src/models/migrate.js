// Startup data fixes. Idempotent: safe to run on every start.
import { Job } from './Job.js';
import { ImapState } from './ImapState.js';
import { Profile } from './Profile.js';

const OLD_UNIQUE = (i) =>
  i.unique && !i.partialFilterExpression && Object.keys(i.key).join() === 'user,companyKey';

/**
 * "Send again" copies share their company with the sent row, so the old unique { user, companyKey } index
 * gives way to a partial one that leaves confirmed copies (allowDuplicate: true) out.
 * Archive was removed: `archived` / `archivedAt` are dropped from every row, so no row stays hidden.
 * → { flagged, droppedOldIndex, unarchived }
 */
export async function migrateJobs() {
  // rows saved before the flag existed → false, so they are covered by the new unique index
  const r = await Job.updateMany(
    { allowDuplicate: { $exists: false } },
    { $set: { allowDuplicate: false } },
    { timestamps: false }, // not an edit: workers compare updatedAt
  );
  let droppedOldIndex = false;
  const indexes = await Job.collection.indexes().catch((err) => {
    if (err?.codeName === 'NamespaceNotFound' || err?.code === 26) return []; // no collection yet
    throw err;
  });
  const old = indexes.find(OLD_UNIQUE);
  if (old) {
    await Job.collection.dropIndex(old.name);
    droppedOldIndex = true;
  }
  await Job.createIndexes();

  // native driver on purpose: the fields are no longer in the schema (Mongoose would drop them from the update),
  // and this must not touch updatedAt
  const archivedFields = { $or: [{ archived: { $exists: true } }, { archivedAt: { $exists: true } }] };
  const unarchived = await Job.collection.countDocuments({ archived: true });
  await Job.collection.updateMany(archivedFields, { $unset: { archived: '', archivedAt: '' } });
  return { flagged: r.modifiedCount, droppedOldIndex, unarchived };
}

const noCollection = (err) => {
  if (err?.codeName === 'NamespaceNotFound' || err?.code === 26) return [];
  throw err;
};

/**
 * Per-user Gmail:
 * - IMAP cursors are keyed by user + account + mailbox now → the old unique { account, mailbox } index goes (old
 *   cursors keep working: they are the shared SMTP_USER inbox, user = null)
 * - the Reply-To option was removed → `replyToProfileEmail` is dropped from profiles
 * → { droppedImapIndex, profilesCleaned }
 */
export async function migrateMail() {
  let droppedImapIndex = false;
  const old = (await ImapState.collection.indexes().catch(noCollection)).find(
    (i) => i.unique && Object.keys(i.key).join() === 'account,mailbox',
  );
  if (old) {
    await ImapState.collection.dropIndex(old.name);
    droppedImapIndex = true;
  }
  await ImapState.createIndexes();
  const r = await Profile.collection.updateMany({ replyToProfileEmail: { $exists: true } }, { $unset: { replyToProfileEmail: '' } });
  return { droppedImapIndex, profilesCleaned: r.modifiedCount };
}
