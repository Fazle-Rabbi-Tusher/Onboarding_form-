import { useEffect } from 'react';
import { Route, Routes } from 'react-router';
import { useSession } from '../lib/session.tsx';
import { Banner, Card, PageHeader, Spinner } from '../ui/index.tsx';
import { Shell } from './Shell.tsx';
import { SignIn } from '../pages/SignIn.tsx';
import { Dashboard } from '../pages/Dashboard.tsx';
import { RequestList } from '../pages/RequestList.tsx';
import { RequestNew } from '../pages/RequestNew.tsx';
import { RequestDetail } from '../pages/RequestDetail.tsx';
import { Licences } from '../pages/Licences.tsx';
import { Companies } from '../pages/admin/Companies.tsx';
import { Company } from '../pages/admin/Company.tsx';

function NotAvailable() {
  return (
    <>
      <PageHeader title="Not available" />
      <Card><p>This page does not exist.</p></Card>
    </>
  );
}

export function App() {
  const session = useSession();
  const me = session.me;

  // Never leave one person's page title on screen for the next person at a shared computer.
  useEffect(() => {
    if (session.stage !== 'signed-in') document.title = 'IC Technology client portal';
  }, [session.stage]);

  if (session.stage === 'loading') return <main className="authmain" id="main"><Spinner label="Loading the portal" /></main>;
  if (session.stage === 'error') {
    return (
      <main className="authmain" id="main">
        <Banner tone="danger" title="The portal could not be reached">
          <p><button type="button" className="link" onClick={() => void session.refresh()}>Try again</button></p>
        </Banner>
      </main>
    );
  }
  if (session.stage !== 'signed-in' || !me) return <SignIn />;

  // IC Technology staff manage every company; client staff see their own company.
  return (
    <Shell>
      <Routes>
        {me.staff ? (
          <>
            <Route path="/" element={<Companies />} />
            <Route path="/admin/companies/:id" element={<Company />} />
          </>
        ) : (
          <>
            <Route path="/" element={<Dashboard />} />
            <Route path="/requests/new/:kind" element={<RequestNew />} />
            <Route path="/licences" element={<Licences />} />
          </>
        )}
        <Route path="/requests" element={<RequestList />} />
        <Route path="/requests/:id" element={<RequestDetail />} />
        <Route path="*" element={<NotAvailable />} />
      </Routes>
    </Shell>
  );
}
