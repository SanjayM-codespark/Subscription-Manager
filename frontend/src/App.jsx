import { Outlet, Route, Routes } from 'react-router-dom';
import { AppLayout, PlatformLayout } from './layouts/AppLayout.jsx';
import { RequireAccess, RequireAuth, RequireOperator } from './routes/guards.jsx';
import { Landing, Privacy, Terms } from './pages/public.jsx';
import { AcceptInvitationPage, ForgotPasswordPage, LoginPage, RegisterPage, ResetPasswordPage, VerifyEmailPage } from './features/auth/pages.jsx';
import { DashboardPage } from './features/dashboard/DashboardPage.jsx';
import { RenewalListPage } from './features/renewals/RenewalListPage.jsx';
import { RenewalFormPage } from './features/renewals/RenewalFormPage.jsx';
import { RenewalDetailPage } from './features/renewals/RenewalDetailPage.jsx';
import { PaymentsPage } from './features/payments/PaymentsPage.jsx';
import { CategoriesPage } from './features/categories/CategoriesPage.jsx';
import { NotificationsPage } from './features/notifications/NotificationsPage.jsx';
import { RemindersPage } from './features/reminders/RemindersPage.jsx';
import { ReportsPage } from './features/reports/ReportsPage.jsx';
import { DevicesPage, ProfilePage, SecurityPage } from './features/settings/AccountPages.jsx';
import { AuditPage, TeamPage, WorkspaceSettingsPage } from './features/workspaces/WorkspacePages.jsx';
import { OperatorProvider } from './features/platform-admin/OperatorContext.jsx';
import { OperatorLoginPage } from './features/platform-admin/OperatorLoginPage.jsx';
import { PlatformLegal } from './features/platform-admin/PlatformLegal.jsx';
import { PlatformCompanies, PlatformConfig, PlatformDashboard, PlatformNotifications, PlatformUsers } from './features/platform-admin/PlatformPages.jsx';
// import { PlatformAudit } from './features/platform-admin/PlatformPages.jsx'; // operator Audit events: disabled for now, re-enable together with its route and nav link
import { EmptyState } from './components/common/ui.jsx';
import { useAuth } from './features/auth/AuthContext.jsx';

/** Remount page trees when the workspace changes so no stale data from the previous workspace can show. */
function WorkspaceKeyed({ children }) {
  const { workspace } = useAuth();
  return <div key={workspace?.id}>{children}</div>;
}

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/verify-email" element={<VerifyEmailPage />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route path="/accept-invitation" element={<AcceptInvitationPage />} />
      <Route path="/privacy" element={<Privacy />} />
      <Route path="/terms" element={<Terms />} />

      <Route path="/app" element={<RequireAuth><AppLayout /></RequireAuth>}>
        <Route element={<WorkspaceKeyedOutlet />}>
          <Route index element={<DashboardPage />} />
          <Route path="renewals" element={<RenewalListPage />} />
          <Route path="renewals/new" element={<RequireAccess permission="renewal.write"><RenewalFormPage /></RequireAccess>} />
          <Route path="renewals/:renewalId" element={<RenewalDetailPage />} />
          <Route path="renewals/:renewalId/edit" element={<RequireAccess permission="renewal.write"><RenewalFormPage /></RequireAccess>} />
          <Route path="payments" element={<PaymentsPage />} />
          <Route path="categories" element={<CategoriesPage />} />
          <Route path="notifications" element={<NotificationsPage />} />
          <Route path="reminders" element={<RemindersPage />} />
          <Route path="reports" element={<ReportsPage />} />
          <Route path="team" element={<RequireAccess company><TeamPage /></RequireAccess>} />
          <Route path="audit" element={<RequireAccess company permission="audit.read"><AuditPage /></RequireAccess>} />
          <Route path="workspace" element={<RequireAccess permission="workspace.update"><WorkspaceSettingsPage /></RequireAccess>} />
        </Route>
        <Route path="profile" element={<ProfilePage />} />
        <Route path="security" element={<SecurityPage />} />
        <Route path="devices" element={<DevicesPage />} />
      </Route>

      <Route element={<OperatorShell />}>
      <Route path="/platform/login" element={<OperatorLoginPage />} />
      <Route path="/platform" element={<RequireOperator><PlatformLayout /></RequireOperator>}>
        <Route index element={<PlatformDashboard />} />
        <Route path="users" element={<PlatformUsers />} />
        <Route path="companies" element={<PlatformCompanies />} />
        <Route path="notifications" element={<PlatformNotifications />} />
        {/* Operator audit events are disabled for now. To re-enable: restore the PlatformAudit import, this route and the nav link in AppLayout.
        <Route path="audit" element={<PlatformAudit />} /> */}
        <Route path="legal" element={<PlatformLegal />} />
        <Route path="config" element={<PlatformConfig />} />
      </Route>
      </Route>

      <Route path="*" element={<div className="auth-wrap"><EmptyState title="Page not found" text="That page does not exist." action={<a className="btn btn-primary" href="/">Go home</a>} /></div>} />
    </Routes>
  );
}

/** Operator pages get their own auth provider; customer pages never load it. */
function OperatorShell() { return <OperatorProvider><Outlet /></OperatorProvider>; }
function WorkspaceKeyedOutlet() { return <WorkspaceKeyed><Outlet /></WorkspaceKeyed>; }
