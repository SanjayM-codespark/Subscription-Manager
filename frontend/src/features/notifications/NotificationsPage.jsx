import { Link } from 'react-router-dom';
import { notifications as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAsync } from '../../hooks/useAsync.js';
import { useListParams } from '../../hooks/useListParams.js';
import { Badge, Button, Card, EmptyState, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { formatDateTime } from '../../utils/format.js';

export function NotificationsPage() {
  const toast = useToast();
  const list = useListParams({ filters: ['unread'] });
  const unread = list.values.unread === 'true';
  const state = useAsync(() => api.list(list.query), [list.key]);
  const mark = async (id) => { try { await api.read(id); state.reload(); } catch (e) { toast.error(apiError(e).message); } };
  const markAll = async () => { try { await api.readAll(); state.reload(); } catch (e) { toast.error(apiError(e).message); } };
  return (
    <>
      <PageHeader icon="notifications" title="Notifications" actions={(
        <>
          <label className="checkbox"><input type="checkbox" checked={unread} onChange={(e) => list.set({ unread: e.target.checked ? 'true' : '' })} /> Unread only</label>
          <Button variant="secondary" icon="complete" onClick={markAll}>Mark all read</Button>
        </>
      )} />
      <Card pad={false}>
        <DataTable caption="Notifications" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={unread} onPage={list.setPage} onPageSize={list.setPageSize}
          empty={<EmptyState icon="notifications" title="No notifications" text={unread ? 'No unread notifications.' : 'Reminders and renewal confirmations will appear here.'} />}
          columns={[
            { key: 'msg', header: 'Notification', render: (n) => (
              <div style={{ fontWeight: n.readAt ? 400 : 600 }}>
                <div>{n.link ? <Link to={`/app${n.link}`} onClick={() => !n.readAt && mark(n.id)}>{n.title}</Link> : n.title}</div>
                <div className="muted" style={{ fontWeight: 400 }}>{n.body}</div>
              </div>
            ) },
            { key: 'st', header: 'Status', render: (n) => (n.readAt ? <Badge tone="neutral">Read</Badge> : <Badge tone="info" icon="info">New</Badge>) },
            { key: 'when', header: 'When', render: (n) => formatDateTime(n.scheduledFor) },
            { key: 'act', header: '', render: (n) => (!n.readAt ? <Button size="sm" variant="secondary" icon="confirm" onClick={() => mark(n.id)}>Mark read</Button> : null) },
          ]} />
      </Card>
    </>
  );
}
