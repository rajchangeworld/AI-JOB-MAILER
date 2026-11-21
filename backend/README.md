# AI Job Mailer — Backend (auth + profile + companies + AI drafts + email finder + sending + replies)

Node.js + Express + MongoDB API for the AI Job Mailer frontend. It lives in `backend/` inside the frontend
project, as a separate Node project with its own `package.json` and `node_modules`.

Sign-up / login with 30-day sessions, password reset and change, the profile with resume upload, companies,
AI drafts (Groq), the email finder (Tavily + Groq), Gmail sending (SMTP) and the replies inbox (Gmail IMAP,
read-only). The frontend uses all of these for real; only auth can be mocked (`VITE_MOCK_AUTH=true`).

## Setup

You need Node 18+ and MongoDB.

```bash
# 1. MongoDB: either local…
brew tap mongodb/brew && brew install mongodb-community   # once
brew services start mongodb-community
#    …or a free MongoDB Atlas cluster: put its connection string in MONGO_URI

# 2. Backend
cd backend
npm install
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"   # paste into JWT_ACCESS_SECRET
npm run dev            # nodemon: restarts when src/ or .env change
```

From the frontend folder you can also run `npm run backend` (same as `npm --prefix backend run dev`). Run the
frontend with `npm run dev` in a second terminal.

When it's working you'll see:

```
✓ MongoDB connected → 127.0.0.1:27017/ai-job-mailer
✓ API ready → http://localhost:5001/api  (development)
```

If MongoDB isn't reachable, the server exits and tells you so. It never runs without a database.

### Port 5000 on macOS

macOS AirPlay Receiver already listens on port 5000, so requests there get a `403` from macOS, not from this
API. Either:
- set `PORT=5001` in `backend/.env` (this repo's local `.env` already does), or
- turn AirPlay Receiver off: System Settings → General → AirDrop & Handoff.

The frontend's Vite proxy reads `PORT` from `backend/.env`, so nothing else needs to change.

### How the frontend reaches the API

The frontend `.env` sets `VITE_API_URL=/api`. Vite (`vite.config.js`) forwards `/api/*` to this backend, so
the browser only ever talks to `localhost:5173`. That means no CORS problems in development, and the refresh
cookie is first-party.

To point the frontend at another backend: `BACKEND_URL=https://api.example.com npm run dev`.

In production, either serve both from one domain or set `VITE_API_URL` to the API URL. Also add the frontend
origin to `FRONTEND_URL`, and use `COOKIE_SAMESITE=none` if they're on different sites.

## Environment (`backend/.env`)

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `5000` | `5001` on macOS (see above) |
| `NODE_ENV` | `development` | `production` hides 500 error details and forces Secure cookies |
| `MONGO_URI` | (required) | `mongodb://127.0.0.1:27017/ai-job-mailer` or an Atlas `mongodb+srv://…` URI |
| `FRONTEND_URL` | `http://localhost:5173` | CORS allow-list (comma-separated). The first entry is used in reset links |
| `JWT_ACCESS_SECRET` | (required) | Long random value. In production the server **refuses to start** with `change_me…` or anything under 32 characters |
| `ACCESS_TOKEN_TTL` | `15m` | Access token lifetime |
| `REFRESH_TOKEN_DAYS` | `30` | Session length, sliding |
| `COOKIE_SAMESITE` | `lax` | `none` when frontend and API are on different sites (Secure is then forced on) |
| `SMTP_HOST` / `SMTP_PORT` | `smtp.gmail.com` / `465` | |
| `SMTP_USER` / `SMTP_PASS` | (empty) | Password-reset emails + the **fallback sender** for users who haven't connected their own Gmail in Profile. Empty → reset links are **printed in the server console**. See *Gmail App Password* below |
| `MAIL_FROM` | `SMTP_USER` | e.g. `"AI Job Mailer <you@gmail.com>"` (reset emails) |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | (empty) | Google OAuth client (Web application). "Continue with Google" + "Connect with Google". Empty → the server runs, Google buttons are disabled ("Google login is not set up yet"). Fill with `npm run setup-google --prefix backend` (secret typed hidden, never printed) |
| `GOOGLE_REDIRECT_URI` | `<FRONTEND_URL>/api/auth/google/callback` | The ONE redirect URI to register in Google Cloud (both flows). In dev it's the frontend origin (`http://localhost:5173/...`) — Vite proxies `/api`, so the session cookie lands on the app's own origin |
| `SMTP_FALLBACK_USERS` | (empty) | App **login** emails (comma-separated) that may send from `SMTP_USER` without connecting their own Gmail — the owner. Everyone else must connect a Gmail. Empty → nobody sends from `SMTP_USER` |
| `SMTP_ENC_KEY` | (empty) | 32 random bytes, base64 — encrypts the Gmail App Passwords connected in Profile (AES-256-GCM). **Don't type one:** `npm run gen-key --prefix backend` writes it (backup first, value never printed, does nothing if one is set). Keep it: a new key means every connected Gmail must connect again. Empty → the server runs, Profile → "Connect" is off |
| `IMAP_HOST` / `IMAP_PORT` | `imap.gmail.com` / `993` | Replies — each user's own Gmail and the `SMTP_USER` inbox, read-only |
| `REPLY_POLL_MINUTES` | `3` | How often the server checks Gmail for replies (1–60) |

Settings are checked at startup. A missing `MONGO_URI` or `JWT_ACCESS_SECRET`, or an unsafe production
secret, stops the server with a clear message.

### How `.env` is loaded

`src/config/envFile.js` reads `backend/.env` by absolute path, so it works from any folder. It is forgiving:
- a UTF-8 BOM, Windows line endings, a leading `export `, spaces around `=`, surrounding quotes, `# comments`
  after a value, and a missing final newline all work;
- for a key that appears more than once, **the last non-empty value wins**, so an empty `KEY=` line never blanks a real key.

A variable already exported in your shell wins over the file (that is how `GROQ_API_KEY= npm run dev`
turns AI off for one run). On startup the server prints `set` / `empty` / `missing` for GROQ_API_KEY,
TAVILY_API_KEY, SMTP_USER and SMTP_PASS (never a value), with a warning when a key is defined twice.

Something not loading? `node backend/scripts/check-env.mjs` (or `npm run check-env` here) lists every line
as key + `has value` / `EMPTY` / `comment` / `not KEY=VALUE` (no values) and points out:
- duplicates;
- typos (`TAVILLY_API_KEY`, `TAVILY_KEY`);
- commented-out keys and spaces in names;
- a missing final newline;
- keys put in the frontend's `.env` by mistake;
- shell overrides.

It ends with what the app will actually see, and exits 0 when the Groq and Tavily keys both load.

## How the 30-day login works

| | Access token | Refresh token |
|---|---|---|
| What | JWT `{ sub: userId }`, HS256 | Opaque `"<sessionId>.<48 random bytes, base64url>"` |
| Lifetime | 15 min | 30 days, pushed forward on every refresh |
| Where it lives | Frontend **memory only** (never localStorage) | httpOnly cookie `ajm_rt`, path `/api/auth` |
| How it's sent | `Authorization: Bearer <token>` header | Cookie, automatically, to `/api/auth/*` |
| Stored on the server | nothing | `sha256(secret)` in `sessions`, one document per browser/device |

1. Signup, login or reset returns `{ user, accessToken }` and sets the `ajm_rt` cookie.
2. The frontend sends the access token with each request. When it expires, the API answers
   `401 { details: { code: 'TOKEN_EXPIRED' } }`.
3. The frontend then calls `POST /api/auth/refresh`. The server checks the cookie, **rotates** it (new
   secret, new hash, expiry +30 days) and returns a new access token. The frontend retries the original
   request. Parallel requests share one refresh.
4. When the app opens, the frontend calls `/auth/refresh` first. A valid cookie logs you straight in, so you
   never see the login page while you have a session. Use the app at least once every 30 days and you stay
   logged in.

**Protections:**
- **Reuse detection:** if a session's *old* secret is used after it was rotated, the cookie was probably
  copied. Every session of that user is revoked and the response is `401 REFRESH_INVALID`.
- **Two-tab grace window:** when two tabs refresh at the same moment, one wins the atomic rotation. The other,
  if it arrives within 30 seconds with that just-replaced secret, gets an access token but no new cookie,
  because the browser already holds the winner's cookie. Without this, opening the app in two tabs would log
  you out everywhere. (This adds `prevTokenHash` and `rotatedAt` to `Session`.)
- **Password reset or change** revokes every session, then starts one for the current browser.
- **Access tokens can't be recalled:** they are stateless, so one that was already issued keeps working
  until it expires (at most 15 minutes), even after logout-all.

**Frontend requirement:** every request must use `credentials: 'include'`, or the cookie is neither sent nor
saved. `src/api/client.js` already does this.

## Endpoints

Base URL `http://localhost:<PORT>/api` (or `/api` through the Vite proxy). 🔒 = needs
`Authorization: Bearer <accessToken>`.

| Method | Path | Body | Success |
|---|---|---|---|
| GET | `/health` | | `{ ok: true }` |
| POST | `/auth/signup` | `{ name, email, password }` | `201 { user, accessToken }` + cookie. Also creates the profile (fullName, senderEmail) |
| POST | `/auth/login` | `{ email, password }` | `{ user, accessToken }` + cookie |
| POST | `/auth/refresh` | (cookie) | `{ user, accessToken }` + rotated cookie |
| POST | `/auth/logout` | (cookie) | `{ ok: true }`, ends this session, clears the cookie |
| POST | `/auth/logout-all` 🔒 | | `{ ok: true }`, ends every session |
| GET | `/auth/me` 🔒 | | `{ user }` |
| POST | `/auth/forgot-password` | `{ email }` | always `{ ok: true, message: "If this email is registered, a reset link has been sent" }` |
| POST | `/auth/reset-password` | `{ token, password }` | `{ user, accessToken }` + cookie |
| POST | `/auth/change-password` 🔒 | `{ currentPassword, newPassword }` | `{ ok: true, accessToken, user }` + cookie. A Google-only account ("Set a password") sends only `newPassword` |
| GET | `/auth/providers` | | `{ google }` — is "Continue with Google" set up? |
| GET | `/auth/google/start` | | `302` to Google (sign in / sign up) |
| GET | `/auth/google/callback` | `?code&state` (from Google) | `302` to `FRONTEND_URL/auth/google/done` (session cookie set) or `/login?error=<code>`; for "Connect with Google" → `/app/profile` or `/onboarding` `?gmail=connected` / `?gmail_error=<code>` |
| GET | `/profile` 🔒 | | `{ profile, profileCompleted }`. The profile is created if missing |
| POST / PUT | `/profile` 🔒 | `multipart/form-data` | `{ profile, profileCompleted: true }` |
| GET | `/profile/resume` 🔒 | | your PDF, `inline` (`404` if none) |
| POST | `/profile/gmail` 🔒 | `{ email?, appPassword }` (JSON) | `{ profile }` — "Connect & test" / change password (no `email` = the connected one). See below |
| DELETE | `/profile/gmail` 🔒 | | `{ profile }` — disconnect: emails go from `SMTP_USER` again |

```ts
user    = { id, name, email, profileCompleted, createdAt }
profile = { fullName, senderEmail, phone, portfolio, github, linkedin, summary /* ≤1500 */,
            skills: string[], projects: [{ name, description }],
            dailyLimit /* 1–500, default 400 */, gapMinutes /* 1–30, default 3 */,
            gmail: { connected, email /* masked: r***@gmail.com */, status /* 'connected' | 'auth_failed' */,
                     connectedAt, error, keyReady /* SMTP_ENC_KEY set */, keyStatus },
            resumeName, resumeSize, resumeUploadedAt, updatedAt }
```

**Sending Gmail (each user's own account):**
- `POST /profile/gmail` checks the login first — `smtp.gmail.com:465` `verify()` and an `imap.gmail.com:993` login +
  logout; **no email is sent**. Only when both work is the App Password (16 characters, spaces stripped) saved,
  **AES-256-GCM encrypted** with `SMTP_ENC_KEY` (`{ iv, tag, data }`, the user id bound in as AAD). The Gmail then
  becomes `senderEmail` (the signature too) and can't be changed in the normal profile form while connected.
- Errors: wrong password (535 / EAUTH, also on IMAP) → `400` "App Password is wrong or was deleted — create a new one
  (Google Account → Security → 2-Step Verification → App passwords)"; network → `502` "Couldn't reach Gmail — check
  your internet connection"; no `SMTP_ENC_KEY` → `503` "Run npm run gen-key --prefix backend first". Gmail's own
  text is never passed on. 5 tries per 10 min (`429` after that — Gmail locks accounts after many failed logins).
- **The password never leaves the server:** `gmail.passEnc` is `select: false` (only `services/mailAccount.js`
  loads it) and `toJSON` drops it; no response, log or error contains it or its encrypted form (tested).

**Saving the profile:**
- Partial update: only the fields you send change.
- `skills` and `projects` are JSON strings. `skills` also accepts `"React, Node.js"`.
- The `resume` file field must be a PDF (type, `.pdf` name and the `%PDF-` header are all checked), max
  5 MB. It's required only while no resume has been saved.
- Files are stored as `uploads/resumes/<userId>-<timestamp>.pdf`. The previous file is deleted after a
  successful replace, and the new upload is deleted if the save fails. The disk filename is never returned.
- The first successful save sets `user.profileCompleted = true`.

### Companies (`/api/jobs` 🔒)

Every route only reads and writes the logged-in user's own rows.

| Method | Path | Body | Success |
|---|---|---|---|
| POST | `/jobs/preview` | `{ rows: [{ company?, email?, role, about? }] }` (max 500) | `{ rows: [{ index, company, email, role, about, result, message, … }], summary }`. Saves nothing |
| POST | `/jobs/bulk` | same as preview | `201 { created, jobs, skipped: [{ index, company, result, message, existingStatus? }] }` (`200` when nothing was new) |
| GET | `/jobs` | `?status=pending,not_found` (optional) | `{ jobs }` in send order (`order` ascending) |
| GET | `/jobs/stats` | | `{ total, pending, finding, not_found, drafting, drafted, queued, sending, sent, failed, skipped }` |
| PATCH | `/jobs/reorder` | `{ ids: [...] }` new order of movable rows | `{ jobs }`. The listed rows swap positions among themselves; locked rows and rows not listed stay put |
| PATCH | `/jobs/:id` | `{ company?, email?, role?, about?, subject?, body? }` | `{ job }` |
| DELETE | `/jobs/:id` | | `{ ok: true }`. Deletes the row for good, with its reply thread + messages. `409` while `queued` / `sending` (Cancel first) |
| POST | `/jobs/bulk-action` | `{ ids, action: 'delete' }` | `{ action, done: [id], skipped: [{ id, company, reason }] }` — queued / sending rows are skipped |
| POST | `/jobs/:id/send-again` | | `201 { job }` — see "Send again" below |

```ts
job = { id, company, email, role /* free text, e.g. "Flutter Developer" */, about /* ≤1000 */,
        status, order, subject, body, error, emailSource /* 'user' when typed */, emailConfidence,
        allowDuplicate, copyOf, nextRetryAt, draftAttempts, findAttempts, draftEdited,
        sentAt, createdAt, updatedAt }
```

**Row checks** (preview and bulk run the same ones, in this order):
1. `email` must be valid if given → else `invalid` "Invalid email". No company name but a company email →
   the name comes from the domain (`hr@cred.club` → "Cred"). Personal domains (gmail, yahoo, outlook,
   hotmail, live, icloud, …) don't count.
2. One company = one email, ever. Matched by normalized name (`Swiggy` / `swiggy pvt ltd` / `Swiggy.com` →
   `swiggy`), exact email, or the same non-personal email domain (`@swiggy.in`, subdomains included):
   a saved row (any status) → `already_added` (+ `existingStatus`, `existingSentAt`), an earlier row in the
   same request → `duplicate_in_batch`.
3. `role` is free text, used exactly as written ("Flutter Developer", "SDE-1 Backend", "UI/UX Intern"): trimmed,
   spaces collapsed, 2–80 characters → else `invalid` with the reason. A bare old shortcut (`fe`, `be`, `mern`,
   `full stack`, `rn`, …) becomes its old title ("Frontend Developer" …). Rows saved before free text keep their slug
   in the DB and are shown / drafted with that title. Checked after duplicates, because fixing the role wouldn't help
   a duplicate.

`summary = { new, withEmail, withoutEmail, duplicates, alreadyAdded, invalid, roleMissing }`.
New rows are saved as `pending`, in the order given, at the bottom of the list. A unique index
(`one_row_per_company`: `{ user, companyKey }` for rows with `allowDuplicate: false`) also stops two parallel
requests from adding the same company twice. On startup `migrateJobs()` swaps the old `{ user, companyKey }`
unique index for it, and removes the old `archived` / `archivedAt` fields from every row (archive was removed,
so no row stays hidden). Idempotent, and it never changes `updatedAt`.

**Locked rows:** while a row is `queued`, `sending` or `sent`, PATCH and reorder answer `409`; DELETE only while
`queued` / `sending` (sent rows can be deleted). Updates also check that the status hasn't
changed since the row was read. Adding an email to a `not_found` row puts it back to `pending`.

**Delete** of a sent row: the one-email-per-company check no longer knows the company. The send itself keeps
counting toward the 24h daily limit (a `SendLog` entry with only a time and mode, removed after 2 days).

**Send again** (`POST /jobs/:id/send-again`, only for a `sent` row, only after the user confirmed it in the app):
a new copy of the row (`pending` → new AI draft → `drafted`) with `allowDuplicate: true`, `copyOf` and
`dupConfirmedAt`. Its first draft gets the email the company already received as `previousDraft` ("write a clearly
different version"). The send worker skips the one-email-per-company check ONLY for such confirmed copies, and only
against the same company's own rows; other rows that match a sent company are still `skipped`. The daily limit and
the gap apply as usual. One open copy per company (`409` while one is unsent). A copy's company can't be changed.

### AI drafts (Groq)

Rows that have an email get a role-specific draft automatically: `pending` → `drafting` → `drafted`.
Rows without an email stay `pending` (email finding comes later). Nothing is sent.

| Method | Path | Body | Success |
|---|---|---|---|
| POST | `/jobs/process` | `{ ids? }` | `{ started, message? }`. Queues the given rows (or all your `pending` rows with an email) |
| POST | `/jobs/:id/regenerate` | | `{ job, unchanged }`. Drafts now and waits for the AI. `pending` (with email), `drafted` or `draft_failed`, else `409`. AI off / daily limit → `503` with the message |
| GET | `/jobs/ai-status` | | `{ enabled, model, busy, queued, pausedUntil, draftsToday }` (your rows only) |

Also:
- `POST /jobs/bulk` queues the new rows that have an email.
- `PATCH /jobs/:id`:
  - An email added to a `pending` / `not_found` row → `pending` + queued.
  - A change to company / role / about on a `drafted` row keeps the draft and sets `draftStale: true`.
  - Editing subject / body keeps it `drafted` and clears `draftStale`.
  - Any edit while `drafting` cancels that draft and queues the row again.
- `job` also has `draftedAt` and `draftStale`.

**Config** (`backend/.env`, all optional): `GROQ_API_KEY` (empty = AI off; the server still runs),
`GROQ_MODEL` (default `openai/gpt-oss-120b`), `DRAFT_CONCURRENCY` (default `1`, because the free tier is ~8K
tokens/min). Startup prints `AI drafts: on (model …)` or `AI drafts: OFF`.

**How it works** (`src/services/`):

`groq.js` is a plain `fetch` to Groq's OpenAI-compatible endpoint:
- JSON mode, 30 s timeout. gpt-oss models get `reasoning_effort: "low"`.
- Per-minute 429 → waits for `retry-after` and retries (3 tries). Daily 429 (TPD / RPD) → `AiLimitError`.
- 401 → "GROQ_API_KEY is wrong". Unknown model → an error that names it. Invalid JSON → 1 retry.
- Logs model, status, ms, tokens and the remaining quota, never the key or the prompts.

`draft.js` holds the prompt and the validation:
- The AI receives only `{ company, role, about, profile }`. Profile = name, summary, skills, projects, links and phone; never an email address, id or token.
- The system prompt includes an example built from the user's own profile.
- Each draft is checked: subject 10–80 chars, body 80–170 words (the prompt asks for 90–150), mentions the company, no placeholders, no links or emails outside the profile, no markdown, and project bullets name no technology that isn't in that project's description or the skills.
- With an empty `about`, the company line must be exactly "I'd love to bring this experience to {company}'s team.", and the body may not praise or describe the company (reputation, known for, leading, products, platform, users, market, …).
- One `Fix: …` retry, then `pending` with a short error message.

`draftWorker.js` is the in-process queue (one server instance):
- Rows are processed in `order`.
- A result is saved only if the row is still `drafting` and unchanged, so an edit or delete during drafting wins.
- Daily limit → pause; the remaining rows wait with "Groq daily free limit used up — … (~HH:MM)" and `nextRetryAt` = the reset time, and everything resumes on its own after the reset.
- On startup, rows stuck in `drafting` are queued again. With a key set, rows parked by "AI off" / the daily limit are queued too (a known reset time in the future is waited for).

**Regenerate** sends the current text as `previousDraft` with an extra rule: "write a clearly DIFFERENT version —
different opening, wording and closing ask, same facts" at temperature 0.9 (first drafts: 0.6). If the answer is the
same text (case / punctuation / spacing ignored) it tries once more; `unchanged: true` = same both times.
Editing subject / body by hand sets `draftEdited` (the app asks before Regenerate replaces it).

**Automatic retries** (`retryWorker.js`, timed by `job.nextRetryAt` in the DB, so a restart doesn't lose them;
checks every 2 s; never sends anything):
- A failed draft (Groq error, timeout, the validator rejecting it twice) → `pending` with the error and
  `nextRetryAt` = now + 30 s. After 5 automatic retries → `draft_failed` ("Try again" = `POST /jobs/process
  { ids }`, which starts the count over).
- Groq's daily limit → no 30 s retries: `nextRetryAt` = the reset time.
- A setting to fix (wrong key, AI off, no name in the Profile) → no automatic retry.
- An edit, "Try again" or delete before the time cancels the scheduled retry.

### Email finder (Tavily + Groq)

Rows **without** an email: `pending` → `finding` → the official domain and a public hiring email are found → `pending`
with the email → drafted automatically. Otherwise `not_found` (reason in `error`), or `skipped` when the email
already belongs to another of your rows. Nothing is sent.

| Method | Path | Body | Success |
|---|---|---|---|
| POST | `/jobs/process` | `{ ids? }` | `{ finding, drafting, started, message? }`. Rows without an email → finder, with one → drafter |
| POST | `/jobs/:id/find` | | `{ job, message? }`. "Find again": one more search with words this row hasn't used. Only for `not_found` rows or `pending` rows without an email, else `409` |
| GET | `/jobs/ai-status` | | also `finder: { enabled, busy, queued, pausedUntil, creditsUsedThisMonth, monthlyBudget, foundToday, notFoundToday }` |

Also:
- `POST /jobs/bulk` sends new rows without an email to the finder.
- `PATCH /jobs/:id` with an email on a `not_found` / `finding` / `skipped` row → `emailSource: 'user'`, `pending`, then drafted. An in-flight search is discarded.
- `job.emailFoundAt` is set when the finder found the email. `emailSource` = the page it was found on; `emailConfidence` = `high` | `medium` | `low`.

**Config** (all optional): `TAVILY_API_KEY` (the finder needs this and `GROQ_API_KEY`), `FIND_CONCURRENCY` (1),
`FIND_MAX_CREDITS` (4 Tavily credits per company, a hard cap), `TAVILY_MONTHLY_CREDITS` (1000, the free plan).

**Pipeline** (`src/services/emailFinder.js`). Only the company name, `about` and domains go to Tavily / Groq.
1. **Domain** — one basic search, "&lt;company&gt; official website". Job boards and social sites (LinkedIn, Glassdoor, Naukri, …) are ignored. A domain whose name matches the company wins; otherwise Groq picks from the list only.
2. **Emails** — stops as soon as a hiring address turns up, never over the cap:
   - a same-domain search with full page text (free in Tavily);
   - an extract of up to 3 careers / contact / about pages (≤1 credit; failed pages are free);
   - one broader search, only if nothing was found.
   Obfuscated addresses (`[at]`, `(at)`, `AT … DOT`) are decoded.
3. **Filter** — the address must be on the official domain or a subdomain. support / sales / privacy / noreply / press / legal / … are dropped. Ranking: careers / jobs / hr / talent first, then a person on a careers page, then contact / info / hello.
4. **Groq picks** — only an address that is in the candidates. While Groq's daily limit is used up, code rules pick instead, with confidence one level lower.
5. **MX** — the email's domain must have an MX record (5 s timeout).
6. **Duplicate** — if the email or its domain is already on another of your rows → `skipped`.

**Credits** (`src/services/tavily.js`, per docs.tavily.com):
- Basic search = 1 credit; extract = 1 per 5 successful URLs.
- Usage is read from `include_usage` and added to the `AiUsage` collection (`{ month, service: 'tavily', credits }`).
- 432 / 433 (plan / pay-as-you-go limit), or a month whose budget can't cover another company → the finder pauses until the 1st of next month. Rows wait with "Tavily monthly free limit used up — …" and are picked up again automatically.
- 401 → "TAVILY_API_KEY is wrong".

`src/services/findWorker.js` is the in-process queue, the same pattern as the draft queue. Rows stuck in `finding` are queued again on startup.

**Automatic retries** for `not_found`: 30 s later (`nextRetryAt`) it searches again, at most 3 searches per company
(the first + 2 retries), and each retry with searches this row hasn't run (`findQueries`): "&lt;company&gt; careers
email" → "… hr email" → "… jobs contact" (and new words for the website search when that wasn't found). Pages
already read aren't extracted again and a found website is reused (`findDomain`), so retries cost less. All automatic
tries of one company together use at most 8 Tavily credits (`findCredits`). With fewer than 50 credits left this
month there's no automatic retry (the row says why). "Find again" always runs one more search (normal per-search
cap) and no automatic retry follows it.

**Continue with Google** (identity only: `openid email profile`):
- `/auth/google/start` puts `state` (random), the PKCE `code_verifier` (S256) and a `nonce` in one signed, httpOnly,
  SameSite=Lax, 10-minute cookie (`ajm_gstate`, path `/api/auth/google`, single use) and redirects to Google.
- The callback checks `state`, exchanges the code with the verifier, and verifies the `id_token`: RS256 signature with
  Google's keys, `aud` = our client id, `iss` = Google, not expired, our `nonce`, `email_verified = true` — any
  failure → `/login?error=…`, no session, no account.
- Account: by Google id → else the existing account with that verified email (Google gets linked) → else a new one
  (no password, name from Google, profile like a normal sign-up). Then exactly the normal session (`ajm_rt` cookie,
  rotation). **No token in any URL**: the app lands on `/auth/google/done` and calls `/auth/refresh`. No Google
  token is stored for sign-in.
- Google-only accounts: password login fails like any wrong password; Settings shows "Set a password" (no current
  password); Forgot password works for them.

### Sending (Gmail SMTP / Gmail API)

"Send all drafts" queues `drafted` rows. The server then sends them top-to-bottom (by `order`), **one every
Profile → gap minutes** (default 3), **at most Profile → daily limit per rolling 24h** (default 400, max 500),
with the Profile resume attached. A queue survives a restart.

**Safety:**
- **`SEND_MODE`:** anything except exactly `live` means **TEST mode**. Every email then goes to `SEND_TEST_TO`, with the subject prefixed `[TEST → <real recipient>]`; everything else works as in live mode.
- **Test sends:** rows still become `sent` (`sentMode: 'test'`). "Reset test sends" puts them back to `drafted`; live sends are never touched.
- **Startup:** runs Gmail `verify()` and logs `Gmail sending: on (TEST → x***@y)` / `on (LIVE)` / `OFF — …`. Emails in logs are masked.
- **Before each email** the row is re-checked; if that company, email or domain already got a **live** email, it becomes `skipped`.
- **A row that was mid-send when the server stopped** becomes `failed` ("check Gmail's Sent folder"). It is **never resent automatically**.
- **From whom:** each user sends from **their own Gmail** (Profile → Sending Gmail), one method at a time (`gmail.method`):
  - **Connect with Google** (`GET /profile/gmail/google/start?replies=1&returnTo=profile|onboarding` 🔒 → `{ url }`; the page then goes there): scopes `openid email gmail.send` (+ `gmail.readonly` when "Show replies in the app" is on), `access_type=offline`, `prompt=consent`, state + PKCE + nonce. The Gmail comes from the verified `id_token`; the **refresh token is stored AES-256-GCM encrypted** (`SMTP_ENC_KEY`, user id as AAD); "Send email" not granted → nothing saved (`google_scope`). Sending = Gmail API `users.messages.send` with the MIME built by nodemailer's MailComposer (same From / To / Subject / text / html / resume / Message-ID); access tokens are made from the refresh token and cached in memory until they expire. Each row stores Gmail's id (`gmailId`) and our Message-ID (+ `messageIdAlt` if Gmail used another one). `invalid_grant` / 401 → that user's `gmail.status = 'auth_failed'`, their queue pauses (`smtp_auth`): "Google access expired — press "Connect with Google" again in Profile" (in Testing mode Google expires refresh tokens after ~7 days). Disconnect revokes the token at Google, then deletes it.
  - **App Password** (`POST /profile/gmail`, see Profile): SMTP per-user transport.
  - `From: "<fullName>" <that Gmail>`, Message-ID on its domain; the queue status has `from` (masked), `fromSource` (`profile` | `env` | `none`) and `fromMethod`. Each sent row stores `sentFrom`.
- **No Gmail connected:** only app accounts in `SMTP_FALLBACK_USERS` (the owner) send from `SMTP_USER`, with the warning "Emails will go from s***@gmail.com for now — connect your Gmail in Profile". Everyone else: "Send all drafts", Send again and replies → `409` "Connect your Gmail in Profile first"; the queue status has `needsGmail: true` (send bar + a Companies banner). AI drafts and the email finder keep working.
- **No Reply-To:** replies come back to the account that sent the email — the inbox the Replies feature reads.
- **`SEND_GAP_SECONDS_OVERRIDE`** (fast gaps) works only in TEST mode. `SMTP_FAKE=1` (tests) uses a local fake transport, so nothing is sent.

| Method | Path | Body | Success |
|---|---|---|---|
| GET | `/jobs/send-preview?includeLow=0\|1` | | `{ drafted, willQueue, lowConfidence, stale, notFound, remainingToday, gapMinutes, etaMinutes, mode, warnings[] }` |
| POST | `/jobs/send` | `{ ids?, includeLow? }` | `{ queued, status }`. `drafted` → `queued` (low-confidence emails only with `includeLow`). `409` without a resume, `503` when sending is off |
| GET | `/jobs/queue-status` | | `{ mode, sendingEnabled, running, paused, pausedReason, pausedUntil, nextSendAt, queued, sending, sentLast24h, dailyLimit, gapMinutes, remainingToday, etaFinish, batchSent, batchTotal, … }` |
| POST | `/jobs/queue/pause` · `/jobs/queue/resume` | | status. Resume clears `manual`; `daily_limit` only once the 24h window allows; `smtp_auth` only if Gmail login works again; `gmail_limit` after 24h |
| POST | `/jobs/:id/cancel` · `/jobs/:id/retry` | | `{ job }`. queued → drafted · failed → queued (`409` otherwise) |
| POST | `/jobs/reset-test-sends` | | `{ reset }` |

**Errors:**
- **Wrong App Password (535):** the row goes back to `queued` and only **that user's** queue pauses (`smtp_auth`). Their own Gmail → it is marked "Gmail login failed — connect your Gmail again in Profile" (never sent from another account instead); Resume works after reconnecting. `SMTP_USER` → fix `backend/.env`. Other users keep sending.
- **Gmail limit (550 5.4.5 / 421 4.7.x):** the row goes back to `queued` and sending pauses for 24h.
- **Recipient rejected (550 5.1.1 / 553):** the row becomes `failed` ("This email address does not exist") and the queue continues.
- **Network:** retried at the next gap, then `failed` after 2 attempts.

Each email stores `messageId` (for replies), `sentAt` and `sentMode`.

### Replies (Gmail IMAP, read-only)

"Connect with Google" with `gmail.readonly`: the same rules through the **Gmail API, read-only** (GET requests only):
`messages.list` (INBOX + SPAM, `newer_than:30d` the first time, then `after:<last check>`) → `messages.get
format=metadata` (the 5 headers) → only for a match the full message (`format=raw`, parsed by the same code as IMAP).
Cursor per user + account (the newest `internalDate`). Without `gmail.readonly`: "Replies off for this Gmail —
reconnect with replies on" (`/replies/status` → `repliesOff`, `note`).

Every `REPLY_POLL_MINUTES` (first check ~30s after startup) the server reads new mail — **INBOX + Spam** (found by the
`\Junk` flag) — in:
- **each user's own Gmail** (connected in Profile), with their App Password (decrypted in memory only), for the emails
  they sent from it;
- the **`SMTP_USER` inbox**, for everything sent from it (users without their own Gmail, and older sends).
An inbox nothing was sent from isn't opened. A Gmail whose login fails is marked "connect again" and not tried until
it is reconnected (Gmail locks accounts after repeated failures); the others are still read. If a user's Gmail is the
`SMTP_USER` account itself, it is read once.

**Privacy (strict):**
- **Read-only:** mailboxes are opened with `EXAMINE` and bodies fetched with `BODY.PEEK[]`, so nothing in Gmail is
  ever marked read, flagged, moved or deleted.
- **Only our replies are kept.** Step 1 reads 5 headers per message (Message-ID, In-Reply-To, References, From,
  Date). A message is ours when **a)** In-Reply-To / References contains one of our sent `messageId`s, **b)** it is a
  bounce from `mailer-daemon@` / `postmaster@` that contains one of our `messageId`s, or **c)** its From is the
  recipient of a **live** send, newer than that send and within 60 days. Everything else is dropped right there:
  not fetched in full, not stored, not logged, never sent to AI.
- **Logs:** counts and job ids only. **Groq gets:** company, role, my original subject and their reply text (quoted
  history stripped, max 4,000 chars) — never addresses, ids or the profile.
- The last seen UID per mailbox is stored (`ImapState`, keyed by **user + account + mailbox**; the shared `SMTP_USER`
  inbox has user = null), so each message is processed once and a new account gets its own cursor; a UIDVALIDITY
  change re-reads the last 30 days without storing anything twice. The first run looks back 30 days.

**What happens:** a matched reply becomes a `Thread` (one per job, starting with my original email) with `Message`s
(their replies + mine). Groq classifies it as `interview` / `positive` / `need_info` / `rejected` / `auto_reply`
with a summary, next step and deadline. A **bounce** (no AI) marks the job `failed` — "Email bounced — this address
does not exist". When Groq's daily limit is used up, the reply is stored as `unclassified` and classified later.
A "Delay" notice from Gmail is ignored.

| Method | Path | Body | Success |
|---|---|---|---|
| GET | `/replies?filter=all\|unread\|archived\|<category>&q=` | | `{ threads, unread }` (last message only) |
| GET | `/replies/:id` | | `{ thread }` with all messages, my original email first |
| PATCH | `/replies/:id/read` · `/replies/:id/archive` | `{ read }` · `{ archived }` | `{ thread, unread }` |
| POST | `/replies/:id/ai-draft` | | `{ body, needsFill }` — 60–120 words from their reply + my name / phone / links; unknown facts become `[fill this]` |
| POST | `/replies/:id/send` | `{ body }` | `201 { message, thread }`. From the user's own Gmail (else `SMTP_USER`), `Re: <subject>` with In-Reply-To + References. TEST mode → `SEND_TEST_TO`. Counts toward the daily limit (not the queue). `400` while `[fill this]` is left, `409` for a bounce |
| POST | `/replies/check-now` | | `{ newReplies, status }` — at most once per 60s (`429`) |
| GET | `/replies/status` | | `{ enabled, lastCheckAt, nextCheckAt, pollMinutes, checking, account /* masked inbox read */, accountSource, error? }` |

**Passwords:** 8–128 characters with at least 1 letter and 1 number. Hashed with bcrypt (cost 12) and never
returned.

**Reset tokens:** 32 random bytes, valid for 30 minutes, single use. Only `sha256(token)` is stored.

## Errors

Every error is JSON: `{ message, details? }`.

| Status | When | `details` |
|---|---|---|
| 400 | Validation, bad upload, bad JSON, invalid / expired reset link | Field errors, e.g. `{ email: '…' }`, `{ password: '…' }`, `{ currentPassword: '…' }`, `{ resume: '…' }` |
| 401 | Wrong email or password: always `"Wrong email or password"` | none |
| 401 | Access token missing / expired / invalid, or user deleted | `{ code: 'NO_TOKEN' \| 'TOKEN_EXPIRED' \| 'TOKEN_INVALID' }` |
| 401 | Refresh cookie missing, revoked, expired or reused | `{ code: 'REFRESH_INVALID' }` (the cookie is cleared) |
| 404 | Unknown route, no resume yet | |
| 409 | Email already registered: `"This email is already registered — please log in"` | |
| 413 | JSON body over 1 MB | |
| 429 | Rate limit: `"Too many attempts — …"` | |
| 500 | Unexpected error: details are hidden in production and logged on the server | |

Uploads over 5 MB return `400 "Resume must be smaller than 5 MB"`.

**Rate limits (per IP):**
- `signup` + `login` together: 10 **failed** attempts per 15 minutes. Successful logins don't count, so
  normal use never locks you out.
- `forgot-password` + `reset-password`: 5 per hour.

Behind a reverse proxy, `trust proxy` is 1, so the real client IP is used.

**Account privacy:** login and forgot-password answer the same way for unknown emails. Login does the same
bcrypt work either way, and reset emails are sent in the background, so response time doesn't reveal whether
an account exists either.

## Gmail App Password (real reset emails)

Without SMTP settings, reset links are printed in the server console. That's fine for development. To send
real emails from Gmail:

1. Turn on **2-Step Verification** for the Google account:
   https://myaccount.google.com/security → *2-Step Verification*. App Passwords need it.
2. Open **App passwords**: https://myaccount.google.com/apppasswords (or search "App passwords" in your Google
   Account settings).
3. Type a name such as `AI Job Mailer` and click **Create**.
4. Copy the 16-character password Google shows. It's displayed only once.
5. Put it in `backend/.env`:
   ```env
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=465
   SMTP_USER=you@gmail.com
   SMTP_PASS=abcdefghijklmnop      # the app password, spaces removed
   MAIL_FROM="AI Job Mailer <you@gmail.com>"
   ```
6. Restart the backend. The startup log should say `Reset emails: SMTP via smtp.gmail.com`.

Notes:
- Use the app password, never your normal Gmail password.
- Revoke it any time from the same App passwords page.
- Google Workspace accounts may need an admin to allow App Passwords.
- Port `587` also works (STARTTLS); `465` uses TLS from the start.

## Tests

```bash
npm test                        # .env loader + AI drafts + finder + sending + replies + companies page + per-user Gmail + Google, fakes only (0 real calls), throwaway local DBs
npm run gen-key                 # adds SMTP_ENC_KEY to backend/.env (backup first; never printed; does nothing if one is set)
npm run setup-google            # GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (hidden) + SMTP_FALLBACK_USERS into backend/.env (backup first; never printed)
npm run check-env               # which keys backend/.env provides — no values printed
npm run setup-mail              # type your Gmail settings into backend/.env (password hidden; backup first; SEND_MODE=test)
node scripts/smoke-send.mjs     # REAL Gmail test, TEST mode only: 3 emails to SEND_TEST_TO, 60s apart
node scripts/smoke-finder.mjs   # REAL Tavily + Groq run on 3 companies, capped at 12 credits / 6 calls; sends nothing
npm run check-replies           # REAL Gmail replies check, READ-ONLY, counts only (--show: category/summary/next step of matches)
```

## Structure

```
backend/
  src/
    config/       env.js (load + validate .env), envFile.js (forgiving .env parser), db.js
    models/       User.js, Session.js, Profile.js, Job.js, AiUsage.js (monthly API credits), SendQueue.js
    middleware/   auth.js (requireAuth), upload.js (multer + PDF check), error.js (404 + error handler)
    controllers/  auth.controller.js, profile.controller.js, jobs.controller.js
    routes/       auth.routes.js, profile.routes.js, jobs.routes.js (rate limits live in auth.routes.js)
    services/     groq.js (AI client), draft.js (prompt + validation), draftWorker.js (draft queue),
                  tavily.js (search client), emailFinder.js (find pipeline), findWorker.js (find queue),
                  emailMessage.js (application email + resume), sendWorker.js (send queue)
    utils/        tokens.js (JWT, sessions, rotation), mailer.js, validate.js, http.js (ApiError, asyncHandler),
                  normalizeCompany.js (company key, email domain, role aliases)
    app.js        middleware + routes
    server.js     connect MongoDB → start the draft queue → listen; clear errors for DB / port problems; graceful shutdown
  test/           env-loader, setup-mail, drafts, finder, send (*.test.mjs — npm test)
  scripts/        check-env.mjs (key check, no values), setup-mail.mjs (+ lib/mailSetup.mjs),
                  smoke-finder.mjs, smoke-send.mjs (real, capped runs)
  uploads/resumes/  stored resumes (git-ignored, keeps .gitkeep)
```
