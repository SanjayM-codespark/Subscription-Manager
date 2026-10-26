import { Link } from 'react-router-dom';
import { publicContent } from '../api/index.js';
import { useAsync } from '../hooks/useAsync.js';
import { Card, ErrorState, Spinner } from '../components/common/ui.jsx';
import { Icon } from '../components/common/Icon.jsx';
import { LegalText } from '../components/common/LegalText.jsx';

/** On the landing page the hero already offers "Create a free account", so the bar only needs Sign in. */
function PublicNav({ landing }) {
  return (
    <nav className="public-nav" aria-label="Main">
      <Link to="/" className="brand"><span className="brand-mark" aria-hidden><Icon name="confirm" /></span> Renewal Manager</Link>
      <div className="row"><Link to="/login" className="btn btn-secondary"><Icon name="signin" />Sign in</Link>{!landing && <Link to="/register" className="btn btn-primary"><Icon name="invite" />Get started</Link>}</div>
    </nav>
  );
}

export function PublicFooter() {
  return (
    <footer className="site-footer">
      <div className="site-footer-inner">
        <div className="site-footer-brand">
          <Link to="/" className="brand"><span className="brand-mark" aria-hidden><Icon name="confirm" /></span> Renewal Manager</Link>
          <p className="muted">Track subscriptions, licences, domains and contracts, and get reminded before they expire.</p>
        </div>
        <nav aria-label="Legal">
          <h2>Legal</h2>
          <ul><li><Link to="/privacy">Privacy Policy</Link></li><li><Link to="/terms">Terms and Conditions</Link></li></ul>
        </nav>
      </div>
      <p className="site-footer-copy muted">© {new Date().getFullYear()} Renewal Manager. All rights reserved.</p>
    </footer>
  );
}

export function Landing() {
  const features = [
    ['renewals', 'Never miss an expiry', 'Domains, SSL, licences, insurance, contracts and subscriptions — tracked in one place with timezone-aware reminders.'],
    ['company', 'Personal and company workspaces', 'Keep personal renewals private and run isolated company workspaces with roles, invitations and audit history.'],
    ['notifications', 'Email and push reminders', 'Configurable schedules (30, 7, 1 day and on the day), delivered reliably by a background worker.'],
    ['receipt', 'History and payments', 'Every renewal period is preserved. Record externally made payments, attach receipts and export reports.'],
  ];
  return (
    <div className="public-page">
      <PublicNav landing />
      <main>
        <header className="hero">
          <h1>Track every renewal before it expires</h1>
          <p className="muted" style={{ fontSize: '1.1rem' }}>One dashboard for the subscriptions, licences and contracts your business and household depend on.</p>
          <div className="row" style={{ justifyContent: 'center', marginTop: '1.5rem' }}><Link to="/register" className="btn btn-primary"><Icon name="invite" />Create a free account</Link></div>
        </header>
        <section className="features" aria-label="Features">{features.map(([icon, t, d]) => <Card key={t} icon={icon} title={t}><p className="muted" style={{ margin: 0 }}>{d}</p></Card>)}</section>
      </main>
      <PublicFooter />
    </div>
  );
}

/** Privacy Policy / Terms: text is managed by platform operators in the admin panel. */
function LegalPage({ slug }) {
  const state = useAsync(() => publicContent.legal(slug), [slug]);
  return (
    <div className="public-page">
      <PublicNav />
      <main>
        {state.loading && <Spinner />}
        {state.error && <ErrorState message={state.error} onRetry={state.reload} />}
        {state.data && (
          <article className="prose">
            <h1>{state.data.title}</h1>
            <p className="muted">Last updated {new Date(state.data.updatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}</p>
            <LegalText body={state.data.body} />
          </article>
        )}
      </main>
      <PublicFooter />
    </div>
  );
}

export const Privacy = () => <LegalPage slug="privacy" />;
export const Terms = () => <LegalPage slug="terms" />;
