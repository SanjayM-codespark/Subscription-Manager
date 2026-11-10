import { Link } from 'react-router-dom';
import { publicContent } from '../api/index.js';
import { useAsync } from '../hooks/useAsync.js';
import { ErrorState, Spinner } from '../components/common/ui.jsx';
import { Icon } from '../components/common/Icon.jsx';
import { LegalText } from '../components/common/LegalText.jsx';

/** New customers start from a plan on the landing page, so the bar only offers Login for existing users. */
function PublicNav() {
  return (
    <nav className="public-nav" aria-label="Main">
      <Link to="/" className="brand"><span className="brand-mark" aria-hidden><Icon name="confirm" /></span> Subscription Manager</Link>
      <div className="row"><a href={`${import.meta.env.BASE_URL}#pricing`} className="btn btn-ghost hide-sm">Pricing</a><Link to="/login" className="btn btn-secondary"><Icon name="signin" />Login</Link></div>
    </nav>
  );
}

export function PublicFooter() {
  return (
    <footer className="site-footer">
      <div className="site-footer-inner">
        <div className="site-footer-brand">
          <Link to="/" className="brand"><span className="brand-mark" aria-hidden><Icon name="confirm" /></span> Subscription Manager</Link>
          <p className="muted">Track subscriptions, licences, domains and contracts, and get reminded before they expire.</p>
        </div>
        <nav aria-label="Product">
          <h2>Product</h2>
          <ul><li><a href={`${import.meta.env.BASE_URL}#features`}>Features</a></li><li><a href={`${import.meta.env.BASE_URL}#pricing`}>Pricing</a></li><li><Link to="/login">Login</Link></li></ul>
        </nav>
        <nav aria-label="Legal">
          <h2>Legal</h2>
          <ul><li><Link to="/privacy">Privacy Policy</Link></li><li><Link to="/terms">Terms and Conditions</Link></li></ul>
        </nav>
      </div>
      <p className="site-footer-copy muted">© {new Date().getFullYear()} Subscription Manager. All rights reserved.</p>
    </footer>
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
