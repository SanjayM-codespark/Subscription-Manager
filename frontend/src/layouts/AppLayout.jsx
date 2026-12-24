import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../features/auth/AuthContext.jsx';
import { auth as authApi, workspaces as wsApi } from '../api/index.js';
import { formatDate } from '../utils/format.js';
import { Badge, Button, Spinner } from '../components/common/ui.jsx';
import { Icon } from '../components/common/Icon.jsx';
import { useToast } from '../components/common/Toast.jsx';
import { useOperator } from '../features/platform-admin/OperatorContext.jsx';
import { startAlerts } from '../utils/browserAlerts.js';
import { notifyNotificationsChanged } from '../utils/notificationEvents.js';
import { Bell } from './Bell.jsx';
import { PendingInvitations } from './PendingInvitations.jsx';
import { CreateWorkspaceModal } from '../features/workspaces/CreateWorkspaceModal.jsx';
import { SHOW_OLD_SCREENS, SHOW_OWN_RENEWALS, SHOW_PERSONAL } from '../utils/oldScreens.js';

const Mark = () => <span className="brand-mark" aria-hidden><Icon name="confirm" /></span>;

export function Sidebar({ open, onNavigate }) {
  const { workspace, can } = useAuth();
  const company = workspace?.type === 'company';
  const link = (to, label, icon, end) => <NavLink to={to} end={end} onClick={onNavigate}><Icon name={icon} />{label}</NavLink>;
  return (
    <aside className={`sidebar ${open ? 'open' : ''}`} aria-label="Primary">
      <Link to="/app" className="brand"><Mark /> Subscription Manager</Link>
      <WorkspaceSwitcher />
      <nav className="nav">
        {company ? (
          <>
            <div className="nav-label">Business Management</div>
            {SHOW_OLD_SCREENS && can('legacy.read') && link('/app', 'Dashboard', 'dashboard', true)}
            {can('insights.read') && link('/app/business/subscription-dashboard', 'Subscription Dashboard', 'dashboard')}
            {link('/app/business/clients', 'Clients', 'clients')}
            {can('catalogue.read') && link('/app/business/catalogue', 'Service Catalogue', 'categories')}
            {link('/app/business/subscriptions', 'Client Subscriptions', 'renew')}
            {can('tasks.read') && link('/app/business/tasks', 'Service Tasks', 'calendar')}
            {SHOW_OLD_SCREENS && can('legacy.read') && link('/app/business/services', 'Client Services', 'services')}
            {SHOW_OLD_SCREENS && can('legacy.read') && link('/app/business/renewals', 'Renewals', 'renew')}
            {SHOW_OLD_SCREENS && can('legacy.read') && link('/app/business/calendar', 'Renewal Calendar', 'calendar')}
            {can('invoices.read') && link('/app/business/invoices', 'Invoices', 'invoice')}
            {can('invoices.read') && link('/app/business/client-payments', 'Receipts & Credit', 'receipt')}
            {can('reminder_rules.read') && link('/app/business/reminder-rules', 'Reminder Rules', 'reminders')}
            {SHOW_OLD_SCREENS && can('legacy.read') && link('/app/business/payments', 'Payments', 'payments')}
            {can('legacy.read') && link('/app/business/notifications', 'Notifications', 'notifications')}
            {can('insights.read') && link('/app/business/subscription-reports', 'Subscription Reports', 'reports')}
            {SHOW_OLD_SCREENS && can('legacy.read') && link('/app/business/reports', 'Reports', 'reports')}
            {can('legacy.read') && link('/app/business/categories', 'Service Categories', 'categories')}
            {can('legacy.read') && link('/app/business/settings', 'Settings', 'settings')}
            {SHOW_OWN_RENEWALS && can('renewal.read') && (<>
              <div className="nav-label">Our own renewals</div>
              {link('/app/renewals', 'Renewals', 'renewals')}
              {link('/app/payments', 'Payments', 'receipt')}
              {link('/app/reports', 'Reports', 'reports')}
              {link('/app/notifications', 'My alerts', 'notifications-idle')}
            </>)}
            <div className="nav-label">Settings</div>
            {SHOW_OWN_RENEWALS && can('renewal.read') && link('/app/categories', 'Categories', 'categories')}
            {SHOW_OWN_RENEWALS && can('renewal.read') && link('/app/reminders', 'Reminders', 'reminders')}
            {can('members.view') && link('/app/team', 'Team', 'team')}
          </>
        ) : !SHOW_PERSONAL ? (
          link('/app', 'Create your company', 'company', true)
        ) : (
          <>
            {link('/app', 'Dashboard', 'dashboard', true)}
            {link('/app/renewals', 'Renewals', 'renewals')}
            {link('/app/payments', 'Payments', 'payments')}
            {link('/app/reports', 'Reports', 'reports')}
            {link('/app/notifications', 'Notifications', 'notifications')}
            <div className="nav-label">Settings</div>
            {link('/app/categories', 'Categories', 'categories')}
            {link('/app/reminders', 'Reminders', 'reminders')}
          </>
        )}
        {company && can('audit.read') && link('/app/audit', 'Audit history', 'audit')}
        {(company || SHOW_PERSONAL) && can('workspace.update') && link('/app/workspace', 'Workspace', 'settings')}
        <div className="nav-label">Account</div>
        {link('/app/getting-started', 'Getting started', 'complete')}
        {link('/app/profile', 'Profile', 'user')}
        {link('/app/security', 'Security', 'security')}
        {link('/app/devices', 'Devices & alerts', 'devices')}
        {link('/app/subscription', 'Subscription', 'card')}
      </nav>
    </aside>
  );
}

function WorkspaceSwitcher() {
  const { workspaces, workspace, selectWorkspace } = useAuth();
  const [creating, setCreating] = useState(false);
  const navigate = useNavigate();
  return (
    <div className="stack" style={{ gap: '.4rem' }}>
      <label className="sr-only" htmlFor="ws-switch">Workspace</label>
      <div className="field select-icon">
        <Icon name={workspace?.type === 'company' ? 'company' : 'user'} className="select-leading" />
        <select id="ws-switch" className="ws-switch" value={workspace?.id ?? ''}
          onChange={(e) => { if (e.target.value === '__new') setCreating(true); else { selectWorkspace(e.target.value); navigate('/app'); } }}>
          {workspaces.map((w) => <option key={w.id} value={w.id}>{w.type === 'personal' ? (SHOW_PERSONAL ? 'Personal' : 'No company yet') : w.name}</option>)}
          <option value="__new">+ New company…</option>
        </select>
      </div>
      {creating && <CreateWorkspaceModal onClose={() => setCreating(false)} />}
    </div>
  );
}

/** Says when the workspace's subscription limits what can be done, and who can fix it. */
function PlanBanner({ onReadOnly }) {
  const { workspace } = useAuth();
  const [e, setE] = useState(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const h = () => setTick((t) => t + 1);
    window.addEventListener('rm:subscription', h);
    return () => window.removeEventListener('rm:subscription', h);
  }, []);
  useEffect(() => {
    if (!workspace) return undefined;
    let alive = true;
    wsApi.entitlements(workspace.id).then((x) => alive && setE(x)).catch(() => {});
    return () => { alive = false; };
  }, [workspace?.id, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  // the hidden personal workspace has no plan of its own, so its messages would only confuse
  const hidden = !e || (!SHOW_PERSONAL && workspace?.type === 'personal');
  const readOnly = !hidden && (e.mode === 'restricted' || e.mode === 'none');
  useEffect(() => { onReadOnly?.(readOnly); }, [readOnly]); // eslint-disable-line react-hooks/exhaustive-deps
  if (hidden) return null;
  const trial = !!e.trial;
  const fix = e.youArePayer ? <Link className="btn btn-sm btn-primary" to="/app/subscription">{e.mode === 'none' ? 'Choose a plan' : trial ? 'Upgrade now' : 'Renew subscription'}</Link> : <span>Ask the workspace owner to renew it.</span>;
  if (trial && e.mode === 'restricted') {
    return <div className="banner banner-danger" role="alert"><span><Icon name="lock" />The free trial for this workspace has ended, so it is read-only. Your data is safe and reminders are paused until the trial is upgraded.</span>{fix}</div>;
  }
  if (trial && e.mode === 'grace') {
    return <div className="banner" role="status"><span><Icon name="warning" />The free trial for this workspace has ended. Full access continues until {formatDate(e.graceEndsAt)}.</span>{fix}</div>;
  }
  if (trial && e.mode === 'full' && e.trial.remainingDays <= 3) {
    return <div className="banner" role="status"><span><Icon name="warning" />The free trial for this workspace ends in {e.trial.remainingDays} day{e.trial.remainingDays === 1 ? '' : 's'}.</span>{fix}</div>;
  }
  if (e.mode === 'restricted' || e.mode === 'none') {
    return <div className="banner banner-danger" role="alert"><span><Icon name="lock" />{e.mode === 'none' ? 'This workspace has no active subscription, so it is read-only.' : 'The subscription for this workspace has ended, so it is read-only. Your data is safe and reminders are paused.'}</span>{fix}</div>;
  }
  if (e.mode === 'grace') {
    return <div className="banner" role="status"><span><Icon name="warning" />The subscription for this workspace ended on {formatDate(e.periodEnd)}. Full access continues until {formatDate(e.graceEndsAt)}.</span>{fix}</div>;
  }
  if (e.status === 'cancelled' && e.youArePayer) {
    return <div className="banner banner-info" role="status"><span><Icon name="info" />Your subscription is cancelled and ends on {formatDate(e.periodEnd)}.</span><Link className="btn btn-sm btn-secondary" to="/app/subscription">Manage</Link></div>;
  }
  return null;
}

export function AppLayout() {
  const { user, logout, workspace, loading, refreshUser } = useAuth();
  const [open, setOpen] = useState(false);
  const [readOnly, setReadOnly] = useState(false); // the plan has ended: the top bar says so while the user is typing
  const loc = useLocation();
  const toast = useToast();
  useEffect(() => setOpen(false), [loc.pathname]);
  const navigate = useNavigate();
  // reminders released for this browser are shown as system notifications (see utils/browserAlerts.js)
  const [alertsOn, setAlertsOn] = useState(0);
  useEffect(() => { const h = () => setAlertsOn((n) => n + 1); window.addEventListener('rm:alerts', h); return () => window.removeEventListener('rm:alerts', h); }, []);
  useEffect(() => startAlerts(user.id, (a) => { toast.success(`${a.title}: ${a.body}`); notifyNotificationsChanged(); }, navigate), [user.id, alertsOn]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading) return <Spinner />;

  return (
    <div className="app">
      <Sidebar open={open} onNavigate={() => setOpen(false)} />
      {open && <div className="scrim" onClick={() => setOpen(false)} />}
      <div className="main">
        {workspace?.status === 'suspended' && <div className="banner" role="alert"><span><Icon name="warning" />This workspace is suspended. Contact the platform administrator.</span></div>}
        <PlanBanner onReadOnly={setReadOnly} />
        <PendingInvitations />
        <header className="topbar">
          <Button variant="secondary" size="sm" className="menu-btn" onClick={() => setOpen((o) => !o)} aria-label="Toggle menu" aria-expanded={open}><Icon name="menu" /></Button>
          <strong className="hide-sm">{workspace && <Icon name={workspace.type === 'personal' ? 'user' : 'company'} />} {workspace ? (workspace.type === 'personal' ? (SHOW_PERSONAL ? 'Personal workspace' : '') : workspace.name) : ''}</strong>
          <div className="user-menu">
            {readOnly && <Badge tone="danger" icon="lock">Read-only: changes cannot be saved</Badge>}
            <Bell />
            <span className="hide-sm muted">{user.fullName}</span>
            <Button variant="secondary" size="sm" icon="signout" onClick={logout}>Sign out</Button>
          </div>
        </header>
        <main className="content"><Outlet /></main>
      </div>
    </div>
  );
}

export function PlatformLayout() {
  const { logout, operator } = useOperator();
  const navigate = useNavigate();
  const signOut = async () => { await logout(); navigate('/platform/login', { replace: true }); };
  const [open, setOpen] = useState(false);
  return (
    <div className="app">
      <aside className={`sidebar ${open ? 'open' : ''}`} aria-label="Platform">
        <Link to="/platform" className="brand"><Mark /> Platform admin</Link>
        <nav className="nav" onClick={() => setOpen(false)}>
          <NavLink to="/platform" end><Icon name="dashboard" />Overview</NavLink>
          <NavLink to="/platform/users"><Icon name="team" />Users</NavLink>
          <NavLink to="/platform/companies"><Icon name="company" />Companies</NavLink>
          <NavLink to="/platform/notifications"><Icon name="send" />Notification delivery</NavLink>
          <div className="nav-label">Subscriptions</div>
          <NavLink to="/platform/billing" end><Icon name="card" />Overview</NavLink>
          <NavLink to="/platform/billing/plans"><Icon name="plans" />Plans</NavLink>
          <NavLink to="/platform/billing/subscriptions"><Icon name="team" />Subscriptions</NavLink>
          <NavLink to="/platform/billing/trials"><Icon name="trial" />Free trials</NavLink>
          <NavLink to="/platform/billing/transactions"><Icon name="receipt" />Transactions</NavLink>
          <NavLink to="/platform/billing/webhooks"><Icon name="webhook" />Payment webhooks</NavLink>
          <NavLink to="/platform/billing/settings"><Icon name="config" />Subscription settings</NavLink>
          <div className="nav-label">Platform</div>
          <NavLink to="/platform/audit"><Icon name="audit" />Audit events</NavLink>
          <NavLink to="/platform/legal"><Icon name="legal" />Legal pages</NavLink>
          <NavLink to="/platform/config"><Icon name="config" />System configuration</NavLink>
        </nav>
      </aside>
      {open && <div className="scrim" onClick={() => setOpen(false)} />}
      <div className="main">
        <header className="topbar">
          <Button variant="secondary" size="sm" className="menu-btn" onClick={() => setOpen((o) => !o)} aria-label="Toggle menu"><Icon name="menu" /></Button>
          <strong className="hide-sm"><Icon name="operator" /> Platform administration</strong>
          <div className="user-menu"><span className="hide-sm muted">{operator.email}</span><Button variant="secondary" size="sm" icon="signout" onClick={signOut}>Sign out</Button></div>
        </header>
        <main className="content"><Outlet /></main>
      </div>
    </div>
  );
}
