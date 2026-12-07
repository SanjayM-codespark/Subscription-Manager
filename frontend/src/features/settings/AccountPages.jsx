import { useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { auth, devices as devApi, reminders } from '../../api/index.js';
import { apiError } from '../../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useAsync } from '../../hooks/useAsync.js';
import { Async, Badge, Button, Card, ConfirmDialog, EmptyState, Field, PageHeader } from '../../components/common/ui.jsx';
import { DataTable } from '../../components/common/DataTable.jsx';
import { useListParams } from '../../hooks/useListParams.js';
import { useToast } from '../../components/common/Toast.jsx';
import { Icon } from '../../components/common/Icon.jsx';
import { formatDateTime } from '../../utils/format.js';
import { alertState, requestAlertPermission } from '../../utils/browserAlerts.js';

export function ProfilePage() {
  const { user, refreshUser } = useAuth();
  const toast = useToast();
  const [serverError, setServerError] = useState('');
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm({
    resolver: zodResolver(z.object({ fullName: z.string().trim().min(1, 'Enter your name').max(200), phone: z.string().trim().max(40).optional(), whatsapp: z.string().trim().max(20).optional(), signature: z.string().trim().max(1000).optional() })),
    defaultValues: { fullName: user.fullName, phone: user.phone ?? '', whatsapp: user.whatsapp ?? '', signature: user.signature ?? '' },
  });
  const submit = async (v) => {
    setServerError('');
    try { await auth.updateProfile({ fullName: v.fullName, phone: v.phone || null, whatsapp: v.whatsapp || '', signature: v.signature || '' }); await refreshUser(); toast.success('Profile updated'); }
    catch (e) { setServerError(apiError(e).message); }
  };
  return (
    <>
      <PageHeader icon="user" title="Profile" />
      <Card icon="user" title="Your details">
        <form className="stack" style={{ maxWidth: 480 }} onSubmit={handleSubmit(submit)} noValidate>
          {serverError && <div className="form-error" role="alert">{serverError}</div>}
          <Field label="Email" value={user.email} disabled hint={user.emailVerified ? 'Verified' : 'Not verified yet'} readOnly />
          <Field label="Full name" error={errors.fullName?.message} {...register('fullName')} />
          <Field label="Phone" error={errors.phone?.message} {...register('phone')} />
          <Field label="WhatsApp number (optional)" error={errors.whatsapp?.message} {...register('whatsapp')} />
          <Field label="Email signature (optional)" as="textarea" hint="Added to the emails you send to clients. Automatic reminders do not use it." error={errors.signature?.message} {...register('signature')} />
          <Button type="submit" icon="save" loading={isSubmitting}>Save profile</Button>
        </form>
      </Card>
    </>
  );
}

export function SecurityPage() {
  const { logout } = useAuth();
  const toast = useToast();
  const sessions = useAsync(() => auth.sessions(), []);
  const [serverError, setServerError] = useState('');
  const [deactivating, setDeactivating] = useState(false);
  const [deactPw, setDeactPw] = useState('');
  const [deactError, setDeactError] = useState('');
  const schema = z.object({ currentPassword: z.string().min(1, 'Enter your current password'), newPassword: z.string().min(10, 'Use at least 10 characters').max(128), confirm: z.string() })
    .refine((d) => d.newPassword === d.confirm, { path: ['confirm'], message: 'Passwords do not match' });
  const { register, handleSubmit, reset, formState: { errors, isSubmitting } } = useForm({ resolver: zodResolver(schema) });

  const submit = async (v) => {
    setServerError('');
    try { await auth.changePassword({ currentPassword: v.currentPassword, newPassword: v.newPassword }); reset(); toast.success('Password changed. Other devices were signed out.'); sessions.reload(); }
    catch (e) { setServerError(apiError(e).message); }
  };
  const revoke = async (id) => { try { await auth.revokeSession(id); toast.success('Session signed out'); sessions.reload(); } catch (e) { toast.error(apiError(e).message); } };
  const deactivate = async () => {
    setDeactError('');
    try { await auth.deactivate(deactPw); await logout(); } catch (e) { setDeactError(apiError(e).message); }
  };

  return (
    <>
      <PageHeader icon="security" title="Security" />
      <div className="grid grid-2">
        <Card icon="key" title="Change password">
          <form className="stack" onSubmit={handleSubmit(submit)} noValidate>
            {serverError && <div className="form-error" role="alert">{serverError}</div>}
            <Field label="Current password" type="password" autoComplete="current-password" error={errors.currentPassword?.message} {...register('currentPassword')} />
            <Field label="New password" type="password" autoComplete="new-password" error={errors.newPassword?.message} {...register('newPassword')} />
            <Field label="Confirm new password" type="password" autoComplete="new-password" error={errors.confirm?.message} {...register('confirm')} />
            <Button type="submit" icon="key" loading={isSubmitting}>Change password</Button>
          </form>
        </Card>
        <Card icon="devices" title="Active sessions" pad={false}>
          <Async state={sessions}>{(list) => (
            <DataTable caption="Sessions" rows={list} columns={[
              { key: 'ua', header: 'Device', render: (s) => <>{(s.userAgent ?? 'Unknown').slice(0, 40)} {s.current && <Badge tone="success" icon="success">This device</Badge>}</> },
              { key: 'at', header: 'Signed in', render: (s) => formatDateTime(s.createdAt) },
              { key: 'x', header: '', render: (s) => (s.current ? null : <Button size="sm" variant="secondary" icon="signout" onClick={() => revoke(s.id)}>Sign out</Button>) },
            ]} />
          )}</Async>
        </Card>
      </div>
      <Card icon="warning" title="Deactivate account">
        <p className="muted">Deactivating signs you out everywhere and stops all notifications. Payment and audit history is retained. Companies you own with other members must be transferred first.</p>
        <Button variant="danger" icon="warning" onClick={() => setDeactivating(true)}>Deactivate my account</Button>
      </Card>
      {deactivating && (
        <ConfirmDialog danger title="Deactivate your account?" confirmLabel="Deactivate" onConfirm={deactivate} onClose={() => { setDeactivating(false); setDeactPw(''); setDeactError(''); }}
          message={(
            <span className="stack">
              <span>Enter your password to confirm.</span>
              {deactError && <span className="form-error" role="alert">{deactError}</span>}
              <Field label="Password" type="password" value={deactPw} onChange={(e) => setDeactPw(e.target.value)} />
            </span>
          )} />
      )}
    </>
  );
}

export function DevicesPage() {
  const { workspace } = useAuth();
  const toast = useToast();
  const dl = useListParams();
  const list = useAsync(() => devApi.list(dl.query), [dl.key]);
  const prefs = useAsync(() => reminders.prefs(workspace.id), [workspace.id]);
  const [enabling, setEnabling] = useState(false);
  const pushState = alertState();
  // Ask for notification permission as soon as the page opens (once per tab session). If it was already granted but
  // this browser is not registered yet, register it silently. The button below stays for retries.
  const autoAsked = useRef(false);
  useEffect(() => {
    if (autoAsked.current || list.loading || list.error) return;
    autoAsked.current = true;
    const state = alertState();
    const hasWeb = (list.data?.items ?? list.data ?? []).some((d) => d.platform === 'web');
    if (state === 'default') { enableBrowserPush(); } else if (state === 'granted' && !hasWeb) { enableBrowserPush(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list.loading, list.error]);
  const enableBrowserPush = async () => {
    setEnabling(true);
    try { await devApi.register('web', await requestAlertPermission()); toast.success('This browser will now show renewal alerts'); window.dispatchEvent(new Event('rm:alerts')); list.reload(); }
    catch (e) { toast.error(e.response ? apiError(e).message : e.message); }
    finally { setEnabling(false); }
  };
  const remove = async (id) => { try { await devApi.remove(id); toast.success('Device removed'); list.reload(); } catch (e) { toast.error(apiError(e).message); } };
  const save = async (patch) => {
    try { await reminders.savePrefs(workspace.id, { emailEnabled: prefs.data.emailEnabled, pushEnabled: prefs.data.pushEnabled, ...patch }); prefs.reload(); toast.success('Preference saved'); }
    catch (e) { toast.error(apiError(e).message); }
  };
  return (
    <>
      <PageHeader icon="devices" title="Devices & alerts" subtitle="Browsers that show renewal alerts, and the channels you want to use." />
      <Card icon="notifications" title={`Notification channels for ${workspace.type === 'personal' ? 'your personal workspace' : workspace.name}`}>
        <Async state={prefs}>{(p) => (
          <div className="stack">
            <label className="checkbox"><input type="checkbox" checked={p.emailEnabled} disabled={!p.workspaceAllows.email} onChange={(e) => save({ emailEnabled: e.target.checked })} /> Email</label>
            <label className="checkbox"><input type="checkbox" checked={p.pushEnabled} disabled={!p.workspaceAllows.push} onChange={(e) => save({ pushEnabled: e.target.checked })} /> Browser alerts</label>
          </div>
        )}</Async>
      </Card>
      <Card icon="devices" title="This browser">
        {pushState === 'unsupported' && <p className="muted" style={{ margin: 0 }}>This browser does not support notifications. Use a current Chrome, Edge or Firefox.</p>}
        {pushState === 'denied' && <p className="muted" style={{ margin: 0 }}>Notifications are blocked for this site. Allow them in the browser’s site settings, then reload this page.</p>}
        {(pushState === 'default' || pushState === 'granted') && (
          <div className="stack">
            <p className="muted" style={{ margin: 0 }}>Get renewal reminders as desktop notifications while Subscription Manager is open in this browser, in any tab, even in the background. When it is closed, reminders still arrive by email and wait in your Notifications list.</p>
            <div><Button icon="notifications" onClick={enableBrowserPush} disabled={enabling}>{enabling ? 'Enabling…' : pushState === 'granted' ? 'Register this browser again' : 'Enable notifications in this browser'}</Button></div>
          </div>
        )}
      </Card>
      <Card icon="devices" title="Registered devices" pad={false}>
        <DataTable caption="Devices" rows={list.data?.items} meta={list.data?.meta} loading={list.loading} error={list.error} onRetry={list.reload}
          onPage={dl.setPage} onPageSize={dl.setPageSize}
          empty={<EmptyState icon="devices" title="No devices registered" text="Enable notifications in this browser above." />}
          columns={[
            { key: 'p', header: 'Platform', render: (d) => <><Icon name="devices" /> {d.platform}</> },
            { key: 'seen', header: 'Last seen', render: (d) => formatDateTime(d.lastSeenAt) },
            { key: 'x', header: '', render: (d) => <Button size="sm" variant="secondary" icon="delete" onClick={() => remove(d.id)}>Remove</Button> },
          ]} />
      </Card>
    </>
  );
}
