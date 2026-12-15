// The company's employee directory: who requests can be about. Search only; nothing is listed
// in bulk.
import { useState } from 'react';
import { api } from '../lib/api.ts';
import { describeError } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { Banner, Button, Card, DataTable, Dialog, PageHeader, SelectField, StateBadge, TextField } from '../ui/index.tsx';
import { ActionError, fieldErrors, useCommand, type EmployeeHit } from './work/common.tsx';

const STATES = [
  { value: 'pending_start', label: 'Starting soon' }, { value: 'active', label: 'Active' },
  { value: 'leaving', label: 'Leaving' }, { value: 'left', label: 'Left' },
];
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@.]{2,24}$/;

function EmployeeDialog({ employee, onClose, onSaved }: { employee: EmployeeHit | null; onClose(): void; onSaved(name: string): void }) {
  const [form, setForm] = useState({
    employeeRef: employee?.employeeRef ?? '', givenName: employee?.givenName ?? '', familyName: employee?.familyName ?? '',
    workEmail: employee?.workEmail ?? '', jobTitle: employee?.jobTitle ?? '', department: employee?.department ?? '', state: employee?.state ?? 'active',
  });
  const [local, setLocal] = useState<Record<string, string>>({});
  const set = (patch: Partial<typeof form>): void => setForm((current) => ({ ...current, ...patch }));
  const save = useCommand(async () => {
    const issues: Record<string, string> = {};
    if (!form.employeeRef.trim()) issues.employeeRef = 'Enter the employee number or reference.';
    if (!form.givenName.trim()) issues.givenName = 'Enter the first name.';
    if (!form.familyName.trim()) issues.familyName = 'Enter the last name.';
    if (form.workEmail.trim() && !EMAIL.test(form.workEmail.trim())) issues.workEmail = 'Enter a valid email address.';
    setLocal(issues);
    if (Object.keys(issues).length > 0) return;
    await api.post('/employees', {
      ...(employee ? { id: employee.id } : {}),
      employeeRef: form.employeeRef.trim(), givenName: form.givenName.trim(), familyName: form.familyName.trim(),
      workEmail: form.workEmail.trim().toLowerCase() || null, jobTitle: form.jobTitle.trim() || null, department: form.department.trim() || null,
      state: form.state, expectedVersion: employee?.version ?? 0,
    });
    onSaved(`${form.givenName.trim()} ${form.familyName.trim()}`);
  });
  const server = fieldErrors(save.error);
  const err = (name: string): string | undefined => local[name] ?? server[name];
  return (
    <Dialog open title={employee ? `Edit ${employee.name}` : 'Add an employee'} onClose={onClose} footer={<>
      <Button onClick={onClose} disabled={save.busy}>Cancel</Button>
      <Button variant="primary" busy={save.busy} onClick={() => void save.run()}>Save</Button>
    </>}>
      <p className="muted small">This updates the portal’s directory only. It does not create or change any Microsoft account.</p>
      <TextField label="Employee number or reference" required value={form.employeeRef} maxLength={40} autoComplete="off" onChange={(employeeRef) => set({ employeeRef })} error={err('employeeRef')} />
      <div className="grid-2">
        <TextField label="First name" required value={form.givenName} maxLength={80} autoComplete="off" onChange={(givenName) => set({ givenName })} error={err('givenName')} />
        <TextField label="Last name" required value={form.familyName} maxLength={80} autoComplete="off" onChange={(familyName) => set({ familyName })} error={err('familyName')} />
      </div>
      <TextField label="Work email (optional)" type="email" value={form.workEmail} maxLength={254} autoComplete="off" onChange={(workEmail) => set({ workEmail })} error={err('workEmail')} />
      <div className="grid-2">
        <TextField label="Job title (optional)" value={form.jobTitle} maxLength={120} onChange={(jobTitle) => set({ jobTitle })} error={err('jobTitle')} />
        <TextField label="Department (optional)" value={form.department} maxLength={120} onChange={(department) => set({ department })} error={err('department')} />
      </div>
      <SelectField label="Status" value={form.state} options={STATES} onChange={(state) => set({ state })} error={err('state')} />
      <ActionError error={Object.keys(server).length > 0 ? null : save.error} />
    </Dialog>
  );
}

export function Employees() {
  const session = useSession();
  const canManage = session.can('employee.manage');
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<EmployeeHit | 'new' | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const search = useApi<{ employees: EmployeeHit[] }>(query.length >= 2 ? '/employees' : null, { query });
  return (
    <>
      <PageHeader title="Employee directory" actions={canManage ? <Button variant="primary" onClick={() => setEditing('new')}>Add employee</Button> : undefined}>
        Search for a person by name, employee number or work email. Up to ten matches are shown.
      </PageHeader>
      <div className="stack">
        <form className="toolbar" role="search" onSubmit={(event) => {
          event.preventDefault();
          setQuery(text.trim());
        }}>
          <TextField label="Search" value={text} onChange={setText} maxLength={80} autoComplete="off" error={text.trim().length === 1 && query === text.trim() ? 'Type at least two characters.' : undefined} />
          <Button type="submit" disabled={text.trim().length < 2}>Search</Button>
        </form>
        {saved ? <Banner tone="success" live><p>{saved} was saved.</p></Banner> : null}
        {query.length < 2 ? <Card><p className="muted">Type at least two characters and search.</p></Card>
          : search.isPending ? <Card><p role="status">Searching…</p></Card>
            : search.isError ? <Banner tone="danger"><p>{describeError(search.error)}</p></Banner>
              : (
                <DataTable caption={`Employees matching ${query}`} rows={search.data.employees} rowKey={(e) => e.id} empty="No matching employee." columns={[
                  { key: 'name', header: 'Name', render: (e) => e.name },
                  { key: 'ref', header: 'Employee number', render: (e) => e.employeeRef },
                  { key: 'title', header: 'Job title', render: (e) => e.jobTitle ?? '—' },
                  { key: 'dept', header: 'Department', render: (e) => e.department ?? '—' },
                  { key: 'email', header: 'Work email', render: (e) => e.workEmail ?? '—' },
                  { key: 'state', header: 'Status', render: (e) => <StateBadge state={e.state === 'left' ? 'disabled' : e.state === 'active' ? 'active' : 'pending'} label={STATES.find((s) => s.value === e.state)?.label ?? e.state ?? '—'} /> },
                  ...(canManage ? [{ key: 'edit', header: 'Action', render: (e: EmployeeHit) => <Button small onClick={() => setEditing(e)}>Edit<span className="sr-only"> {e.name}</span></Button> }] : []),
                ]} />
              )}
      </div>
      {editing ? (
        <EmployeeDialog
          employee={editing === 'new' ? null : editing} onClose={() => setEditing(null)}
          onSaved={(name) => {
            setEditing(null);
            setSaved(name);
          }}
        />
      ) : null}
    </>
  );
}
