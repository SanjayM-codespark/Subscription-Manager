import { useEffect, useState } from 'react';
import { auth } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { Button } from '../../components/common/ui.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { useAuth } from './AuthContext.jsx';
import { AuthShell } from './pages.jsx';

/** Shown instead of the app while the signed-in account has not verified its email address. */
export function VerifyRequired() {
  const { user, logout, refreshUser } = useAuth();
  const [state, setState] = useState({ status: 'idle', message: '' });

  // the link may be opened in another tab or on a phone; check again when the user comes back here
  useEffect(() => {
    const recheck = () => { refreshUser().catch(() => {}); };
    window.addEventListener('focus', recheck);
    return () => window.removeEventListener('focus', recheck);
  }, [refreshUser]);

  const resend = async () => {
    setState({ status: 'sending' });
    try { await auth.resendVerification(); setState({ status: 'sent' }); } catch (e) { setState({ status: 'error', message: apiError(e).message }); }
  };
  const check = async () => {
    setState({ status: 'checking' });
    try {
      const u = await refreshUser();
      if (!u.emailVerified) setState({ status: 'still', message: 'Your email address is not verified yet. Open the link in the email we sent.' });
    } catch (e) { setState({ status: 'error', message: apiError(e).message }); }
  };

  return (
    <AuthShell title="Verify your email to continue" footer={<button type="button" className="linklike" onClick={logout}>Sign out</button>}>
      <div className="stack">
        <p>We sent a verification link to <strong>{user.email}</strong>. Open it to unlock your dashboard.</p>
        {state.status === 'sent' && <div className="form-success" role="status"><Icon name="success" />A new link is on its way.</div>}
        {(state.status === 'error' || state.status === 'still') && <div className="form-error" role="alert">{state.message}</div>}
        <Button icon="confirm" onClick={check} loading={state.status === 'checking'}>I have verified my email</Button>
        <Button variant="secondary" icon="send" onClick={resend} loading={state.status === 'sending'}>Resend verification email</Button>
      </div>
    </AuthShell>
  );
}
