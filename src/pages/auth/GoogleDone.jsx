import { Navigate } from 'react-router-dom';
import { useAuth } from '../../auth/useAuth.js';
import { homePath } from '../../auth/PublicRoute.jsx';
import Splash from '../../components/Splash.jsx';

/**
 * Google sent the browser back here after "Continue with Google". The session is already in the refresh cookie;
 * the app's normal start-up (POST /auth/refresh) picks it up — no token ever travels in a URL.
 */
export default function GoogleDone() {
  const auth = useAuth();
  if (auth.status === 'loading') return <Splash />;
  if (auth.status === 'authed') return <Navigate to={homePath(auth)} replace />;
  return <Navigate to="/login?error=google_failed" replace />;
}
