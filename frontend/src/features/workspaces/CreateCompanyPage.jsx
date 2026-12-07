import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Card, PageHeader } from '../../components/common/ui.jsx';
import { CreateWorkspaceModal } from './CreateWorkspaceModal.jsx';

/** What an account without a company sees. */
export function CreateCompanyPage() {
  const [creating, setCreating] = useState(false);
  return (
    <>
      <PageHeader icon="company" title="Create your company" subtitle="Clients, subscriptions and invoices belong to a company" />
      <Card>
        <div className="stack">
          <p style={{ margin: 0 }}>You do not have a company yet. Create one to start, or ask your company's owner to invite you.</p>
          <div className="row">
            <Button icon="add" onClick={() => setCreating(true)}>Create company</Button>
            <Link className="btn btn-secondary" to="/app/subscription">See your plan</Link>
          </div>
        </div>
      </Card>
      {creating && <CreateWorkspaceModal onClose={() => setCreating(false)} />}
    </>
  );
}
