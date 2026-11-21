import mongoose from 'mongoose';
import { Job, JOB_LIMITS, JOB_STATUSES, LOCKED_STATUSES } from '../models/Job.js';
import { ApiError } from '../utils/http.js';
import { companyFromEmail, emailDomain, normalizeCompany, normalizeRole } from '../utils/normalizeCompany.js';
import { isEmail, normalizeEmail, throwIfErrors } from '../utils/validate.js';
import { draftNow, enqueue, getAiStatus } from '../services/draftWorker.js';
import { enqueue as enqueueFind, getFinderStatus } from '../services/findWorker.js';
import * as sender from '../services/sendWorker.js';

const MAX_ROWS = 500;

const LOCKED_REASON = {
  queued: 'email queue me hai',
  sending: 'email abhi bheja ja raha hai',
  sent: 'email ja chuka hai',
};

/** Only strings and numbers count as text — objects/arrays in the body become '' */
const text = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
const oneLine = (v) => text(v).replace(/\s+/g, ' ').trim();
const isObjectId = (id) => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id);

const roleError = (input) => (input ? `Role zaroori hai — "${input}" samajh nahi aaya` : 'Role zaroori hai');
const tooLong = (label, max) => `${label} max ${max} characters`;

// ---------------------------------------------------------------- rows + duplicate checks

/**
 * One incoming row → normalized fields.
 * `error`     the company can't be identified (bad email / no name) → checked before duplicates
 * `lateError` role / about problems → checked after duplicates (fixing them wouldn't help a duplicate)
 */
function parseRow(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const email = normalizeEmail(text(r.email));
  const emailOk = !email || isEmail(email);
  const roleInput = oneLine(r.role);
  const about = text(r.about).trim();
  let company = oneLine(r.company);
  if (!company && email && emailOk) company = companyFromEmail(email);

  const row = {
    company,
    email,
    role: normalizeRole(roleInput),
    about,
    companyKey: normalizeCompany(company),
    domain: emailOk ? emailDomain(email) : '',
  };

  if (!emailOk) row.error = { field: 'email', message: 'Email galat hai' };
  else if (!company) {
    row.error = {
      field: 'company',
      message: email ? 'Personal email hai — company ka naam bhi likho' : 'Company name zaroori hai',
    };
  } else if (company.length > JOB_LIMITS.company) {
    row.error = { field: 'company', message: tooLong('Company name', JOB_LIMITS.company) };
  } else if (!row.companyKey) row.error = { field: 'company', message: 'Company name sahi nahi lag raha' };
  else if (!row.role) row.lateError = { field: 'role', message: roleError(roleInput) };
  else if (about.length > JOB_LIMITS.about) {
    row.lateError = { field: 'about', message: tooLong('"Company ke baare me"', JOB_LIMITS.about) };
  }
  return row;
}

/** Companies already taken, by normalized name, exact email and (non-free) email domain */
function createIndex() {
  const maps = { company: new Map(), email: new Map(), domain: new Map() };
  const put = (map, key, item) => key && !map.has(key) && map.set(key, item);
  return {
    add(row, item) {
      put(maps.company, row.companyKey, item);
      put(maps.email, row.email, item);
      put(maps.domain, row.domain, item);
    },
    /** → { item, by: 'company' | 'email' | 'domain', value } or null */
    match(row) {
      for (const [by, value] of [
        ['company', row.companyKey],
        ['email', row.email],
        ['domain', row.domain],
      ]) {
        if (value && maps[by].has(value)) return { item: maps[by].get(value), by, value };
      }
      return null;
    },
  };
}

/** The user's saved rows (any status, minus `excludeId`), indexed for duplicate checks */
async function savedIndex(userId, excludeId) {
  const filter = { user: userId };
  if (excludeId) filter._id = { $ne: excludeId };
  const saved = await Job.find(filter).select('company companyKey email status sentAt').sort({ order: 1, _id: 1 }).lean();
  const index = createIndex();
  for (const j of saved) index.add({ companyKey: j.companyKey, email: j.email, domain: emailDomain(j.email) }, j);
  return index;
}

const via = ({ by, value }) => (by === 'email' ? ' (same email)' : by === 'domain' ? ` (@${value})` : '');

function alreadyAddedMessage(hit) {
  return `Pehle se list me hai — ${hit.item.company}${via(hit)}`;
}

function duplicateMessage(hit) {
  const n = hit.item.index + 1;
  if (hit.by === 'email') return `Duplicate — row ${n} me yahi email hai`;
  if (hit.by === 'domain') return `Duplicate — row ${n} (${hit.item.company}) me bhi @${hit.value} hai`;
  return `Duplicate — row ${n} me "${hit.item.company}" pehle se hai`;
}

/**
 * Same checks for /preview and /bulk. Nothing is saved here.
 * A row only "claims" its company in the batch when it will actually be added, so
 * "Razorpay" (no role) followed by "Razorpay, frontend" adds the second one.
 */
async function classify(userId, rows) {
  const saved = await savedIndex(userId);
  const batch = createIndex();
  const fresh = []; // { index, row } for rows that will be added
  const summary = { new: 0, withEmail: 0, withoutEmail: 0, duplicates: 0, alreadyAdded: 0, invalid: 0, roleMissing: 0 };

  const results = rows.map((raw, index) => {
    const row = parseRow(raw);
    const out = { index, company: row.company, email: row.email, role: row.role, about: row.about };
    const invalid = ({ field, message }) => {
      summary.invalid++;
      if (field === 'role') summary.roleMissing++;
      return { ...out, result: 'invalid', field, message };
    };

    if (row.error) return invalid(row.error);

    const old = saved.match(row);
    if (old) {
      summary.alreadyAdded++;
      return {
        ...out,
        result: 'already_added',
        message: alreadyAddedMessage(old),
        existingCompany: old.item.company,
        existingStatus: old.item.status,
        existingSentAt: old.item.sentAt || null,
      };
    }

    const dup = batch.match(row);
    if (dup) {
      summary.duplicates++;
      return { ...out, result: 'duplicate_in_batch', message: duplicateMessage(dup), duplicateOf: dup.item.index };
    }

    if (row.lateError) return invalid(row.lateError);

    batch.add(row, { index, company: row.company });
    fresh.push({ index, row });
    summary.new++;
    if (row.email) summary.withEmail++;
    else summary.withoutEmail++;
    return { ...out, result: 'new', message: row.email ? 'Email diya hai' : 'AI email dhoondega' };
  });

  return { results, summary, fresh };
}

function readRows(body, { allowEmpty = false } = {}) {
  const rows = body?.rows;
  if (!Array.isArray(rows)) throw ApiError.badRequest('Send { rows: [{ company, email, role, about }] }');
  if (rows.length > MAX_ROWS) {
    throw ApiError.badRequest(`Ek baar me max ${MAX_ROWS} companies — list ko chhote parts me add karo`);
  }
  if (!allowEmpty && !rows.length) throw ApiError.badRequest('Koi company nahi bheji');
  return rows;
}

const isDuplicateKeyError = (err) =>
  err?.code === 11000 ||
  (Array.isArray(err?.writeErrors) &&
    err.writeErrors.length > 0 &&
    err.writeErrors.every((e) => (e.code ?? e.err?.code) === 11000));

// ---------------------------------------------------------------- single-row helpers

async function findOwnJob(req) {
  const { id } = req.params;
  const job = isObjectId(id) ? await Job.findOne({ _id: id, user: req.user._id }) : null;
  if (!job) throw ApiError.notFound('Ye company list me nahi mili — page refresh karo');
  return job;
}

function assertUnlocked(job, verb) {
  if (LOCKED_STATUSES.includes(job.status)) {
    throw ApiError.conflict(`${job.company}: ${LOCKED_REASON[job.status]} — isliye ${verb} nahi kar sakte`);
  }
}

const STATUS_CHANGED = 'Is company ka status abhi badla hai — page refresh karke dobara try karo';

// ---------------------------------------------------------------- handlers

/** POST /api/jobs/preview 🔒 { rows } → { rows: [{ ...row, result, message, … }], summary }. Saves nothing. */
export async function previewJobs(req, res) {
  const rows = readRows(req.body, { allowEmpty: true });
  const { results, summary } = await classify(req.user._id, rows);
  res.json({ rows: results, summary });
}

/** POST /api/jobs/bulk 🔒 { rows } → 201 { created, jobs, skipped } */
export async function bulkCreate(req, res) {
  const userId = req.user._id;
  const rows = readRows(req.body);
  const { results, fresh } = await classify(userId, rows);

  // New rows go to the bottom, in the order given
  const last = await Job.findOne({ user: userId }).sort({ order: -1 }).select('order').lean();
  let order = last?.order ?? 0;
  const docs = fresh.map(({ row }) => ({
    _id: new mongoose.Types.ObjectId(),
    user: userId,
    company: row.company,
    companyKey: row.companyKey,
    email: row.email,
    emailSource: row.email ? 'user' : '',
    role: row.role,
    about: row.about,
    status: 'pending',
    order: ++order,
  }));

  if (docs.length) {
    try {
      await Job.insertMany(docs, { ordered: false });
    } catch (err) {
      // A parallel request saved the same company first (unique index) → keep the rows that got in
      if (!isDuplicateKeyError(err)) throw err;
    }
  }

  // Automatic: rows with an email get drafted, rows without one go to the email finder
  const withEmail = docs.filter((d) => d.email).map((d) => d._id);
  const withoutEmail = docs.filter((d) => !d.email).map((d) => d._id);
  try {
    if (withEmail.length) await enqueue(userId, withEmail);
    if (withoutEmail.length) await enqueueFind(userId, withoutEmail);
  } catch (err) {
    console.error(`✖ could not queue AI work: ${err.message}`); // rows stay 'pending'; "Dobara try karo" works
  }

  const jobs = docs.length
    ? await Job.find({ user: userId, _id: { $in: docs.map((d) => d._id) } }).sort({ order: 1 })
    : [];
  const savedIds = new Set(jobs.map((j) => j.id));

  const skipped = results
    .filter((r) => r.result !== 'new')
    .map((r) => ({
      index: r.index,
      company: r.company,
      result: r.result,
      message: r.message,
      ...(r.field && { field: r.field }),
      ...(r.existingStatus && { existingStatus: r.existingStatus, existingSentAt: r.existingSentAt }),
    }));
  fresh.forEach(({ index, row }, i) => {
    if (!savedIds.has(String(docs[i]._id))) {
      skipped.push({ index, company: row.company, result: 'already_added', message: 'Pehle se list me hai' });
    }
  });
  skipped.sort((a, b) => a.index - b.index);

  res.status(jobs.length ? 201 : 200).json({ created: jobs.length, jobs: jobs.map((j) => j.toPublic()), skipped });
}

/** GET /api/jobs 🔒 ?status=pending,not_found → { jobs } in send order */
export async function listJobs(req, res) {
  const filter = { user: req.user._id };
  if (req.query.status) {
    const statuses = [req.query.status]
      .flat()
      .join(',')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const bad = statuses.find((s) => !JOB_STATUSES.includes(s));
    if (bad) throw ApiError.badRequest(`Unknown status "${bad}"`);
    if (statuses.length) filter.status = { $in: statuses };
  }
  const jobs = await Job.find(filter).sort({ order: 1, _id: 1 });
  res.json({ jobs: jobs.map((j) => j.toPublic()) });
}

/** GET /api/jobs/stats 🔒 → { total, pending, finding, …, skipped } */
export async function getStats(req, res) {
  const groups = await Job.aggregate([
    { $match: { user: req.user._id } },
    { $group: { _id: '$status', n: { $sum: 1 } } },
  ]);
  const stats = { total: 0, ...Object.fromEntries(JOB_STATUSES.map((s) => [s, 0])) };
  for (const g of groups) {
    if (g._id in stats) stats[g._id] = g.n;
    stats.total += g.n;
  }
  // "Sent" on the dashboard = real sends; test sends are counted separately
  const [sentLive, sentTest] = await Promise.all([
    Job.countDocuments({ user: req.user._id, status: 'sent', sentMode: { $ne: 'test' } }),
    Job.countDocuments({ user: req.user._id, status: 'sent', sentMode: 'test' }),
  ]);
  res.json({ ...stats, sentLive, sentTest });
}

// ---------------------------------------------------------------- sending

const flag = (v) => v === true || v === 1 || v === '1' || v === 'true';

/** GET /api/jobs/send-preview?includeLow=0|1 🔒 → what "Send all drafts" would do */
export async function sendPreview(req, res) {
  res.json(await sender.previewSend(req.user._id, { includeLow: flag(req.query.includeLow) }));
}

/** POST /api/jobs/send 🔒 { ids?, includeLow? } → { queued, status }. drafted → queued, top-to-bottom. */
export async function startSend(req, res) {
  const { ids, includeLow } = req.body || {};
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 5000)) throw ApiError.badRequest('ids must be a list of job ids');
  res.json(await sender.startSending(req.user._id, { ids, includeLow: flag(includeLow) }));
}

/** GET /api/jobs/queue-status 🔒 */
export async function queueStatus(req, res) {
  res.json(await sender.getQueueStatus(req.user._id));
}

/** POST /api/jobs/queue/pause 🔒 → status */
export async function pauseSending(req, res) {
  res.json(await sender.pauseQueue(req.user._id));
}

/** POST /api/jobs/queue/resume 🔒 → status (409 with the reason when it can't resume yet) */
export async function resumeSending(req, res) {
  res.json(await sender.resumeQueue(req.user._id));
}

/** POST /api/jobs/:id/cancel 🔒 queued → drafted → { job } */
export async function cancelJob(req, res) {
  const job = await findOwnJob(req);
  res.json({ job: (await sender.cancelQueued(job)).toPublic() });
}

/** POST /api/jobs/:id/retry 🔒 failed → queued → { job } */
export async function retryJob(req, res) {
  const job = await findOwnJob(req);
  res.json({ job: (await sender.retryFailed(job)).toPublic() });
}

/** POST /api/jobs/reset-test-sends 🔒 → { reset } (TEST-mode sent rows → drafted) */
export async function resetTestSends(req, res) {
  res.json(await sender.resetTestSends(req.user._id));
}

/**
 * PATCH /api/jobs/reorder 🔒 { ids } → { jobs }
 * `ids` = movable rows in their new order (all of them, or a subset). Those rows swap positions among
 * themselves; queued / sending / sent rows and rows not listed keep their place.
 */
export async function reorderJobs(req, res) {
  const userId = req.user._id;
  const ids = req.body?.ids;
  if (!Array.isArray(ids) || !ids.length) throw ApiError.badRequest('Send { ids: [jobId, …] } in the new order');
  if (!ids.every(isObjectId)) throw ApiError.badRequest('ids me koi galat id hai');
  if (new Set(ids).size !== ids.length) throw ApiError.badRequest('ids me ek hi row do baar hai');

  const all = await Job.find({ user: userId }).select('company status order').sort({ order: 1, _id: 1 }).lean();
  const byId = new Map(all.map((j) => [String(j._id), j]));
  if (ids.some((id) => !byId.has(id))) throw ApiError.notFound('Kuch rows list me nahi mili — page refresh karo');
  const locked = ids.map((id) => byId.get(id)).find((j) => LOCKED_STATUSES.includes(j.status));
  if (locked) throw ApiError.conflict(`${locked.company}: ${LOCKED_REASON[locked.status]} — isliye move nahi hogi`);

  // Number every row 1..N as it is now, then hand the listed rows' positions out in the new sequence
  const position = new Map(all.map((j, i) => [String(j._id), i + 1]));
  const slots = ids.map((id) => position.get(id)).sort((a, b) => a - b);
  ids.forEach((id, i) => position.set(id, slots[i]));
  const listed = new Set(ids);

  const ops = all
    .filter((j) => j.order !== position.get(String(j._id)))
    .map((j) => ({
      updateOne: {
        filter: listed.has(String(j._id))
          ? { _id: j._id, user: userId, status: { $nin: LOCKED_STATUSES } }
          : { _id: j._id, user: userId },
        update: { $set: { order: position.get(String(j._id)) } },
        timestamps: false,
      },
    }));
  if (ops.length) await Job.bulkWrite(ops, { ordered: false });

  const jobs = await Job.find({ user: userId }).sort({ order: 1, _id: 1 });
  res.json({ jobs: jobs.map((j) => j.toPublic()) });
}

/**
 * PATCH /api/jobs/:id 🔒 { company?, email?, role?, about?, subject?, body? } → { job }
 * 409 while queued / sending / sent, or if the new company / email is already in the list.
 */
export async function updateJob(req, res) {
  const job = await findOwnJob(req);
  assertUnlocked(job, 'edit');

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const has = (k) => Object.hasOwn(body, k);
  const updates = {};
  const errors = {};

  if (has('company')) {
    const company = oneLine(body.company);
    if (!company) errors.company = 'Company name zaroori hai';
    else if (company.length > JOB_LIMITS.company) errors.company = tooLong('Company name', JOB_LIMITS.company);
    else if (!normalizeCompany(company)) errors.company = 'Company name sahi nahi lag raha';
    else updates.company = company;
  }
  if (has('email')) {
    const email = normalizeEmail(text(body.email));
    if (email && !isEmail(email)) errors.email = 'Email galat hai';
    else updates.email = email;
  }
  if (has('role')) {
    const input = oneLine(body.role);
    const role = normalizeRole(input);
    if (!role) errors.role = roleError(input);
    else updates.role = role;
  }
  if (has('about')) {
    const about = text(body.about).trim();
    if (about.length > JOB_LIMITS.about) errors.about = tooLong('"Company ke baare me"', JOB_LIMITS.about);
    else updates.about = about;
  }
  if (has('subject')) {
    const subject = oneLine(body.subject);
    if (subject.length > JOB_LIMITS.subject) errors.subject = tooLong('Subject', JOB_LIMITS.subject);
    else updates.subject = subject;
  }
  if (has('body')) {
    const draft = text(body.body);
    if (draft.length > JOB_LIMITS.body) errors.body = tooLong('Email body', JOB_LIMITS.body);
    else updates.body = draft;
  }
  throwIfErrors(errors);
  if (!Object.keys(updates).length) return res.json({ job: job.toPublic() });

  const nextCompany = updates.company ?? job.company;
  const nextEmail = updates.email ?? job.email;
  const emailChanged = nextEmail !== job.email;

  // One company = one email: the new name / email must not match any OTHER row
  if (nextCompany !== job.company || emailChanged) {
    const row = { companyKey: normalizeCompany(nextCompany), email: nextEmail, domain: emailDomain(nextEmail) };
    const hit = (await savedIndex(req.user._id, job._id)).match(row);
    if (hit) {
      throw ApiError.conflict(
        `${hit.item.company} pehle se list me hai${via(hit)} — ek company ko ek hi email jayega`
      );
    }
  }

  const set = { ...updates };
  if ('company' in updates) set.companyKey = normalizeCompany(updates.company);
  if (emailChanged) {
    set.emailSource = nextEmail ? 'user' : ''; // a typed email replaces whatever AI found
    set.emailConfidence = '';
  }

  // What the draft was written from
  const draftInputChanged =
    ('company' in updates && updates.company !== job.company) ||
    ('role' in updates && updates.role !== job.role) ||
    ('about' in updates && updates.about !== job.about);
  const textEdited =
    ('subject' in updates && updates.subject !== job.subject) || ('body' in updates && updates.body !== job.body);

  let draftAfter = false;
  let findAfter = false;
  if (['not_found', 'pending', 'finding', 'skipped'].includes(job.status) && emailChanged && nextEmail) {
    set.status = 'pending'; // the same row goes back into the pipeline (an in-flight find is discarded) …
    set.error = '';
    set.emailFoundAt = null;
    draftAfter = true; // … and gets drafted right away
  } else if (job.status === 'drafting' || job.status === 'finding') {
    // the in-flight draft / search used the old values: it will be discarded, so start again
    set.status = 'pending';
    set.error = '';
    draftAfter = Boolean(nextEmail);
    findAfter = !nextEmail;
  } else if (job.status === 'pending' && emailChanged && !nextEmail) {
    set.error = '';
    findAfter = true; // email removed → let the finder look for one
  } else if (job.status === 'drafted') {
    if (textEdited) set.draftStale = false; // the user wrote the text themselves
    else if (draftInputChanged) set.draftStale = true; // keep the draft, suggest Regenerate
  }

  let updated;
  try {
    // status in the filter: if the row moved on (e.g. got queued) since we read it, nothing changes
    updated = await Job.findOneAndUpdate(
      { _id: job._id, user: req.user._id, status: job.status },
      { $set: set },
      { returnDocument: 'after', runValidators: true }
    );
  } catch (err) {
    if (err?.code === 11000) throw ApiError.conflict('Ye company pehle se list me hai — ek company ko ek hi email jayega');
    throw err;
  }
  if (!updated) throw ApiError.conflict(STATUS_CHANGED);

  if (draftAfter || findAfter) {
    try {
      await (draftAfter ? enqueue : enqueueFind)(req.user._id, [updated.id]);
      updated = (await Job.findById(updated._id)) || updated;
    } catch (err) {
      console.error(`✖ could not queue AI work: ${err.message}`);
    }
  }
  res.json({ job: updated.toPublic() });
}

/**
 * POST /api/jobs/process 🔒 { ids? } → { finding, drafting, started, message? }
 * Pending rows without an email → email finder; with an email → drafter. No ids = all pending rows.
 */
export async function processJobs(req, res) {
  const ids = req.body?.ids;
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 1000)) {
    throw ApiError.badRequest('Send { ids: [jobId, …] } (max 1000), or no ids for all pending rows');
  }
  const drafts = await enqueue(req.user._id, ids);
  const finds = await enqueueFind(req.user._id, ids);
  const message = [finds.message, drafts.message].filter(Boolean).join(' · ');
  res.json({
    finding: finds.started,
    drafting: drafts.started,
    started: finds.started + drafts.started,
    ...(message && { message }),
  });
}

const FIND_BLOCKED = {
  finding: 'AI abhi isi ka email dhoond raha hai — thodi der ruko',
  drafting: 'Email pehle se hai — AI draft bana raha hai',
  drafted: 'Email pehle se hai',
  queued: 'Email queue me hai',
  sending: 'Email abhi bheja ja raha hai',
  sent: 'Email ja chuka hai',
  skipped: 'Ye row skip ho chuki hai — email khud daalo (Edit)',
};

/** POST /api/jobs/:id/find 🔒 → { job, message? }. Search again, for 'not_found' rows or 'pending' rows without email. */
export async function findAgain(req, res) {
  const job = await findOwnJob(req);
  const allowed = job.status === 'not_found' || (job.status === 'pending' && !job.email);
  if (!allowed) throw ApiError.conflict(job.email && job.status === 'pending' ? 'Email pehle se hai' : FIND_BLOCKED[job.status] || 'Is status me email dhoondna nahi hota');
  if (job.status === 'not_found') {
    const r = await Job.updateOne({ _id: job._id, user: req.user._id, status: 'not_found' }, { $set: { status: 'pending', error: '' } });
    if (!r.modifiedCount) throw ApiError.conflict(STATUS_CHANGED);
  }
  const { message } = await enqueueFind(req.user._id, [job.id]);
  const fresh = await Job.findById(job._id);
  res.json({ job: fresh.toPublic(), ...(message && { message }) });
}

const REGEN_BLOCKED = {
  drafting: 'AI abhi isi ka draft bana raha hai — thodi der ruko',
  queued: 'Email queue me hai — regenerate nahi kar sakte',
  sending: 'Email abhi bheja ja raha hai — regenerate nahi kar sakte',
  sent: 'Email ja chuka hai — regenerate nahi kar sakte',
  skipped: 'Ye row skip ho chuki hai — regenerate nahi kar sakte',
};

/** POST /api/jobs/:id/regenerate 🔒 → { job }. Drafts now (waits for the AI), for pending-with-email / drafted rows. */
export async function regenerateDraft(req, res) {
  const job = await findOwnJob(req);
  if (!['pending', 'drafted'].includes(job.status)) {
    throw ApiError.conflict(REGEN_BLOCKED[job.status] || 'Is status me regenerate nahi hota');
  }
  if (!job.email && job.status === 'pending') throw ApiError.conflict('Pehle email add karo — bina email ke draft nahi banta');
  const updated = await draftNow(job);
  res.json({ job: updated.toPublic() });
}

/** GET /api/jobs/ai-status 🔒 → { enabled, model, busy, queued, pausedUntil, draftsToday, finder: { … } } */
export async function aiStatus(req, res) {
  const [drafts, finder] = await Promise.all([getAiStatus(req.user._id), getFinderStatus(req.user._id)]);
  res.json({ ...drafts, finder });
}

/** DELETE /api/jobs/:id 🔒 → { ok: true }. 409 while queued / sending / sent. */
export async function deleteJob(req, res) {
  const job = await findOwnJob(req);
  assertUnlocked(job, 'delete');
  const { deletedCount } = await Job.deleteOne({
    _id: job._id,
    user: req.user._id,
    status: { $nin: LOCKED_STATUSES },
  });
  if (!deletedCount) throw ApiError.conflict(STATUS_CHANGED);
  res.json({ ok: true });
}
