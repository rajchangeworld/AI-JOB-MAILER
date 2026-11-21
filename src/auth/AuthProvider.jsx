import { createContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api/index.js';
import { onSessionEvent, setAccessToken } from '../api/client.js';
import { useToast } from '../components/Toast.jsx';

export const AuthContext = createContext(null);

const CHANNEL = 'ajm-auth';
const GUEST = { status: 'guest', user: null, profile: null, profileCompleted: false };

/**
 * Session lifecycle:
 * - boot: POST /auth/refresh (cookie) → user + accessToken → GET /profile → 'authed'; fails → 'guest'
 * - the access token is kept in memory only (client.js), never in localStorage
 * - client.js refreshes expired tokens by itself; if that fails it emits 'expired' → we log out
 *   and send the user to /login?next=<current page>
 * - logout / login are broadcast to other tabs (BroadcastChannel 'ajm-auth')
 */
export function AuthProvider({ children }) {
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();

  const [state, setState] = useState({ ...GUEST, status: 'loading', bootError: null });
  const stateRef = useRef(state);
  stateRef.current = state;
  const locRef = useRef(location);
  locRef.current = location;
  const channelRef = useRef(null);

  const broadcast = (type) => {
    try {
      channelRef.current?.postMessage({ type });
    } catch {
      /* channel closed */
    }
  };

  /** Token + user → load the profile → logged in */
  const applySession = useCallback(async (user, accessToken) => {
    setAccessToken(accessToken);
    let profile = null;
    let profileCompleted = Boolean(user.profileCompleted);
    try {
      const res = await api.getProfile();
      profile = res.profile || null;
      profileCompleted = Boolean(res.profileCompleted ?? profileCompleted);
    } catch (e) {
      if (e.status === 401) throw e; // session died while loading
      // profile couldn't load (server hiccup): continue, pages will show what they can
    }
    const next = { status: 'authed', user: { ...user, profileCompleted }, profile, profileCompleted, bootError: null };
    setState(next);
    return next;
  }, []);

  const clearSession = useCallback(() => {
    setAccessToken(null);
    setState({ ...GUEST, bootError: null });
  }, []);

  // ---- boot: restore the session from the refresh cookie
  useEffect(() => {
    let alive = true;
    api
      .refresh()
      .then(({ user, accessToken }) => alive && applySession(user, accessToken))
      .catch((e) => {
        if (!alive) return;
        setAccessToken(null);
        setState({ ...GUEST, bootError: e.status === 0 ? e.message : null });
      });
    return () => {
      alive = false;
    };
  }, [applySession]);

  // ---- events from client.js
  useEffect(
    () =>
      onSessionEvent((event) => {
        if (event.type === 'refreshed' && event.user) {
          setState((s) => (s.status === 'authed' ? { ...s, user: { ...s.user, ...event.user } } : s));
        }
        if (event.type === 'expired' && stateRef.current.status === 'authed') {
          clearSession(); // ProtectedRoute then redirects to /login?next=<this page>
          toast.error('Session expired — please log in again');
        }
      }),
    [clearSession, toast],
  );

  // ---- other tabs
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return undefined;
    const channel = new BroadcastChannel(CHANNEL);
    channelRef.current = channel;
    channel.onmessage = (msg) => {
      const type = msg.data?.type;
      if (type === 'logout' && stateRef.current.status === 'authed') {
        clearSession();
        navigate('/login', { replace: true });
        toast.info('Logged out (from another tab)');
      }
      if (type === 'login' && stateRef.current.status === 'guest') {
        api
          .refresh()
          .then(({ user, accessToken }) => applySession(user, accessToken))
          .catch(() => {});
      }
    };
    return () => {
      channel.close();
      channelRef.current = null;
    };
  }, [applySession, clearSession, navigate, toast]);

  // ---- actions
  const login = useCallback(
    async (credentials) => {
      const { user, accessToken } = await api.login(credentials);
      const s = await applySession(user, accessToken);
      broadcast('login');
      return s;
    },
    [applySession],
  );

  const signup = useCallback(
    async (data) => {
      const { user, accessToken } = await api.signup(data);
      const s = await applySession(user, accessToken);
      broadcast('login');
      return s;
    },
    [applySession],
  );

  const resetPassword = useCallback(
    async (data) => {
      const { user, accessToken } = await api.resetPassword(data);
      const s = await applySession(user, accessToken);
      broadcast('login');
      return s;
    },
    [applySession],
  );

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      /* clear locally anyway */
    }
    clearSession();
    broadcast('logout');
    navigate('/login', { replace: true });
  }, [clearSession, navigate]);

  const logoutAll = useCallback(async () => {
    await api.logoutAll();
    clearSession();
    broadcast('logout');
    navigate('/login', { replace: true });
  }, [clearSession, navigate]);

  const changePassword = useCallback(async (data) => {
    const res = await api.changePassword(data);
    if (res.accessToken) setAccessToken(res.accessToken);
    if (res.user) setState((s) => (s.user ? { ...s, user: { ...s.user, ...res.user } } : s)); // hasPassword: true
    return res;
  }, []);

  /** POST /profile (multipart). Updates profile + profileCompleted everywhere. */
  const saveProfile = useCallback(async (formData) => {
    const res = await api.saveProfile(formData);
    const profileCompleted = Boolean(res.profileCompleted);
    setState((s) => ({
      ...s,
      profile: res.profile,
      profileCompleted,
      user: s.user ? { ...s.user, profileCompleted } : s.user,
    }));
    return res;
  }, []);

  /** A profile the server already saved (e.g. after connecting / disconnecting the Sending Gmail) */
  const applyProfile = useCallback((profile) => {
    if (profile) setState((s) => ({ ...s, profile }));
  }, []);

  const value = useMemo(
    () => ({
      ...state,
      isAuthed: state.status === 'authed',
      login,
      signup,
      resetPassword,
      logout,
      logoutAll,
      changePassword,
      saveProfile,
      applyProfile,
      currentPath: () => locRef.current.pathname + locRef.current.search,
    }),
    [state, login, signup, resetPassword, logout, logoutAll, changePassword, saveProfile, applyProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
