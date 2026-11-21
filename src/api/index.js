// Picks real or mock implementations:
//   auth + profile → real backend unless VITE_MOCK_AUTH=true
//   everything else (companies, AI drafts, sending, replies) → always the real backend
import * as http from './http.js';
import * as mock from './mock.js';

export const MOCK_AUTH = import.meta.env.VITE_MOCK_AUTH === 'true';

const AUTH_FNS = [
  'signup',
  'login',
  'refresh',
  'logout',
  'logoutAll',
  'me',
  'forgotPassword',
  'resetPassword',
  'changePassword',
  'getProfile',
  'saveProfile',
  'getResume',
  'connectGmail',
  'disconnectGmail',
  'googleConnectStart',
  'authProviders',
];

const authSource = MOCK_AUTH ? mock : http;
const { createRestApi: _factory, googleLoginUrl, ...realFns } = http; // every API function of the real backend
export { googleLoginUrl };

export const api = Object.freeze({
  ...realFns,
  ...Object.fromEntries(AUTH_FNS.map((name) => [name, authSource[name]])),
});
