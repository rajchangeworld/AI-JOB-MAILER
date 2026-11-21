# AI Job Mailer

Apply to many companies without writing every email by hand. Sign in with email + password or **Continue with
Google**; new users first choose how they'll send emails (their own Gmail).

1. **Add companies** — one by one or paste a list. Any role per company ("Flutter Developer", "SDE-1 Backend",
   "UI/UX Intern"); the email is optional. Rows can be deleted one by one or ticked in bulk.
2. **AI finds the email** — HR / careers address via web search when you don't have one (Tavily + Groq).
3. **AI drafts** — a short, role-specific email per company from your profile (Groq). You review it.
4. **Send** — from **your own Gmail** (Profile → Sending Gmail: "Connect with Google" — one click, Gmail API — or an
   App Password; stored encrypted), **one email every 3 minutes** (your daily limit, max 500 per 24h), resume attached,
   one email per company ever. TEST mode (the default) sends everything to your own inbox first. Only the server owner
   (`SMTP_FALLBACK_USERS`) may send from the server's SMTP_USER without connecting one.
5. **Replies inbox** — replies to your sent emails are read from that Gmail (read-only), sorted by AI (interview,
   need info, rejected, …) with a summary and next step, and you can answer from the app.

## Tech stack

- **Frontend:** React + Vite
- **Backend:** Node.js + Express, MongoDB (Mongoose)
- **AI:** Groq (drafts, reply sorting), Tavily (email finder)
- **Email:** Gmail SMTP for sending, Gmail IMAP (read-only) for replies — with a Gmail App Password

## Run locally

Needs Node 18+ and MongoDB (local, or a free Atlas cluster).

```bash
npm install                            # frontend (this folder)
npm install --prefix backend           # backend
cp backend/.env.example backend/.env   # then fill MONGO_URI and JWT_ACCESS_SECRET (see the comments in it)
npm run setup-mail --prefix backend    # your Gmail + App Password, typed in hidden; starts in TEST mode
npm run backend                        # API on http://localhost:5000 (macOS: set PORT=5001 in backend/.env)
npm run dev                            # app on http://localhost:5173
```

Optional in `backend/.env`: `GROQ_API_KEY` (AI drafts + reply sorting) and `TAVILY_API_KEY` (email finder) — free
keys at console.groq.com and tavily.com. Without them the app runs and those features stay off.
`npm run check-env --prefix backend` shows which keys are set (never their values).
Tests: `npm test` and `npm test --prefix backend` (fakes only, no real emails or API calls).

API, privacy rules and sending safety: [backend/README.md](backend/README.md).

## Frontend details

### Run the frontend only

```bash
npm install
cp .env.example .env        # Windows: copy .env.example .env
npm run dev                 # http://localhost:5173
```

Production build: `npm run build` (output in `dist/`), preview it with `npm run preview`.

### `.env`

| Variable | Default | Meaning |
|---|---|---|
| `VITE_API_URL` | `/api` | Backend base URL. `/api` goes through the Vite dev proxy (see below); set a full URL only for a separate API host. |
| `VITE_MOCK_AUTH` | `false` | Auth + profile: `false` = real backend, `true` = in-browser mock (no server needed at all). |

Restart `npm run dev` after changing `.env`.

**No backend running?** Use `VITE_MOCK_AUTH=true` and everything works in the browser.

### Talking to the real backend (cookies + CORS)

The refresh token is an httpOnly cookie, so every request uses `credentials: 'include'`. You have two options:

1. **Dev proxy (easiest):** set `VITE_API_URL=/api`. Vite forwards `/api/*` to `http://localhost:5000`
   (`vite.config.js`), so the browser only sees one origin and no CORS setup is needed.
2. **Direct:** keep `VITE_API_URL=http://localhost:5000/api`. The backend must send
   `Access-Control-Allow-Origin: http://localhost:5173` (not `*`) and
   `Access-Control-Allow-Credentials: true`, allow the `Authorization` and `Content-Type` headers, and set the
   refresh cookie with `SameSite=Lax` (localhost ports count as the same site).

## Session handling

- The access token lives **only in memory** (`src/api/client.js` + `AuthProvider`). It is never written to
  localStorage.
- Every request sends `credentials: 'include'` and `Authorization: Bearer <token>`.
- On `401` with `details.code` `TOKEN_EXPIRED` or `NO_TOKEN`, the client calls `POST /auth/refresh` **once**
  (parallel requests share one refresh) and retries. If the refresh fails, you're logged out, sent to
  `/login?next=<page>`, and see the toast "Session expired — please log in again". `TOKEN_INVALID` /
  `REFRESH_INVALID` log you out directly.
- **App start:** a full-screen splash shows while `/auth/refresh` and `GET /profile` run. A logged-in user
  never sees the login page flash.
- **Logout** (and login) is synced across tabs with `BroadcastChannel('ajm-auth')`.
- **Routing:**
  - After signup → `/onboarding`.
  - After login or refresh → `?next`, else the last `/app/*` page you visited, else `/app/companies`.
  - An incomplete profile always goes to `/onboarding`.

## Mock mode notes

**Mock auth** (`VITE_MOCK_AUTH=true`):
- Users and the "refresh cookie" are kept in localStorage, so reloading keeps you logged in. It returns the
  same status codes as the real API (400 field errors, 401 codes, 409, and 429 after 5 wrong passwords).
- Forgot password shows the reset link on screen and in the console, because no email is sent.
- Uploaded resumes stay in memory only, so after a reload "View" opens a placeholder PDF.
- Dev knob: `localStorage.setItem('ajm.mock.accessTtlSec', '20')` makes access tokens expire after 20 seconds,
  so you can watch refresh-and-retry happen.

Companies, AI drafts, sending and replies always use the real backend — there is no mock for them.

## Pages

| Route | What |
|---|---|
| `/login` `/signup` `/forgot-password` `/reset-password?token=` | Split-screen auth pages. Logged-in users are redirected to the app. |
| `/onboarding` | 3-step wizard (Basic → About you → Resume & sending). Autosaved per user, cleared on finish. Only while `profileCompleted` is false. |
| `/app/companies` | Paste / CSV import, live preview with duplicate detection. The draft autosaves per user. |
| `/app/review` | Stat cards, find + draft, approve (with confirm), pause/resume, draft drawer. Filters persist. |
| `/app/replies/:threadId?` | Real replies from Gmail (read-only IMAP): AI category, summary, next step, deadline, AI reply draft, send. |
| `/app/profile` | All profile fields. Sends only changed fields, and lets you View / Replace the resume. |
| `/app/settings` | Change password, log out from all devices, account info. |

## One email per company (strict)

`src/utils/normalizeCompany.js` is used by the preview, the mock API and the Review page. Two rows are the same
company if:

- **normalized names match**: lowercase, strip spaces, dots and dashes, and trailing words like `pvt ltd`,
  `private limited`, `ltd`, `inc`, `llp`, `technologies`, `tech`, `india`, and `.com`.
- **the email matches**, or **the email domain matches**. Personal domains such as gmail.com, yahoo.com,
  outlook.com and hotmail.com are ignored for the domain check.

Duplicates in one paste are skipped, and existing rows (any status) are never added again. Sent rows are locked
forever. The queue re-checks before every send and marks a row `skipped` if its company was already emailed.

## Sending rules

- Nothing is sent without approval. Approve → `queued` → one email every `gapMinutes` (default 3, range 1–30).
- Daily limit: default 400, maximum 500 (Gmail's cap for personal accounts, rolling 24 hours).
  - Above 100: a warm-up warning. Above 450: a block-risk warning.
- When the limit is reached, the queue pauses with `pausedReason: 'daily_limit'` and resumes the next day.
  Pause / Resume are always available.

## Folder structure

```
src/
  api/         client.js (fetch wrapper: token, refresh + retry), http.js (all endpoints),
               mock.js (same names), mockAuthServer.js (fake auth backend), mockTemplates.js, index.js
  auth/        AuthProvider.jsx, useAuth.js, ProtectedRoute.jsx, PublicRoute.jsx
  context/     AppContext.jsx (jobs, queue, threads + polling)
  pages/auth/  Login.jsx, Signup.jsx, ForgotPassword.jsx, ResetPassword.jsx
  pages/       Onboarding.jsx, Companies.jsx, Review.jsx, Replies.jsx, Profile.jsx, Settings.jsx
  components/  Sidebar, Topbar, StatCards, StatusPill, Toast, Drawer, DraftDrawer, ConfirmDialog,
               EmailPreview, EmptyState, Countdown, PasswordInput, StrengthBar, TagInput, FileDrop,
               Splash, AuthLayout, ProfileFields, CodeEditor, Feedback, Icon
  utils/       parseInput.js, normalizeCompany.js, constants.js, timeAgo.js, validation.js,
               storage.js, queue.js, format.js
  styles/      theme.css (design tokens), app.css
```

## API contract

All paths are relative to `VITE_API_URL`. Errors look like `{ message, details? }`:
- `400`: `details` holds field errors (`{ email: '…' }`), shown under each input.
- `401`: `details.code` is `NO_TOKEN | TOKEN_EXPIRED | TOKEN_INVALID | REFRESH_INVALID`.
- `409`: email already registered.
- `429`: too many tries.

### Auth + profile (backend ready)

| Function | Method | Path | Body | Response |
|---|---|---|---|---|
| `signup` | POST | `/auth/signup` | `{ name, email, password }` | `201 { user, accessToken }` |
| `login` | POST | `/auth/login` | `{ email, password }` | `{ user, accessToken }` |
| `refresh` | POST | `/auth/refresh` | (httpOnly cookie) | `{ user, accessToken }` |
| `logout` | POST | `/auth/logout` | | |
| `logoutAll` | POST | `/auth/logout-all` | (Bearer) | |
| `me` | GET | `/auth/me` | (Bearer) | `{ user }` |
| `forgotPassword` | POST | `/auth/forgot-password` | `{ email }` | `{ ok, message }` |
| `resetPassword` | POST | `/auth/reset-password` | `{ token, password }` | `{ user, accessToken }` |
| `changePassword` | POST | `/auth/change-password` | `{ currentPassword, newPassword }` | `{ ok, accessToken }` |
| `getProfile` | GET | `/profile` | | `{ profile, profileCompleted }` |
| `saveProfile` | POST | `/profile` | multipart (only changed fields; `skills`, `projects` as JSON strings; `resume` optional once saved) | `{ profile, profileCompleted }` |
| `getResume` | GET | `/profile/resume` | | PDF |

```ts
user    = { id, name, email, profileCompleted, createdAt }
profile = { fullName, senderEmail, phone, portfolio, github, linkedin, summary,
            skills: string[], projects: [{ name, description }], dailyLimit, gapMinutes,
            resumeName, resumeSize, resumeUploadedAt }
```

### Jobs / queue / replies (Bearer auth)

| Function | Method | Path | Body | Response |
|---|---|---|---|---|
| `listJobs` | GET | `/jobs` | | `{ jobs, queue }` |
| `createJobs` | POST | `/jobs/bulk` | `{ rows: [{ company, email, role }] }` | `{ created, skippedDuplicates: [{ company, reason, existingStatus }] }` |
| `updateJob` | PATCH | `/jobs/:id` | any of `{ email, role, subject, body }` | `{ job }` |
| `deleteJob` | DELETE | `/jobs/:id` | | `{ ok }` (also its reply thread; not while queued / sending) |
| `bulkJobAction` | POST | `/jobs/bulk-action` | `{ ids, action: 'delete' }` | `{ done, skipped }` |
| `sendAgain` | POST | `/jobs/:id/send-again` | | `{ job }` (a confirmed copy of a sent row, new AI draft) |
| `processJobs` | POST | `/jobs/process` | `{ ids }` | `{ started }` ("Try again", also for `draft_failed`) |
| `regenerateDraft` | POST | `/jobs/:id/regenerate` | | `{ job, unchanged }` (a clearly different version) |
| `approveJobs` | POST | `/jobs/approve` | `{ ids }` | `{ queued, queue }` (drafted → queued) |
| `cancelQueued` | POST | `/jobs/:id/cancel` | | `{ job }` (queued → drafted) |
| `retryJob` | POST | `/jobs/:id/retry` | | `{ job }` (failed → queued) |
| `pauseQueue` | POST | `/queue/pause` | | `{ queue }` |
| `resumeQueue` | POST | `/queue/resume` | | `{ queue }` |
| `listReplies` | GET | `/replies` | | `{ threads, unread }` |
| `getThread` | GET | `/replies/:id` | | `{ thread }` |
| `markRead` | PATCH | `/replies/:id/read` | `{ read }` | `{ thread, unread }` |
| `archiveThread` | PATCH | `/replies/:id/archive` | `{ archived }` (`false` = undo) | `{ thread, unread }` |
| `aiDraftReply` | POST | `/replies/:id/ai-draft` | | `{ body }` |
| `sendReply` | POST | `/replies/:id/send` | `{ body }` | `{ thread }` |

```ts
queue  = { running, pausedReason: null | 'manual' | 'daily_limit', sentToday, dailyLimit, gapMinutes,
           nextSendAt, queued?, timeScale? /* mock only */ }
job    = { id, company, companyKey, email, emailSource, emailConfidence, role, status, subject, body, error,
           queuePosition, eta, sentAt, hasReply, replyThreadId, createdAt }
         // status: pending → finding → (not_found | drafting) → drafted → queued → sending → (sent | failed | skipped)
         //         drafting → draft_failed after 5 automatic retries; nextRetryAt = when the server tries again
         // also: allowDuplicate (Send again copy), nextRetryAt, draftAttempts, findAttempts, draftEdited
thread = { id, jobId, company, role, fromName, fromEmail, category, unread, summary, nextStep, deadline,
           messages: [{ from: 'me' | 'them', fromEmail, subject, body, at }], updatedAt }
```

**Polling:** `GET /jobs` every 1.5s while any job is finding / drafting / queued / sending. `GET /replies`
every 30s, and when the inbox opens.
