// The company's licence counts. IC Technology keeps the totals up to date.
import type { Licence } from '../forms/FormRenderer.tsx';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { PageHeader, QueryState } from '../ui/index.tsx';
import { LicenceTable } from './shared.tsx';

export function Licences() {
  const session = useSession();
  const query = useApi<{ licences: Licence[] }>('/licences');
  return (
    <>
      <PageHeader title="Licences">
        {session.me?.company?.name ?? 'Your company'}’s licences. A new starter or access change takes a seat when it is submitted, and a leaver returns one. To change a total, raise a licence purchase request or contact IC Technology.
      </PageHeader>
      <QueryState query={query}>{(data) => <LicenceTable rows={data.licences} caption="Licence counts" />}</QueryState>
    </>
  );
}
