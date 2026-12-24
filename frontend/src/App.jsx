import { useEffect } from 'react';
import { Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { startErrorScroll } from './utils/scrollToError.js';
import { AppLayout, PlatformLayout } from './layouts/AppLayout.jsx';
import { RequireAccess, RequireAuth, RequireOperator } from './routes/guards.jsx';
import { Privacy, Terms } from './pages/public.jsx';
import { Landing } from './pages/landing.jsx';
import { AcceptInvitationPage, ForgotPasswordPage, LoginPage, ResetPasswordPage, VerifyEmailPage } from './features/auth/pages.jsx';
import { CheckoutSuccessPage, RegisterPage } from './features/billing/SignUp.jsx';
import { SubscriptionPage } from './features/billing/SubscriptionPage.jsx';
import { DashboardPage } from './features/dashboard/DashboardPage.jsx';
import { SubscriptionDashboardPage } from './features/insights/SubscriptionDashboardPage.jsx';
import { SubscriptionReportsPage } from './features/flowReports/SubscriptionReportsPage.jsx';
import { ClientImportPage } from './features/clientImport/ClientImportPage.jsx';
import { ServiceTasksPage } from './features/serviceTasks/ServiceTasksPage.jsx';
import { BusinessDashboard, ClientDashboardPage } from './features/clients/BusinessDashboard.jsx';
import { GettingStartedPage } from './pages/GettingStarted.jsx';
import { ClientFormPage, ClientProfilePage, ClientsPage } from './features/clients/ClientsPages.jsx';
import { ServiceDetailPage, ServiceFormPage, ServicesPage } from './features/clients/ServicesPages.jsx';
import { BusinessNotificationsPage, BusinessPaymentsPage, BusinessReportsPage, BusinessSettingsPage, CalendarPage, ServiceCategoriesPage } from './features/clients/BusinessPages.jsx';
import { InvoiceDetailPage, InvoiceFormPage, InvoiceSettingsPage, InvoicesPage } from './features/invoices/InvoicesPages.jsx';
import { ClientPaymentsPage } from './features/clientPayments/ClientPaymentsPage.jsx';
import { ReminderRulesPage } from './features/subscriptionReminders/ReminderRulesPage.jsx';
import { CatalogueFormPage, CataloguePage } from './features/catalogue/CataloguePages.jsx';
import { SubscriptionDetailPage, SubscriptionFormPage, SubscriptionsPage } from './features/subscriptions/SubscriptionPages.jsx';
import { SubscriptionImportPage } from './features/subscriptions/SubscriptionImportPage.jsx';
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
import { PlatformTrials } from './features/platform-admin/PlatformTrials.jsx';
import { BillingOverview, BillingPlans, PlanEditor, BillingSettings, BillingSubscriptions, BillingTransactions, BillingWebhooks, SubscriptionDetail, TransactionDetail } from './features/platform-admin/PlatformBilling.jsx';
import { PlatformAudit, PlatformCompanies, PlatformConfig, PlatformDashboard, PlatformNotifications, PlatformUsers } from './features/platform-admin/PlatformPages.jsx';
import { EmptyState } from './components/common/ui.jsx';
import { useAuth } from './features/auth/AuthContext.jsx';
import { SHOW_OLD_SCREENS, SHOW_PERSONAL } from './utils/oldScreens.js';
import { CreateCompanyPage } from './features/workspaces/CreateCompanyPage.jsx';
import { PortalPage } from './features/portal/PortalPage.jsx';

/** Remount page trees when the workspace changes so no stale data from the previous workspace can show. */
/** Personal workspaces keep the personal dashboard; company workspaces open on the client renewal dashboard. */
function Home() {
  const { workspace, can } = useAuth();
  if (workspace?.type !== 'company') return SHOW_PERSONAL ? <DashboardPage /> : <CreateCompanyPage />;
  if (!SHOW_OLD_SCREENS) return <Navigate to={`/app/business/${can('insights.read') ? 'subscription-dashboard' : 'subscriptions'}`} replace />;
  // Staff and Technicians start on their subscriptions: the dashboard shows every client
  return can('legacy.read') ? <BusinessDashboard /> : <Navigate to="/app/business/subscriptions" replace />;
}

function WorkspaceKeyed({ children }) {
  const { workspace } = useAuth();
  return <div key={workspace?.id}>{children}</div>;
}

export default function App() {
  useEffect(() => startErrorScroll(), []); // a form's error message is never left off-screen
  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/checkout/success" element={<CheckoutSuccessPage />} />
      <Route path="/verify-email" element={<VerifyEmailPage />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />
      <Route path="/accept-invitation" element={<AcceptInvitationPage />} />
      <Route path="/privacy" element={<Privacy />} />
      <Route path="/terms" element={<Terms />} />
      <Route path="/portal" element={<PortalPage />} />

      <Route path="/app" element={<RequireAuth><AppLayout /></RequireAuth>}>
        <Route element={<WorkspaceKeyedOutlet />}>
          <Route index element={<Home />} />
          <Route path="getting-started" element={<GettingStartedPage />} />
          <Route path="business" element={<RequireAccess company><Outlet /></RequireAccess>}>
            <Route index element={SHOW_OLD_SCREENS ? <BusinessDashboard /> : <Home />} />
            <Route path="clients" element={<ClientsPage />} />
            <Route path="tasks" element={<ServiceTasksPage />} />
            <Route path="clients/import" element={<RequireAccess permission="clients.import"><ClientImportPage /></RequireAccess>} />
            <Route path="clients/new" element={<RequireAccess permission="clients.write"><ClientFormPage /></RequireAccess>} />
            <Route path="clients/:clientId" element={<ClientProfilePage />} />
            <Route path="clients/:clientId/dashboard" element={<ClientDashboardPage />} />
            <Route path="clients/:clientId/edit" element={<RequireAccess permission="clients.write"><ClientFormPage /></RequireAccess>} />
            <Route path="catalogue" element={<CataloguePage />} />
            <Route path="subscriptions" element={<SubscriptionsPage />} />
            <Route path="subscriptions/import" element={<RequireAccess permission="clients.import"><SubscriptionImportPage /></RequireAccess>} />
            <Route path="subscriptions/new" element={<RequireAccess permission="clients.write"><SubscriptionFormPage /></RequireAccess>} />
            <Route path="subscriptions/:subscriptionId" element={<SubscriptionDetailPage />} />
            <Route path="subscriptions/:subscriptionId/edit" element={<RequireAccess permission="clients.write"><SubscriptionFormPage /></RequireAccess>} />
            <Route path="catalogue/new" element={<RequireAccess permission="catalogue.write"><CatalogueFormPage /></RequireAccess>} />
            <Route path="catalogue/:serviceId" element={<RequireAccess permission="catalogue.write"><CatalogueFormPage /></RequireAccess>} />
            <Route path="services" element={<ServicesPage />} />
            <Route path="services/new" element={<RequireAccess permission="clients.write"><ServiceFormPage /></RequireAccess>} />
            <Route path="services/:serviceId" element={<ServiceDetailPage />} />
            <Route path="services/:serviceId/edit" element={<RequireAccess permission="clients.write"><ServiceFormPage /></RequireAccess>} />
            <Route path="renewals" element={<ServicesPage queue />} />
            <Route path="calendar" element={<CalendarPage />} />
            <Route path="invoices" element={<InvoicesPage />} />
            <Route path="invoices/new" element={<RequireAccess permission="invoices.write"><InvoiceFormPage /></RequireAccess>} />
            <Route path="client-payments" element={<ClientPaymentsPage />} />
            <Route path="reminder-rules" element={<ReminderRulesPage />} />
            <Route path="subscription-dashboard" element={<SubscriptionDashboardPage />} />
            <Route path="subscription-reports" element={<SubscriptionReportsPage />} />
            <Route path="invoices/settings" element={<InvoiceSettingsPage />} />
            <Route path="invoices/:invoiceId" element={<InvoiceDetailPage />} />
            <Route path="invoices/:invoiceId/edit" element={<RequireAccess permission="invoices.write"><InvoiceFormPage /></RequireAccess>} />
            <Route path="payments" element={<BusinessPaymentsPage />} />
            <Route path="notifications" element={<BusinessNotificationsPage />} />
            <Route path="reports" element={<BusinessReportsPage />} />
            <Route path="categories" element={<ServiceCategoriesPage />} />
            <Route path="settings" element={<BusinessSettingsPage />} />
          </Route>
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
        <Route path="subscription" element={<SubscriptionPage />} />
      </Route>

      <Route element={<OperatorShell />}>
      <Route path="/platform/login" element={<OperatorLoginPage />} />
      <Route path="/platform" element={<RequireOperator><PlatformLayout /></RequireOperator>}>
        <Route index element={<PlatformDashboard />} />
        <Route path="users" element={<PlatformUsers />} />
        <Route path="companies" element={<PlatformCompanies />} />
        <Route path="notifications" element={<PlatformNotifications />} />
        <Route path="audit" element={<PlatformAudit />} />
        <Route path="billing" element={<BillingOverview />} />
        <Route path="billing/plans" element={<BillingPlans />} />
        <Route path="billing/plans/new" element={<PlanEditor />} />
        <Route path="billing/plans/:id" element={<PlanEditor />} />
        <Route path="billing/trials" element={<PlatformTrials />} />
        <Route path="billing/subscriptions" element={<BillingSubscriptions />} />
        <Route path="billing/subscriptions/:id" element={<SubscriptionDetail />} />
        <Route path="billing/transactions" element={<BillingTransactions />} />
        <Route path="billing/transactions/:id" element={<TransactionDetail />} />
        <Route path="billing/webhooks" element={<BillingWebhooks />} />
        <Route path="billing/settings" element={<BillingSettings />} />
        <Route path="legal" element={<PlatformLegal />} />
        <Route path="config" element={<PlatformConfig />} />
      </Route>
      </Route>

      <Route path="*" element={<div className="auth-wrap"><EmptyState title="Page not found" text="That page does not exist." action={<a className="btn btn-primary" href={`${import.meta.env.BASE_URL}`}>Go home</a>} /></div>} />
    </Routes>
  );
}

/** Operator pages get their own auth provider; customer pages never load it. */
function OperatorShell() { return <OperatorProvider><Outlet /></OperatorProvider>; }
function WorkspaceKeyedOutlet() {
  const { workspace } = useAuth();
  const { pathname } = useLocation();
  // without a company there is nothing to open but the page that creates one
  if (!SHOW_PERSONAL && workspace?.type === 'personal' && !['/app', '/app/getting-started'].includes(pathname.replace(/\/$/, ''))) return <Navigate to="/app" replace />;
  return <WorkspaceKeyed><Outlet /></WorkspaceKeyed>;
}
