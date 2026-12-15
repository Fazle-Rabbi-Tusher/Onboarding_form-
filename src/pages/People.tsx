// People and access for one company: members, invitations, two-person access changes,
// identity reviews and account recovery. The portal records access here; it never changes
// anyone's Microsoft account or any other client system.
import { useState, type ReactElement } from 'react';
import { Navigate, Route, Routes } from 'react-router';
import { ROLE_LABEL, formatDate, formatDateTime, sentence } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import {
  Badge, Banner, Button, Card, CheckField, ConfirmDialog, DataTable, Dialog, PageHeader, QueryState, SelectField,
  StateBadge, TextField, type Column,
} from '../ui/index.tsx';
import {
  CHANNEL_OPTIONS, Problem, REFERENCE_HELP, REFERENCE_PATTERN, Tabs, fieldError, useCommand, useIdempotentPost, useZone,
} from './admin/shared.tsx';

const ROLES = ['requester', 'approver', 'technician', 'company_admin', 'auditor'];

const AUTHORITY_LABEL: Record<string, string> = {
  'approve.purchase': 'Approve licence purchases',
  'approve.forwarding': 'Approve forwarding outside the company',
  'export.bulk': 'Bulk exports',
  'stock.reconcile': 'Reconcile licence stock',
  'employee.directory.read': 'Read the employee directory',
  'audit.export': 'Export the audit log',
};

const BINDING_LABEL: Record<string, string> = {
  approved: 'Authenticator confirmed', pending_review: 'Waiting for identity check', none: 'No authenticator yet',
};

const INVITE_STATE: Record<string, string> = {
  pending_review: 'Waiting for review', pending_identity: 'Preparing sign-in', pending: 'Ready', sent: 'Sent',
};

const CHANGE_KIND: Record<string, string> = {
  role_grant: 'Add roles', authority_grant: 'Add an authority', company_reactivate: 'Reactivate the company',
  forwarding_policy: 'Forwarding outside the company',
};

interface Member {
  userId: string;
  email: string;
  displayName: string;
  roles: string[];
  authorities: string[];
  state: string;
  frozen: boolean;
  binding: string;
  version: number;
}

const roleText = (role: string): string => ROLE_LABEL[role] ?? sentence(role);
const authorityText = (value: string): string => AUTHORITY_LABEL[value] ?? sentence(value);

// ---- members --------------------------------------------------------------

function Members() {
  const session = useSession();
  const query = useApi<{ members: Member[] }>('/members');
  const post = useIdempotentPost();
  const [disable, setDisable] = useState<Member | null>(null);
  const [revoke, setRevoke] = useState<{ member: Member; role: string } | null>(null);
  const [done, setDone] = useState('');
  const disableCmd = useCommand(async (member: Member) => post(`/members/${member.userId}/disable`), (member) => {
    setDisable(null);
    setDone(`${member.displayName} no longer has access to this company.`);
  });
  const revokeCmd = useCommand(async (member: Member, role: string) => post(`/members/${member.userId}/roles/revoke`, { role }), (member, role) => {
    setRevoke(null);
    setDone(`${roleText(role)} was removed from ${member.displayName}.`);
  });
  const me = session.me?.userId;
  const canRevoke = session.can('member.revoke');
  const canDisable = (member: Member): boolean => member.userId !== me && member.state === 'active'
    && (canRevoke || (session.can('member.disable.requester') && member.roles.every((role) => role === 'requester')));

  const columns: Column<Member>[] = [
    { key: 'name', header: 'Person', render: (m) => <><strong>{m.displayName}</strong><br /><span className="muted small">{m.email}</span></> },
    {
      key: 'roles', header: 'Roles', render: (m) => (
        <span className="row">
          {m.roles.length === 0 ? <span className="muted">None</span> : m.roles.map((role) => (
            <span key={role} className="row">
              <Badge tone="info">{roleText(role)}</Badge>
              {canRevoke && m.userId !== me && m.state === 'active' ? (
                <Button small variant="quiet" onClick={() => { revokeCmd.reset(); setRevoke({ member: m, role }); }}>
                  Remove<span className="sr-only"> {roleText(role)} from {m.displayName}</span>
                </Button>
              ) : null}
            </span>
          ))}
        </span>
      ),
    },
    { key: 'auth', header: 'Authorities', render: (m) => (m.authorities.length ? m.authorities.map(authorityText).join(', ') : '—') },
    { key: 'binding', header: 'Authenticator', render: (m) => <StateBadge state={m.binding === 'approved' ? 'verified' : m.binding} label={BINDING_LABEL[m.binding] ?? sentence(m.binding)} /> },
    {
      key: 'state', header: 'Access', render: (m) => (
        <span className="row">
          <StateBadge state={m.state} />
          {m.frozen ? <Badge tone="danger">Frozen</Badge> : null}
        </span>
      ),
    },
    {
      key: 'actions', header: 'Actions', render: (m) => (canDisable(m)
        ? <Button small variant="danger" onClick={() => { disableCmd.reset(); setDisable(m); }}>Remove access<span className="sr-only"> for {m.displayName}</span></Button>
        : null),
    },
  ];

  return (
    <>
      {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
      <QueryState query={query}>
        {(data) => <DataTable caption="People with access to this company" columns={columns} rows={data.members} rowKey={(m) => m.userId} empty="Nobody has access yet." attention={(m) => m.frozen} />}
      </QueryState>
      <ConfirmDialog
        open={disable !== null} title="Remove access" confirmLabel="Remove access" danger busy={disableCmd.busy} error={disableCmd.error}
        onClose={() => setDisable(null)} onConfirm={() => { if (disable) void disableCmd.run(disable); }}
      >
        <p>{disable?.displayName} will lose access to this company in the portal straight away, and their portal sessions for this company will end.</p>
        <p className="muted">This does not change their Microsoft account or any other system. Raise a leaver request for that.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={revoke !== null} title="Remove a role" confirmLabel="Remove role" danger busy={revokeCmd.busy} error={revokeCmd.error}
        onClose={() => setRevoke(null)} onConfirm={() => { if (revoke) void revokeCmd.run(revoke.member, revoke.role); }}
      >
        <p>Remove the {revoke ? roleText(revoke.role) : ''} role from {revoke?.member.displayName}? Adding it back later needs a second person to review.</p>
      </ConfirmDialog>
    </>
  );
}

// ---- invitations ----------------------------------------------------------

interface Invitation {
  id: string;
  email: string;
  displayName: string;
  roles: string[];
  state: string;
  invitedAt: string;
  expiresAt: string;
  domainException: boolean;
  needsReview: boolean;
}

function InviteDialog({ open, onClose, onDone }: { open: boolean; onClose(): void; onDone(text: string): void }) {
  const session = useSession();
  const post = useIdempotentPost();
  const full = session.can('member.grant.propose');
  const offered = full ? ROLES : ['requester'];
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [roles, setRoles] = useState<string[]>(['requester']);
  const send = useCommand(async () => post<Invitation>('/admin/invitations', { email: email.trim(), displayName: name.trim(), roles }), () => {
    onDone(`Invitation recorded for ${name.trim()}.`);
    setEmail('');
    setName('');
    setRoles(['requester']);
  });
  const toggle = (role: string, on: boolean): void => setRoles((current) => (on ? [...current, role] : current.filter((r) => r !== role)));
  return (
    <Dialog
      open={open} title="Invite a person" onClose={onClose}
      footer={<>
        <Button onClick={onClose} disabled={send.busy}>Cancel</Button>
        <Button variant="primary" busy={send.busy} disabled={roles.length === 0} onClick={() => void send.run()}>Send invitation</Button>
      </>}
    >
      <p>Use the person’s own work address. It must be on one of this company’s verified domains. Nobody is enrolled automatically because of their email domain: each person needs a named invitation.</p>
      <p className="muted small">Roles beyond requester wait for a second person to review before the invitation can be used.</p>
      <TextField label="Work email" type="email" required value={email} onChange={setEmail} maxLength={254} autoComplete="off" error={fieldError(send.error, 'email', 'email_domain')} />
      <TextField label="Display name" required value={name} onChange={setName} maxLength={120} autoComplete="off" error={fieldError(send.error, 'displayName')} />
      <fieldset className="stack-s">
        <legend>Roles</legend>
        {offered.map((role) => (
          <CheckField key={role} label={roleText(role)} checked={roles.includes(role)} onChange={(on) => toggle(role, on)} error={role === offered[0] ? fieldError(send.error, 'roles') : null} />
        ))}
      </fieldset>
      <Problem error={send.error && !fieldError(send.error, 'email', 'email_domain', 'displayName', 'roles') ? send.error : null} />
    </Dialog>
  );
}

function Invitations() {
  const session = useSession();
  const zone = useZone();
  const query = useApi<{ invitations: Invitation[] }>('/admin/invitations');
  const post = useIdempotentPost();
  const [inviting, setInviting] = useState(false);
  const [reviewing, setReviewing] = useState<Invitation | null>(null);
  const [revoking, setRevoking] = useState<Invitation | null>(null);
  const [done, setDone] = useState('');
  const canInvite = session.can('member.grant.propose') || session.can('member.invite.requester');
  const canReview = session.can('member.grant.review');
  const canRevoke = canInvite || session.can('member.revoke');
  const review = useCommand(async (inv: Invitation, decision: 'approve' | 'reject') => post(`/admin/invitations/${inv.id}/review`, { decision }), (inv, decision) => {
    setReviewing(null);
    setDone(decision === 'approve' ? `Invitation for ${inv.displayName} approved.` : `Invitation for ${inv.displayName} rejected.`);
  });
  const reissue = useCommand(async (inv: Invitation) => post(`/admin/invitations/${inv.id}/reissue`), (inv) => setDone(`A new single-use link was issued for ${inv.displayName}. The old link no longer works.`));
  const revoke = useCommand(async (inv: Invitation) => post(`/admin/invitations/${inv.id}/revoke`), (inv) => {
    setRevoking(null);
    setDone(`Invitation for ${inv.displayName} revoked.`);
  });

  const columns: Column<Invitation>[] = [
    { key: 'who', header: 'Person', render: (i) => <><strong>{i.displayName}</strong><br /><span className="muted small">{i.email}</span></> },
    { key: 'roles', header: 'Roles', render: (i) => i.roles.map(roleText).join(', ') },
    {
      key: 'state', header: 'Status', render: (i) => (
        <span className="row">
          <StateBadge state={i.state} label={INVITE_STATE[i.state] ?? sentence(i.state)} />
          {i.needsReview ? <Badge tone="warning">Needs review</Badge> : null}
          {i.domainException ? <Badge tone="warning">Outside verified domains</Badge> : null}
        </span>
      ),
    },
    { key: 'invited', header: 'Invited', render: (i) => formatDate(i.invitedAt, zone) },
    { key: 'expires', header: 'Expires', render: (i) => formatDate(i.expiresAt, zone) },
    {
      key: 'actions', header: 'Actions', render: (i) => (
        <span className="row">
          {i.needsReview && canReview ? <Button small variant="primary" onClick={() => { review.reset(); setReviewing(i); }}>Review<span className="sr-only"> invitation for {i.displayName}</span></Button> : null}
          {canInvite && (i.state === 'pending' || i.state === 'sent')
            ? <Button small busy={reissue.busy} onClick={() => void reissue.run(i)}>Reissue link<span className="sr-only"> for {i.displayName}</span></Button> : null}
          {canRevoke ? <Button small variant="quiet" onClick={() => { revoke.reset(); setRevoking(i); }}>Revoke<span className="sr-only"> invitation for {i.displayName}</span></Button> : null}
        </span>
      ),
    },
  ];

  return (
    <>
      {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
      <Problem error={reissue.error} />
      <Card title="Open invitations" actions={canInvite ? <Button variant="primary" onClick={() => setInviting(true)}>Invite a person</Button> : undefined}>
        <p className="muted">Each invitation is for one named person and works once. An address must be on a verified company domain; nobody gains access just because their email matches a domain.</p>
        <QueryState query={query}>
          {(data) => <DataTable caption="Open invitations" columns={columns} rows={data.invitations} rowKey={(i) => i.id} empty="No open invitations." attention={(i) => i.needsReview} />}
        </QueryState>
      </Card>
      <InviteDialog open={inviting} onClose={() => setInviting(false)} onDone={(text) => { setInviting(false); setDone(text); }} />
      <Dialog
        open={reviewing !== null} title="Review invitation" onClose={() => setReviewing(null)}
        footer={<>
          <Button onClick={() => setReviewing(null)} disabled={review.busy}>Cancel</Button>
          <Button variant="danger" busy={review.busy} onClick={() => { if (reviewing) void review.run(reviewing, 'reject'); }}>Reject</Button>
          <Button variant="primary" busy={review.busy} onClick={() => { if (reviewing) void review.run(reviewing, 'approve'); }}>Approve</Button>
        </>}
      >
        {reviewing ? (
          <>
            <p><strong>{reviewing.displayName}</strong> ({reviewing.email}) as {reviewing.roles.map(roleText).join(', ')}.</p>
            {reviewing.domainException ? <Banner tone="warning"><p>This address is not on a verified company domain. Approve only if you have confirmed it belongs to this person.</p></Banner> : null}
            <p className="muted">The review must be done by a different person from the one who proposed the invitation.</p>
          </>
        ) : null}
        <Problem error={review.error} />
      </Dialog>
      <ConfirmDialog
        open={revoking !== null} title="Revoke invitation" confirmLabel="Revoke" danger busy={revoke.busy} error={revoke.error}
        onClose={() => setRevoking(null)} onConfirm={() => { if (revoking) void revoke.run(revoking); }}
      >
        <p>The link sent to {revoking?.email} will stop working.</p>
      </ConfirmDialog>
    </>
  );
}

// ---- two-person access changes --------------------------------------------

interface Change {
  id: string;
  kind: string;
  state: string;
  subjectUserId: string | null;
  subjectName: string | null;
  payload: { roles?: string[]; authority?: string; allowed?: boolean };
  reference: string | null;
  proposedBy: string | null;
  proposedByMe: boolean;
  proposedAt: string;
  expiresAt: string;
}

function describeChange(change: Change): string {
  if (change.kind === 'role_grant') return `Add ${(change.payload.roles ?? []).map(roleText).join(', ')}`;
  if (change.kind === 'authority_grant') return `Add authority: ${authorityText(change.payload.authority ?? '')}`;
  if (change.kind === 'forwarding_policy') return change.payload.allowed ? 'Allow forwarding outside the company' : 'Block forwarding outside the company';
  return CHANGE_KIND[change.kind] ?? sentence(change.kind);
}

function ProposeChange({ onDone }: { onDone(text: string): void }) {
  const session = useSession();
  const post = useIdempotentPost();
  const members = useApi<{ members: Member[] }>('/members');
  const kinds = [
    { value: 'role_grant', label: CHANGE_KIND.role_grant ?? '', show: session.can('member.grant.propose') },
    { value: 'authority_grant', label: CHANGE_KIND.authority_grant ?? '', show: session.can('member.grant.propose') },
    { value: 'company_reactivate', label: CHANGE_KIND.company_reactivate ?? '', show: session.can('company.suspend') },
    { value: 'forwarding_policy', label: CHANGE_KIND.forwarding_policy ?? '', show: session.can('company.settings.manage') },
  ].filter((k) => k.show);
  const [kind, setKind] = useState(kinds[0]?.value ?? '');
  const [userId, setUserId] = useState('');
  const [roles, setRoles] = useState<string[]>([]);
  const [authority, setAuthority] = useState('');
  const [allowed, setAllowed] = useState(false);
  const [reference, setReference] = useState('');
  const needsPerson = kind === 'role_grant' || kind === 'authority_grant';
  const body = (): Record<string, unknown> => {
    const out: Record<string, unknown> = { kind };
    if (needsPerson) out.userId = userId;
    if (kind === 'role_grant') out.roles = roles;
    if (kind === 'authority_grant') out.authority = authority;
    if (kind === 'forwarding_policy') out.allowed = allowed;
    if (reference.trim()) out.reference = reference.trim();
    return out;
  };
  const propose = useCommand(async () => post('/control-changes', body()), () => {
    onDone('Change proposed. A different person must review it before it takes effect.');
    setRoles([]);
    setAuthority('');
    setReference('');
  });
  if (kinds.length === 0) return null;
  const refBad = !REFERENCE_PATTERN.test(reference);
  const ready = !refBad && (!needsPerson || userId !== '') && (kind !== 'role_grant' || roles.length > 0) && (kind !== 'authority_grant' || authority !== '');
  const people = (members.data?.members ?? []).filter((m) => m.userId !== session.me?.userId && m.state === 'active');
  return (
    <Card title="Propose a change">
      <form className="stack-s" onSubmit={(event) => { event.preventDefault(); if (ready) void propose.run(); }}>
        <SelectField label="Change" value={kind} onChange={setKind} options={kinds} error={fieldError(propose.error, 'kind')} />
        {needsPerson ? (
          <SelectField label="Person" required value={userId} onChange={setUserId} placeholder="Choose a person" options={people.map((m) => ({ value: m.userId, label: `${m.displayName} (${m.email})` }))} />
        ) : null}
        {kind === 'role_grant' ? (
          <fieldset className="stack-s">
            <legend>Roles to add</legend>
            {ROLES.map((role) => <CheckField key={role} label={roleText(role)} checked={roles.includes(role)} onChange={(on) => setRoles((c) => (on ? [...c, role] : c.filter((r) => r !== role)))} />)}
            {fieldError(propose.error, 'roles') ? <p className="err">{fieldError(propose.error, 'roles')}</p> : null}
          </fieldset>
        ) : null}
        {kind === 'authority_grant' ? (
          <SelectField label="Authority" required value={authority} onChange={setAuthority} placeholder="Choose an authority" options={Object.entries(AUTHORITY_LABEL).map(([value, label]) => ({ value, label }))} error={fieldError(propose.error, 'authority')} />
        ) : null}
        {kind === 'forwarding_policy' ? <CheckField label="Allow mail forwarding to addresses outside the company" checked={allowed} onChange={setAllowed} /> : null}
        {kind === 'company_reactivate' ? <p className="muted">Reactivating restores access for this company. A company still in setup can only be activated once the setup checklist is complete.</p> : null}
        <TextField label="Reference (optional)" help={REFERENCE_HELP} value={reference} onChange={setReference} maxLength={80} error={refBad ? 'This contains characters that are not allowed.' : fieldError(propose.error, 'reference')} />
        <Problem error={propose.error} />
        <div className="row"><Button type="submit" variant="primary" busy={propose.busy} disabled={!ready}>Propose change</Button></div>
      </form>
    </Card>
  );
}

function AccessChanges() {
  const session = useSession();
  const zone = useZone();
  const query = useApi<{ changes: Change[] }>('/control-changes');
  const post = useIdempotentPost();
  const [done, setDone] = useState('');
  const [reviewing, setReviewing] = useState<{ change: Change; decision: 'approve' | 'reject' } | null>(null);
  const review = useCommand(async (change: Change, decision: 'approve' | 'reject') => post(`/control-changes/${change.id}/review`, { decision }), (_c, decision) => {
    setReviewing(null);
    setDone(decision === 'approve' ? 'Change approved and applied in the portal.' : 'Change rejected.');
  });
  const mayReview = (change: Change): boolean => !change.proposedByMe && change.subjectUserId !== session.me?.userId
    && session.can(change.kind === 'role_grant' || change.kind === 'authority_grant' ? 'member.grant.review' : 'company.review');
  const columns: Column<Change>[] = [
    { key: 'what', header: 'Change', render: (c) => describeChange(c) },
    { key: 'who', header: 'Person', render: (c) => c.subjectName ?? 'Whole company' },
    { key: 'by', header: 'Proposed by', render: (c) => <>{c.proposedBy ?? '—'}{c.proposedByMe ? <> <Badge>You</Badge></> : null}<br /><span className="muted small">{formatDateTime(c.proposedAt, zone)}</span></> },
    { key: 'ref', header: 'Reference', render: (c) => c.reference ?? '—' },
    { key: 'expires', header: 'Expires', render: (c) => formatDateTime(c.expiresAt, zone) },
    {
      key: 'actions', header: 'Review', render: (c) => (mayReview(c) ? (
        <span className="row">
          <Button small variant="primary" onClick={() => { review.reset(); setReviewing({ change: c, decision: 'approve' }); }}>Approve</Button>
          <Button small variant="danger" onClick={() => { review.reset(); setReviewing({ change: c, decision: 'reject' }); }}>Reject</Button>
        </span>
      ) : <span className="muted small">{c.proposedByMe ? 'Needs another reviewer' : '—'}</span>),
    },
  ];
  return (
    <div className="stack">
      {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
      <p className="muted">Changes to roles, authorities and company-wide policy need two people: one proposes, a different person reviews. Nobody can approve a change to their own access.</p>
      <QueryState query={query}>
        {(data) => <DataTable caption="Changes waiting for review" columns={columns} rows={data.changes} rowKey={(c) => c.id} empty="No changes are waiting for review." />}
      </QueryState>
      <ProposeChange onDone={setDone} />
      <ConfirmDialog
        open={reviewing !== null} title={reviewing?.decision === 'approve' ? 'Approve change' : 'Reject change'}
        confirmLabel={reviewing?.decision === 'approve' ? 'Approve' : 'Reject'} danger={reviewing?.decision === 'reject'}
        busy={review.busy} error={review.error} onClose={() => setReviewing(null)}
        onConfirm={() => { if (reviewing) void review.run(reviewing.change, reviewing.decision); }}
      >
        {reviewing ? <p>{describeChange(reviewing.change)}{reviewing.change.subjectName ? ` for ${reviewing.change.subjectName}` : ''}, proposed by {reviewing.change.proposedBy ?? 'someone else'}.</p> : null}
      </ConfirmDialog>
    </div>
  );
}

// ---- identity reviews -----------------------------------------------------

interface IdentityReview {
  bindingId: string;
  userId: string;
  displayName: string;
  email: string;
  requestedAt: string;
  recovery: boolean;
  roles: string[];
}

function IdentityReviews() {
  const zone = useZone();
  const query = useApi<{ reviews: IdentityReview[] }>('/identity-reviews');
  const post = useIdempotentPost();
  const [open, setOpen] = useState<IdentityReview | null>(null);
  const [channel, setChannel] = useState('');
  const [reference, setReference] = useState('');
  const [done, setDone] = useState('');
  const decide = useCommand(async (review: IdentityReview, decision: 'approve' | 'reject') => post(`/identity-reviews/${review.bindingId}/decide`, {
    decision, ...(channel ? { channel } : {}), ...(reference.trim() ? { reference: reference.trim() } : {}),
  }), (review, decision) => {
    setOpen(null);
    setDone(decision === 'approve' ? `${review.displayName}’s authenticator is confirmed.` : `${review.displayName}’s authenticator was rejected and removed. They will need to set one up again.`);
  });
  const refBad = !REFERENCE_PATTERN.test(reference);
  const columns: Column<IdentityReview>[] = [
    { key: 'who', header: 'Person', render: (r) => <><strong>{r.displayName}</strong><br /><span className="muted small">{r.email}</span></> },
    { key: 'roles', header: 'Roles', render: (r) => r.roles.map(roleText).join(', ') || '—' },
    { key: 'when', header: 'Set up', render: (r) => formatDateTime(r.requestedAt, zone) },
    { key: 'why', header: 'Reason', render: (r) => (r.recovery ? <Badge tone="warning">Account recovery</Badge> : 'New enrolment') },
    {
      key: 'act', header: 'Action', render: (r) => (
        <Button small variant="primary" onClick={() => { decide.reset(); setChannel(''); setReference(''); setOpen(r); }}>Review<span className="sr-only"> {r.displayName}</span></Button>
      ),
    },
  ];
  return (
    <div className="stack">
      {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
      <Banner tone="warning" title="Check the person independently">
        <p>Approve only after you have confirmed it really is this person, by phoning them on the number already on file or by seeing them in person (or on a video call where you verify their identity). Never approve on the strength of an email or a number they give you now.</p>
      </Banner>
      <QueryState query={query}>
        {(data) => <DataTable caption="Authenticators waiting for an identity check" columns={columns} rows={data.reviews} rowKey={(r) => r.bindingId} empty="No authenticators are waiting for a check." />}
      </QueryState>
      <Dialog
        open={open !== null} title="Identity check" onClose={() => setOpen(null)}
        footer={<>
          <Button onClick={() => setOpen(null)} disabled={decide.busy}>Cancel</Button>
          <Button variant="danger" busy={decide.busy} disabled={refBad} onClick={() => { if (open) void decide.run(open, 'reject'); }}>Reject</Button>
          <Button variant="primary" busy={decide.busy} disabled={!channel || refBad} onClick={() => { if (open) void decide.run(open, 'approve'); }}>Approve</Button>
        </>}
      >
        {open ? <p><strong>{open.displayName}</strong> ({open.email})</p> : null}
        <SelectField label="How did you check?" required value={channel} onChange={setChannel} placeholder="Choose how" options={CHANNEL_OPTIONS} help="Email is not an accepted way to confirm identity." error={fieldError(decide.error, 'channel')} />
        <TextField label="Reference (optional)" help={REFERENCE_HELP} value={reference} onChange={setReference} maxLength={80} error={refBad ? 'This contains characters that are not allowed.' : fieldError(decide.error, 'reference')} />
        <Problem error={decide.error} />
      </Dialog>
    </div>
  );
}

// ---- recovery -------------------------------------------------------------

interface RecoveryCase {
  caseId: string;
  userId: string;
  displayName: string;
  state: string;
  openedAt: string;
  openedByMe: boolean;
  verifiedByMe: boolean;
}

function Recovery() {
  const session = useSession();
  const zone = useZone();
  const canRecover = session.can('identity.recover');
  const query = useApi<{ cases: RecoveryCase[] }>('/recovery');
  const members = useApi<{ members: Member[] }>(canRecover ? '/members' : null);
  const post = useIdempotentPost();
  const [target, setTarget] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [channels, setChannels] = useState<Record<string, string>>({});
  const [done, setDone] = useState('');
  const openCmd = useCommand(async () => post('/recovery', { userId: target }), () => {
    setConfirming(false);
    setTarget('');
    setDone('Recovery opened. The person’s access is frozen and their old authenticator was removed.');
  });
  const verify = useCommand(async (item: RecoveryCase) => post(`/recovery/${item.caseId}/verify`, { channel: channels[item.caseId] }), (item) => {
    setDone(`${item.displayName} was verified. They can now set up a new authenticator, which will also need an identity check.`);
  });
  const person = members.data?.members.find((m) => m.userId === target);
  const columns: Column<RecoveryCase>[] = [
    { key: 'who', header: 'Person', render: (c) => c.displayName },
    { key: 'state', header: 'Status', render: (c) => <StateBadge state={c.state} label={c.state === 'open' ? 'Waiting for verification' : 'Verified'} /> },
    { key: 'opened', header: 'Opened', render: (c) => <>{formatDateTime(c.openedAt, zone)}{c.openedByMe ? <> <Badge>By you</Badge></> : null}</> },
    {
      key: 'verify', header: 'Verify', render: (c) => (c.state === 'open' && canRecover ? (
        <span className="row">
          <SelectField label={`How ${c.displayName} was verified`} hideLabel value={channels[c.caseId] ?? ''} placeholder="How verified" options={CHANNEL_OPTIONS} onChange={(value) => setChannels((all) => ({ ...all, [c.caseId]: value }))} />
          <Button small variant="primary" busy={verify.busy} disabled={!channels[c.caseId]} onClick={() => void verify.run(c)}>Record verification</Button>
        </span>
      ) : <span className="muted small">{c.verifiedByMe ? 'Verified by you' : '—'}</span>),
    },
  ];
  return (
    <div className="stack">
      {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
      <Banner tone="info" title="There is no email-only reset">
        <p>If someone loses their authenticator, open a recovery here. Their access is frozen and the old authenticator removed. Then verify them by phoning the number already on file, in person, or on a verified video call. Their new authenticator also needs an independent identity check before it works.</p>
      </Banner>
      <Problem error={verify.error} />
      <QueryState query={query}>
        {(data) => <DataTable caption="Open recovery cases" columns={columns} rows={data.cases} rowKey={(c) => c.caseId} empty="No recovery cases are open." />}
      </QueryState>
      {canRecover ? (
        <Card title="Open a recovery">
          <SelectField label="Person" value={target} onChange={setTarget} placeholder="Choose a person"
            options={(members.data?.members ?? []).filter((m) => m.userId !== session.me?.userId && m.state === 'active').map((m) => ({ value: m.userId, label: `${m.displayName} (${m.email})` }))} />
          <div className="row"><Button variant="danger" disabled={!target} onClick={() => { openCmd.reset(); setConfirming(true); }}>Open recovery</Button></div>
        </Card>
      ) : null}
      <ConfirmDialog
        open={confirming} title="Open a recovery" confirmLabel="Freeze access and open recovery" danger busy={openCmd.busy} error={openCmd.error}
        onClose={() => setConfirming(false)} onConfirm={() => void openCmd.run()}
      >
        <p>{person?.displayName ?? 'This person'} will be signed out and unable to use the portal until they are verified and their new authenticator is checked.</p>
        <p className="muted">Only do this after the person has asked for help through a channel you trust.</p>
      </ConfirmDialog>
    </div>
  );
}

// ---- page -----------------------------------------------------------------

export function People() {
  const session = useSession();
  const can = session.can;
  const control = session.me?.context?.kind === 'control';
  const show = {
    changes: control && (can('member.grant.propose') || can('member.grant.review') || can('company.review')),
    identity: can('identity.review.any') || can('identity.review.requester'),
    recovery: can('identity.recover') || can('identity.review.any'),
  };
  const gate = (ok: boolean, element: ReactElement): ReactElement => (ok ? element : <Navigate to="/people" replace />);
  return (
    <>
      <PageHeader title="People and access">Who can use the portal for this company, and what they may do. Changes here affect the portal only.</PageHeader>
      <Tabs label="People and access" items={[
        { to: '/people', label: 'Members', show: true, end: true },
        { to: '/people/invitations', label: 'Invitations', show: true },
        { to: '/people/changes', label: 'Access changes', show: show.changes },
        { to: '/people/identity', label: 'Identity reviews', show: show.identity },
        { to: '/people/recovery', label: 'Recovery', show: show.recovery },
      ]} />
      <Routes>
        <Route index element={<Members />} />
        <Route path="invitations" element={<Invitations />} />
        <Route path="changes" element={gate(show.changes, <AccessChanges />)} />
        <Route path="identity" element={gate(show.identity, <IdentityReviews />)} />
        <Route path="recovery" element={gate(show.recovery, <Recovery />)} />
        <Route path="*" element={<Navigate to="/people" replace />} />
      </Routes>
    </>
  );
}
