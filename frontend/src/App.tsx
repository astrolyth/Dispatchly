import {
  createBrowserRouter,
  type LoaderFunctionArgs,
  RouterProvider,
  redirect,
} from 'react-router-dom';
import type { AuthContextValue } from './context/AuthContext';

import { Layout } from './components/layout/Layout';
import { AdminUsersPage, adminUsersAction, adminUsersLoader } from './pages/AdminUsersPage';
import CatalogPage, { catalogAction, catalogLoader } from './pages/CatalogPage';
import ChangeDetailPage, { changeDetailAction, changeDetailLoader } from './pages/ChangeDetailPage';
import ChangesPage, { changesAction, changesLoader } from './pages/ChangesPage';
import DashboardPage, { dashboardLoader } from './pages/DashboardPage';
import DispatchBoardPage, { dispatchBoardAction, dispatchBoardLoader } from './pages/DispatchBoardPage';
import FieldCloseoutPage from './pages/FieldCloseoutPage';
import FieldJobPage, { fieldJobAction, fieldJobLoader } from './pages/FieldJobPage';
import FieldJobsPage, { fieldJobsLoader } from './pages/FieldJobsPage';
import { KbArticlePage, kbArticleLoader } from './pages/KbArticlePage';
import { KbPage, kbLoader } from './pages/KbPage';
import LoginPage, { loginAction, loginLoader } from './pages/LoginPage';
import { NewTicketPage, newTicketAction } from './pages/NewTicketPage';
import MileageReportPage, { mileageLoader } from './pages/MileageReportPage';
import OnCallPage, { onCallAction, onCallLoader } from './pages/OnCallPage';
import ProblemDetailPage, {
  problemDetailAction,
  problemDetailLoader,
} from './pages/ProblemDetailPage';
import ProblemsPage, { problemsAction, problemsLoader } from './pages/ProblemsPage';
import { TicketDetailPage, ticketDetailAction, ticketDetailLoader } from './pages/TicketDetailPage';
import { TicketsPage, ticketsAction, ticketsLoader } from './pages/TicketsPage';
import OrgPage, { orgLoader } from './pages/OrgPage';
import AgentStatusPage, { agentStatusLoader } from './pages/AgentStatusPage';
import SkillsPage, { skillsLoader } from './pages/SkillsPage';
import SchedulesPage, { schedulesLoader } from './pages/SchedulesPage';
import SlaSettingsPage, { slaSettingsAction, slaSettingsLoader } from './pages/SlaSettingsPage';
import AuditLogPage, { auditLogLoader } from './pages/AuditLogPage';
import ResetPasswordPage, { resetPasswordAction } from './pages/ResetPasswordPage';
import SecurityPage, { securityAction, securityLoader } from './pages/SecurityPage';

/**
 * Root loader — fetches the current user.
 * If not authenticated, redirects to /login preserving the intended destination.
 */
async function rootLoader({ request }: LoaderFunctionArgs): Promise<AuthContextValue> {
  const res = await fetch('/api/auth/me', { credentials: 'include' });
  if (!res.ok) {
    const url = new URL(request.url);
    const from = url.pathname + url.search;
    throw redirect(`/login?from=${encodeURIComponent(from)}`);
  }
  return res.json(); // { user: { userId, email, name, role, department } }
}

/**
 * Logout action — called via fetcher.submit from the Layout.
 */
async function logoutAction() {
  await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
  return redirect('/login');
}

const router = createBrowserRouter([
  // ── Public routes (no auth check) ─────────────────────────────────────────
  {
    path: '/login',
    element: <LoginPage />,
    loader: loginLoader,
    action: loginAction,
  },
  {
    path: '/reset-password',
    element: <ResetPasswordPage />,
    action: resetPasswordAction,
  },

  // ── Logout action endpoint ─────────────────────────────────────────────────
  {
    path: '/logout',
    action: logoutAction,
  },

  // ── Protected routes ───────────────────────────────────────────────────────
  {
    id: 'root',
    loader: rootLoader,
    element: <Layout />,
    children: [
      { index: true, element: <DashboardPage />, loader: dashboardLoader },
      { path: 'tickets', element: <TicketsPage />, loader: ticketsLoader, action: ticketsAction },
      { path: 'tickets/new', element: <NewTicketPage />, action: newTicketAction },
      {
        path: 'tickets/:id',
        element: <TicketDetailPage />,
        loader: ticketDetailLoader,
        action: ticketDetailAction,
      },
      {
        path: 'catalog',
        element: <CatalogPage />,
        loader: catalogLoader,
        action: catalogAction,
      },
      { path: 'kb', element: <KbPage />, loader: kbLoader },
      { path: 'kb/:id', element: <KbArticlePage />, loader: kbArticleLoader },

      // Problem Management
      {
        path: 'problems',
        element: <ProblemsPage />,
        loader: problemsLoader,
        action: problemsAction,
      },
      {
        path: 'problems/:id',
        element: <ProblemDetailPage />,
        loader: problemDetailLoader,
        action: problemDetailAction,
      },

      // Change Management
      {
        path: 'changes',
        element: <ChangesPage />,
        loader: changesLoader,
        action: changesAction,
      },
      {
        path: 'changes/:id',
        element: <ChangeDetailPage />,
        loader: changeDetailLoader,
        action: changeDetailAction,
      },

      // Admin-only: on-call schedule
      {
        path: 'admin/schedule',
        element: <OnCallPage />,
        loader: onCallLoader,
        action: onCallAction,
      },

      // Admin-only: user management
      {
        path: 'admin/users',
        element: <AdminUsersPage />,
        loader: adminUsersLoader,
        action: adminUsersAction,
      },

      // Organisation hierarchy
      { path: 'org', element: <OrgPage />, loader: orgLoader },

      // Agent status board
      { path: 'agent-status', element: <AgentStatusPage />, loader: agentStatusLoader },

      // Dispatch board
      {
        path: 'dispatch',
        element: <DispatchBoardPage />,
        loader: dispatchBoardLoader,
        action: dispatchBoardAction,
      },
      { path: 'dispatch/mileage', element: <MileageReportPage />, loader: mileageLoader },

      // Technician field view
      { path: 'field', element: <FieldJobsPage />, loader: fieldJobsLoader },
      {
        path: 'field/:id',
        element: <FieldJobPage />,
        loader: fieldJobLoader,
        action: fieldJobAction,
      },
      { path: 'field/:id/closeout', element: <FieldCloseoutPage /> },

      // Skills management
      { path: 'skills', element: <SkillsPage />, loader: skillsLoader },

      // Work schedules
      { path: 'schedules', element: <SchedulesPage />, loader: schedulesLoader },

      // Admin-only: business hours + SLA definitions
      {
        path: 'admin/sla',
        element: <SlaSettingsPage />,
        loader: slaSettingsLoader,
        action: slaSettingsAction,
      },

      // Own password and sign-in settings (all roles)
      { path: 'security', element: <SecurityPage />, loader: securityLoader, action: securityAction },

      // Admin-only: audit log
      { path: 'admin/audit', element: <AuditLogPage />, loader: auditLogLoader },
    ],
  },
]);

export default function App() {
  return <RouterProvider router={router} />;
}
