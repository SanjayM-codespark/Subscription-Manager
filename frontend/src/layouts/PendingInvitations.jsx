import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../features/auth/AuthContext.jsx';
import { workspaces as wsApi } from '../api/index.js';
import { apiError } from '../api/client.js';
import { Button } from '../components/common/ui.jsx';
import { Icon } from '../components/common/Icon.jsx';
import { useToast } from '../components/common/Toast.jsx';
import { roleLabel } from '../utils/format.js';

/** Companies that have invited this account. Shown after sign-in, so the email link is not the only way in. */
export function PendingInvitations() {
  const { user, loadWorkspaces, selectWorkspace } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const [items, setItems] = useState([]);
  const [busy, setBusy] = useState('');

  useEffect(() => {
    let alive = true;
    wsApi.myInvitations().then((x) => alive && setItems(Array.isArray(x) ? x : [])).catch(() => {});
    return () => { alive = false; };
  }, [user?.id]);

  const accept = async (inv) => {
    setBusy(inv.id);
    try {
      const r = await wsApi.acceptMyInvite(inv.id);
      await loadWorkspaces();
      selectWorkspace(r.workspaceId);
      setItems((all) => all.filter((x) => x.id !== inv.id));
      toast.success(`You joined ${inv.workspaceName}`);
      navigate('/app');
    } catch (e) { toast.error(apiError(e).message); }
    setBusy('');
  };

  return items.map((inv) => (
    <div className="banner banner-info" role="status" key={inv.id}>
      <span><Icon name="invite" />You are invited to join <strong>{inv.workspaceName}</strong> as {roleLabel(inv.role)}{inv.inviter ? ` by ${inv.inviter}` : ''}.</span>
      <Button size="sm" icon="confirm" loading={busy === inv.id} disabled={!!busy} onClick={() => accept(inv)}>Accept invitation</Button>
    </div>
  ));
}
