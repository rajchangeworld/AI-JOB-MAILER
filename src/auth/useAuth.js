import { useContext } from 'react';
import { AuthContext } from './AuthProvider.jsx';

/**
 * { status: 'loading' | 'authed' | 'guest', user, profile, profileCompleted, bootError,
 *   login, signup, resetPassword, logout, logoutAll, changePassword, saveProfile }
 */
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}
