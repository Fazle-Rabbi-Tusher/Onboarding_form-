// One request: what was asked, the licence counts it changed, and whether the helpdesk email went.
import { Link, useParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { useSession } from '../lib/session.tsx';
import { RequestPlan } from './admin/RequestPlan.tsx';
import { FORMS } from '@shared/catalog.ts';
import type { Answers, RequestKind } from '@shared/forms.ts';
import { AnswerSummary } from '../forms/FormRenderer.tsx';
import { api } from '../lib/api.ts';
import { describeError, formatDateTime } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { Banner, Button, Card, PageHeader, QueryState, useAction } from '../ui/index.tsx';
import { EmailBadge, StatusBadge, type RequestItem } from './shared.tsx';

interface Detail extends RequestItem {
  answers: Answers;
  licenceNames: Record<string, string>;
  licenceChanges: Array<{ name: string; change: number; usedAfter: number; totalAfter: number }>;
  emailSentAt: string | null;
  completedBy: string | null;
}

function Body({ request }: { request: Detail }) {
  const queryClient = useQueryClient();
  const staff = useSession().me?.staff ?? false;
  const schema = FORMS[request.kind as RequestKind];
  const resend = useAction(async () => {
    await api.post(`/requests/${request.id}/resend`, {});
    await queryClient.invalidateQueries({ queryKey: ['api'] });
  });
  return (
    <>
      <PageHeader title={`${request.reference} · ${schema.title}`} eyebrow={request.companyName}>{request.subject}</PageHeader>
      <Card title="Helpdesk">
        <dl className="dl">
          <div className="dl-row"><dt>Status</dt><dd><StatusBadge status={request.status} />{request.completedAt ? ` ${formatDateTime(request.completedAt)}${request.completedBy ? ` by ${request.completedBy}` : ''}` : ''}</dd></div>
          <div className="dl-row"><dt>Email to the helpdesk</dt><dd><EmailBadge status={request.emailStatus} />{request.emailSentAt ? ` ${formatDateTime(request.emailSentAt)}` : ''}</dd></div>
          <div className="dl-row"><dt>Raised by</dt><dd>{request.requestedBy}</dd></div>
          <div className="dl-row"><dt>Submitted</dt><dd>{formatDateTime(request.createdAt)}</dd></div>
        </dl>
        {request.emailStatus !== 'sent' ? (
          <>
            <Banner tone="warning"><p>The email to the helpdesk has not gone yet. Your request is saved; send it again below, or phone ICTechnology if this keeps happening.</p></Banner>
            {resend.error ? <Banner tone="danger"><p>{describeError(resend.error)}</p></Banner> : null}
            <div className="row"><Button variant="primary" busy={resend.busy} onClick={() => void resend.run()}>Send to the helpdesk again</Button></div>
          </>
        ) : <p className="muted">ICTechnology replies to the email address that raised the request.</p>}
      </Card>
      {request.licenceChanges.length > 0 ? (
        <Card title="Licence counts">
          <ul>
            {request.licenceChanges.map((line) => (
              <li key={line.name}>{line.change > 0 ? 'Seat taken' : 'Seat returned'}: {line.name}{Math.abs(line.change) > 1 ? ` × ${Math.abs(line.change)}` : ''} (then {line.usedAfter} of {line.totalAfter} in use)</li>
            ))}
          </ul>
        </Card>
      ) : null}
      {staff ? <RequestPlan request={request} /> : null}
      <Card title="What was asked">
        <AnswerSummary schema={schema} answers={request.answers} licenceName={(id) => request.licenceNames[id] ?? 'Unknown licence'} />
      </Card>
      <p><Link to="/requests">Back to requests</Link></p>
    </>
  );
}

export function RequestDetail() {
  const { id = '' } = useParams();
  const query = useApi<{ request: Detail }>(/^[0-9a-f-]{36}$/.test(id) ? `/requests/${id}` : null);
  if (!/^[0-9a-f-]{36}$/.test(id)) return <><PageHeader title="Request not found" /><Card><p><Link to="/requests">Back to requests</Link></p></Card></>;
  return <QueryState query={query}>{(data) => <Body request={data.request} />}</QueryState>;
}
