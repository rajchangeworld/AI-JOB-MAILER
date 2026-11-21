import { Navigate, Outlet, useSearchParams } from 'react-router-dom';
import { useAuth } from './useAuth.js';
import Splash from '../components/Splash.jsx';
import { keys, readLocal, safeNextPath } from '../utils/storage.js';

/** Where a logged-in user should land */
export function homePath({ user, profileCompleted }, next) {
  if (!profileCompleted) return '/onboarding';
  return safeNextPath(next) || safeNextPath(readLocal(keys.lastPage(user?.id))) || '/app/companies';
}

/**
 * /login, /signup, /forgot-password, /reset-password.
 * While the session is being restored we show the splash, so a logged-in user never sees the
 * login form flash. Once logged in (here or after submitting the form) → redirect.
 */
export default function PublicRoute() {
  const auth = useAuth();
  const [params] = useSearchParams();
  if (auth.status === 'loading') return <Splash />;
  if (auth.status === 'authed') return <Navigate to={homePath(auth, params.get('next'))} replace />;
  return <Outlet />;
}

/** "/" → wherever you belong */
export function RootRedirect() {
  const auth = useAuth();
  if (auth.status === 'loading') return <Splash />;
  return <Navigate to={auth.status === 'authed' ? homePath(auth) : '/login'} replace />;
}
