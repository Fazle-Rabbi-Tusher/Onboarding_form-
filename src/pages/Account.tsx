// The signed-in person: who they are, how their session works, and where they are signed in.
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api.ts';
import { ROLE_LABEL, formatDateTime } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { Badge, Banner, Button, Card, ConfirmDialog, DataTable, PageHeader, QueryState, useAction, type Column } from '../ui/index.tsx';

interface SessionRow {
  id: string;
  client: string | null;
  current: boolean;
  signedInAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

export function Account() {
  const session = useSession();
  const queryClient = useQueryClient();
  const me = session.me;
  const zone = me?.company?.timeZone ?? 'Australia/Sydney';
  const when = (value: string | null | undefined): string => formatDateTime(value, zone);
  const sessions = useApi<SessionRow[]>('/account/sessions');
  const [ending, setEnding] = useState<SessionRow | null>(null);
  const [everywhere, setEverywhere] = useState(false);
  const revoke = useAction(async () => {
    if (!ending) return;
    const result = await api.post<{ revoked: boolean; current: boolean }>(`/account/sessions/${ending.id}/revoke`, {});
    setEnding(null);
    if (result.current) {
      await session.signOut();
      return;
    }
    await queryClient.invalidateQueries({ queryKey: ['api'] });
  });
  const revokeAll = useAction(async () => {
    await api.post('/account/sessions/revoke-all', {});
    await session.signOut();
  });
  const columns: Column<SessionRow>[] = [
    { key: 'client', header: 'Device', render: (s) => <>{s.client ?? 'Browser'} {s.current ? <Badge tone="info">This session</Badge> : null}</> },
    { key: 'in', header: 'Signed in', render: (s) => <span className="nowrap">{when(s.signedInAt)}</span> },
    { key: 'seen', header: 'Last active', render: (s) => <span className="nowrap">{when(s.lastSeenAt)}</span> },
    { key: 'ends', header: 'Ends by', render: (s) => <span className="nowrap">{when(s.expiresAt)}</span> },
    { key: 'act', header: 'Action', render: (s) => <Button small onClick={() => setEnding(s)}>Sign out this session</Button> },
  ];
  const roles = me?.roles ?? [];
  return (
    <>
      <PageHeader title="Account and sessions">Your details, how long a sign-in lasts, and where you are signed in.</PageHeader>
      <Card title="Your details">
        <dl className="dl">
          <dt>Name</dt><dd>{me?.displayName ?? '—'}</dd>
          <dt>Email</dt><dd>{me?.email ?? '—'}</dd>
          <dt>Company</dt><dd>{me?.company?.name ?? (me?.isOperator ? 'IC Technology workspace' : '—')}</dd>
          <dt>Roles here</dt><dd>{roles.length ? roles.map((r) => ROLE_LABEL[r] ?? r).join(', ') : 'None in this context'}</dd>
          <dt>IC Technology operator</dt><dd>{me?.isOperator ? 'Yes' : 'No'}</dd>
        </dl>
        <p className="muted small">Your name and roles are managed by your company administrator{me?.isOperator ? ' or, for operator access, by two IC Technology operators' : ''}.</p>
      </Card>
      <Card title="This sign-in">
        <dl className="dl">
          <dt>Signed in</dt><dd>{when(me?.session.signedInAt)}</dd>
          <dt>Ends if idle at</dt><dd>{when(me?.session.idleExpiresAt)}</dd>
          <dt>Ends at the latest</dt><dd>{when(me?.session.absoluteExpiresAt)}</dd>
          <dt>Last authenticator check</dt><dd>{when(me?.session.stepUpAt)}</dd>
        </dl>
        <p>For your security, you are signed out after 15 minutes without activity and after 8 hours in total, whatever you are doing. Every sign-in needs a code from your authenticator app, and some sensitive actions ask for a fresh code.</p>
      </Card>
      <Card title="Where you are signed in" actions={<Button variant="danger" onClick={() => setEverywhere(true)}>Sign out everywhere</Button>}>
        <QueryState query={sessions}>
          {(rows) => <DataTable caption="Your active sessions" columns={columns} rows={rows} rowKey={(s) => s.id} empty="No active sessions found." />}
        </QueryState>
        <p className="muted small">If you see a session you do not recognise, sign out everywhere and tell your company administrator.</p>
      </Card>
      <Banner tone="info" title="Lost your authenticator?">
        <p>Your company administrator or IC Technology can start a recovery, but only after confirming who you are by phone on the number already on file or in person. An email alone is never enough, and nobody from IC Technology will ask you for a code.</p>
      </Banner>
      <ConfirmDialog
        open={ending !== null} title="Sign out this session" confirmLabel="Sign out" danger
        busy={revoke.busy} error={revoke.error} onConfirm={() => void revoke.run()} onClose={() => { revoke.reset(); setEnding(null); }}
      >
        <p>{ending?.current ? 'This is the session you are using now. You will be returned to the sign-in page.' : `The session on ${ending?.client ?? 'that device'} will be signed out straight away.`}</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={everywhere} title="Sign out everywhere" confirmLabel="Sign out everywhere" danger
        busy={revokeAll.busy} error={revokeAll.error} onConfirm={() => void revokeAll.run()} onClose={() => { revokeAll.reset(); setEverywhere(false); }}
      >
        <p>Every session for your account, including this one, will end. You will need your authenticator to sign in again.</p>
      </ConfirmDialog>
    </>
  );
}
