// Thin, READ-ONLY wrapper around imapflow for the replies inbox.
// - every mailbox is opened with { readOnly: true } → IMAP EXAMINE: the server allows no changes at all
//   (no \Seen, no flags, no moves, no deletes), whatever is fetched
// - message sources are fetched with BODY.PEEK[] (imapflow `source`)
// - no method here changes anything on Gmail; imapflow's own logger is off (it would print addresses)
import { ImapFlow } from 'imapflow';

const CHUNK = 200;

/** IMAP error → short, safe text: a Gmail status / response code only (never the server's free text) */
export function imapErrorCode(err) {
  if (err?.authenticationFailed) return `login failed${err.serverResponseCode ? ` (${err.serverResponseCode})` : ''}`;
  if (err?.serverResponseCode) return String(err.serverResponseCode);
  return String(err?.code || 'IMAP error');
}

/** `ImapClass` is swappable only so tests can prove which commands are used */
export async function connectImap({ host, port, user, pass }, { ImapClass = ImapFlow } = {}) {
  const client = new ImapClass({
    host,
    port,
    secure: true,
    auth: { user, pass },
    logger: false,
    connectionTimeout: 30_000,
    greetingTimeout: 16_000,
    socketTimeout: 120_000,
  });
  client.on('error', () => {}); // surfaced through the awaited calls
  await client.connect();

  return {
    /** INBOX + the folder with the \Junk special-use flag (Gmail: [Gmail]/Spam) */
    async mailboxes() {
      const list = await client.list();
      const junk = list.find((m) => m.specialUse === '\\Junk') || list.find((m) => /^\[gmail\]\/spam$/i.test(m.path));
      return [{ path: 'INBOX', name: 'INBOX' }, ...(junk ? [{ path: junk.path, name: 'Spam' }] : [])];
    },
    /** EXAMINE (read-only) → { uidValidity, uidNext, exists } */
    async open(path) {
      const mb = await client.mailboxOpen(path, { readOnly: true });
      return { uidValidity: String(mb.uidValidity), uidNext: Number(mb.uidNext) || 0, exists: mb.exists, readOnly: mb.readOnly };
    },
    async uidsSince(date) {
      return (await client.search({ since: date }, { uid: true })) || [];
    },
    async uidsAfter(lastUid) {
      const found = (await client.search({ uid: `${lastUid + 1}:*` }, { uid: true })) || [];
      return found.filter((u) => u > lastUid); // "n:*" also returns the last message when n > max
    },
    /** Only the headers needed to decide if a message is ours */
    async headers(uids) {
      const out = [];
      for (let i = 0; i < uids.length; i += CHUNK) {
        const range = uids.slice(i, i + CHUNK).join(',');
        // nothing else may run inside the fetch loop (imapflow deadlock rule) — just collect
        for await (const m of client.fetch(
          range,
          { uid: true, internalDate: true, headers: ['message-id', 'in-reply-to', 'references', 'from', 'date'] },
          { uid: true },
        )) {
          out.push({ uid: m.uid, internalDate: m.internalDate, headers: m.headers ? m.headers.toString('utf8') : '' });
        }
      }
      return out;
    },
    /** Full source of ONE matched candidate (BODY.PEEK[]) */
    async source(uid) {
      const m = await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true });
      return m?.source || null;
    },
    async close() {
      try {
        await client.logout();
      } catch {
        client.close();
      }
    },
  };
}

/** IMAP_FAKE=1 (UI tests): an empty, healthy mailbox */
export function fakeImap() {
  return {
    mailboxes: async () => [{ path: 'INBOX', name: 'INBOX' }, { path: '[Gmail]/Spam', name: 'Spam' }],
    open: async () => ({ uidValidity: '1', uidNext: 1, exists: 0, readOnly: true }),
    uidsSince: async () => [],
    uidsAfter: async () => [],
    headers: async () => [],
    source: async () => null,
    close: async () => {},
  };
}
