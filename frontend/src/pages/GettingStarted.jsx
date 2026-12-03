import { Link } from 'react-router-dom';
import { onboarding } from '../api/index.js';
import { useAuth } from '../features/auth/AuthContext.jsx';
import { useAsync } from '../hooks/useAsync.js';
import { Async, Card, PageHeader } from '../components/common/ui.jsx';
import { Icon } from '../components/common/Icon.jsx';

/** How to begin. The steps are written by the platform admin (Welcome & getting started) and are the same as in the welcome email. */
export function GettingStartedPage() {
  const { workspace } = useAuth();
  const state = useAsync(() => onboarding.steps(), []);
  const audience = workspace?.type === 'company' ? 'company' : 'personal';
  return (
    <>
      <PageHeader icon="complete" title="Getting started" subtitle="How to begin with Subscription Manager" />
      <Async state={state}>{(d) => (
        <Card>
          <ol className="stack" style={{ paddingLeft: '1.25rem', gap: '.9rem' }}>
            {d[audience].map((s, i) => (
              <li key={i}><strong>{s.title}</strong>{s.text && <div className="muted">{s.text}</div>}{s.path && <Link to={s.path}>Open <Icon name="forward" /></Link>}</li>
            ))}
          </ol>
        </Card>
      )}</Async>
    </>
  );
}
