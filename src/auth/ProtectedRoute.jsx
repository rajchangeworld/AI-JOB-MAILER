import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from './useAuth.js';
import Splash from '../components/Splash.jsx';

/** Logged-in users only. Others go to /login?next=<where they were>. */
export default function ProtectedRoute() {
  const { status } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <Splash />;
  if (status !== 'authed') {
    const next = encodeURIComponent(location.pathname + location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  return <Outlet />;
}

/** /app/* needs a finished profile */
export function RequireProfile({ children }) {
  const { profileCompleted } = useAuth();
  if (!profileCompleted) return <Navigate to="/onboarding" replace />;
  return children;
}

/** /onboarding is only for people who haven't finished it */
export function OnboardingOnly({ children }) {
  const { profileCompleted } = useAuth();
  if (profileCompleted) return <Navigate to="/app" replace />;
  return children;
}
