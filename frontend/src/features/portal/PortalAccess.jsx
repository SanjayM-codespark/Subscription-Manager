import { portalAccess as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Button } from '../../components/common/ui.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDateTime } from '../../utils/format.js';

/** Staff side of the client portal: send or switch off the link, and choose which documents the client sees. */
export function PortalAccess({ clientId }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const state = useAsync(() => api.status(workspace.id, clientId), [workspace.id, clientId]);
  const run = async (fn, message) => { try { await fn(); toast.success(message); state.reload(); } catch (e) { toast.error(apiError(e).message); } };
  return (
    <Async state={state}>{(d) => (
      <div className="stack">
        <p style={{ margin: 0 }}>The client gets a private link by email to see their subscriptions, invoices, receipts and shared documents, and to answer renewal quotations. No password is needed.</p>
        {d.link
          ? <p style={{ margin: 0 }}>Link sent to <strong>{d.link.sentTo}</strong>. Works until {formatDateTime(d.link.expiresAt)}. {d.link.lastUsedAt ? `Last opened ${formatDateTime(d.link.lastUsedAt)}.` : 'Not opened yet.'}</p>
          : <p className="muted" style={{ margin: 0 }}>{d.email ? `No working link. A new one goes to ${d.email}.` : 'Add an email address to this client first.'}</p>}
        <div className="row">
          <Button icon="email" disabled={!d.email} onClick={() => run(() => api.send(workspace.id, clientId), 'Link queued for the client')}>{d.link ? 'Send a new link' : 'Email portal link'}</Button>
          {d.link && <Button variant="secondary" icon="cancel" onClick={() => run(() => api.revoke(workspace.id, clientId), 'The link no longer works')}>Switch off link</Button>}
        </div>
        <div>
          <strong>Documents the client can see</strong>
          {d.documents.length === 0 && <p className="muted">This client has no documents.</p>}
          {d.documents.map((doc) => (
            <label key={doc.id} className="checkbox">
              <input type="checkbox" checked={doc.visible} onChange={(e) => run(() => api.share(workspace.id, clientId, doc.id, e.target.checked), e.target.checked ? 'Document shared' : 'Document hidden')} /> {doc.title}
            </label>
          ))}
        </div>
      </div>
    )}</Async>
  );
}
