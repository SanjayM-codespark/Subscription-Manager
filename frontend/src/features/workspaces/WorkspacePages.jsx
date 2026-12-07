import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { workspaces as api } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, ConfirmDialog, EmptyState, Field, Modal, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useDebouncedValue, useListParams } from '../../hooks/useListParams.js';
import { Icon } from '../../components/common/Icon.jsx';
import { CurrencyField } from '../../components/common/CurrencyField.jsx';
import { useToast } from '../../components/common/Toast.jsx';
import { ROLES, ROLE_RANK as rank, formatDateTime, roleLabel } from '../../utils/format.js';
import { canonicalTimeZone, timeZones } from '../../utils/timezones.js';

export function WorkspaceSettingsPage() {
  const { workspace, loadWorkspaces, can, selectWorkspace, workspaces } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [serverError, setServerError] = useState('');
  const [dialog, setDialog] = useState(null);
  const members = useAsync(() => (workspace.type === 'company' && can('workspace.transfer') ? api.members(workspace.id) : Promise.resolve([])), [workspace.id]);
  const [newOwner, setNewOwner] = useState('');
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm({
    resolver: zodResolver(z.object({ name: z.string().trim().min(1, 'Enter a name').max(200), timezone: z.string().min(1), currency: z.string().trim().length(3, 'Use a 3-letter code') })),
    defaultValues: { name: workspace.name, timezone: canonicalTimeZone(workspace.timezone), currency: workspace.defaultCurrency },
  });
  const submit = async (v) => {
    setServerError('');
    try { await api.update(workspace.id, { name: v.name, timezone: v.timezone, currency: v.currency }); await loadWorkspaces(); toast.success('Workspace updated'); }
    catch (e) { setServerError(apiError(e).message); }
  };
  const afterLeave = async () => {
    const list = await loadWorkspaces();
    selectWorkspace(list.find((w) => w.type === 'personal')?.id ?? list[0]?.id);
    navigate('/app');
  };
  const archive = async () => { try { await api.archive(workspace.id); toast.success('Workspace archived'); setDialog(null); await afterLeave(); } catch (e) { toast.error(apiError(e).message); } };
  const transfer = async () => { try { await api.transfer(workspace.id, newOwner); toast.success('Ownership transferred'); setDialog(null); await loadWorkspaces(); } catch (e) { toast.error(apiError(e).message); } };
  const leave = async () => { try { await api.leave(workspace.id); toast.success('You left the workspace'); setDialog(null); await afterLeave(); } catch (e) { toast.error(apiError(e).message); } };
  void workspaces;
  const company = workspace.type === 'company';

  return (
    <>
      <PageHeader icon="settings" title="Workspace settings" subtitle={company ? 'Company profile' : 'Personal workspace'} />
      <Card icon="company" title="Profile">
        <form className="stack" style={{ maxWidth: 520 }} onSubmit={handleSubmit(submit)} noValidate>
          {serverError && <div className="form-error" role="alert">{serverError}</div>}
          <Field label="Name" error={errors.name?.message} {...register('name')} />
          <Field label="Timezone" as="select" hint="Expiry conditions and reminder times use this timezone." {...register('timezone')}>{timeZones(workspace.timezone).map((t) => <option key={t}>{t}</option>)}</Field>
          <CurrencyField label="Default currency" error={errors.currency?.message} {...register('currency')} />
          <Button type="submit" icon="save" loading={isSubmitting}>Save changes</Button>
        </form>
      </Card>
      {company && (
        <Card icon="warning" title="Danger zone">
          <div className="stack">
            {can('workspace.transfer') && <div className="row row-between"><span>Transfer ownership to another member.</span><Button variant="secondary" icon="forward" onClick={() => setDialog('transfer')}>Transfer…</Button></div>}
            {workspace.role !== 'owner' && <div className="row row-between"><span>Leave this workspace.</span><Button variant="secondary" icon="signout" onClick={() => setDialog('leave')}>Leave</Button></div>}
            {can('workspace.delete') && <div className="row row-between"><span>Archive this company. Members lose access and reminders stop; payment and audit history is retained.</span><Button variant="danger" icon="archive" onClick={() => setDialog('archive')}>Archive company</Button></div>}
          </div>
        </Card>
      )}
      {dialog === 'archive' && <ConfirmDialog danger title="Archive this company?" message="Everyone loses access immediately. This cannot be undone from the app." confirmLabel="Archive company" onConfirm={archive} onClose={() => setDialog(null)} />}
      {dialog === 'leave' && <ConfirmDialog danger title="Leave this workspace?" message="Renewals assigned to you will become unassigned." confirmLabel="Leave" onConfirm={leave} onClose={() => setDialog(null)} />}
      {dialog === 'transfer' && (
        <Modal title="Transfer ownership" onClose={() => setDialog(null)} footer={<><Button variant="secondary" onClick={() => setDialog(null)}>Cancel</Button><Button icon="confirm" disabled={!newOwner} onClick={transfer}>Transfer ownership</Button></>}>
          <p>You will become an admin. The new owner gets full control, including deleting the workspace.</p>
          <Async state={members}>{(list) => (
            <Field label="New owner" as="select" value={newOwner} onChange={(e) => setNewOwner(e.target.value)}>
              <option value="">Choose a member</option>{list.filter((m) => m.role !== 'owner').map((m) => <option key={m.userId} value={m.userId}>{m.fullName} ({m.email})</option>)}
            </Field>
          )}</Async>
        </Modal>
      )}
    </>
  );
}

export function TeamPage() {
  const { workspace, user, can } = useAuth();
  const toast = useToast();
  const wid = workspace.id;
  const ml = useListParams({ prefix: 'm' });
  const il = useListParams({ prefix: 'i' });
  const [mSearch, setMSearch] = useDebouncedValue(ml.values.q, (q) => ml.set({ q }));
  const [iSearch, setISearch] = useDebouncedValue(il.values.q, (q) => il.set({ q }));
  const members = useAsync(() => api.members(wid, ml.query), [wid, ml.key]);
  const invites = useAsync(() => (can('invitations.manage') ? api.invitations(wid, il.query) : Promise.resolve(null)), [wid, il.key]);
  const [inviting, setInviting] = useState(false);
  const [removing, setRemoving] = useState(null);
  const manage = can('members.manage');
  const mine = rank[workspace.role];

  const changeRole = async (m, role) => { try { await api.setRole(wid, m.userId, role); toast.success('Role updated'); members.reload(); } catch (e) { toast.error(apiError(e).message); } };
  const remove = async (reassignTo) => { try { await api.removeMember(wid, removing.userId, reassignTo); toast.success('Member removed'); setRemoving(null); members.reload(); } catch (e) { toast.error(apiError(e).message); } };
  const revoke = async (id) => { try { await api.revokeInvite(wid, id); toast.success('Invitation revoked'); invites.reload(); } catch (e) { toast.error(apiError(e).message); } };

  return (
    <>
      <PageHeader icon="team" title="Team" subtitle={workspace.name} actions={can('invitations.manage') && <Button icon="invite" onClick={() => setInviting(true)}>Invite member</Button>} />
      <Card icon="team" title="Members" pad={false}>
          <div className="filters"><Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Name or email" value={mSearch} onChange={(e) => setMSearch(e.target.value)} /></div>
        <DataTable caption="Members" rows={members.data?.items} meta={members.data?.meta} loading={members.loading} error={members.error} onRetry={members.reload}
          rowKey="userId" filtered={!!ml.values.q} onPage={ml.setPage} onPageSize={ml.setPageSize}
          empty={<EmptyState icon="team" title="No members found" text={ml.values.q ? 'No members match your search.' : undefined} />}
          columns={[
            { key: 'n', header: 'Name', render: (m) => <>{m.fullName} {m.userId === user.id && <Badge>You</Badge>}</> },
            { key: 'e', header: 'Email', render: (m) => m.email },
            { key: 'r', header: 'Role', render: (m) => (manage && m.role !== 'owner' && rank[m.role] < mine ? (
              <select aria-label={`Role for ${m.fullName}`} value={m.role} onChange={(e) => changeRole(m, e.target.value)}>
                {m.role === 'member' && <option value="member" disabled>{roleLabel('member')}</option>}
                {ROLES.filter((r) => rank[r] < mine).map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}
              </select>
            ) : <Badge tone={m.role === 'owner' ? 'info' : 'neutral'}>{roleLabel(m.role)}</Badge>) },
            { key: 'j', header: 'Joined', render: (m) => formatDateTime(m.joinedAt) },
            { key: 'x', header: '', render: (m) => (manage && m.role !== 'owner' && m.userId !== user.id && rank[m.role] < mine ? <Button size="sm" variant="secondary" icon="delete" onClick={() => setRemoving(m)}>Remove</Button> : null) },
          ]} />
      </Card>
      {can('invitations.manage') && (
        <Card icon="email" title="Pending invitations" pad={false}>
          <div className="filters"><Field label={<><Icon name="search" /> Search</>} type="search" placeholder="Email" value={iSearch} onChange={(e) => setISearch(e.target.value)} /></div>
          <DataTable caption="Invitations" rows={invites.data?.items} meta={invites.data?.meta} loading={invites.loading} error={invites.error} onRetry={invites.reload}
            filtered={!!il.values.q} onPage={il.setPage} onPageSize={il.setPageSize}
            empty={<EmptyState icon="email" title="No pending invitations" />}
            columns={[
              { key: 'e', header: 'Email', render: (i) => i.email },
              { key: 'r', header: 'Role', render: (i) => roleLabel(i.role) },
              { key: 'x', header: 'Expires', render: (i) => formatDateTime(i.expiresAt) },
              { key: 'a', header: '', render: (i) => <Button size="sm" variant="secondary" icon="cancel" onClick={() => revoke(i.id)}>Revoke</Button> },
            ]} />
        </Card>
      )}
      {inviting && <InviteModal onClose={() => setInviting(false)} onDone={() => { setInviting(false); invites.reload(); }} />}
      {removing && <RemoveModal member={removing} onConfirm={remove} onClose={() => setRemoving(null)} />}
    </>
  );
}

function RemoveModal({ member, onConfirm, onClose }) {
  const { workspace } = useAuth();
  const everyone = useAsync(() => api.members(workspace.id), [workspace.id]);
  const [to, setTo] = useState('');
  const company = workspace.type === 'company';
  return (
    <Modal title={`Remove ${member.fullName}?`} onClose={onClose} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant="danger" icon="delete" onClick={() => onConfirm(to || undefined)}>Remove</Button></>}>
      <div className="stack">
        <p style={{ margin: 0 }}>They lose access immediately. Renewals assigned to them become unassigned.</p>
        {company && (
          <Field label="Give their clients and subscriptions to" as="select" value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">No one (leave unassigned)</option>
            {(everyone.data ?? []).filter((m) => m.userId !== member.userId).map((m) => <option key={m.userId} value={m.userId}>{m.fullName} ({roleLabel(m.role)})</option>)}
          </Field>
        )}
      </div>
    </Modal>
  );
}

function InviteModal({ onClose, onDone }) {
  const { workspace } = useAuth();
  const toast = useToast();
  const [serverError, setServerError] = useState('');
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm({
    resolver: zodResolver(z.object({ email: z.string().trim().email('Enter a valid email'), role: z.enum(ROLES) })),
    defaultValues: { email: '', role: 'viewer' },
  });
  const allowed = ROLES.filter((r) => (workspace.role === 'owner' ? true : rank[r] < (rank[workspace.role] ?? 0)));
  const submit = async (v) => {
    setServerError('');
    try { await api.invite(workspace.id, v); toast.success(`Invitation sent to ${v.email}`); onDone(); } catch (e) { setServerError(apiError(e).message); }
  };
  return (
    <Modal title="Invite a member" onClose={onClose} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" form="invite-form" icon="send" loading={isSubmitting}>Send invitation</Button></>}>
      <form id="invite-form" className="stack" onSubmit={handleSubmit(submit)} noValidate>
        {serverError && <div className="form-error" role="alert">{serverError}</div>}
        <Field label="Email" type="email" error={errors.email?.message} {...register('email')} />
        <Field label="Role" as="select" error={errors.role?.message} {...register('role')}>{allowed.map((r) => <option key={r} value={r}>{roleLabel(r)}</option>)}</Field>
      </form>
    </Modal>
  );
}

export function AuditPage() {
  const { workspace } = useAuth();
  const list = useListParams({ filters: ['action'] });
  const state = useAsync(() => api.auditLogs(workspace.id, list.query), [workspace.id, list.key]);
  return (
    <>
      <PageHeader icon="audit" title="Audit history" subtitle="Who changed what in this workspace." />
      <Card pad={false}>
        <div className="filters">
          <Field label="Event type" as="select" value={list.values.action} onChange={(e) => list.set({ action: e.target.value })}>
            <option value="">All events</option><option value="renewal.">Renewals</option><option value="payment.">Payments</option><option value="member.">Members</option><option value="invitation.">Invitations</option><option value="workspace.">Workspace</option><option value="report.">Exports</option>
          </Field>
        </div>
        <DataTable caption="Audit events" rows={state.data?.items} meta={state.data?.meta} loading={state.loading} error={state.error} onRetry={state.reload}
          filtered={!!list.values.action} onPage={list.setPage} onPageSize={list.setPageSize}
          empty={<EmptyState icon="audit" title="No events" />}
          columns={[
            { key: 'w', header: 'When', render: (a) => formatDateTime(a.createdAt) },
            { key: 'a', header: 'Event', render: (a) => <code>{a.action}</code> },
            { key: 'u', header: 'By', render: (a) => a.actor ?? 'System' },
            { key: 'e', header: 'Target', render: (a) => (a.entityType ? <span title={a.entityId ? `Record ID ${a.entityId}` : undefined}>{a.entityType.replaceAll('_', ' ')}</span> : '—') },
          ]} />
      </Card>
    </>
  );
}
