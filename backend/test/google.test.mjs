// Google: "Continue with Google" (OIDC sign-in), "Connect with Google" (Gmail API send + read-only replies),
// SMTP_USER only for SMTP_FALLBACK_USERS, npm run setup-google. A FAKE Google (own RSA key, token endpoint with
// PKCE check, Gmail API, revoke) — no real Google / Gmail call, nothing is sent. Throwaway DB, dropped before + after.
//   node test/google.test.mjs        (TEST_MONGO_URI overrides the DB)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawnSync } from 'node:child_process';

const UPLOADS = fs.mkdtempSync(path.join(os.tmpdir(), 'ajm-google-test-'));
const CLIENT_ID = '123456789-testclient.apps.googleusercontent.com';
const CLIENT_SECRET = 'GOCSPX-unit-test-secret-NEVER-PRINT';
const ENC_KEY = crypto.randomBytes(32).toString('base64');
// every outside service points at a fake (shell values win over backend/.env)
Object.assign(process.env, {
  MONGO_URI: process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/ajm_google_test',
  UPLOAD_DIR: UPLOADS,
  JWT_ACCESS_SECRET: 'unit-test-jwt-secret-0123456789-abcdefghijklmnop',
  FRONTEND_URL: 'http://localhost:5173',
  SEND_MODE: 'test',
  SEND_TEST_TO: 'inbox.owner@example.com',
  SMTP_USER: 'sender.account@gmail.com',
  SMTP_PASS: 'fake-app-password',
  SMTP_ENC_KEY: ENC_KEY,
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
  SMTP_FALLBACK_USERS: 'owner@example.com',
  GROQ_API_KEY: 'unit-fake-groq',
  GROQ_API_URL: 'http://fake.invalid/groq',
  TAVILY_API_KEY: 'tvly-unit-fake',
  TAVILY_API_URL: 'http://fake.invalid/tavily',
  IMAP_HOST: '127.0.0.1',
  IMAP_PORT: '1',
});
for (const k of ['IMAP_FAKE', 'SMTP_FAKE', 'SEND_GAP_SECONDS_OVERRIDE', 'GOOGLE_REDIRECT_URI']) delete process.env[k];

const BACKEND = new URL('..', import.meta.url).pathname;
const SRC = `${BACKEND}src`;
const { env } = await import(`${SRC}/config/env.js`);
if (env.SEND_MODE !== 'test' || env.IMAP_HOST !== '127.0.0.1' || env.GOOGLE_CLIENT_SECRET !== CLIENT_SECRET) {
  console.error('✖ refusing to run: not in TEST mode with fake services');
  process.exit(1);
}

// every console line + worker log, to prove no secret is ever printed
const printed = [];
const origLog = console.log;
for (const k of ['log', 'warn', 'error']) {
  const orig = console[k];
  console[k] = (...a) => {
    printed.push(a.map(String).join(' '));
    if (k !== 'log' || !/^\[(gmail|send|replies|google|draft|ai)\]/.test(String(a[0]))) orig(...a);
  };
}

const { default: jwt } = await import('jsonwebtoken');
const { simpleParser } = await import('mailparser');
const google = await import(`${SRC}/services/google.js`);
const gmailApi = await import(`${SRC}/services/gmailApi.js`);
const oauth = await import(`${SRC}/utils/oauthState.js`);
const mailer = await import(`${SRC}/utils/mailer.js`);
const ma = await import(`${SRC}/services/mailAccount.js`);
const sw = await import(`${SRC}/services/sendWorker.js`);
const rw = await import(`${SRC}/services/replyWorker.js`);
const groq = await import(`${SRC}/services/groq.js`);
const googleCtl = await import(`${SRC}/controllers/google.controller.js`);
const authCtl = await import(`${SRC}/controllers/auth.controller.js`);
const profileCtl = await import(`${SRC}/controllers/profile.controller.js`);
const jobsCtl = await import(`${SRC}/controllers/jobs.controller.js`);
const repliesCtl = await import(`${SRC}/controllers/replies.controller.js`);
const { createApp } = await import(`${SRC}/app.js`);
const { User } = await import(`${SRC}/models/User.js`);
const { Profile } = await import(`${SRC}/models/Profile.js`);
const { Job } = await import(`${SRC}/models/Job.js`);
const { Thread } = await import(`${SRC}/models/Thread.js`);
const { Message } = await import(`${SRC}/models/Message.js`);
const { ImapState } = await import(`${SRC}/models/ImapState.js`);
const { SendQueue } = await import(`${SRC}/models/SendQueue.js`);
const { Session } = await import(`${SRC}/models/Session.js`);
const { default: mongoose } = await import('mongoose');

let pass = 0;
let fail = 0;
const check = (ok, label, extra = '') => {
  ok ? pass++ : fail++;
  origLog(`${ok ? '✓' : '✗'} ${label}${extra ? ` — ${extra}` : ''}`);
};
const MIN = 60_000;
let clock = Date.parse('2026-11-22T10:00:00Z');
const REDIRECT = 'http://localhost:5173/api/auth/google/callback';

// ================================================================ fake Google
const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const JWK = { ...crypto.createPublicKey(privateKey).export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const evil = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const nowSec = () => Math.floor(Date.now() / 1000);
const signId = (claims, { key = privateKey, kid = 'k1' } = {}) => jwt.sign(claims, key, { algorithm: 'RS256', keyid: kid });
const claimsFor = ({ sub, email, name = 'Riya Sharma', nonce, ...extra }) => ({
  iss: 'https://accounts.google.com',
  aud: CLIENT_ID,
  sub,
  email,
  email_verified: true,
  name,
  nonce,
  iat: nowSec(),
  exp: nowSec() + 3600,
  ...extra,
});
const SECRETS = new Set([CLIENT_SECRET, ENC_KEY]); // anything here must never be printed / returned
const G = {
  codes: new Map(), // code → { challenge, idToken, scope, refreshToken, used }
  refresh: new Map(), // refresh token → { account, invalid }
  access: new Map(), // access token → account
  grants: [], // grant_type of every token request
  revoked: [],
  gmail: [], // { method, path, account }
  sent: [], // { id, account, raw }
  boxes: {}, // account → { INBOX: [msg], SPAM: [msg] } — msg = { id, internalDate, source }
  replaceMessageId: {}, // sent id → the Message-ID Gmail "used"
  fail401: new Set(), // accounts whose next Gmail API call gets a 401
};
let seq = 0;
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const headersOf = (source, wanted) =>
  source
    .split(/\r?\n\r?\n/)[0]
    .replace(/\r?\n[ \t]+/g, ' ')
    .split(/\r?\n/)
    .map((l) => ({ name: l.slice(0, l.indexOf(':')), value: l.slice(l.indexOf(':') + 1).trim() }))
    .filter((h) => wanted.some((w) => w.toLowerCase() === h.name.toLowerCase()));
google.__setGoogleDeps({
  now: () => Date.now(),
  fetch: async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const u = new URL(url);
    const bare = `${u.origin}${u.pathname}`;
    if (bare === google.GOOGLE_URLS.certs) return json(200, { keys: [JWK] }, { 'cache-control': 'public, max-age=3600' });
    if (bare === google.GOOGLE_URLS.token) {
      const b = new URLSearchParams(init.body);
      G.grants.push(b.get('grant_type'));
      if (b.get('client_id') !== CLIENT_ID || b.get('client_secret') !== CLIENT_SECRET) return json(401, { error: 'invalid_client' });
      if (b.get('grant_type') === 'authorization_code') {
        const c = G.codes.get(b.get('code'));
        if (!c || c.used) return json(400, { error: 'invalid_grant' });
        c.used = true;
        if (oauth.pkceChallenge(b.get('code_verifier')) !== c.challenge) return json(400, { error: 'invalid_grant', error_description: 'Invalid code verifier.' });
        if (b.get('redirect_uri') !== REDIRECT) return json(400, { error: 'redirect_uri_mismatch' });
        if (c.refreshToken) G.refresh.set(c.refreshToken, { account: c.account, invalid: false });
        return json(200, {
          access_token: `ya29.login-${++seq}`,
          expires_in: 3599,
          id_token: c.idToken,
          scope: c.scope,
          token_type: 'Bearer',
          ...(c.refreshToken && { refresh_token: c.refreshToken }),
        });
      }
      if (b.get('grant_type') === 'refresh_token') {
        const r = G.refresh.get(b.get('refresh_token'));
        if (!r || r.invalid) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
        const at = `ya29.access-${++seq}`;
        G.access.set(at, r.account);
        SECRETS.add(at);
        return json(200, { access_token: at, expires_in: 3599, token_type: 'Bearer' });
      }
    }
    if (bare === google.GOOGLE_URLS.revoke) {
      const t = new URLSearchParams(init.body).get('token');
      G.revoked.push(t);
      if (G.refresh.has(t)) G.refresh.get(t).invalid = true;
      return new Response('', { status: 200 });
    }
    if (url.startsWith(gmailApi.GMAIL_API)) {
      const at = String(init.headers?.Authorization || '').replace(/^Bearer /, '');
      const account = G.access.get(at);
      const p = url.slice(gmailApi.GMAIL_API.length);
      G.gmail.push({ method, path: p, account });
      if (!account) return json(401, { error: { code: 401, message: 'Request had invalid authentication credentials.' } });
      if (G.fail401.has(account)) {
        G.fail401.delete(account);
        G.access.delete(at);
        return json(401, { error: { code: 401, message: 'Invalid Credentials' } });
      }
      if (method === 'POST' && p === '/messages/send') {
        const id = `gm-${G.sent.length + 1}`;
        G.sent.push({ id, account, raw: Buffer.from(JSON.parse(init.body).raw, 'base64url').toString('utf8') });
        return json(200, { id, threadId: `th-${id}`, labelIds: ['SENT'] });
      }
      const [route, query = ''] = p.split('?');
      const qs = new URLSearchParams(query);
      if (method === 'GET' && route === '/messages') {
        const box = G.boxes[account]?.[qs.get('labelIds')] || [];
        return json(200, { messages: box.map((m) => ({ id: m.id, threadId: 't' })), resultSizeEstimate: box.length });
      }
      const one = /^\/messages\/([^/]+)$/.exec(route);
      if (method === 'GET' && one) {
        const id = decodeURIComponent(one[1]);
        const s = G.sent.find((x) => x.id === id);
        const m = s ? { id, internalDate: Date.now(), source: s.raw } : Object.values(G.boxes[account] || {}).flat().find((x) => x.id === id);
        if (!m) return json(404, { error: { code: 404, message: 'Not Found' } });
        if (qs.get('format') === 'metadata') {
          let headers = headersOf(m.source, qs.getAll('metadataHeaders'));
          if (s && G.replaceMessageId[id]) headers = headers.map((h) => (/^message-id$/i.test(h.name) ? { ...h, value: G.replaceMessageId[id] } : h));
          return json(200, { id, internalDate: String(m.internalDate), payload: { headers } });
        }
        if (qs.get('format') === 'raw') return json(200, { id, raw: Buffer.from(m.source).toString('base64url') });
      }
      return json(400, { error: { code: 400, message: 'unexpected' } });
    }
    throw new Error(`fake Google: unexpected ${method} ${bare}`);
  },
});
/** Google's side of a consent: a code for these claims / scopes, bound to the PKCE challenge it was asked with */
function consent(authorizeUrl, { code, sub, email, name, scope, refreshToken, account, claims = {}, idToken } = {}) {
  const u = new URL(authorizeUrl);
  const nonce = u.searchParams.get('nonce');
  G.codes.set(code, {
    challenge: u.searchParams.get('code_challenge'),
    idToken: idToken || signId(claimsFor({ sub, email, name, nonce, ...claims })),
    scope: scope || u.searchParams.get('scope'),
    refreshToken,
    account: account || email,
  });
  if (refreshToken) SECRETS.add(refreshToken);
  return { state: u.searchParams.get('state'), nonce };
}

// fake SMTP (SMTP_USER: password-reset emails + the owner's fallback) and fake App Password logins
const envSent = [];
mailer.__setMailTransport({
  sendMail: async (m) => {
    envSent.push(m);
    return { messageId: m.messageId || '<reset@x>', accepted: [m.to] };
  },
  verify: async () => true,
});
const appTransports = [];
ma.__setMailAccountDeps({
  createTransport: ({ user, pass: pw }) => {
    const t = { user, sent: [], verify: async () => true, sendMail: async (m) => (t.sent.push(m), { messageId: m.messageId }), close() {} };
    void pw;
    appTransports.push(t);
    return t;
  },
  imapLogin: async () => {},
});
sw.__setSendDeps({ now: () => clock, verify: async () => ({ ok: true }), log: (l) => printed.push(l), kick: () => {} });
rw.__setReplyDeps({
  connect: async () => ({ mailboxes: async () => [], open: async () => ({}), close: async () => {} }), // the SMTP_USER inbox: empty
  now: () => clock,
  log: (l) => printed.push(l),
  aiEnabled: () => false,
});
groq.__setGroqDeps({ fetch: async () => json(503, { error: { message: 'down' } }), sleep: async () => {}, log: () => {} });

// ================================================================ helpers
const resumeName = 'resume.pdf';
fs.writeFileSync(path.join(UPLOADS, resumeName), '%PDF-1.4\n%%EOF\n');
function fakeRes() {
  const r = {
    statusCode: 200,
    cookies: {},
    cleared: [],
    status(c) {
      r.statusCode = c;
      return r;
    },
    json(b) {
      r.body = b;
      return r;
    },
    cookie(name, value, opts) {
      r.cookies[name] = { value, opts };
      return r;
    },
    clearCookie(name, opts) {
      r.cleared.push({ name, opts });
      return r;
    },
    redirect(url) {
      r.redirectUrl = url;
      return r;
    },
  };
  return r;
}
const fakeReq = (extra = {}) => ({ query: {}, cookies: {}, body: {}, params: {}, get: () => 'unit-test-agent', ip: '127.0.0.1', ...extra });
async function run(fn, req) {
  const res = fakeRes();
  try {
    await fn(req, res);
  } catch (e) {
    res.statusCode = e.status || 500;
    res.body = { message: e.message, details: e.details };
  }
  return res;
}
const loginStart = async () => {
  const res = await run(googleCtl.startLogin, fakeReq());
  return { url: res.redirectUrl, cookie: res.cookies[oauth.STATE_COOKIE]?.value, res };
};
const callback = (query, cookie) => run(googleCtl.callback, fakeReq({ query, cookies: cookie ? { [oauth.STATE_COOKIE]: cookie } : {} }));
const errorOf = (res) => new URL(res.redirectUrl).searchParams.get('error') || new URL(res.redirectUrl).searchParams.get('gmail_error');
let codeN = 0;
const newCode = () => `4/0AeanS-code-${++codeN}`;
const mkProfile = (user, extra = {}) =>
  Profile.create({ user, fullName: 'Riya Sharma', senderEmail: 'riya@example.com', resume: { originalName: 'Riya_Resume.pdf', fileName: resumeName, size: 15, uploadedAt: new Date() }, ...extra });
let order = 0;
const mkJob = (user, company, extra = {}) =>
  Job.create({
    user,
    company,
    companyKey: company.toLowerCase().replace(/\W/g, ''),
    email: `careers@${company.toLowerCase().replace(/\W/g, '')}.com`,
    role: 'Backend Developer',
    status: 'drafted',
    subject: 'Application for Backend Developer – Riya Sharma',
    body: `Hi ${company} Hiring Team,\n\nHello.`,
    order: ++order,
    ...extra,
  });
/** "Connect with Google" for a logged-in user, all the way through the callback */
async function connectGoogle(user, { email, refreshToken, replies = true, scope, returnTo } = {}) {
  const start = await run(googleCtl.startConnect, fakeReq({ user, query: { replies: replies ? '1' : '0', ...(returnTo && { returnTo }) } }));
  const code = newCode();
  const { state } = consent(start.body.url, { code, sub: `g-${email}`, email, refreshToken, scope });
  const cb = await callback({ code, state }, start.cookies[oauth.STATE_COOKIE]?.value);
  return { start, cb };
}

await mongoose.connect(env.MONGO_URI);
await mongoose.connection.db.dropDatabase();
origLog(`(${mongoose.connection.name} dropped before the run)`);
await Promise.all([User.init(), Profile.init(), Job.init(), Thread.init(), Message.init(), ImapState.init(), SendQueue.init(), Session.init()]);
sw.__resetSendWorker({ smtpOk: true });

// ================================================================ 1. state + PKCE
origLog('\n── state cookie + PKCE');
{
  check(oauth.pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk') === 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'PKCE S256 = the RFC 7636 example');
  const sealed = oauth.sealState({ p: 'login', s: 'abc' });
  check(oauth.openState(sealed)?.s === 'abc', 'signed state cookie round trip');
  const [body, sig] = sealed.split('.');
  const forged = `${Buffer.from(JSON.stringify({ p: 'connect', u: 'someone-else', exp: Date.now() + 1e6 })).toString('base64url')}.${sig}`;
  check(oauth.openState(forged) === null && oauth.openState(`${body}.x${sig.slice(1)}`) === null, 'changed / forged cookie → rejected');
  check(oauth.openState(sealed, Date.now() + 11 * MIN) === null, 'older than 10 minutes → rejected');
}

// ================================================================ 2. Continue with Google — over real HTTP
origLog('\n── Continue with Google (HTTP)');
const server = http.createServer(createApp());
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
const cookieOf = (res, name) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) || '';
{
  const prov = await (await fetch(`${BASE}/api/auth/providers`)).json();
  check(prov.google === true, 'GET /auth/providers → { google: true }');
  const start = await fetch(`${BASE}/api/auth/google/start`, { redirect: 'manual' });
  const loc = new URL(start.headers.get('location'));
  const sp = loc.searchParams;
  check(start.status === 302 && loc.origin === 'https://accounts.google.com' && sp.get('client_id') === CLIENT_ID && sp.get('redirect_uri') === REDIRECT, '302 to Google with our client id and the frontend-origin redirect URI');
  check(sp.get('scope') === 'openid email profile' && sp.get('code_challenge_method') === 'S256' && sp.get('code_challenge') && sp.get('state') && sp.get('nonce') && !sp.get('access_type'), 'identity scopes only (openid email profile), PKCE S256, state, nonce, no offline access');
  const sc = cookieOf(start, oauth.STATE_COOKIE);
  check(/HttpOnly/i.test(sc) && /Path=\/api\/auth\/google/.test(sc) && /SameSite=Lax/i.test(sc) && /Max-Age=600/.test(sc), 'state cookie: httpOnly, Lax, path /api/auth/google, 10 minutes', sc.replace(/=[^;]+/, '=…'));

  const code = newCode();
  consent(loc.toString(), { code, sub: 'google-sub-riya', email: 'Riya.Sharma@gmail.com', name: 'Riya Sharma' });
  const cookie = sc.split(';')[0];
  const cb = await fetch(`${BASE}/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${sp.get('state')}`, { redirect: 'manual', headers: { cookie } });
  const where = cb.headers.get('location');
  const rt = cookieOf(cb, 'ajm_rt');
  check(cb.status === 302 && where === 'http://localhost:5173/auth/google/done', 'callback → 302 to FRONTEND_URL/auth/google/done — nothing in the URL');
  check(!/[?#]/.test(where) && ![...SECRETS].some((s) => where.includes(s)) && !/ya29|token|code=/.test(where), 'no token / code ever in the redirect URL');
  check(/HttpOnly/i.test(rt) && /Path=\/api\/auth/.test(rt) && /^ajm_gstate=;/.test(cookieOf(cb, oauth.STATE_COOKIE)), 'session = the normal refresh cookie (ajm_rt, httpOnly); the state cookie is cleared');
  const refreshed = await fetch(`${BASE}/api/auth/refresh`, { method: 'POST', headers: { cookie: rt.split(';')[0] } });
  const me = await refreshed.json();
  check(refreshed.status === 200 && me.user.email === 'riya.sharma@gmail.com' && me.user.google === true && me.user.hasPassword === false && me.accessToken, 'the app then calls /auth/refresh with that cookie → logged in (rotation as usual)');
  const u = await User.findOne({ email: 'riya.sharma@gmail.com' }).select('+passwordHash').lean();
  const prof = await Profile.findOne({ user: u._id }).lean();
  check(u.googleId === 'google-sub-riya' && u.passwordHash === null && u.passwordSet === false && u.name === 'Riya Sharma', 'new account: googleId, name from Google, no password');
  check(prof?.fullName === 'Riya Sharma' && prof.senderEmail === 'riya.sharma@gmail.com' && !prof.gmail?.address, 'profile created like a normal sign-up (Gmail sending NOT connected by signing in)');
  const stored = JSON.stringify(await mongoose.connection.db.collection('users').find().toArray()) + JSON.stringify(await mongoose.connection.db.collection('profiles').find().toArray());
  check(!/ya29\.|id_token|refresh_token|eyJhbGciOi/.test(stored), 'sign-in stores no Google token (access, refresh or id_token)');

  const replay = await fetch(`${BASE}/api/auth/google/callback?code=${encodeURIComponent(code)}&state=${sp.get('state')}`, { redirect: 'manual', headers: { cookie } });
  check(new URL(replay.headers.get('location')).searchParams.get('error') === 'google_failed' && !cookieOf(replay, 'ajm_rt'), 'the same callback replayed → rejected (the code is single-use), no session');
}

// ================================================================ 3. rejected sign-ins
origLog('\n── rejected sign-ins (no session, no account)');
{
  const users = await User.countDocuments();
  const attempt = async (label, opts, { tamper } = {}) => {
    const s = await loginStart();
    const code = newCode();
    const { state, nonce } = consent(s.url, { code, sub: 'g-bad', email: 'bad.actor@gmail.com', ...(typeof opts === 'function' ? opts(new URL(s.url)) : opts) });
    void nonce;
    const res = await callback({ code, state: tamper?.state ?? state }, tamper?.cookie !== undefined ? tamper.cookie : s.cookie);
    return { res, err: errorOf(res), session: Boolean(res.cookies.ajm_rt) };
  };
  const st = await attempt('state', {}, { tamper: { state: 'not-the-state' } });
  check(st.err === 'google_state' && !st.session, 'state mismatch → /login?error=google_state');
  const nc = await attempt('no cookie', {}, { tamper: { cookie: null } });
  check(nc.err === 'google_state' && !nc.session, 'no state cookie (other browser / expired) → google_state');
  const s2 = await loginStart();
  const code2 = newCode();
  const { state: st2 } = consent(s2.url, { code: code2, sub: 'g-bad', email: 'bad.actor@gmail.com' });
  G.codes.get(code2).challenge = oauth.pkceChallenge('a-different-verifier-from-an-attacker-session'); // code from someone else's flow
  const pk = await callback({ code: code2, state: st2 }, s2.cookie);
  check(errorOf(pk) === 'google_failed' && !pk.cookies.ajm_rt, 'PKCE verifier mismatch → Google refuses the code → rejected');
  const nonceBad = await attempt('nonce', { claims: { nonce: 'someone-elses-nonce' } });
  check(nonceBad.err === 'google_state' && !nonceBad.session, 'id_token nonce mismatch → rejected');
  const aud = await attempt('aud', { claims: { aud: '999-other.apps.googleusercontent.com' } });
  const iss = await attempt('iss', { claims: { iss: 'https://evil.example.com' } });
  const exp = await attempt('exp', { claims: { iat: nowSec() - 7200, exp: nowSec() - 3600 } });
  check(aud.err === 'google_failed' && iss.err === 'google_failed' && exp.err === 'google_failed' && !aud.session && !iss.session && !exp.session, 'id_token: wrong aud / wrong iss / expired → rejected');
  const unv = await attempt('unverified', { claims: { email_verified: false } });
  check(unv.err === 'google_unverified' && !unv.session, 'email_verified = false → /login?error=google_unverified');
  const forgedSig = await attempt('sig', (u) => ({ idToken: signId(claimsFor({ sub: 'g-bad', email: 'bad.actor@gmail.com', nonce: u.searchParams.get('nonce') }), { key: evil.privateKey }) }));
  const unknownKid = await attempt('kid', (u) => ({ idToken: signId(claimsFor({ sub: 'g-bad', email: 'bad.actor@gmail.com', nonce: u.searchParams.get('nonce') }), { key: evil.privateKey, kid: 'evil' }) }));
  check(forgedSig.err === 'google_failed' && unknownKid.err === 'google_failed', 'id_token not signed by Google (wrong key / unknown kid) → rejected');
  const s3 = await loginStart();
  const denied = await callback({ error: 'access_denied', state: new URL(s3.url).searchParams.get('state') }, s3.cookie);
  check(errorOf(denied) === 'google_denied', 'user pressed Cancel at Google → google_denied');
  check((await User.countDocuments()) === users, 'no account was created by any rejected attempt');
}

// ================================================================ 4. linking + Google-only accounts
origLog('\n── linking · Google-only accounts');
{
  const neha = new User({ name: 'Neha', email: 'neha@example.com' });
  await neha.setPassword('Password123');
  await neha.save();
  const s = await loginStart();
  const code = newCode();
  const { state } = consent(s.url, { code, sub: 'google-sub-neha', email: 'neha@example.com', name: 'Neha G' });
  const res = await callback({ code, state }, s.cookie);
  const linked = await User.findById(neha._id).lean();
  check(res.redirectUrl.endsWith('/auth/google/done') && linked.googleId === 'google-sub-neha' && (await User.countDocuments({ email: 'neha@example.com' })) === 1, 'same verified email as an existing account → Google linked to it (no second account)');
  check(linked.passwordSet !== false && linked.name === 'Neha', '… the password and name stay');
  const s2 = await loginStart();
  const code2 = newCode();
  const { state: st2 } = consent(s2.url, { code: code2, sub: 'google-sub-neha', email: 'neha.new@gmail.com' });
  const res2 = await callback({ code: code2, state: st2 }, s2.cookie);
  check(res2.redirectUrl.endsWith('/auth/google/done') && (await User.countDocuments({ googleId: 'google-sub-neha' })) === 1 && !(await User.exists({ email: 'neha.new@gmail.com' })), 'found by Google id first (even if the Google email changed)');

  // Google-only: no password login; "Set a password" without a current one; forgot password works
  const riya = await User.findOne({ email: 'riya.sharma@gmail.com' });
  const login = await run(authCtl.login, fakeReq({ body: { email: 'riya.sharma@gmail.com', password: 'Anything123' } }));
  check(login.statusCode === 401 && login.body.message === 'Wrong email or password', 'Google-only account: password login → the usual 401 (no hint that the account exists)');
  const set = await run(authCtl.changePassword, fakeReq({ user: riya, body: { newPassword: 'MyNewPass123' } }));
  check(set.statusCode === 200 && set.body.user.hasPassword === true && set.cookies.ajm_rt, '"Set a password": no current password asked → set (hasPassword: true)');
  const relog = await run(authCtl.login, fakeReq({ body: { email: 'riya.sharma@gmail.com', password: 'MyNewPass123' } }));
  check(relog.statusCode === 200 && relog.body.user.google === true, '… then password login works too');
  const change = await run(authCtl.changePassword, fakeReq({ user: riya, body: { newPassword: 'Another123' } }));
  check(change.statusCode === 400 && change.body.details.currentPassword, 'once a password exists, changing it asks for the current one again');

  const s3 = await loginStart();
  const code3 = newCode();
  const { state: st3 } = consent(s3.url, { code: code3, sub: 'google-sub-arjun', email: 'arjun@gmail.com', name: 'Arjun' });
  await callback({ code: code3, state: st3 }, s3.cookie);
  envSent.length = 0;
  await run(authCtl.forgotPassword, fakeReq({ body: { email: 'arjun@gmail.com' } }));
  await new Promise((r) => setTimeout(r, 50));
  const link = String(envSent[0]?.text || '').match(/token=([^\s]+)/)?.[1];
  const reset = await run(authCtl.resetPassword, fakeReq({ body: { token: decodeURIComponent(link || ''), password: 'Reset12345' } }));
  check(envSent[0]?.from === env.SMTP.from && reset.statusCode === 200 && reset.body.user.hasPassword === true, 'Forgot password works for a Google-only account (email from SMTP_USER, unchanged)');
}

// ================================================================ 5. Connect with Google
origLog('\n── Connect with Google (Profile → Sending Gmail)');
const riya = await User.findOne({ email: 'riya.sharma@gmail.com' });
await Profile.updateOne({ user: riya._id }, { $set: { resume: { originalName: 'Riya_Resume.pdf', fileName: resumeName, size: 15, uploadedAt: new Date() } } });
{
  // an App Password was connected before → Google replaces it (one method at a time)
  await Profile.updateOne({ user: riya._id }, { $set: { 'gmail.method': 'app_password', 'gmail.address': 'old.app@gmail.com', 'gmail.passEnc': ma.sealPassword(riya._id, 'abcdefghijklmnop'), 'gmail.status': 'connected' } });
  const start = await run(googleCtl.startConnect, fakeReq({ user: riya, query: { replies: '1' } }));
  const sp = new URL(start.body.url).searchParams;
  const scopes = sp.get('scope').split(' ');
  check(scopes.includes('https://www.googleapis.com/auth/gmail.send') && scopes.includes('https://www.googleapis.com/auth/gmail.readonly') && scopes.includes('openid') && scopes.includes('email'), 'scopes: openid email gmail.send + gmail.readonly ("Show replies in the app" on)');
  check(sp.get('access_type') === 'offline' && sp.get('prompt') === 'consent' && sp.get('code_challenge_method') === 'S256' && sp.get('state'), 'access_type=offline, prompt=consent, state + PKCE');
  check(sp.get('login_hint') === 'riya.sharma@gmail.com', 'signed up with Google → that Google account is suggested (login_hint)');
  check(start.cookies[oauth.STATE_COOKIE] && oauth.openState(start.cookies[oauth.STATE_COOKIE].value)?.u === String(riya._id), 'the state cookie remembers WHICH user is connecting');

  const code = newCode();
  const { state } = consent(start.body.url, { code, sub: 'google-sub-riya', email: 'riya.jobs@gmail.com', refreshToken: '1//0g-refresh-RIYA-secret' });
  const cb = await callback({ code, state }, start.cookies[oauth.STATE_COOKIE].value);
  check(cb.redirectUrl === 'http://localhost:5173/app/profile?gmail=connected', 'callback → /app/profile?gmail=connected (no token in the URL)');
  const raw = (await Profile.collection.findOne({ user: riya._id })).gmail;
  check(raw.method === 'google' && raw.address === 'riya.jobs@gmail.com' && raw.repliesEnabled === true && raw.tokenEnc?.iv && raw.tokenEnc.tag && raw.tokenEnc.data, 'saved: method google, the Gmail from the id_token, replies on, refresh token as { iv, authTag, data }');
  check(!JSON.stringify(raw).includes('1//0g-refresh-RIYA-secret') && !raw.passEnc, 'the refresh token is encrypted (AES-256-GCM, user id as AAD); the App Password data is gone');
  const pub = (await run(profileCtl.getProfile, fakeReq({ user: riya }))).body;
  const pubJson = JSON.stringify(pub);
  check(pub.profile.gmail.method === 'google' && pub.profile.gmail.email === 'r***@gmail.com' && pub.profile.senderEmail === 'riya.jobs@gmail.com', 'profile: "Connected with Google ✓ r***@gmail.com"; it is the sender address');
  check(!pubJson.includes('1//0g') && !pubJson.includes(raw.tokenEnc.data) && !/tokenEnc|passEnc/.test(pubJson), 'GET /profile: no token, no encrypted value');
  const qs = await sw.getQueueStatus(riya._id);
  check(qs.fromMethod === 'google' && qs.from === 'r***@gmail.com' && qs.sendingEnabled && !qs.senderWarning, 'queue status: From r***@gmail.com (Google)');

  // replies off / scope removed / back to onboarding
  const arjun = await User.findOne({ email: 'arjun@gmail.com' });
  await mkProfile(arjun._id).catch(() => {});
  await Profile.updateOne({ user: arjun._id }, { $set: { resume: { originalName: 'A.pdf', fileName: resumeName, size: 15, uploadedAt: new Date() } } });
  const off = await connectGoogle(arjun, { email: 'arjun.jobs@gmail.com', refreshToken: '1//0g-refresh-ARJUN-secret', replies: false, returnTo: 'onboarding' });
  const offScopes = new URL(off.start.body.url).searchParams.get('scope').split(' ');
  check(!offScopes.includes('https://www.googleapis.com/auth/gmail.readonly') && off.cb.redirectUrl === 'http://localhost:5173/onboarding?gmail=connected', 'replies off → no gmail.readonly asked; from onboarding → back to /onboarding?gmail=connected');
  const st = (await run(repliesCtl.status, fakeReq({ user: arjun }))).body;
  check(st.repliesOff === true && st.note === 'Replies off for this Gmail — reconnect with "Show replies in the app" on', 'Replies page note: "Replies off for this Gmail — reconnect with replies on"');

  const tina = await User.create({ name: 'Tina', email: 'tina@example.com', passwordSet: false });
  await mkProfile(tina._id);
  const noSend = await connectGoogle(tina, { email: 'tina.g@gmail.com', refreshToken: '1//0g-refresh-TINA-secret', scope: 'openid email https://www.googleapis.com/auth/gmail.readonly' });
  check(errorOf(noSend.cb) === 'google_scope' && G.revoked.includes('1//0g-refresh-TINA-secret') && !(await Profile.findOne({ user: tina._id }).lean()).gmail?.address, '"Send email" unticked at Google → google_scope, nothing saved, the grant revoked');
}

// ================================================================ 6. sending through the Gmail API
origLog('\n── sending: Gmail API (users.messages.send)');
const arjun = await User.findOne({ email: 'arjun@gmail.com' });
{
  const job = await mkJob(riya._id, 'Acme');
  await sw.startSending(riya._id);
  G.grants.length = 0;
  await sw.tick();
  const s = G.sent.at(-1);
  const row = await Job.findById(job._id).lean();
  check(s?.account === 'riya.jobs@gmail.com' && row.status === 'sent', "sent through Riya's own Gmail (Gmail API)");
  const mime = await simpleParser(s.raw);
  check(
    mime.from.value[0].address === 'riya.jobs@gmail.com' && mime.from.value[0].name === 'Riya Sharma' && mime.to.value[0].address === 'inbox.owner@example.com' && mime.subject === '[TEST → careers@acme.com] Application for Backend Developer – Riya Sharma',
    'MIME: From "Riya Sharma" <the connected Gmail>, To + Subject as before (TEST mode here)',
  );
  check(new RegExp(`^Message-ID: ${row.messageId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(s.raw) && /@gmail\.com>$/.test(row.messageId), 'MIME: our Message-ID (on the Gmail domain)');
  check(mime.attachments.length === 1 && mime.attachments[0].filename === 'Riya_Resume.pdf' && mime.text.includes('Hi Acme Hiring Team') && /<div/.test(mime.html || ''), 'MIME: text + html + the resume attached');
  check(row.gmailId === s.id && row.sentFrom === 'riya.jobs@gmail.com', "stored: Gmail's id AND our Message-ID");
  check(G.grants.filter((x) => x === 'refresh_token').length === 1, 'one access token from the refresh token…');
  G.replaceMessageId[`gm-${G.sent.length + 1}`] = '<CAGmail-replaced-id@mail.gmail.com>';
  const j2 = await mkJob(riya._id, 'Beta');
  await sw.startSending(riya._id);
  clock += 4 * MIN;
  await sw.tick();
  const r2 = await Job.findById(j2._id).lean();
  check(r2.status === 'sent' && G.grants.filter((x) => x === 'refresh_token').length === 1, '… cached in memory: the next send needs no new token');
  check(r2.messageIdAlt === '<CAGmail-replaced-id@mail.gmail.com>' && r2.messageId !== r2.messageIdAlt, 'if Gmail used another Message-ID, that one is stored too (so replies still match)');
  G.fail401.add('riya.jobs@gmail.com');
  const j3 = await mkJob(riya._id, 'Gamma');
  await sw.startSending(riya._id);
  clock += 4 * MIN;
  await sw.tick();
  check((await Job.findById(j3._id).lean()).status === 'sent', 'a 401 (token just expired) → a new access token, sent');
}
{
  // Google access gone (invalid_grant) for Arjun → only Arjun pauses
  const ja = await mkJob(arjun._id, 'Delta');
  const jr = await mkJob(riya._id, 'Epsilon');
  G.refresh.get('1//0g-refresh-ARJUN-secret').invalid = true;
  await sw.startSending(arjun._id);
  await sw.startSending(riya._id);
  clock += 4 * MIN;
  await sw.tick();
  const qa = await sw.getQueueStatus(arjun._id);
  check((await Job.findById(ja._id).lean()).status === 'queued' && qa.paused && qa.pausedReason === 'smtp_auth', 'invalid_grant → Arjun\'s queue pauses (smtp_auth), the row waits');
  check((await Profile.findOne({ user: arjun._id }).lean()).gmail.status === 'auth_failed' && qa.smtpMessage === 'Google access expired — press "Connect with Google" again in Profile', 'message: "Google access expired — press \\"Connect with Google\\" again in Profile"');
  check((await Job.findById(jr._id).lean()).status === 'sent', 'Riya is not affected');
}

// ================================================================ 7. replies through the Gmail API (read-only)
origLog('\n── replies: Gmail API, read-only');
{
  const acme = await Job.findOne({ user: riya._id, company: 'Acme' }).lean();
  const beta = await Job.findOne({ user: riya._id, company: 'Beta' }).lean();
  const msg = (id, from, inReplyTo, body, subject = 'Re: Application') => ({
    id,
    internalDate: clock,
    source: [`From: ${from}`, 'To: riya.jobs@gmail.com', `Subject: ${subject}`, `Date: ${new Date(clock).toUTCString()}`, `Message-ID: <${id}@mail.example>`, ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []), 'Content-Type: text/plain; charset=utf-8', '', body].join('\r\n'),
  });
  G.boxes['riya.jobs@gmail.com'] = {
    INBOX: [msg('in-1', 'HR <hr@acme.com>', acme.messageId, 'Can we talk on Monday?'), msg('in-2', 'Mom <mom@example.com>', null, 'PRIVATE dinner plans', 'Dinner')],
    SPAM: [msg('sp-1', 'Jobs <jobs@beta.com>', beta.messageIdAlt, 'Please share your CTC.')],
  };
  G.gmail.length = 0;
  const r = await rw.checkOnce();
  const calls = G.gmail.filter((c) => c.account === 'riya.jobs@gmail.com');
  check(r.stored === 2 && (await Thread.countDocuments({ user: riya._id })) === 2, 'the 2 replies to our emails are stored (INBOX + Spam, one matched by the Message-ID Gmail used)');
  check(calls.every((c) => c.method === 'GET'), 'read-only: only GET requests (no modify / trash / mark-read)', `${calls.length} calls`);
  const raws = calls.filter((c) => /format=raw/.test(c.path)).map((c) => c.path);
  const metas = calls.filter((c) => /format=metadata/.test(c.path));
  check(raws.length === 2 && !raws.some((p) => p.includes('in-2')) && metas.length === 3, 'metadata (5 headers) first for each; the full message ONLY for matches — never the unrelated one');
  check(metas.every((c) => /metadataHeaders=Message-ID/.test(c.path) && /metadataHeaders=In-Reply-To/.test(c.path) && /metadataHeaders=References/.test(c.path) && /metadataHeaders=From/.test(c.path) && /metadataHeaders=Date/.test(c.path)), 'metadata asks exactly Message-ID, In-Reply-To, References, From, Date');
  check((await Message.countDocuments({ text: /PRIVATE/ })) === 0, 'the unrelated mail is not stored');
  const lists = calls.filter((c) => c.path.startsWith('/messages?'));
  check(lists.some((c) => /labelIds=INBOX/.test(c.path)) && lists.some((c) => /labelIds=SPAM/.test(c.path) && /includeSpamTrash=true/.test(c.path)) && lists.every((c) => /q=newer_than%3A30d/.test(c.path)), 'messages.list: INBOX + SPAM, first run newer_than:30d');
  const cur = await ImapState.findOne({ user: riya._id, mailbox: 'gmail-api' }).lean();
  check(cur?.account === 'riya.jobs@gmail.com' && cur.lastInternalDate === clock, 'cursor per user + account (newest internalDate)');
  G.gmail.length = 0;
  await rw.checkOnce();
  check(G.gmail.filter((c) => c.path.startsWith('/messages?')).every((c) => new RegExp(`q=after%3A${Math.floor(clock / 1000) - 60}`).test(c.path)), 'next check: only messages after the last one (after:<time>)');
  check(!G.gmail.some((c) => c.account === 'arjun.jobs@gmail.com'), 'Arjun (replies off / access expired) is not read');
  check((await Message.countDocuments({ user: riya._id, direction: 'in' })) === 2, 'nothing stored twice');

  // my reply from the app goes out through the Gmail API too
  const t = await Thread.findOne({ job: acme._id }).lean();
  const before = G.sent.length;
  const rep = await run(repliesCtl.sendReply, fakeReq({ user: riya, params: { id: String(t._id) }, body: { body: 'Monday 11 AM works.' } }));
  const out = G.sent.at(-1);
  check(rep.statusCode === 201 && G.sent.length === before + 1 && out.account === 'riya.jobs@gmail.com' && /^In-Reply-To: <in-1@mail\.example>$/m.test(out.raw), 'reply from the app: Gmail API, same account, threading headers');
}

// ================================================================ 8. disconnect → revoke
origLog('\n── disconnect');
{
  const before = G.revoked.length;
  const d = await run(profileCtl.disconnectGmail, fakeReq({ user: riya }));
  check(d.statusCode === 200 && G.revoked.slice(before).includes('1//0g-refresh-RIYA-secret'), 'Disconnect → Google revoke endpoint called with the refresh token');
  const raw = await Profile.collection.findOne({ user: riya._id });
  check(!raw.gmail && !d.body.profile.gmail.connected, '… then deleted from the DB');
  // App Password after Google → the Google grant goes
  await connectGoogle(riya, { email: 'riya.jobs@gmail.com', refreshToken: '1//0g-refresh-RIYA-2' });
  const n = G.revoked.length;
  const ap = await run(profileCtl.connectGmail, fakeReq({ user: riya, body: { email: 'riya.app@gmail.com', appPassword: 'abcd efgh ijkl mnop' } }));
  const raw2 = (await Profile.collection.findOne({ user: riya._id })).gmail;
  check(ap.statusCode === 200 && raw2.method === 'app_password' && !raw2.tokenEnc && raw2.passEnc && G.revoked.slice(n).includes('1//0g-refresh-RIYA-2'), 'switching to an App Password removes the Google token (and revokes it) — one method at a time');
  check(ap.body.profile.gmail.method === 'app_password', '"Connected with App Password ✓ …"');
}

// ================================================================ 9. SMTP_USER only for SMTP_FALLBACK_USERS
origLog('\n── SMTP_USER fallback: owner only');
{
  const owner = await User.create({ name: 'Owner', email: 'owner@example.com', passwordSet: false });
  await mkProfile(owner._id);
  const other = await User.create({ name: 'Other', email: 'someone@example.com', passwordSet: false });
  await mkProfile(other._id);
  const jo = await mkJob(owner._id, 'Owner Co');
  const jx = await mkJob(other._id, 'Other Co');
  const qo = await sw.getQueueStatus(owner._id);
  check(qo.fromSource === 'env' && qo.sendingEnabled && /Emails will go from s\*\*\*@gmail\.com for now/.test(qo.senderWarning) && !qo.needsGmail, 'owner (in SMTP_FALLBACK_USERS), no Gmail → SMTP_USER as before, with the warning');
  envSent.length = 0;
  await sw.startSending(owner._id);
  clock += 4 * MIN;
  await sw.tick();
  check((await Job.findById(jo._id).lean()).status === 'sent' && envSent.at(-1)?.from.address === 'sender.account@gmail.com', '… and it is sent from SMTP_USER');

  const qx = await sw.getQueueStatus(other._id);
  check(!qx.sendingEnabled && qx.needsGmail && qx.fromSource === 'none' && qx.smtpMessage === 'Connect your Gmail in Profile first — emails go out from your own Gmail', 'anyone else without a Gmail → sending off: "Connect your Gmail in Profile first"');
  const send = await run(jobsCtl.startSend, fakeReq({ user: other, body: {} }));
  check(send.statusCode === 409 && /Connect your Gmail in Profile first/.test(send.body.message) && (await Job.findById(jx._id).lean()).status === 'drafted', 'Send all drafts → 409, nothing queued');
  const sentRow = await mkJob(other._id, 'Sent Co', { status: 'sent', sentMode: 'live', sentAt: new Date(clock) });
  const again = await run(jobsCtl.sendAgain, fakeReq({ user: other, params: { id: String(sentRow._id) } }));
  check(again.statusCode === 409 && !(await Job.exists({ user: other._id, allowDuplicate: true })), 'Send again → 409, no copy made');
  const th = await Thread.create({ user: other._id, job: sentRow._id, company: 'Sent Co' });
  await Message.create({ thread: th._id, user: other._id, direction: 'in', messageId: '<x1@sentco.com>', text: 'Hi', from: 'hr@sentco.com', date: new Date(clock) });
  const rp = await run(repliesCtl.sendReply, fakeReq({ user: other, params: { id: String(th._id) }, body: { body: 'Thanks!' } }));
  check(rp.statusCode === 409 && /Connect your Gmail/.test(rp.body.message), 'reply from the Replies page → 409');
  check((await sw.previewSend(other._id)).warnings.some((w) => /Connect your Gmail in Profile first/.test(w)), 'send dialog says the same');
  const pend = await mkJob(other._id, 'Draft Me', { status: 'pending', subject: '', body: '' });
  const proc = await run(jobsCtl.processJobs, fakeReq({ user: other, body: { ids: [String(pend._id)] } }));
  check(proc.statusCode === 200 && proc.body.drafting === 1, 'AI drafts (and the email finder) still work — only sending waits for a Gmail');
}

// ================================================================ 10. Google not set up
origLog('\n── Google not set up');
{
  const code = `
    process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/ajm_google_off_test'; process.env.JWT_ACCESS_SECRET = 'x'.repeat(40);
    process.env.GOOGLE_CLIENT_ID = ''; process.env.GOOGLE_CLIENT_SECRET = ''; process.env.SMTP_ENC_KEY = ${JSON.stringify(ENC_KEY)};
    process.env.SEND_MODE = 'test';
    const SRC = ${JSON.stringify(SRC)};
    const g = await import(SRC + '/controllers/google.controller.js');
    const a = await import(SRC + '/controllers/auth.controller.js');
    const { gmailPublic } = await import(SRC + '/models/Profile.js');
    const out = {};
    a.providers({}, { json: (b) => { out.providers = b; } });
    g.startLogin({}, { cookie() {}, redirect: (u) => { out.redirect = u; } });
    try { g.startConnect({ query: {}, user: { _id: 'u' } }, { cookie() {}, json() {} }); } catch (e) { out.connect = [e.status, e.message]; }
    out.googleReady = gmailPublic({}).googleReady;
    console.log(JSON.stringify(out));
    process.exit(0);`;
  const r = spawnSync('node', ['--input-type=module', '-e', code], { cwd: BACKEND, encoding: 'utf8' });
  const o = JSON.parse(r.stdout.trim().split('\n').pop() || '{}');
  check(o.providers?.google === false && o.redirect === 'http://localhost:5173/login?error=google_off', 'no GOOGLE_* → providers { google: false }, "Continue with Google" → /login?error=google_off', r.stderr.slice(0, 200));
  check(o.connect?.[0] === 503 && o.connect[1] === 'Google login is not set up yet' && o.googleReady === false, '"Connect with Google" → 503 "Google login is not set up yet"; the server still runs');
}

// ================================================================ 11. npm run setup-google + check-env
origLog('\n── npm run setup-google');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ajm-setup-google-'));
  const envPath = path.join(dir, '.env');
  const original = 'PORT=5001\nGOOGLE_CLIENT_ID=\nGOOGLE_CLIENT_SECRET=\nGROQ_API_KEY=gsk_keepme\n';
  fs.writeFileSync(envPath, original, { mode: 0o600 });
  const clean = { PATH: process.env.PATH, HOME: process.env.HOME, GOOGLE_SETUP_ENV_PATH: envPath };
  const run1 = spawnSync('node', ['scripts/setup-google.mjs'], { cwd: BACKEND, encoding: 'utf8', env: clean, input: `${CLIENT_ID}\n${CLIENT_SECRET}\nOwner@Example.com, second.owner@example.com\n` });
  const after = fs.readFileSync(envPath, 'utf8');
  const out = `${run1.stdout}${run1.stderr}`;
  check(run1.status === 0 && after.includes(`GOOGLE_CLIENT_ID=${CLIENT_ID}`) && after.includes(`GOOGLE_CLIENT_SECRET=${CLIENT_SECRET}`) && /^SMTP_FALLBACK_USERS=owner@example\.com,second\.owner@example\.com$/m.test(after), 'saves the 3 values (empty lines filled in place, the list lower-cased)');
  check(!out.includes(CLIENT_SECRET) && !out.includes(CLIENT_ID), 'the secret (and the id) are never printed', run1.stdout.split('\n').find((l) => /Saved/.test(l)) || '');
  check(/http:\/\/localhost:5173\/api\/auth\/google\/callback/.test(out), 'tells which redirect URI to register in Google Cloud');
  const backups = fs.readdirSync(dir).filter((f) => f.startsWith('.env.bak-'));
  check(backups.length === 1 && fs.readFileSync(path.join(dir, backups[0]), 'utf8') === original && after.split('\n')[3] === 'GROQ_API_KEY=gsk_keepme', 'backup first; other lines unchanged');
  const run2 = spawnSync('node', ['scripts/setup-google.mjs'], { cwd: BACKEND, encoding: 'utf8', env: clean, input: '\n\n\n' });
  check(run2.status === 0 && /Nothing changed/.test(run2.stdout) && fs.readFileSync(envPath, 'utf8') === after && fs.readdirSync(dir).filter((f) => f.startsWith('.env.bak-')).length === 1, 'Enter keeps everything → "Nothing changed", no new backup');
  const bad = spawnSync('node', ['scripts/setup-google.mjs'], { cwd: BACKEND, encoding: 'utf8', env: clean, input: 'not-a-client-id\n' });
  check(bad.status === 1 && fs.readFileSync(envPath, 'utf8') === after, 'a wrong client id → nothing written');
  fs.writeFileSync(envPath, `GROQ_API_KEY=gsk_x\nTAVILY_API_KEY=tvly-x\nGOOGLE_CLIENT_ID=${CLIENT_ID}\nGOOGLE_CLIENT_SECRET=${CLIENT_SECRET}\nSMTP_FALLBACK_USERS=owner@example.com\n`);
  const ce = spawnSync('node', ['scripts/check-env.mjs'], { cwd: BACKEND, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, CHECK_ENV_BACKEND_DIR: dir } });
  const lines = ce.stdout.split('\n').filter((l) => /^\s+(GOOGLE_CLIENT_ID|GOOGLE_CLIENT_SECRET|SMTP_FALLBACK_USERS):/.test(l));
  check(lines.length === 3 && lines.every((l) => /will load ✓/.test(l)) && /1 app account\(s\)/.test(lines[2]) && !ce.stdout.includes(CLIENT_SECRET) && !ce.stdout.includes(CLIENT_ID) && !ce.stdout.includes('owner@example.com'), 'check-env: the 3 keys "will load ✓" (+ how many accounts) — never a value');
  fs.rmSync(dir, { recursive: true, force: true });
}

// ================================================================ 12. nothing secret anywhere
{
  const all = printed.join('\n');
  const encs = (await Profile.collection.find({}).toArray()).flatMap((p) => [p.gmail?.tokenEnc?.data, p.gmail?.passEnc?.data].filter(Boolean));
  const leaked = [...SECRETS].filter((s) => all.includes(s));
  check(printed.length > 5 && !leaked.length && !encs.some((e) => all.includes(e)) && !/eyJhbGciOi|4\/0AeanS/.test(all), 'logs: no client secret, refresh / access / id token, code or encrypted value', `${printed.length} lines checked`);
  check(printed.filter((l) => /^\[(gmail|google)\]/.test(l)).every((l) => !/[a-z0-9.]+@(gmail|example)\.com/.test(l.replace(/\b\w\*\*\*@/g, ''))), 'logs: emails masked');
}

server.close();
rw.__resetReplyWorker();
sw.__resetSendWorker();
ma.__resetAccounts();
google.__resetGoogle();
await mongoose.connection.db.dropDatabase();
await mongoose.disconnect();
fs.rmSync(UPLOADS, { recursive: true, force: true });
origLog(`(test DB dropped after the run)\n\n${pass}/${pass + fail} passed (0 real Google / Gmail / Groq / Tavily calls, 0 real emails)`);
process.exit(fail ? 1 : 0);
