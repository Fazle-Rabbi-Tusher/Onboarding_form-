// Company settings: setup checklist, settings, domains, contacts, retention and legal holds,
// and the danger zone (suspend, pause delivery). The server enforces every rule shown here.
import { useState, type ReactElement } from 'react';
import { Navigate, Route, Routes } from 'react-router';
import { api } from '../lib/api.ts';
import { formatDate, formatDateTime, formatNumber, sentence } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import {
  Badge, Banner, Button, Card, CheckField, ConfirmDialog, DataTable, Dialog, PageHeader, QueryState, SelectField, StateBadge,
  TextAreaField, TextField, Tick, type Column,
} from '../ui/index.tsx';
import { Problem, REFERENCE_HELP, REFERENCE_PATTERN, Tabs, fieldError, useCommand, useZone } from './admin/shared.tsx';

interface Company {
  id: string;
  name: string;
  state: string;
  version: number;
  timeZone: string;
  ticketMode: string;
  brandPrimary: string | null;
  brandLogoText: string | null;
  deliveryPaused: boolean;
  referencePrefix: string;
  urgentAckMinutes: number;
  attachmentsEnabled: boolean;
  emergencyProcedure: string | null;
  stockFreshnessDays: number;
  externalForwardingAllowed: boolean;
}

interface Domain {
  domain: string;
  state: string;
  method: string | null;
  verifiedAt: string | null;
  addedByMe: boolean;
}

interface CompanyData {
  company: Company;
  domains: Domain[];
  blockers: string[];
  checklist: Record<string, boolean | number>;
  scannerConfigured: boolean;
}

const CHECKLIST_LABEL: Record<string, string> = {
  adminActive: 'At least one company administrator is active',
  approverActive: 'At least one approver is active',
  technicianAssigned: 'An IC Technology technician is assigned',
  domainVerified: 'A company email domain is verified',
  escalationContact: 'An escalation contact is verified',
  fallbackContact: 'A fallback contact is verified',
  emergencyProcedure: 'The emergency procedure is written',
  mappingApproved: 'A helpdesk destination is approved',
  formsPublished: 'Request forms are published',
  retentionConfigured: 'Record retention periods are set',
  catalogueReady: 'The software catalogue is ready (optional)',
  stockBaselined: 'Licence stock has a starting count (optional)',
};

const TIME_ZONES = [
  'Australia/Sydney', 'Australia/Melbourne', 'Australia/Brisbane', 'Australia/Adelaide', 'Australia/Darwin',
  'Australia/Perth', 'Australia/Hobart', 'Pacific/Auckland',
];

const TICKET_MODE: Record<string, string> = {
  on_approval: 'Create the helpdesk ticket once the request is approved (default)',
  on_submission: 'Create the helpdesk ticket as soon as the request is submitted',
};

const COMPANY_STATE: Record<string, string> = { setup: 'In setup', active: 'Active', suspended: 'Suspended', exited: 'Exited' };

const METHOD_LABEL: Record<string, string> = {
  dns_txt: 'DNS TXT record checked', contract_record: 'Named in the signed contract', existing_psa_record: 'Already on record in the helpdesk system',
};

const CONTACT_KIND: Record<string, string> = {
  authorised: 'Authorised contacts', escalation: 'Escalation contacts', fallback: 'Fallback contacts', emergency: 'Emergency contacts',
};

const RETENTION_LABEL: Record<string, string> = {
  drafts: 'Unsent drafts', request_answers: 'Request answers', attachments: 'Attachments', exports: 'Export files',
  audit: 'Audit log', stock_snapshots: 'Licence stock snapshots', import_previews: 'Import previews', outbox: 'Delivery records',
};

const HOLD_REASON: Record<string, string> = {
  litigation: 'Litigation', investigation: 'Investigation', regulator_request: 'Regulator request', privacy_request: 'Privacy request', other: 'Other',
};

const SUSPEND_REASON: Record<string, string> = {
  security_incident: 'Security incident', contract_ended: 'Contract ended', client_request: 'Client request',
  non_payment: 'Non-payment', investigation: 'Investigation',
};

const options = (map: Record<string, string>) => Object.entries(map).map(([value, label]) => ({ value, label }));

function useCompany() {
  return useApi<CompanyData>('/company');
}

// ---- overview -------------------------------------------------------------

function Overview() {
  const query = useCompany();
  return (
    <QueryState query={query}>
      {(data) => {
        const keys = Object.keys(CHECKLIST_LABEL).filter((key) => key in data.checklist)
          .concat(Object.keys(data.checklist).filter((key) => !(key in CHECKLIST_LABEL)));
        const ok = (key: string): boolean => {
          const value = data.checklist[key];
          return typeof value === 'number' ? value > 0 : value === true;
        };
        const done = keys.filter(ok).length;
        return (
          <div className="stack">
            {data.blockers.length > 0 ? (
              <Banner tone="warning" title="Setup is not finished">
                <p>{data.blockers.length} required item{data.blockers.length === 1 ? '' : 's'} still to do before this company can go live: {data.blockers.map((b) => CHECKLIST_LABEL[b] ?? sentence(b)).join('; ')}.</p>
              </Banner>
            ) : <Banner tone="success"><p>Every required setup item is done.</p></Banner>}
            <div className="grid-2">
              <Card title="Setup checklist">
                <p className="muted small" role="status">{done} of {keys.length} done</p>
                <ul className="checklist">
                  {keys.map((key) => {
                    const value = data.checklist[key];
                    const label = CHECKLIST_LABEL[key] ?? sentence(key);
                    return <Tick key={key} ok={ok(key)} label={typeof value === 'number' ? `${label} (${formatNumber(value)})` : label} />;
                  })}
                </ul>
              </Card>
              <Card title="Company">
                <dl className="dl">
                  <dt>Name</dt><dd>{data.company.name}</dd>
                  <dt>Status</dt><dd><StateBadge state={data.company.state} label={COMPANY_STATE[data.company.state]} /></dd>
                  <dt>Time zone</dt><dd>{data.company.timeZone}</dd>
                  <dt>Reference prefix</dt><dd>{data.company.referencePrefix}</dd>
                  <dt>Helpdesk tickets</dt><dd>{TICKET_MODE[data.company.ticketMode] ?? sentence(data.company.ticketMode)}</dd>
                  <dt>Outbound delivery</dt><dd>{data.company.deliveryPaused ? <Badge tone="warning">Paused</Badge> : 'Running'}</dd>
                  <dt>Forwarding outside the company</dt><dd>{data.company.externalForwardingAllowed ? 'Allowed' : 'Blocked'}</dd>
                </dl>
              </Card>
            </div>
          </div>
        );
      }}
    </QueryState>
  );
}

// ---- settings form --------------------------------------------------------

function SettingsForm({ data }: { data: CompanyData }) {
  const session = useSession();
  const canEdit = session.can('company.settings.manage');
  const c = data.company;
  const [name, setName] = useState(c.name);
  const [zone, setZone] = useState(c.timeZone);
  const [mode, setMode] = useState(c.ticketMode);
  const [brand, setBrand] = useState(c.brandPrimary ?? '');
  const [logo, setLogo] = useState(c.brandLogoText ?? '');
  const [emergency, setEmergency] = useState(c.emergencyProcedure ?? '');
  const [ack, setAck] = useState(String(c.urgentAckMinutes));
  const [fresh, setFresh] = useState(String(c.stockFreshnessDays));
  const [attachments, setAttachments] = useState(c.attachmentsEnabled);
  const [saved, setSaved] = useState(false);
  const save = useCommand(async () => {
    const body: Record<string, unknown> = {
      displayName: name.trim(), timeZone: zone, ticketMode: mode, brandLogoText: logo.trim() || null,
      emergencyProcedure: emergency.trim() || null, urgentAckMinutes: Number(ack), stockFreshnessDays: Number(fresh),
      attachmentsEnabled: attachments, expectedVersion: c.version,
    };
    if (brand.trim()) body.brandPrimary = brand.trim();
    await api.post('/company', body);
  }, () => setSaved(true));
  const int = (value: string, min: number, max: number): boolean => /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max;
  const brandOk = brand.trim() === '' || /^#[0-9a-fA-F]{6}$/.test(brand.trim());
  const valid = name.trim().length >= 2 && int(ack, 5, 240) && int(fresh, 1, 366) && brandOk;
  const zones = TIME_ZONES.includes(c.timeZone) ? TIME_ZONES : [c.timeZone, ...TIME_ZONES];
  return (
    <Card title="Settings">
      {!canEdit ? <p className="muted">You can view these settings. Changing them needs the company settings permission.</p> : null}
      {saved ? <Banner tone="success" live><p>Settings saved.</p></Banner> : null}
      <form className="stack-s" onSubmit={(event) => { event.preventDefault(); setSaved(false); if (valid) void save.run(); }}>
        <fieldset disabled={!canEdit} className="stack-s">
          <TextField label="Display name" required value={name} onChange={setName} maxLength={120} error={fieldError(save.error, 'displayName')} />
          <SelectField label="Time zone" value={zone} onChange={setZone} options={zones.map((z) => ({ value: z, label: z }))} help="Dates and effective times for this company are shown and entered in this zone." error={fieldError(save.error, 'timeZone')} />
          <SelectField label="When helpdesk tickets are created" value={mode} onChange={setMode} options={options(TICKET_MODE)} error={fieldError(save.error, 'ticketMode')}
            help="If tickets are created on submission, they are marked “Pending approval · Do not action” until the request is approved." />
          <div className="grid-2">
            <TextField label="Brand colour" value={brand} onChange={setBrand} maxLength={7} placeholder="#0b3d91" help="Six-digit colour code, such as #0b3d91." error={brandOk ? fieldError(save.error, 'brandPrimary') : 'Use the form #rrggbb.'} />
            <TextField label="Logo text" value={logo} onChange={setLogo} maxLength={40} help="Short name shown beside the portal logo. Leave blank to use the company name." error={fieldError(save.error, 'brandLogoText')} />
          </div>
          <TextAreaField label="Emergency procedure" value={emergency} onChange={setEmergency} maxLength={600} rows={4}
            help="What people should do for an urgent cutoff, such as who to phone. Shown with urgent requests. Up to 600 characters." error={fieldError(save.error, 'emergencyProcedure')} />
          <div className="grid-2">
            <TextField label="Urgent acknowledgement (minutes)" type="number" inputMode="numeric" min={5} max={240} value={ack} onChange={setAck}
              help="How soon an urgent request must be acknowledged before an alert is raised. 5 to 240." error={int(ack, 5, 240) ? fieldError(save.error, 'urgentAckMinutes') : 'Enter a whole number from 5 to 240.'} />
            <TextField label="Stock count goes stale after (days)" type="number" inputMode="numeric" min={1} max={366} value={fresh} onChange={setFresh}
              help="Licence counts older than this are flagged as out of date. 1 to 366." error={int(fresh, 1, 366) ? fieldError(save.error, 'stockFreshnessDays') : 'Enter a whole number from 1 to 366.'} />
          </div>
          <CheckField label="Allow attachments on requests" checked={attachments} onChange={setAttachments} disabled={!data.scannerConfigured && !attachments}
            help={data.scannerConfigured ? 'Files are scanned before anyone can open them.' : 'Attachments cannot be switched on until file scanning is set up for the portal.'}
            error={fieldError(save.error, 'attachmentsEnabled')} />
        </fieldset>
        <Problem error={save.error} />
        {canEdit ? <div className="row"><Button type="submit" variant="primary" busy={save.busy} disabled={!valid}>Save settings</Button></div> : null}
      </form>
    </Card>
  );
}

function Settings() {
  const query = useCompany();
  return <QueryState query={query}>{(data) => <SettingsForm key={data.company.version} data={data} />}</QueryState>;
}

// ---- domains --------------------------------------------------------------

function Domains() {
  const session = useSession();
  const zone = useZone();
  const query = useCompany();
  const canManage = session.can('domain.manage');
  const [domain, setDomain] = useState('');
  const [verifying, setVerifying] = useState<Domain | null>(null);
  const [method, setMethod] = useState('');
  const [removing, setRemoving] = useState<Domain | null>(null);
  const [done, setDone] = useState('');
  const add = useCommand(async () => api.post('/domains', { domain: domain.trim().toLowerCase() }), () => {
    setDone(`${domain.trim().toLowerCase()} recorded. A different person must verify it.`);
    setDomain('');
  });
  const verify = useCommand(async (d: Domain) => api.post('/domains/verify', { domain: d.domain, method }), (d) => {
    setVerifying(null);
    setDone(`${d.domain} is verified.`);
  });
  const remove = useCommand(async (d: Domain) => api.post('/domains/remove', { domain: d.domain }), (d) => {
    setRemoving(null);
    setDone(`${d.domain} removed.`);
  });
  const columns: Column<Domain>[] = [
    { key: 'domain', header: 'Domain', render: (d) => d.domain },
    { key: 'state', header: 'Status', render: (d) => <StateBadge state={d.state} label={d.state === 'pending' ? 'Waiting for verification' : undefined} /> },
    { key: 'method', header: 'How verified', render: (d) => (d.method ? METHOD_LABEL[d.method] ?? sentence(d.method) : '—') },
    { key: 'when', header: 'Verified', render: (d) => formatDate(d.verifiedAt, zone) },
    {
      key: 'act', header: 'Actions', render: (d) => (canManage ? (
        <span className="row">
          {d.state === 'pending' && !d.addedByMe ? <Button small variant="primary" onClick={() => { verify.reset(); setMethod(''); setVerifying(d); }}>Verify<span className="sr-only"> {d.domain}</span></Button> : null}
          {d.state === 'pending' && d.addedByMe ? <span className="muted small">Another person must verify</span> : null}
          <Button small variant="quiet" onClick={() => { remove.reset(); setRemoving(d); }}>Remove<span className="sr-only"> {d.domain}</span></Button>
        </span>
      ) : null),
    },
  ];
  return (
    <div className="stack">
      {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
      <p className="muted">Invitations can only go to addresses on a verified domain. A domain does not let anyone in by itself: every person still needs a named invitation.</p>
      <QueryState query={query}>
        {(data) => <DataTable caption="Company email domains" columns={columns} rows={data.domains} rowKey={(d) => d.domain} empty="No domains recorded yet." />}
      </QueryState>
      {canManage ? (
        <Card title="Add a domain">
          <form className="toolbar" onSubmit={(event) => { event.preventDefault(); if (domain.trim().length >= 3) void add.run(); }}>
            <TextField label="Domain" value={domain} onChange={setDomain} maxLength={253} placeholder="example.com.au" autoComplete="off" error={fieldError(add.error, 'domain')} />
            <Button type="submit" variant="primary" busy={add.busy} disabled={domain.trim().length < 3}>Add domain</Button>
          </form>
          <Problem error={add.error} />
        </Card>
      ) : null}
      <Dialog
        open={verifying !== null} title={`Verify ${verifying?.domain ?? ''}`} onClose={() => setVerifying(null)}
        footer={<>
          <Button onClick={() => setVerifying(null)} disabled={verify.busy}>Cancel</Button>
          <Button variant="primary" busy={verify.busy} disabled={!method} onClick={() => { if (verifying) void verify.run(verifying); }}>Mark verified</Button>
        </>}
      >
        <p>Confirm that this domain belongs to the company, and record how you checked.</p>
        <SelectField label="How you checked" required value={method} onChange={setMethod} placeholder="Choose how" options={options(METHOD_LABEL)} error={fieldError(verify.error, 'method')} />
        <Problem error={verify.error} />
      </Dialog>
      <ConfirmDialog
        open={removing !== null} title="Remove domain" confirmLabel="Remove" danger busy={remove.busy} error={remove.error}
        onClose={() => setRemoving(null)} onConfirm={() => { if (removing) void remove.run(removing); }}
      >
        <p>New invitations to {removing?.domain} will no longer be possible. People who already have access keep it.</p>
      </ConfirmDialog>
    </div>
  );
}

// ---- contacts -------------------------------------------------------------

interface Contact {
  id: string;
  kind: string;
  name: string;
  email: string | null;
  phone: string | null;
  verified: boolean;
  addedByMe: boolean;
}

function Contacts() {
  const session = useSession();
  const query = useApi<{ contacts: Contact[] }>('/contacts');
  const canManage = session.can('contact.manage');
  const canVerify = session.can('contact.verify');
  const [kind, setKind] = useState('escalation');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [removing, setRemoving] = useState<Contact | null>(null);
  const [done, setDone] = useState('');
  const add = useCommand(async () => api.post('/contacts', { kind, name: name.trim(), email: email.trim() || null, phone: phone.trim() || null }), () => {
    setDone(`${name.trim()} added. A different person must verify the contact.`);
    setName('');
    setEmail('');
    setPhone('');
  });
  const verify = useCommand(async (c: Contact) => api.post(`/contacts/${c.id}/verify`, {}), (c) => setDone(`${c.name} is verified.`));
  const remove = useCommand(async (c: Contact) => api.post(`/contacts/${c.id}/remove`, {}), (c) => {
    setRemoving(null);
    setDone(`${c.name} removed.`);
  });
  const columns: Column<Contact>[] = [
    { key: 'name', header: 'Name', render: (c) => c.name },
    { key: 'email', header: 'Email', render: (c) => c.email ?? '—' },
    { key: 'phone', header: 'Phone', render: (c) => c.phone ?? '—' },
    { key: 'state', header: 'Status', render: (c) => <StateBadge state={c.verified ? 'verified' : 'pending'} label={c.verified ? 'Verified' : 'Waiting for verification'} /> },
    {
      key: 'act', header: 'Actions', render: (c) => (
        <span className="row">
          {!c.verified && canVerify && !c.addedByMe ? <Button small variant="primary" busy={verify.busy} onClick={() => void verify.run(c)}>Verify<span className="sr-only"> {c.name}</span></Button> : null}
          {!c.verified && c.addedByMe ? <span className="muted small">Another person must verify</span> : null}
          {canManage ? <Button small variant="quiet" onClick={() => { remove.reset(); setRemoving(c); }}>Remove<span className="sr-only"> {c.name}</span></Button> : null}
        </span>
      ),
    },
  ];
  return (
    <div className="stack">
      {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
      <Problem error={verify.error} />
      <QueryState query={query}>
        {(data) => (
          <>
            {Object.entries(CONTACT_KIND).map(([key, label]) => (
              <Card key={key} title={label}>
                <DataTable caption={label} columns={columns} rows={data.contacts.filter((c) => c.kind === key)} rowKey={(c) => c.id} empty="None recorded." attention={(c) => !c.verified} />
              </Card>
            ))}
          </>
        )}
      </QueryState>
      {canManage ? (
        <Card title="Add a contact">
          <form className="stack-s" onSubmit={(event) => { event.preventDefault(); if (name.trim().length >= 2) void add.run(); }}>
            <div className="grid-2">
              <SelectField label="Type" value={kind} onChange={setKind} options={options(CONTACT_KIND)} error={fieldError(add.error, 'kind')} />
              <TextField label="Name or role" required value={name} onChange={setName} maxLength={120} error={fieldError(add.error, 'name')} />
              <TextField label="Email" type="email" value={email} onChange={setEmail} maxLength={254} error={fieldError(add.error, 'email')} />
              <TextField label="Phone" type="tel" value={phone} onChange={setPhone} maxLength={32} error={fieldError(add.error, 'phone')} />
            </div>
            <Problem error={add.error && !fieldError(add.error, 'kind', 'name', 'email', 'phone') ? add.error : null} />
            <div className="row"><Button type="submit" variant="primary" busy={add.busy} disabled={name.trim().length < 2}>Add contact</Button></div>
          </form>
        </Card>
      ) : null}
      <ConfirmDialog
        open={removing !== null} title="Remove contact" confirmLabel="Remove" danger busy={remove.busy} error={remove.error}
        onClose={() => setRemoving(null)} onConfirm={() => { if (removing) void remove.run(removing); }}
      >
        <p>Remove {removing?.name} from the {removing ? (CONTACT_KIND[removing.kind] ?? removing.kind).toLowerCase() : ''}?</p>
      </ConfirmDialog>
    </div>
  );
}

// ---- retention and legal holds ---------------------------------------------

interface RetentionData {
  settings: { category: string; retainDays: number | null; setBy: string | null; setAt: string | null }[];
  holds: { id: string; scope: string; objectId: string | null; reasonCode: string; reference: string | null; placedBy: string | null; placedAt: string; placedByMe: boolean; releasedAt: string | null }[];
  lastPurges: { category: string; ranAt: string; rowsRemoved: number; skippedOnHold: number }[];
  canManage: boolean;
}

type Hold = RetentionData['holds'][number];

function RetentionRow({ row, canManage, onSaved }: { row: RetentionData['settings'][number]; canManage: boolean; onSaved(text: string): void }) {
  const zone = useZone();
  const [days, setDays] = useState(row.retainDays === null ? '' : String(row.retainDays));
  const save = useCommand(async () => api.post('/retention', { category: row.category, retainDays: Number(days) }), () => onSaved(`${RETENTION_LABEL[row.category] ?? sentence(row.category)} kept for ${days} days.`));
  const ok = /^\d+$/.test(days) && Number(days) >= 1 && Number(days) <= 3660;
  const label = RETENTION_LABEL[row.category] ?? sentence(row.category);
  return (
    <li>
      <span className="grow">
        <strong>{label}</strong>{' '}
        {row.retainDays === null ? <Badge tone="warning">Not set</Badge> : <span>{formatNumber(row.retainDays)} days</span>}
        {row.setAt ? <span className="muted small"> · set by {row.setBy ?? 'unknown'} on {formatDate(row.setAt, zone)}</span> : null}
        <Problem error={save.error} />
      </span>
      {canManage ? (
        <form className="row" onSubmit={(event) => { event.preventDefault(); if (ok) void save.run(); }}>
          <TextField label={`Days to keep ${label.toLowerCase()}`} hideLabel type="number" inputMode="numeric" min={1} max={3660} value={days} onChange={setDays} className="short" error={ok || days === '' ? null : '1 to 3660 days.'} />
          <Button small type="submit" busy={save.busy} disabled={!ok}>Save<span className="sr-only"> {label}</span></Button>
        </form>
      ) : null}
    </li>
  );
}

function Retention() {
  const zone = useZone();
  const query = useApi<RetentionData>('/retention');
  const [done, setDone] = useState('');
  const [scope, setScope] = useState('company');
  const [objectId, setObjectId] = useState('');
  const [reason, setReason] = useState('');
  const [reference, setReference] = useState('');
  const [releasing, setReleasing] = useState<Hold | null>(null);
  const defaults = useCommand(async () => api.post('/retention/defaults', {}), () => setDone('Missing retention periods were filled with the documented defaults.'));
  const place = useCommand(async () => api.post('/legal-holds', {
    scope, objectId: scope === 'company' ? null : objectId.trim(), reasonCode: reason, ...(reference.trim() ? { reference: reference.trim() } : {}),
  }), () => {
    setDone('Legal hold placed. Held records will not be purged.');
    setObjectId('');
    setReason('');
    setReference('');
  });
  const release = useCommand(async (hold: Hold) => api.post(`/legal-holds/${hold.id}/release`, {}), () => {
    setReleasing(null);
    setDone('Legal hold released. Normal retention applies again.');
  });
  const uuidOk = scope === 'company' || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(objectId.trim());
  const refOk = REFERENCE_PATTERN.test(reference);
  const holdColumns: Column<Hold>[] = [
    { key: 'scope', header: 'Covers', render: (h) => (h.scope === 'company' ? 'Whole company' : `${sentence(h.scope)} ${h.objectId ?? ''}`) },
    { key: 'reason', header: 'Reason', render: (h) => HOLD_REASON[h.reasonCode] ?? sentence(h.reasonCode) },
    { key: 'ref', header: 'Reference', render: (h) => h.reference ?? '—' },
    { key: 'placed', header: 'Placed', render: (h) => <>{h.placedBy ?? '—'}<br /><span className="muted small">{formatDateTime(h.placedAt, zone)}</span></> },
    { key: 'state', header: 'Status', render: (h) => (h.releasedAt ? `Released ${formatDate(h.releasedAt, zone)}` : <Badge tone="warning">In force</Badge>) },
  ];
  return (
    <QueryState query={query}>
      {(data) => {
        const columns: Column<Hold>[] = data.canManage ? [...holdColumns, {
          key: 'act', header: 'Actions', render: (h) => (h.releasedAt ? null : h.placedByMe
            ? <span className="muted small">Another person must release</span>
            : <Button small onClick={() => { release.reset(); setReleasing(h); }}>Release</Button>),
        }] : holdColumns;
        const missing = data.settings.filter((s) => s.retainDays === null).length;
        return (
          <div className="stack">
            {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
            <Banner tone={missing > 0 ? 'warning' : 'info'} title="Retention must be set before a real client is onboarded">
              <p>Records are removed automatically once their retention period ends, unless a legal hold applies. {missing > 0 ? `${missing} period${missing === 1 ? ' is' : 's are'} not set yet.` : 'All periods are set.'}</p>
            </Banner>
            <Card title="Retention periods" actions={data.canManage && missing > 0 ? <Button busy={defaults.busy} onClick={() => void defaults.run()}>Fill in missing defaults</Button> : undefined}>
              <Problem error={defaults.error} />
              <ul className="checklist">
                {data.settings.map((row) => <RetentionRow key={`${row.category}-${row.retainDays ?? 'none'}`} row={row} canManage={data.canManage} onSaved={setDone} />)}
              </ul>
            </Card>
            <Card title="Legal holds">
              <Problem error={release.error && !releasing ? release.error : null} />
              <DataTable caption="Legal holds" columns={columns} rows={data.holds} rowKey={(h) => h.id} empty="No legal holds." />
              {data.canManage ? (
                <form className="stack-s" onSubmit={(event) => { event.preventDefault(); if (reason && uuidOk && refOk) void place.run(); }}>
                  <h3>Place a hold</h3>
                  <div className="grid-2">
                    <SelectField label="Covers" value={scope} onChange={setScope} options={[{ value: 'company', label: 'Whole company' }, { value: 'request', label: 'One request' }, { value: 'employee', label: 'One employee' }]} error={fieldError(place.error, 'scope')} />
                    {scope !== 'company' ? <TextField label={scope === 'request' ? 'Request ID' : 'Employee ID'} required value={objectId} onChange={setObjectId} maxLength={36} autoComplete="off" help="The record’s ID, shown on its page." error={uuidOk || objectId === '' ? fieldError(place.error, 'objectId') : 'Enter a valid ID.'} /> : null}
                    <SelectField label="Reason" required value={reason} onChange={setReason} placeholder="Choose a reason" options={options(HOLD_REASON)} error={fieldError(place.error, 'reasonCode')} />
                    <TextField label="Reference (optional)" help={REFERENCE_HELP} value={reference} onChange={setReference} maxLength={80} error={refOk ? fieldError(place.error, 'reference') : 'This contains characters that are not allowed.'} />
                  </div>
                  <Problem error={place.error} />
                  <div className="row"><Button type="submit" variant="primary" busy={place.busy} disabled={!reason || !uuidOk || !refOk}>Place hold</Button></div>
                </form>
              ) : null}
            </Card>
            <Card title="Recent purges">
              <DataTable caption="Recent purges" rows={data.lastPurges} rowKey={(p) => `${p.category}-${p.ranAt}`} empty="Nothing has been purged yet." columns={[
                { key: 'cat', header: 'Records', render: (p) => RETENTION_LABEL[p.category] ?? sentence(p.category) },
                { key: 'when', header: 'Ran', render: (p) => formatDateTime(p.ranAt, zone) },
                { key: 'rows', header: 'Removed', numeric: true, render: (p) => formatNumber(p.rowsRemoved) },
                { key: 'held', header: 'Kept for a hold', numeric: true, render: (p) => formatNumber(p.skippedOnHold) },
              ]} />
            </Card>
            <ConfirmDialog
              open={releasing !== null} title="Release legal hold" confirmLabel="Release hold" danger busy={release.busy} error={release.error}
              onClose={() => setReleasing(null)} onConfirm={() => { if (releasing) void release.run(releasing); }}
            >
              <p>Once released, these records may be purged at the end of their normal retention period.</p>
            </ConfirmDialog>
          </div>
        );
      }}
    </QueryState>
  );
}

// ---- danger zone ----------------------------------------------------------

function DangerZone() {
  const session = useSession();
  const query = useCompany();
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [pausing, setPausing] = useState<boolean | null>(null);
  const [done, setDone] = useState('');
  const suspend = useCommand(async () => api.post('/company/suspend', { reasonCode: reason }), () => {
    setConfirming(false);
    setDone('The company is suspended. Every session for this company has ended.');
  });
  const pause = useCommand(async (paused: boolean) => api.post('/company/delivery-pause', { paused }), (paused) => {
    setPausing(null);
    setDone(paused ? 'Outbound delivery is paused. Nothing will be sent to the helpdesk or by email until it is resumed.' : 'Outbound delivery has resumed.');
  });
  return (
    <QueryState query={query}>
      {(data) => (
        <div className="stack">
          {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
          {session.can('jobs.manage') ? (
            <Card title={data.company.deliveryPaused ? 'Delivery is paused' : 'Pause delivery'}>
              <p>{data.company.deliveryPaused
                ? 'Helpdesk tickets and emails for this company are being held. Requests can still be raised and approved.'
                : 'Hold every outbound helpdesk ticket and email for this company. Requests can still be raised and approved; held items are sent once delivery resumes.'}</p>
              <div className="row">
                <Button variant={data.company.deliveryPaused ? 'primary' : 'danger'} onClick={() => { pause.reset(); setPausing(!data.company.deliveryPaused); }}>
                  {data.company.deliveryPaused ? 'Resume delivery' : 'Pause delivery'}
                </Button>
              </div>
            </Card>
          ) : null}
          {session.can('company.suspend') ? (
            <Card title="Suspend company">
              {data.company.state === 'suspended' ? (
                <p>This company is suspended. Restoring it needs two people: propose a reactivation under People and access, then a second person reviews it.</p>
              ) : (
                <>
                  <p>Suspending stops all access for this company at once. Every session for this company ends immediately. Restoring it later needs two people.</p>
                  <SelectField label="Reason" required value={reason} onChange={setReason} placeholder="Choose a reason" options={options(SUSPEND_REASON)} />
                  <div className="row"><Button variant="danger" disabled={!reason} onClick={() => { suspend.reset(); setConfirming(true); }}>Suspend company</Button></div>
                </>
              )}
            </Card>
          ) : null}
          <ConfirmDialog
            open={confirming} title={`Suspend ${data.company.name}`} confirmLabel="Suspend now" danger busy={suspend.busy} error={suspend.error}
            onClose={() => setConfirming(false)} onConfirm={() => void suspend.run()}
          >
            <p>All sessions for this company stop at once, including people part-way through a form. Reason: {SUSPEND_REASON[reason] ?? reason}.</p>
            <p className="muted">This changes the portal only. It does not change any Microsoft account or client system.</p>
          </ConfirmDialog>
          <ConfirmDialog
            open={pausing !== null} title={pausing ? 'Pause delivery' : 'Resume delivery'} confirmLabel={pausing ? 'Pause delivery' : 'Resume delivery'}
            danger={pausing === true} busy={pause.busy} error={pause.error} onClose={() => setPausing(null)}
            onConfirm={() => { if (pausing !== null) void pause.run(pausing); }}
          >
            <p>{pausing ? 'Nothing will be sent to the helpdesk or by email for this company until delivery is resumed.' : 'Held tickets and emails will start sending again.'}</p>
          </ConfirmDialog>
        </div>
      )}
    </QueryState>
  );
}

// ---- page -----------------------------------------------------------------

export function CompanySettings() {
  const session = useSession();
  const can = session.can;
  const show = {
    contacts: can('contact.read'),
    danger: can('company.suspend') || can('jobs.manage'),
  };
  const gate = (ok: boolean, element: ReactElement): ReactElement => (ok ? element : <Navigate to="/company" replace />);
  return (
    <>
      <PageHeader title="Company settings">Setup, settings and records for {session.me?.company?.name ?? 'this company'}.</PageHeader>
      <Tabs label="Company settings" items={[
        { to: '/company', label: 'Overview', show: true, end: true },
        { to: '/company/settings', label: 'Settings', show: true },
        { to: '/company/domains', label: 'Domains', show: true },
        { to: '/company/contacts', label: 'Contacts', show: show.contacts },
        { to: '/company/retention', label: 'Retention and holds', show: true },
        { to: '/company/danger', label: 'Danger zone', show: show.danger },
      ]} />
      <Routes>
        <Route index element={<Overview />} />
        <Route path="settings" element={<Settings />} />
        <Route path="domains" element={<Domains />} />
        <Route path="contacts" element={gate(show.contacts, <Contacts />)} />
        <Route path="retention" element={<Retention />} />
        <Route path="danger" element={gate(show.danger, <DangerZone />)} />
        <Route path="*" element={<Navigate to="/company" replace />} />
      </Routes>
    </>
  );
}
