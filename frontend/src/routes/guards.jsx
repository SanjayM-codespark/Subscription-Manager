import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../features/auth/AuthContext.jsx';
import { useOperator } from '../features/platform-admin/OperatorContext.jsx';
import { EmptyState, Spinner } from '../components/common/ui.jsx';
import { VerifyRequired } from '../features/auth/VerifyRequired.jsx';

export function RequireAuth({ children }) {
  const { user, loading, workspace, workspaces } = useAuth();
  const loc = useLocation();
  if (loading) return <Spinner />;
  if (!user) return <Navigate to="/login" replace state={{ from: loc.pathname + loc.search }} />;
  if (!user.emailVerified) return <VerifyRequired />; // only a verified mailbox gets into the app
  if (!workspace && workspaces.length === 0) return <Spinner />;
  return children;
}

/** Operator area: signed-out visitors go to the separate operator sign-in, not the customer login. */
export function RequireOperator({ children }) {
  const { operator, loading } = useOperator();
  if (loading) return <Spinner />;
  if (!operator) return <Navigate to="/platform/login" replace />;
  if (operator.mustChangePassword) return <Navigate to="/platform/login" replace />;
  return children;
}

/** Hides routes that need a permission or a company workspace; the API enforces the same rules. */
export function RequireAccess({ permission, company, children }) {
  const { can, workspace } = useAuth();
  if ((company && workspace?.type !== 'company') || (permission && !can(permission))) {
    return <EmptyState title="You don't have access to this page" text="Ask a workspace owner or admin if you need it." />;
  }
  return children;
}
