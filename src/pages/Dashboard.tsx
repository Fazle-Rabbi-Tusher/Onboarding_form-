// The company home page: what needs you, what you can raise, and a short view of stock.
import { Link } from 'react-router';
import { KIND_LABEL, formatDateTime, formatLocal } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { Banner, Card, PageHeader, QueryState } from '../ui/index.tsx';
import { RequestTable, type RequestRow } from './shared.tsx';

interface DashboardData {
  counts?: { open: number; awaitingMe: number; urgentOpen: number };
  recent?: RequestRow[];
  actions: Array<{ kind: string; name: string; formId: string }>;
  inventory?: Array<{ productId?: string; id?: string; name: string; available: number | null; status?: string; deficit?: number | null }>;
  alerts?: Array<{ id: string; kind: string; severity?: string; summary?: string; dueAt?: string | null }>;
  upcomingCutoffs?: Array<{ id: string; reference: string; subjectLabel: string | null; effectiveLocal: string | null; effectiveAt: string }>;
  draftCount?: number;
  serverTime: string;
}

const ACTION_HELP: Record<string, string> = {
  onboard: 'Account, software and equipment for someone joining.',
  offboard: 'Record a leaver and the access to remove.',
  change: 'Add or remove software and access for a current employee.',
  purchase: 'Ask for more licences when none are free.',
};

export function Dashboard() {
  const session = useSession();
  const query = useApi<DashboardData>('/dashboard', undefined, { refetchInterval: 60_000 });
  const company = session.me?.company;
  return (
    <>
      <PageHeader title={company ? company.name : 'Dashboard'} eyebrow="Dashboard">
        Signed in as {session.me?.displayName}. Times are shown in {company?.timeZone.replace(/_/g, ' ') ?? 'company'} time.
      </PageHeader>
      <QueryState query={query}>
        {(data) => (
          <div className="stack">
            {(data.counts?.urgentOpen ?? 0) > 0 ? (
              <Banner tone="danger" title={`${data.counts?.urgentOpen} urgent request${data.counts?.urgentOpen === 1 ? '' : 's'} open`}>
                <p><Link to="/requests?urgent=true&scope=open">Open the urgent queue</Link></p>
              </Banner>
            ) : null}
            {data.counts ? (
              <div className="grid-3">
                <Link className="stat tile" to="/requests?scope=awaiting_me"><span className="n">{data.counts.awaitingMe}</span><span className="l">Waiting for you</span></Link>
                <Link className="stat tile" to="/requests?scope=open"><span className="n">{data.counts.open}</span><span className="l">Open requests</span></Link>
                {data.draftCount !== undefined ? <Link className="stat tile" to="/requests#drafts"><span className="n">{data.draftCount}</span><span className="l">Saved drafts</span></Link> : null}
              </div>
            ) : null}
            {data.actions.length > 0 ? (
              <section aria-labelledby="raise-title" className="stack-s">
                <h2 id="raise-title">Raise a request</h2>
                <div className="tiles">
                  {data.actions.map((action) => (
                    <Link key={action.formId} className="tile" to={`/requests/new/${action.kind}`}>
                      <strong>{action.name}</strong>
                      <span className="muted">{ACTION_HELP[action.kind] ?? KIND_LABEL[action.kind]}</span>
                    </Link>
                  ))}
                </div>
              </section>
            ) : null}
            {data.upcomingCutoffs && data.upcomingCutoffs.length > 0 ? (
              <Card title="Upcoming access cutoffs">
                <ul>
                  {data.upcomingCutoffs.map((item) => (
                    <li key={item.id}><Link to={`/requests/${item.id}`}>{item.reference}</Link> · {item.subjectLabel ?? 'Leaver'} · {formatLocal(item.effectiveLocal) !== '—' ? formatLocal(item.effectiveLocal) : formatDateTime(item.effectiveAt, company?.timeZone)}</li>
                  ))}
                </ul>
              </Card>
            ) : null}
            {data.recent ? (
              <section aria-labelledby="recent-title" className="stack-s">
                <h2 id="recent-title">Recent requests</h2>
                <RequestTable rows={data.recent} caption="Recent requests" empty="No requests yet." />
              </section>
            ) : null}
            {data.inventory && data.inventory.length > 0 ? (
              <Card title="Licences needing attention">
                <ul>
                  {data.inventory.map((item) => (
                    <li key={item.productId ?? item.id ?? item.name}>{item.name}: {item.available === null ? 'availability not verified' : `${item.available} free`}{item.deficit ? `, ${item.deficit} over capacity` : ''}</li>
                  ))}
                </ul>
                <p><Link to="/inventory">Open licence inventory</Link></p>
              </Card>
            ) : null}
            {!data.counts && data.actions.length === 0 ? (
              <Card><p>Use the menu to manage this company. Your role does not raise or action requests.</p></Card>
            ) : null}
            {company?.emergencyProcedure ? <Card title="Urgent cutoff"><p>{company.emergencyProcedure}</p></Card> : null}
          </div>
        )}
      </QueryState>
    </>
  );
}
