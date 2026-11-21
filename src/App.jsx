import { useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { ToastProvider } from './components/Toast.jsx';
import { ConfirmProvider } from './components/ConfirmDialog.jsx';
import { AuthProvider } from './auth/AuthProvider.jsx';
import { useAuth } from './auth/useAuth.js';
import ProtectedRoute, { OnboardingOnly, RequireProfile } from './auth/ProtectedRoute.jsx';
import PublicRoute, { RootRedirect } from './auth/PublicRoute.jsx';
import { AppProvider, useApp } from './context/AppContext.jsx';
import Sidebar from './components/Sidebar.jsx';
import Topbar from './components/Topbar.jsx';
import Icon from './components/Icon.jsx';
import Login from './pages/auth/Login.jsx';
import Signup from './pages/auth/Signup.jsx';
import ForgotPassword from './pages/auth/ForgotPassword.jsx';
import ResetPassword from './pages/auth/ResetPassword.jsx';
import GoogleDone from './pages/auth/GoogleDone.jsx';
import Onboarding from './pages/Onboarding.jsx';
import Companies from './pages/Companies.jsx';
import Replies from './pages/Replies.jsx';
import Profile from './pages/Profile.jsx';
import Settings from './pages/Settings.jsx';
import { keys, readLocal, safeNextPath, writeLocal } from './utils/storage.js';

const PAGES = {
  companies: {
    title: 'Companies',
    subtitle: 'Add companies — AI finds emails and writes drafts — Send mails them top to bottom, one at a time.',
  },
  replies: {
    title: 'Replies',
    subtitle: 'Responses from companies, sorted and summarised by AI.',
  },
  profile: {
    title: 'Profile',
    subtitle: 'Your details, links, resume and sending pace. AI uses these in every email.',
  },
  settings: {
    title: 'Settings',
    subtitle: 'Password and sessions.',
  },
};

function AppLayout() {
  const [navOpen, setNavOpen] = useState(false);
  const { pathname } = useLocation();
  const { user } = useAuth();
  const { connError, retry } = useApp();
  const section = pathname.split('/')[2] || 'companies';
  const page = PAGES[section] || PAGES.companies;
  const fullHeight = section === 'replies';

  useEffect(() => {
    setNavOpen(false);
    document.title = `${page.title} · AI Job Mailer`;
    // open this page next time
    if (PAGES[section]) writeLocal(keys.lastPage(user.id), pathname);
  }, [pathname, page.title, section, user.id]);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, [section]);

  return (
    <div className="shell">
      <Sidebar open={navOpen} onClose={() => setNavOpen(false)} />
      {navOpen && <div className="scrim" onClick={() => setNavOpen(false)} />}
      <div className="main">
        <Topbar title={page.title} subtitle={page.subtitle} onMenu={() => setNavOpen(true)} />
        {connError && (
          <div className="banner" role="alert">
            <Icon name="alert" />
            <span style={{ flex: 1 }}>{connError}</span>
            <button className="btn btn--sm" onClick={retry}>
              Retry
            </button>
          </div>
        )}
        <main className={`page ${fullHeight ? 'page--full' : ''}`}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}

/** /app → the page you were on last time */
function AppIndex() {
  const { user } = useAuth();
  const last = safeNextPath(readLocal(keys.lastPage(user.id)));
  return <Navigate to={last && last !== '/app' ? last : '/app/companies'} replace />;
}

export default function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <ConfirmProvider>
          <AuthProvider>
            <Routes>
              <Route path="/" element={<RootRedirect />} />
              {/* Google sign-in lands here; the session is in the cookie (never in the URL) */}
              <Route path="/auth/google/done" element={<GoogleDone />} />

              <Route element={<PublicRoute />}>
                <Route path="/login" element={<Login />} />
                <Route path="/signup" element={<Signup />} />
                <Route path="/forgot-password" element={<ForgotPassword />} />
                <Route path="/reset-password" element={<ResetPassword />} />
              </Route>

              <Route element={<ProtectedRoute />}>
                <Route
                  path="/onboarding"
                  element={
                    <OnboardingOnly>
                      <Onboarding />
                    </OnboardingOnly>
                  }
                />
                <Route
                  path="/app"
                  element={
                    <RequireProfile>
                      <AppProvider>
                        <AppLayout />
                      </AppProvider>
                    </RequireProfile>
                  }
                >
                  <Route index element={<AppIndex />} />
                  <Route path="companies" element={<Companies />} />
                  <Route path="review" element={<Navigate to="/app/companies" replace />} />
                  <Route path="replies/:threadId?" element={<Replies />} />
                  <Route path="profile" element={<Profile />} />
                  <Route path="settings" element={<Settings />} />
                  <Route path="*" element={<Navigate to="/app" replace />} />
                </Route>
              </Route>

              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </AuthProvider>
        </ConfirmProvider>
      </ToastProvider>
    </BrowserRouter>
  );
}
