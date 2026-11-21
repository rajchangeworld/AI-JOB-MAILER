// Real REST API. Every call goes through client.js (Bearer token, cookies, refresh + retry).
// createRestApi() is also used by mock.js with a fake backend, so both share these definitions.
import { API_BASE, httpClient } from './client.js';

/** "Continue with Google": a full-page visit (Google redirects back to the API, which sets the session cookie) */
export const googleLoginUrl = `${API_BASE}/auth/google/start`;

export function createRestApi({ request, refreshSession }) {
  const post = (path, body, opts) => request(path, { method: 'POST', body, ...opts });

  return {
    // ---- auth (backend ready)
    signup: (data) => post('/auth/signup', data, { auth: false }), // { name, email, password } → { user, accessToken }
    login: (data) => post('/auth/login', data, { auth: false }), // { email, password } → { user, accessToken }
    refresh: () => refreshSession(), // cookie → { user, accessToken }
    logout: () => post('/auth/logout', undefined, { auth: false }),
    logoutAll: () => post('/auth/logout-all'),
    me: () => request('/auth/me'), // → { user }
    forgotPassword: (email) => post('/auth/forgot-password', { email }, { auth: false }), // → { ok, message }
    resetPassword: (data) => post('/auth/reset-password', data, { auth: false }), // { token, password } → { user, accessToken }
    changePassword: (data) => post('/auth/change-password', data), // { currentPassword?, newPassword } → { ok, accessToken, user } (no current one for Google-only accounts)
    authProviders: () => request('/auth/providers', { auth: false }), // → { google }

    // ---- profile (backend ready)
    getProfile: () => request('/profile'), // → { profile, profileCompleted }
    saveProfile: (formData) => request('/profile', { method: 'POST', form: formData }), // multipart
    getResume: () => request('/profile/resume', { responseType: 'blob' }), // → Blob (PDF)
    // "Sending Gmail": login check (SMTP verify + IMAP login, nothing sent), then the App Password is stored encrypted.
    // No email = change the password of the connected one. The password is never sent back. → { profile }
    connectGmail: ({ email, appPassword }) => post('/profile/gmail', { ...(email && { email }), appPassword }),
    disconnectGmail: () => request('/profile/gmail', { method: 'DELETE' }), // → { profile } (Google: revoked at Google too)
    // "Connect with Google": → { url } — then go there (the access token can't travel in a plain link)
    googleConnectStart: ({ replies = true, returnTo = 'profile' } = {}) =>
      request(`/profile/gmail/google/start?replies=${replies ? 1 : 0}&returnTo=${encodeURIComponent(returnTo)}`),

    // ---- jobs: companies list (backend ready)
    // row = { company?, email?, role, about? }; job = { id, company, email, role, about, status, order, … }
    listJobs: (status) => request(`/jobs${status ? `?status=${encodeURIComponent(status)}` : ''}`), // → { jobs } in send order
    jobStats: () => request('/jobs/stats'), // → { total, pending, …, sent, failed, skipped }
    previewJobs: (rows, opts) => post('/jobs/preview', { rows }, opts), // → { rows: [{ …, result, message }], summary }
    createJobs: (rows) => post('/jobs/bulk', { rows }), // → { created, jobs, skipped }
    updateJob: (id, data) => request(`/jobs/${id}`, { method: 'PATCH', body: data }), // → { job }
    deleteJob: (id) => request(`/jobs/${id}`, { method: 'DELETE' }), // → { ok } (also its reply thread)
    bulkJobAction: (ids, action) => post('/jobs/bulk-action', { ids, action }), // action 'delete' → { done, skipped }
    sendAgain: (id) => post(`/jobs/${id}/send-again`), // sent row → a confirmed copy with a new draft → { job }
    reorderJobs: (ids) => request('/jobs/reorder', { method: 'PATCH', body: { ids } }), // → { jobs }

    // ---- jobs: AI drafts (backend ready)
    processJobs: (ids) => post('/jobs/process', ids ? { ids } : {}), // queue pending rows with an email → { started, message? }
    regenerateDraft: (id) => post(`/jobs/${id}/regenerate`), // a clearly different draft, waits for the AI → { job, unchanged }
    getAiStatus: () => request('/jobs/ai-status'), // → { enabled, model, busy, queued, pausedUntil, draftsToday, finder }
    findEmail: (id) => post(`/jobs/${id}/find`), // search again (not_found / pending without email) → { job, message? }

    // ---- sending (backend ready)
    sendPreview: (includeLow = false) => request(`/jobs/send-preview?includeLow=${includeLow ? 1 : 0}`), // → { drafted, willQueue, lowConfidence, … warnings }
    startSending: ({ ids, includeLow = false } = {}) => post('/jobs/send', { ...(ids && { ids }), includeLow }), // drafted → queued → { queued, status }
    approveJobs: (ids) => post('/jobs/send', { ids }), // old name: queue these drafts
    getQueueStatus: () => request('/jobs/queue-status'),
    pauseQueue: () => post('/jobs/queue/pause'),
    resumeQueue: () => post('/jobs/queue/resume'),
    cancelQueued: (id) => post(`/jobs/${id}/cancel`), // queued → drafted → { job }
    retryJob: (id) => post(`/jobs/${id}/retry`), // failed → queued → { job }
    resetTestSends: () => post('/jobs/reset-test-sends'), // TEST-sent rows → drafted → { reset }

    // ---- replies
    listReplies: () => request('/replies'), // → { threads, unread } (archived ones left out)
    getThread: (id) => request(`/replies/${id}`),
    markRead: (id, read = true) => request(`/replies/${id}/read`, { method: 'PATCH', body: { read } }),
    archiveThread: (id, archived = true) => request(`/replies/${id}/archive`, { method: 'PATCH', body: { archived } }),
    aiDraftReply: (id) => post(`/replies/${id}/ai-draft`),
    sendReply: (id, body) => post(`/replies/${id}/send`, { body }), // → { message, thread }
    getReplyStatus: () => request('/replies/status'), // → { enabled, lastCheckAt, nextCheckAt, error? }
    checkReplies: () => post('/replies/check-now'), // → { newReplies, status } (once per 60s)
  };
}

const rest = createRestApi(httpClient);

export const {
  signup,
  login,
  refresh,
  logout,
  logoutAll,
  me,
  forgotPassword,
  resetPassword,
  changePassword,
  authProviders,
  getProfile,
  saveProfile,
  getResume,
  connectGmail,
  disconnectGmail,
  googleConnectStart,
  listJobs,
  jobStats,
  previewJobs,
  createJobs,
  updateJob,
  deleteJob,
  bulkJobAction,
  sendAgain,
  reorderJobs,
  processJobs,
  regenerateDraft,
  getAiStatus,
  findEmail,
  sendPreview,
  startSending,
  approveJobs,
  getQueueStatus,
  pauseQueue,
  resumeQueue,
  cancelQueued,
  retryJob,
  resetTestSends,
  listReplies,
  getThread,
  markRead,
  archiveThread,
  aiDraftReply,
  sendReply,
  getReplyStatus,
  checkReplies,
} = rest;
