// Company forms: the list, and a safe builder with a live preview. Publishing creates a new
// version; requests already raised keep the version they were made with.
import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { applyPreset, type Answers, type FormSchema } from '@shared/forms.ts';
import { ApiError, api } from '../lib/api.ts';
import { KIND_LABEL, formatDateTime, sentence } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { FormRenderer, type CatalogueItem } from '../forms/FormRenderer.tsx';
import {
  Badge, Banner, Button, Card, ConfirmDialog, DataTable, PageHeader, QueryState, SelectField, StateBadge, TextAreaField, TextField,
} from '../ui/index.tsx';
import type { FormDetail } from './RequestNew.tsx';
import { ActionError, useCommand, useIntentKey } from './work/common.tsx';
import { PresetsEditor, SCHEMA_ERRORS, SectionsEditor, cleanSchema, localProblems } from './work/formBuilder.tsx';

interface FormVersion {
  note: string | null;
  state: string;
  version: number;
  publishedAt: string | null;
}

interface FormEntry {
  id: string;
  kind: string;
  name: string;
  versions: FormVersion[];
  publishedAt: string | null;
  draftVersion: number | null;
  publishedVersion: number | null;
}

interface FormsList {
  forms: FormEntry[];
  canManage: boolean;
  missingKinds: string[];
}

export function FormsAdmin() {
  const session = useSession();
  const zone = session.me?.company?.timeZone;
  const query = useApi<FormsList>('/forms');
  const [created, setCreated] = useState<number | null>(null);
  const install = useCommand(async () => {
    const result = await api.post<{ created: number }>('/forms/blueprints', {});
    setCreated(result.created);
  });
  return (
    <>
      <PageHeader title="Forms">The questions people answer when they raise a request. Each form is versioned; changes go live only when published.</PageHeader>
      <QueryState query={query}>
        {(data) => (
          <div className="stack">
            {data.missingKinds.length > 0 ? (
              <Card title="Starter forms">
                <p>Missing: {data.missingKinds.map((kind) => KIND_LABEL[kind] ?? kind).join(', ')}. Create them from IC Technology’s reviewed starter forms. They arrive as drafts for you to check and publish.</p>
                <ActionError error={install.error} />
                <Button variant="primary" busy={install.busy} onClick={() => void install.run()}>Create starter forms</Button>
              </Card>
            ) : null}
            {created !== null ? <Banner tone="success" live><p>{created} starter form{created === 1 ? '' : 's'} created as drafts.</p></Banner> : null}
            <DataTable caption="Forms" rows={data.forms} rowKey={(form) => form.id} empty="No forms yet." columns={[
              { key: 'name', header: 'Form', render: (form) => <Link to={`/forms/${form.id}`}>{form.name}</Link> },
              { key: 'kind', header: 'Request type', render: (form) => KIND_LABEL[form.kind] ?? form.kind },
              { key: 'live', header: 'Live version', render: (form) => (form.publishedVersion ? `Version ${form.publishedVersion} · ${formatDateTime(form.publishedAt, zone)}` : <Badge tone="warning">Not published</Badge>) },
              { key: 'draft', header: 'Draft', render: (form) => (form.draftVersion ? <Badge tone="info">Draft version {form.draftVersion}</Badge> : '—') },
              { key: 'edit', header: 'Action', render: (form) => <Link className="btn btn-secondary btn-small" to={`/forms/${form.id}`}>{form.draftVersion ? 'Continue editing' : 'Edit'}<span className="sr-only"> {form.name}</span></Link> },
            ]} />
          </div>
        )}
      </QueryState>
    </>
  );
}

function schemaError(error: unknown): string | null {
  if (error instanceof ApiError && error.status === 422 && error.detail && SCHEMA_ERRORS[error.detail]) return SCHEMA_ERRORS[error.detail] as string;
  if (error instanceof ApiError && error.status === 422 && error.detail && error.detail !== 'validation') return `The form is not valid (${sentence(error.detail)}).`;
  return null;
}

function SaveError({ error }: { error: unknown }) {
  const text = schemaError(error);
  if (text) return <Banner tone="danger" title="The form was not saved"><p>{text}</p></Banner>;
  return <ActionError error={error} />;
}

function Builder({ entry, detail, message, setMessage }: { entry: FormEntry; detail: FormDetail; message: string | null; setMessage(text: string | null): void }) {
  const original = detail.form.schema;
  const isDraft = detail.form.state === 'draft';
  const [schema, setSchema] = useState<FormSchema>(() => structuredClone(original));
  const [answers, setAnswers] = useState<Answers>({});
  const [preset, setPreset] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [publishing, setPublishing] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [rollbackFrom, setRollbackFrom] = useState('');
  const publishKey = useIntentKey();
  const dirty = useMemo(() => JSON.stringify(cleanSchema(schema)) !== JSON.stringify(original), [schema, original]);
  const catalogue = useMemo<CatalogueItem[]>(() => (detail.catalogue ?? []).map((item) => ({ ...item })), [detail.catalogue]);

  const save = useCommand(async () => {
    const found = localProblems(schema);
    setProblems(found);
    setMessage(null);
    if (found.length > 0) return;
    await api.post(`/forms/${entry.id}/draft`, { schema: cleanSchema(schema), expectedVersion: isDraft ? detail.form.rowVersion : 0 });
    setMessage('Draft saved. Check the preview, then publish when ready.');
  });
  const publish = useCommand(async () => {
    const payload = { version: detail.form.version, schemaHash: detail.form.schemaHash };
    await api.post(`/forms/${entry.id}/publish`, payload, { key: publishKey.keyFor(payload) });
    publishKey.clear();
    setPublishing(false);
    setMessage(`Version ${detail.form.version} is now live. New requests use it; existing requests keep their version.`);
  });
  const discard = useCommand(async () => {
    await api.post(`/forms/${entry.id}/discard`, {});
    setDiscarding(false);
    setMessage('Draft discarded.');
  });
  const rollback = useCommand(async () => {
    await api.post(`/forms/${entry.id}/rollback`, { fromVersion: Number(rollbackFrom) });
    setMessage(`A new draft was started from version ${rollbackFrom}.`);
  });
  const earlier = entry.versions.filter((v) => v.state !== 'draft' && v.version !== entry.publishedVersion);
  const busy = save.busy || publish.busy || discard.busy || rollback.busy;

  return (
    <>
      <PageHeader title={`${entry.name} form`} actions={<Link to="/forms">All forms</Link>}>
        {KIND_LABEL[entry.kind] ?? entry.kind} · {isDraft ? `Editing draft version ${detail.form.version}` : `Version ${detail.form.version} is live. Saving creates a new draft.`}
      </PageHeader>
      <div className="stack">
        {message ? <Banner tone="success" live><p>{message}</p></Banner> : null}
        {problems.length > 0 ? (
          <Banner tone="danger" title="Fix these before saving">
            <ul>{problems.map((text) => <li key={text}>{text}</li>)}</ul>
          </Banner>
        ) : null}
        <SaveError error={save.error} />
        <ActionError error={rollback.error} />

        <div className="sticky-actions row row-between">
          <span className="muted small" role="status">{dirty ? 'You have unsaved changes.' : isDraft ? 'Draft saved.' : 'No changes.'}</span>
          <span className="row">
            {isDraft ? <Button variant="danger" disabled={busy} onClick={() => setDiscarding(true)}>Discard draft</Button> : null}
            <Button busy={save.busy} disabled={busy || !dirty} onClick={() => void save.run()}>Save draft</Button>
            {isDraft ? <Button variant="primary" disabled={busy || dirty} onClick={() => setPublishing(true)}>Publish</Button> : null}
          </span>
        </div>
        {isDraft && dirty ? <p className="muted small">Save the draft before publishing; what is published is exactly what was saved.</p> : null}

        <div className="grid-2">
          <div className="stack">
            <Card title="Title and introduction">
              <TextField label="Form title" value={schema.title ?? ''} maxLength={120} disabled={busy} onChange={(title) => {
                const next: FormSchema = { ...schema, title };
                if (!title) delete next.title;
                setSchema(next);
              }} />
              <TextAreaField label="Introduction (optional)" value={schema.intro ?? ''} maxLength={600} disabled={busy} onChange={(intro) => {
                const next: FormSchema = { ...schema, intro };
                if (!intro) delete next.intro;
                setSchema(next);
              }} />
              <p className="muted small">Never ask for passwords, codes or tokens. The portal refuses questions that look like they do.</p>
            </Card>
            <Card title="Sections and questions">
              <SectionsEditor schema={schema} onChange={setSchema} disabled={busy} />
            </Card>
            <Card title="Position presets">
              <PresetsEditor schema={schema} catalogue={detail.catalogue ?? []} onChange={setSchema} disabled={busy} />
            </Card>
          </div>
          <div className="stack">
            <Card title="Live preview">
              <p className="muted small">This is how the form looks to someone raising a request. Answers here are not saved.</p>
              {schema.presets?.length ? (
                <SelectField label="Try a position preset" value={preset} placeholder="No preset" options={schema.presets.map((p) => ({ value: p.id, label: p.label }))}
                  onChange={(value) => {
                    setPreset(value);
                    if (value) setAnswers((current) => applyPreset(cleanSchema(schema), current, value));
                  }} />
              ) : null}
              {schema.title ? <h2>{schema.title}</h2> : null}
              {schema.intro ? <p>{schema.intro}</p> : null}
              <FormRenderer
                schema={schema} answers={answers} errors={{}} catalogue={catalogue} canSearchEmployees={false}
                onChange={(fieldId, value) => setAnswers((current) => {
                  const next = { ...current };
                  if (value === undefined) delete next[fieldId];
                  else next[fieldId] = value;
                  return next;
                })}
              />
              <Button small variant="quiet" onClick={() => setAnswers({})}>Clear preview answers</Button>
            </Card>
            <Card title="Versions">
              <DataTable caption="Form versions" rows={entry.versions} rowKey={(v) => String(v.version)} columns={[
                { key: 'v', header: 'Version', numeric: true, render: (v) => v.version },
                { key: 'state', header: 'State', render: (v) => <StateBadge state={v.state === 'published' ? 'active' : v.state} label={sentence(v.state)} /> },
                { key: 'note', header: 'Note', render: (v) => v.note ?? '—' },
              ]} />
              {earlier.length > 0 ? (
                <div className="stack-s">
                  <SelectField label="Start a new draft from an earlier version" value={rollbackFrom} placeholder="Choose a version…" disabled={busy || entry.draftVersion !== null}
                    help={entry.draftVersion !== null ? 'Publish or discard the current draft first.' : 'The copy becomes a draft; nothing changes until it is published.'}
                    options={earlier.map((v) => ({ value: String(v.version), label: `Version ${v.version}${v.note ? ` (${v.note})` : ''}` }))} onChange={setRollbackFrom} />
                  <Button disabled={!rollbackFrom || entry.draftVersion !== null} busy={rollback.busy} onClick={() => void rollback.run()}>Copy into a draft</Button>
                </div>
              ) : null}
            </Card>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={publishing} title={`Publish version ${detail.form.version}?`} confirmLabel="Publish" busy={publish.busy}
        onConfirm={() => void publish.run()} onClose={() => {
          setPublishing(false);
          publish.reset();
        }}
      >
        <p>New requests will use this version straight away. Requests already raised keep the version they were made with. You may be asked for a fresh authenticator code.</p>
        <SaveError error={publish.error} />
      </ConfirmDialog>
      <ConfirmDialog
        open={discarding} title="Discard this draft?" confirmLabel="Discard draft" danger busy={discard.busy}
        onConfirm={() => void discard.run()} onClose={() => {
          setDiscarding(false);
          discard.reset();
        }}
      >
        <p>The draft and all its unpublished changes are removed. The live version is not affected.</p>
        <ActionError error={discard.error} />
      </ConfirmDialog>
    </>
  );
}

export function FormEditor() {
  const { id = '' } = useParams();
  const list = useApi<FormsList>('/forms');
  const [message, setMessage] = useState<string | null>(null);
  const entry = list.data?.forms.find((form) => form.id === id);
  const version = entry ? entry.draftVersion ?? entry.publishedVersion ?? entry.versions[entry.versions.length - 1]?.version ?? null : null;
  const detail = useApi<FormDetail>(entry && version !== null ? `/forms/${id}` : null, version !== null ? { version } : undefined);
  return (
    <QueryState query={list}>
      {() => (!entry ? (
        <><PageHeader title="Form not found" /><Card><p>That form does not exist. <Link to="/forms">Back to forms</Link>.</p></Card></>
      ) : (
        <QueryState query={detail}>
          {(form) => <Builder key={`${form.form.id}:${form.form.version}:${form.form.rowVersion}`} entry={entry} detail={form} message={message} setMessage={setMessage} />}
        </QueryState>
      ))}
    </QueryState>
  );
}
