// ICTechnology staff: how one company is set up, its backups, notes on its people, and its
// onboarding and offboarding steps. Client people never see any of this.
import { useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { BACKUP_COVERS, DEFAULT_STEPS, MAX_STEP_LENGTH, MAX_STEPS, PLACEHOLDERS, type BackupCover, type ChecklistKind, type CompanyBackup } from '@shared/runbooks.ts';
import { ApiError, api } from '../../lib/api.ts';
import { describeError, describeField, formatDateTime } from '../../lib/format.ts';
import { useApi } from '../../lib/query.ts';
import { Badge, Banner, Button, Card, CheckField, ConfirmDialog, DataTable, Dialog, QueryState, SelectField, TextAreaField, TextField, useAction } from '../../ui/index.tsx';

export interface Person {
  id: string;
  email: string;
  notes: string;
  backupProductIds: string[];
  updatedBy: string;
  updatedAt: string;
}

interface Runbook {
  setupNotes: string;
  m365Tenant: string | null;
  defaultTenant: string | null;
  lookupSource: 'cipp' | 'sample' | 'none';
  backups: CompanyBackup[];
  checklists: Record<ChecklistKind, { steps: string[]; custom: boolean }>;
  people: Person[];
}

interface Product {
  id: string;
  name: string;
  companyCount: number;
}

const KIND_TITLE: Record<ChecklistKind, string> = { onboard: 'New starter steps', offboard: 'Leaver steps' };

function errorText(error: unknown): string | null {
  if (!error) return null;
  if (error instanceof ApiError && error.fields[0]) return describeField(error.fields[0].code);
  return describeError(error);
}

export function coversText(covers: readonly string[]): string {
  return BACKUP_COVERS.filter((item) => covers.includes(item.value)).map((item) => item.label).join(', ') || 'Not set';
}

/** Which of the company's backups cover this person: those for everyone, and those marked. */
export function backupsFor(backups: CompanyBackup[], person: Pick<Person, 'backupProductIds'> | null): CompanyBackup[] {
  return backups.filter((backup) => backup.allUsers || (person?.backupProductIds.includes(backup.productId) ?? false));
}

function SetupCard({ companyId, runbook }: { companyId: string; runbook: Runbook }) {
  const queryClient = useQueryClient();
  const [notes, setNotes] = useState(runbook.setupNotes);
  const [tenant, setTenant] = useState(runbook.m365Tenant ?? '');
  const save = useAction(async () => {
    await api.post(`/admin/companies/${companyId}/setup`, { setupNotes: notes, m365Tenant: tenant.trim() || null });
    await queryClient.invalidateQueries({ queryKey: ['api'] });
  });
  const changed = notes !== runbook.setupNotes || tenant.trim() !== (runbook.m365Tenant ?? '');
  return (
    <Card title="How this company is set up">
      <p className="muted">Staff only. Shown on every request from this company, so whoever picks it up knows the environment.</p>
      <form className="stack" noValidate onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void save.run();
      }}>
        <TextAreaField
          label="Setup notes" value={notes} onChange={setNotes} maxLength={8000} rows={7}
          placeholder={'Cloud only, Intune-managed Windows laptops\nNaming: first.last@\nLine-of-business apps: Xero, MYOB\nPrinters: Kyocera at the front desk (deployed by Intune)\nApprover for new accounts: the office manager'}
          help="The environment, naming rules, key apps, who approves what, and anything unusual."
        />
        <TextField
          label="Microsoft 365 tenant" value={tenant} onChange={setTenant} maxLength={190} placeholder={runbook.defaultTenant ?? 'company.onmicrosoft.com'}
          help={`Used to look people up through CIPP: the tenant's default domain or ID. Left empty, ${runbook.defaultTenant ?? 'the first email domain'} is used.`}
          error={save.error instanceof ApiError ? save.error.fields.some((f) => f.field === 'm365Tenant') ? 'Enter a domain like company.onmicrosoft.com, or the tenant ID.' : null : null}
        />
        {save.error && !(save.error instanceof ApiError && save.error.fields.length > 0) ? <Banner tone="danger"><p>{describeError(save.error)}</p></Banner> : null}
        <div className="row row-end"><Button type="submit" variant="primary" busy={save.busy} disabled={!changed}>Save setup</Button></div>
      </form>
    </Card>
  );
}

function BackupDialog({ companyId, backup, used, onClose }: { companyId: string; backup: CompanyBackup | null; used: string[]; onClose(): void }) {
  const queryClient = useQueryClient();
  const products = useApi<{ products: Product[] }>('/admin/backup-products');
  const [productId, setProductId] = useState(backup?.productId ?? '');
  const [covers, setCovers] = useState<BackupCover[]>(backup?.covers ?? ['mailbox', 'onedrive']);
  const [who, setWho] = useState(backup ? (backup.allUsers ? 'all' : 'some') : 'all');
  const [notes, setNotes] = useState(backup?.notes ?? '');
  const [newProduct, setNewProduct] = useState('');
  const addProduct = useAction(async () => {
    const created = await api.post<{ id: string }>('/admin/backup-products', { name: newProduct.trim() });
    setNewProduct('');
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    setProductId(created.id);
  });
  const save = useAction(async () => {
    await api.post(`/admin/companies/${companyId}/backups`, { productId, covers, allUsers: who === 'all', notes });
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    onClose();
  });
  return (
    <Dialog open title={backup ? `Edit ${backup.productName}` : 'Add a backup'} onClose={onClose} wide>
      <form className="stack" noValidate onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void save.run();
      }}>
        <QueryState query={products}>{(data) => {
          const options = data.products.filter((item) => item.id === backup?.productId || !used.includes(item.id)).map((item) => ({ value: item.id, label: item.name }));
          return backup
            ? <p><strong>{backup.productName}</strong></p>
            : <SelectField label="Backup product" value={productId} onChange={setProductId} options={options} placeholder="Choose a product" required />;
        }}</QueryState>
        {backup ? null : (
          <div className="row row-end-items">
            <div className="grow">
              <TextField label="Product not listed? Add it" value={newProduct} onChange={setNewProduct} maxLength={120} placeholder="For example Datto SaaS Protection" error={errorText(addProduct.error)} />
            </div>
            <Button busy={addProduct.busy} disabled={!newProduct.trim()} onClick={() => void addProduct.run()}>Add product</Button>
          </div>
        )}
        <fieldset className="fieldset">
          <legend>What it backs up</legend>
          <div className="checkgrid">
            {BACKUP_COVERS.map((item) => (
              <CheckField key={item.value} label={item.label} checked={covers.includes(item.value)}
                onChange={(on) => setCovers((list) => (on ? [...list, item.value] : list.filter((value) => value !== item.value)))} />
            ))}
          </div>
        </fieldset>
        <SelectField
          label="Who it covers" value={who} onChange={setWho}
          options={[{ value: 'all', label: 'Everyone at the company' }, { value: 'some', label: 'Only some people (mark them under People)' }]}
        />
        <TextAreaField
          label="How to handle it" value={notes} onChange={setNotes} maxLength={2000} rows={3}
          placeholder="Keep a leaver's backup for 12 months, then remove the seat in the Acronis console. New starters are added automatically within 24 hours."
          help="Shown as a step on every new starter and leaver this backup covers."
        />
        {save.error ? <Banner tone="danger"><p>{errorText(save.error)}</p></Banner> : null}
        <div className="row row-end">
          <Button onClick={onClose} disabled={save.busy}>Cancel</Button>
          <Button type="submit" variant="primary" busy={save.busy} disabled={!productId}>{backup ? 'Save' : 'Add backup'}</Button>
        </div>
      </form>
    </Dialog>
  );
}

function BackupsCard({ companyId, runbook }: { companyId: string; runbook: Runbook }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<{ backup: CompanyBackup | null } | null>(null);
  const [removing, setRemoving] = useState<CompanyBackup | null>(null);
  const remove = useAction(async (backup: CompanyBackup) => {
    await api.post(`/admin/companies/${companyId}/backups/remove`, { productId: backup.productId });
    setRemoving(null);
    await queryClient.invalidateQueries({ queryKey: ['api'] });
  });
  return (
    <Card title="Backups" actions={<Button small variant="primary" onClick={() => setEditing({ backup: null })}>Add a backup</Button>}>
      <p className="muted">Each leaver and new starter gets a step for the backups that cover them, so nobody has to remember who is backed up where.</p>
      <DataTable
        caption="Backups" rows={runbook.backups} rowKey={(row) => row.productId} empty="No backups recorded for this company yet."
        columns={[
          { key: 'product', header: 'Product', render: (row) => row.productName },
          { key: 'covers', header: 'Backs up', render: (row) => coversText(row.covers) },
          { key: 'who', header: 'Who', render: (row) => (row.allUsers ? 'Everyone' : <Badge tone="warning">Only marked people</Badge>) },
          { key: 'notes', header: 'How to handle it', render: (row) => row.notes || <span className="muted">—</span> },
          { key: 'actions', header: 'Actions', render: (row) => (
            <div className="row">
              <Button small onClick={() => setEditing({ backup: row })}>Edit<span className="sr-only"> {row.productName}</span></Button>
              <Button small variant="quiet" onClick={() => setRemoving(row)}>Remove<span className="sr-only"> {row.productName}</span></Button>
            </div>
          ) },
        ]}
      />
      {editing ? <BackupDialog key={editing.backup?.productId ?? 'new'} companyId={companyId} backup={editing.backup} used={runbook.backups.map((b) => b.productId)} onClose={() => setEditing(null)} /> : null}
      <ConfirmDialog
        open={removing !== null} title={`Remove ${removing?.productName ?? ''}?`} confirmLabel="Remove backup" danger busy={remove.busy} error={remove.error}
        onConfirm={() => removing && void remove.run(removing)} onClose={() => setRemoving(null)}
      >
        <p>New requests stop getting a step for it, and people marked as covered by it are unmarked. Existing requests keep their steps.</p>
      </ConfirmDialog>
    </Card>
  );
}

function ChecklistEditor({ companyId, kind, list }: { companyId: string; kind: ChecklistKind; list: { steps: string[]; custom: boolean } }) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState(list.steps.join('\n'));
  const steps = value.split('\n').map((line) => line.trim()).filter(Boolean);
  const save = useAction(async (reset: boolean) => {
    await api.post(`/admin/companies/${companyId}/checklists`, { kind, steps: reset ? null : steps });
    if (reset) setValue(DEFAULT_STEPS[kind].join('\n'));
    await queryClient.invalidateQueries({ queryKey: ['api'] });
  });
  const tooLong = steps.some((line) => line.length > MAX_STEP_LENGTH);
  return (
    <div className="stack-s">
      <div className="row row-between">
        <h3>{KIND_TITLE[kind]}</h3>
        {list.custom ? <Badge tone="info">This company’s own steps</Badge> : <Badge>Default steps</Badge>}
      </div>
      <TextAreaField label={`${KIND_TITLE[kind]}, one per line`} hideLabel value={value} onChange={setValue} rows={Math.min(14, Math.max(6, steps.length + 1))} />
      {tooLong ? <p className="err">Each step can be at most {MAX_STEP_LENGTH} characters.</p> : null}
      {steps.length > MAX_STEPS ? <p className="err">At most {MAX_STEPS} steps.</p> : null}
      {save.error ? <Banner tone="danger"><p>{errorText(save.error)}</p></Banner> : null}
      <div className="row row-end">
        {list.custom ? <Button variant="quiet" busy={save.busy} onClick={() => void save.run(true)}>Use the default steps</Button> : null}
        <Button variant="primary" busy={save.busy} disabled={steps.length === 0 || tooLong || steps.length > MAX_STEPS || value === list.steps.join('\n')} onClick={() => void save.run(false)}>
          Save {kind === 'onboard' ? 'new starter' : 'leaver'} steps
        </Button>
      </div>
    </div>
  );
}

function ChecklistsCard({ companyId, runbook }: { companyId: string; runbook: Runbook }) {
  return (
    <Card title="Onboarding and offboarding steps">
      <p className="muted">
        Each new request gets its own copy to tick off, with the person’s details filled in. Changes here apply to new requests only.
        You can use {Object.entries(PLACEHOLDERS).map(([key, label], index, all) => (
          <span key={key}><code>{key}</code> ({label.toLowerCase()}){index < all.length - 1 ? ', ' : '.'}</span>
        ))}
      </p>
      <div className="twocol">
        {(['onboard', 'offboard'] as const).map((kind) => (
          <ChecklistEditor key={`${kind}-${runbook.checklists[kind].custom}`} companyId={companyId} kind={kind} list={runbook.checklists[kind]} />
        ))}
      </div>
    </Card>
  );
}

export function PersonDialog({ companyId, person, email, backups, onClose }: {
  companyId: string; person: Person | null; email?: string; backups: CompanyBackup[]; onClose(): void;
}) {
  const queryClient = useQueryClient();
  const [address, setAddress] = useState(person?.email ?? email ?? '');
  const [notes, setNotes] = useState(person?.notes ?? '');
  const [marked, setMarked] = useState<string[]>(person?.backupProductIds ?? []);
  const save = useAction(async () => {
    await api.post(`/admin/companies/${companyId}/people`, { email: address.trim().toLowerCase(), notes, backupProductIds: marked });
    await queryClient.invalidateQueries({ queryKey: ['api'] });
    onClose();
  });
  const emailError = save.error instanceof ApiError ? save.error.fields.find((f) => f.field === 'email') : undefined;
  return (
    <Dialog open title={person ? `Notes on ${person.email}` : 'Add notes on a person'} onClose={onClose} wide>
      <form className="stack" noValidate onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void save.run();
      }}>
        <TextField label="Work email" type="email" value={address} onChange={setAddress} required maxLength={254} readOnly={person !== null || email !== undefined}
          error={emailError ? (emailError.code === 'invalid' ? describeField('email') : describeField(emailError.code)) : null} />
        <fieldset className="fieldset">
          <legend>Backups that cover them</legend>
          {backups.length === 0 ? <p className="muted">This company has no backups recorded yet. Add them under Backups on the company page.</p> : (
            <div className="checkgrid">
              {backups.map((backup) => (
                <CheckField
                  key={backup.productId} label={backup.productName} disabled={backup.allUsers}
                  help={backup.allUsers ? 'Covers everyone at the company' : coversText(backup.covers)}
                  checked={backup.allUsers || marked.includes(backup.productId)}
                  onChange={(on) => setMarked((list) => (on ? [...list, backup.productId] : list.filter((id) => id !== backup.productId)))}
                />
              ))}
            </div>
          )}
        </fieldset>
        <TextAreaField
          label="Notes" value={notes} onChange={setNotes} maxLength={4000} rows={5}
          placeholder={'Has a second mailbox: accounts@\nUses the Xero admin login\nPersonal device enrolled in Intune (BYOD iPhone)'}
          help="Anything about this person that Microsoft 365 does not show: other systems, special access, devices, quirks."
        />
        {save.error && !emailError ? <Banner tone="danger"><p>{errorText(save.error)}</p></Banner> : null}
        <div className="row row-end">
          <Button onClick={onClose} disabled={save.busy}>Cancel</Button>
          <Button type="submit" variant="primary" busy={save.busy} disabled={!address.trim()}>Save notes</Button>
        </div>
      </form>
    </Dialog>
  );
}

function PeopleCard({ companyId, runbook }: { companyId: string; runbook: Runbook }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<{ person: Person | null } | null>(null);
  const [removing, setRemoving] = useState<Person | null>(null);
  const remove = useAction(async (person: Person) => {
    await api.post(`/admin/people/${person.id}/delete`, {});
    setRemoving(null);
    await queryClient.invalidateQueries({ queryKey: ['api'] });
  });
  return (
    <Card title="People" actions={<Button small variant="primary" onClick={() => setEditing({ person: null })}>Add notes on a person</Button>}>
      <p className="muted">What to know about individual people: which backups cover them, and anything Microsoft 365 does not show. Shown on their requests.</p>
      <DataTable
        caption="Notes on people" rows={runbook.people} rowKey={(row) => row.id} empty="No notes on anyone yet."
        columns={[
          { key: 'email', header: 'Person', render: (row) => row.email },
          { key: 'backups', header: 'Backed up by', render: (row) => backupsFor(runbook.backups, row).map((b) => b.productName).join(', ') || <Badge tone="warning">No backup</Badge> },
          { key: 'notes', header: 'Notes', render: (row) => (row.notes ? <span className="pre clamp">{row.notes}</span> : <span className="muted">—</span>) },
          { key: 'updated', header: 'Updated', render: (row) => <span className="muted">{formatDateTime(row.updatedAt)}</span> },
          { key: 'actions', header: 'Actions', render: (row) => (
            <div className="row">
              <Button small onClick={() => setEditing({ person: row })}>Edit<span className="sr-only"> {row.email}</span></Button>
              <Button small variant="quiet" onClick={() => setRemoving(row)}>Remove<span className="sr-only"> {row.email}</span></Button>
            </div>
          ) },
        ]}
      />
      {editing ? <PersonDialog key={editing.person?.id ?? 'new'} companyId={companyId} person={editing.person} backups={runbook.backups} onClose={() => setEditing(null)} /> : null}
      <ConfirmDialog
        open={removing !== null} title={`Remove notes on ${removing?.email ?? ''}?`} confirmLabel="Remove notes" danger busy={remove.busy} error={remove.error}
        onConfirm={() => removing && void remove.run(removing)} onClose={() => setRemoving(null)}
      >
        <p>Their notes and backup marks are deleted. This does not change anything in Microsoft 365.</p>
      </ConfirmDialog>
    </Card>
  );
}

/** The runbook cards on a company's page. */
export function CompanyRunbook({ companyId }: { companyId: string }) {
  const query = useApi<Runbook>(`/admin/companies/${companyId}/runbook`);
  return (
    <QueryState query={query}>
      {(runbook) => (
        <>
          <SetupCard key={`${runbook.setupNotes}\u0000${runbook.m365Tenant ?? ''}`} companyId={companyId} runbook={runbook} />
          <BackupsCard companyId={companyId} runbook={runbook} />
          <PeopleCard companyId={companyId} runbook={runbook} />
          <ChecklistsCard companyId={companyId} runbook={runbook} />
        </>
      )}
    </QueryState>
  );
}
