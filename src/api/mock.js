// Mock auth + profile (VITE_MOCK_AUTH=true) — same function names as http.js.
// Served by a fake backend (mockAuthServer.js) through the SAME client.js as the real API, so Bearer tokens,
// refresh and retry behave identically. Everything else (companies, AI, sending, replies) is always the real backend.

import { createClient } from './client.js';
import { createRestApi } from './http.js';
import { mockAuthFetch } from './mockAuthServer.js';

// ================================================================== auth + profile
const authRest = createRestApi(createClient(mockAuthFetch, '/mock-api'));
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
  getProfile,
  saveProfile,
  getResume,
  connectGmail,
  disconnectGmail,
  googleConnectStart,
  authProviders,
} = authRest;
