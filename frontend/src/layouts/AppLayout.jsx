import { useEffect, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../features/auth/AuthContext.jsx';
import { notifications as notifApi, auth as authApi } from '../api/index.js';
import { Button, Spinner } from '../components/common/ui.jsx';
import { Icon } from '../components/common/Icon.jsx';
import { useToast } from '../components/common/Toast.jsx';
import { useOperator } from '../features/platform-admin/OperatorContext.jsx';
import { listenForegroundPush } from '../utils/webpush.js';
import { CreateWorkspaceModal } from '../features/workspaces/CreateWorkspaceModal.jsx';

const Mark = () => <span className="brand-mark" aria-hidden><Icon name="confirm" /></span>;

export function Sidebar({ open, onNavigate }) {
  const { workspace, can, user } = useAuth();
  const company = workspace?.type === 'company';
  const link = (to, label, icon, end) => <NavLink to={to} end={end} onClick={onNavigate}><Icon name={icon} />{label}</NavLink>;
  return (
    <aside className={`sidebar ${open ? 'open' : ''}`} aria-label="Primary">
      <Link to="/app" className="brand"><Mark /> Renewal Manager</Link>
      <WorkspaceSwitcher />
      <nav className="nav">
        {link('/app', 'Dashboard', 'dashboard', true)}
        {link('/app/renewals', 'Renewals', 'renewals')}
        {link('/app/payments', 'Payments', 'payments')}
        {link('/app/reports', 'Reports', 'reports')}
        {link('/app/notifications', 'Notifications', 'notifications')}
        <div className="nav-label">Settings</div>
        {link('/app/categories', 'Categories', 'categories')}
        {link('/app/reminders', 'Reminders', 'reminders')}
        {company && link('/app/team', 'Team', 'team')}
        {company && can('audit.read') && link('/app/audit', 'Audit history', 'audit')}
        {can('workspace.update') && link('/app/workspace', 'Workspace', 'settings')}
        <div className="nav-label">Account</div>
        {link('/app/profile', 'Profile', 'user')}
        {link('/app/security', 'Security', 'security')}
        {link('/app/devices', 'Devices & alerts', 'devices')}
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
          {workspaces.map((w) => <option key={w.id} value={w.id}>{w.type === 'personal' ? 'Personal' : w.name}</option>)}
          <option value="__new">+ New company…</option>
        </select>
      </div>
      {creating && <CreateWorkspaceModal onClose={() => setCreating(false)} />}
    </div>
  );
}

function Bell() {
  const [count, setCount] = useState(0);
  const loc = useLocation();
  useEffect(() => {
    let alive = true;
    notifApi.list({ unread: 'true', pageSize: 1 }).then((r) => alive && setCount(r.unreadCount)).catch(() => {});
    return () => { alive = false; };
  }, [loc.pathname]);
  return (
    <Link to="/app/notifications" className="bell btn btn-secondary btn-sm" aria-label={`Notifications${count ? `, ${count} unread` : ''}`}>
      <Icon name={count > 0 ? 'notifications' : 'notifications-idle'} />{count > 0 && <span className="bell-count">{count > 99 ? '99+' : count}</span>}
    </Link>
  );
}

export function AppLayout() {
  const { user, logout, workspace, loading, refreshUser } = useAuth();
  const [open, setOpen] = useState(false);
  const loc = useLocation();
  const toast = useToast();
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    let off = () => {};
    let cancelled = false;
    listenForegroundPush((m) => toast.success(`${m.title}: ${m.body}`)).then((u) => { if (cancelled) u(); else off = u; }).catch(() => {});
    return () => { cancelled = true; off(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading) return <Spinner />;

  return (
    <div className="app">
      <Sidebar open={open} onNavigate={() => setOpen(false)} />
      {open && <div className="scrim" onClick={() => setOpen(false)} />}
      <div className="main">
        {workspace?.status === 'suspended' && <div className="banner" role="alert"><span><Icon name="warning" />This workspace is suspended. Contact the platform administrator.</span></div>}
        <header className="topbar">
          <Button variant="secondary" size="sm" className="menu-btn" onClick={() => setOpen((o) => !o)} aria-label="Toggle menu" aria-expanded={open}><Icon name="menu" /></Button>
          <strong className="hide-sm">{workspace && <Icon name={workspace.type === 'personal' ? 'user' : 'company'} />} {workspace ? (workspace.type === 'personal' ? 'Personal workspace' : workspace.name) : ''}</strong>
          <div className="user-menu">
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
          {/* <NavLink to="/platform/audit">Audit events</NavLink> */}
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
