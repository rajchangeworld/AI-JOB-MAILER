// Startup data fixes. Idempotent: safe to run on every start.
import { Job } from './Job.js';

const OLD_UNIQUE = (i) =>
  i.unique && !i.partialFilterExpression && Object.keys(i.key).join() === 'user,companyKey';

/**
 * "Send again" copies share their company with the sent row, so the old unique { user, companyKey } index
 * gives way to a partial one that leaves confirmed copies (allowDuplicate: true) out.
 * → { flagged, droppedOldIndex }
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
  return { flagged: r.modifiedCount, droppedOldIndex };
}
