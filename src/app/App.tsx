import { useEffect, type ReactNode } from 'react';
import { Route, Routes } from 'react-router';
import { useSession } from '../lib/session.tsx';
import { Banner, Button, Card, PageHeader, useAction } from '../ui/index.tsx';
import { describeError } from '../lib/format.ts';
import { captureInvitation } from './invite.ts';
import { Shell } from './Shell.tsx';
import { AuthFlow } from '../pages/Auth.tsx';
import { Dashboard } from '../pages/Dashboard.tsx';
import { RequestList } from '../pages/RequestList.tsx';
import { RequestNew } from '../pages/RequestNew.tsx';
import { RequestDetail } from '../pages/RequestDetail.tsx';
import { Inventory, InventoryDetail, InventoryImport } from '../pages/Inventory.tsx';
import { Employees } from '../pages/Employees.tsx';
import { Catalogue } from '../pages/Catalogue.tsx';
import { FormsAdmin, FormEditor } from '../pages/FormsAdmin.tsx';
import { People } from '../pages/People.tsx';
import { CompanySettings } from '../pages/CompanySettings.tsx';
import { Operations } from '../pages/Operations.tsx';
import { AuditPage } from '../pages/Audit.tsx';
import { Account } from '../pages/Account.tsx';
import { WorkspaceAudit, WorkspaceCompanies, WorkspaceGrants, WorkspaceIdentity, WorkspaceJobs, WorkspaceOperators } from '../pages/Workspace.tsx';

captureInvitation();

function NotAvailable() {
  return (
    <>
      <PageHeader title="Not available" />
      <Card><p>This page does not exist, or your role does not include it.</p></Card>
    </>
  );
}

/** Shows a page only when the role allows it. The server enforces the same rule on every call. */
function Need({ when, children }: { when: boolean; children: ReactNode }) {
  return when ? <>{children}</> : <NotAvailable />;
}

function ChooseCompany() {
  const session = useSession();
  const choose = useAction(async (companyId: string) => session.selectCompany(companyId, 'member'));
  const options = session.contexts?.member ?? [];
  return (
    <>
      <PageHeader title="Choose a company">You have access to more than one company. Choose the one to work in.</PageHeader>
      {choose.error ? <Banner tone="danger"><p>{describeError(choose.error)}</p></Banner> : null}
      {options.length === 0 ? (
        <Card><p>Your account is not linked to an active company at the moment. If that is unexpected, contact your company administrator.</p></Card>
      ) : (
        <div className="tiles">
          {options.map((option) => (
            <Card key={option.companyId} title={option.name}>
              <Button variant="primary" busy={choose.busy} onClick={() => void choose.run(option.companyId)}>Open {option.name}</Button>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}

function Home() {
  const session = useSession();
  if (session.me?.context) return <Dashboard />;
  if (session.me?.isOperator) return <WorkspaceCompanies />;
  return <ChooseCompany />;
}

export function App() {
  const session = useSession();
  const me = session.me;
  const can = session.can;
  const control = session.canControl;
  const inCompany = Boolean(me?.context);
  const inWorkspace = !inCompany && Boolean(me?.isOperator);
  const staff = can('request.read.queue') || can('request.read.work');

  // Never leave one person's page title on screen for the next person at a shared computer.
  useEffect(() => {
    if (session.stage !== 'active') document.title = 'IC Technology client portal';
  }, [session.stage]);

  if (session.stage !== 'active' || !me) return <AuthFlow />;

  return (
    <Shell>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/requests" element={<Need when={inCompany && (can('request.read.own') || staff)}><RequestList /></Need>} />
        <Route path="/requests/new/:kind" element={<Need when={inCompany && can('request.create')}><RequestNew /></Need>} />
        <Route path="/requests/:id" element={<Need when={inCompany && (can('request.read.own') || staff)}><RequestDetail /></Need>} />
        <Route path="/inventory" element={<Need when={inCompany && can('stock.read.aggregate')}><Inventory /></Need>} />
        <Route path="/inventory/import" element={<Need when={inCompany && can('stock.reconcile')}><InventoryImport /></Need>} />
        <Route path="/inventory/:id" element={<Need when={inCompany && can('stock.read.detail')}><InventoryDetail /></Need>} />
        <Route path="/employees" element={<Need when={inCompany && (can('employee.read.work') || can('employee.directory.read'))}><Employees /></Need>} />
        <Route path="/catalogue" element={<Need when={inCompany && can('catalogue.manage')}><Catalogue /></Need>} />
        <Route path="/forms" element={<Need when={inCompany && can('form.manage')}><FormsAdmin /></Need>} />
        <Route path="/forms/:id" element={<Need when={inCompany && can('form.manage')}><FormEditor /></Need>} />
        <Route path="/people/*" element={<Need when={inCompany && can('member.read')}><People /></Need>} />
        <Route path="/company/*" element={<Need when={inCompany && can('company.settings.read')}><CompanySettings /></Need>} />
        <Route path="/operations/*" element={<Need when={inCompany && (can('mapping.read') || can('jobs.read') || can('ticket.reconcile'))}><Operations /></Need>} />
        <Route path="/audit" element={<Need when={inCompany && (can('audit.read') || can('export.bulk'))}><AuditPage /></Need>} />
        <Route path="/account" element={<Account />} />
        <Route path="/workspace/identity" element={<Need when={inWorkspace && control('control.identity.review')}><WorkspaceIdentity /></Need>} />
        <Route path="/workspace/grants" element={<Need when={inWorkspace && (control('control.grant.request') || control('control.grant.review'))}><WorkspaceGrants /></Need>} />
        <Route path="/workspace/operators" element={<Need when={inWorkspace && control('control.operator.manage')}><WorkspaceOperators /></Need>} />
        <Route path="/workspace/jobs" element={<Need when={inWorkspace && control('control.jobs.manage')}><WorkspaceJobs /></Need>} />
        <Route path="/workspace/audit" element={<Need when={inWorkspace && control('control.audit.read')}><WorkspaceAudit /></Need>} />
        <Route path="*" element={<NotAvailable />} />
      </Routes>
    </Shell>
  );
}
