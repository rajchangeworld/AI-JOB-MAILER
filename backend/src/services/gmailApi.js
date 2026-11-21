// Gmail API for users who chose "Connect with Google":
//   - sending: users.messages.send with the full MIME (built by nodemailer's MailComposer — the same From / To /
//     Subject / text / html / resume attachment / Message-ID as an SMTP send), base64url "raw"
//   - replies (only with the gmail.readonly scope): messages.list + messages.get — READ-ONLY, nothing is ever
//     modified, labelled, trashed or marked read
// Access tokens come from the stored refresh token (services/google.js, cached in memory until they expire).
// Errors are shaped like SMTP errors, so the send worker treats them the same (auth / limit / recipient / transient).
import MailComposer from 'nodemailer/lib/mail-composer';
import { accessTokenFor, forgetAccessToken, GoogleError, googleFetch } from './google.js';

export const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const META_HEADERS = ['Message-ID', 'In-Reply-To', 'References', 'From', 'Date'];

/** nodemailer message → the RFC 822 bytes Gmail stores and sends */
export function buildRaw(message) {
  return new Promise((resolve, reject) => {
    new MailComposer({ ...message }).compile().build((err, buf) => (err ? reject(err) : resolve(buf)));
  });
}

const authFailed = () => Object.assign(new Error('Google access expired'), { code: 'EAUTH', google: true });

/** Gmail API error → an SMTP-like error for classifySmtpError(). Never includes a token. */
function apiError(status, json) {
  const reason = String(json?.error?.errors?.[0]?.reason || json?.error?.status || '');
  const text = String(json?.error?.message || '').slice(0, 160);
  if (status === 401 || (status === 403 && /insufficient|PERMISSION_DENIED|forbidden/i.test(`${reason} ${text}`))) return authFailed();
  if (/dailyLimitExceeded|quota|sending limit/i.test(`${reason} ${text}`)) {
    return Object.assign(new Error('Gmail sending limit'), { code: 'EGMAILAPI', responseCode: 550, response: '550 5.4.5 Daily user sending limit exceeded (Gmail API)' });
  }
  if (status === 400 && /invalid to|recipient|address/i.test(text)) {
    return Object.assign(new Error(text), { code: 'EENVELOPE', responseCode: 553, response: `553 ${text}` });
  }
  return Object.assign(new Error(`Gmail API ${status}${reason ? ` ${reason}` : ''}`), { code: 'EGMAILAPI', responseCode: status, response: `${status} ${text}` });
}

/**
 * A client for one user's Gmail: `api(method, path, body?)` with a fresh access token; one retry after a 401
 * (the cached token may have just expired). invalid_grant → auth error (the user must connect again).
 */
export function gmailClient({ cacheKey, refreshToken }) {
  async function api(method, path, body) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      let token;
      try {
        token = await accessTokenFor(cacheKey, refreshToken);
      } catch (err) {
        if (err instanceof GoogleError && (err.code === 'invalid_grant' || err.code === 'client')) throw authFailed();
        throw Object.assign(new Error(err.message), { code: 'ETIMEDOUT' }); // network → transient
      }
      let res;
      try {
        res = await googleFetch(`${GMAIL_API}${path}`, {
          method,
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch {
        throw Object.assign(new Error("Couldn't reach Gmail"), { code: 'ETIMEDOUT' });
      }
      const json = await res.json().catch(() => ({}));
      if (res.ok) return json;
      if (res.status === 401 && attempt === 1) {
        forgetAccessToken(cacheKey);
        continue;
      }
      throw apiError(res.status, json);
    }
    throw authFailed();
  }
  return { api };
}

/**
 * A nodemailer-like transport for the send worker / replies: sendMail(message) → { messageId, gmailId, rfcMessageId }.
 * `canRead`: with gmail.readonly, the sent message's real Message-ID header is read back (Gmail may replace it) so
 * replies can still be matched.
 */
export function gmailTransport({ cacheKey, refreshToken, canRead = false }) {
  const client = gmailClient({ cacheKey, refreshToken });
  return {
    kind: 'gmail_api',
    async sendMail(message) {
      const raw = (await buildRaw(message)).toString('base64url');
      const sent = await client.api('POST', '/messages/send', { raw });
      let rfcMessageId = '';
      if (canRead && sent?.id) {
        try {
          const meta = await client.api('GET', `/messages/${encodeURIComponent(sent.id)}?format=metadata&metadataHeaders=Message-ID`);
          rfcMessageId = String(meta?.payload?.headers?.find((h) => /^message-id$/i.test(h.name))?.value || '').trim();
        } catch {
          /* the send worked; matching falls back to our own Message-ID */
        }
      }
      return { messageId: message.messageId, gmailId: sent?.id || '', threadId: sent?.threadId || '', rfcMessageId, accepted: [message.to] };
    },
    verify: async () => {
      await accessTokenFor(cacheKey, refreshToken);
      return true;
    },
    close() {},
    client,
  };
}

// ---------------------------------------------------------------- replies (read-only)

/** Message ids in one label matching a Gmail search (`after:` / `newer_than:`), newest first, at most `max` */
export async function listMessageIds(client, { labelId, query, max = 500 }) {
  const ids = [];
  let pageToken = '';
  while (ids.length < max) {
    const qs = new URLSearchParams({ labelIds: labelId, q: query, maxResults: '100', includeSpamTrash: labelId === 'SPAM' ? 'true' : 'false' });
    if (pageToken) qs.set('pageToken', pageToken);
    const page = await client.api('GET', `/messages?${qs}`);
    for (const m of page.messages || []) ids.push(m.id);
    pageToken = page.nextPageToken || '';
    if (!pageToken) break;
  }
  return ids.slice(0, max);
}

/** Step 1: only the 5 headers needed to decide if a message is ours → { id, internalDate, headers (text) } */
export async function getMetadata(client, id) {
  const qs = new URLSearchParams({ format: 'metadata' });
  for (const h of META_HEADERS) qs.append('metadataHeaders', h);
  const m = await client.api('GET', `/messages/${encodeURIComponent(id)}?${qs}`);
  const headers = (m.payload?.headers || []).map((h) => `${h.name}: ${h.value}`).join('\r\n');
  return { id: m.id, internalDate: Number(m.internalDate) || 0, headers };
}

/** Step 2, only for a match: the full message (RFC 822 source, parsed by the same code as IMAP messages) */
export async function getRawMessage(client, id) {
  const m = await client.api('GET', `/messages/${encodeURIComponent(id)}?format=raw`);
  return m.raw ? Buffer.from(m.raw, 'base64url') : null;
}
