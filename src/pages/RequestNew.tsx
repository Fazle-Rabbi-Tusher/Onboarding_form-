// Raise a request from the company's published form. Answers stay in this tab's memory until
// saved as a draft or submitted; nothing is written to browser storage.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { applyPreset, fieldLabel, validate, type Answers, type FormSchema } from '@shared/forms.ts';
import { ApiError, api, newKey } from '../lib/api.ts';
import { KIND_LABEL, describeError, describeField, formatDateTime } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { FormRenderer, type CatalogueItem } from '../forms/FormRenderer.tsx';
import { Banner, Button, Card, CheckField, PageHeader, QueryState, SelectField, TextField, useAction } from '../ui/index.tsx';

interface FormsList {
  forms: Array<{ id: string; kind: string; name: string; publishedVersion: number | null }>;
}

export interface FormDetail {
  form: { id: string; kind: string; name: string; version: number; state: string; publishedVersion: number | null; schema: FormSchema; schemaHash: string; note: string | null; rowVersion: number };
  timeZone: string;
  externalForwardingAllowed: boolean;
  canSearchEmployees: boolean;
  catalogue: Array<{ id: string; name: string; vendor: string; category: string; model: string; requestable: boolean }> | null;
}

interface StockList {
  products: Array<{ id: string; stock: { available: number | null; status: string } }>;
}

interface DraftDetail {
  draftId: string;
  kind: string;
  formId: string;
  formVersion: number;
  answers: Answers;
  timing: { immediate?: boolean; effectiveLocal?: string; offset?: string } | null;
  version: number;
  stale: boolean;
}

interface Submitted {
  id: string;
  reference: string;
  state: string;
  urgent: boolean;
}

interface TimeCheck {
  status: 'ok' | 'ambiguous' | 'nonexistent' | 'invalid' | 'offset_mismatch';
  offsets?: string[];
  instant?: string;
  offset?: string;
}

const TIMING_LABEL: Record<string, { title: string; help: string; time: string; optional: boolean }> = {
  onboard: { title: 'Start date', help: 'When the new starter needs their account and equipment ready.', time: '09:00', optional: false },
  offboard: { title: 'Access cutoff', help: 'The date and time from which the leaver should no longer have access.', time: '17:00', optional: false },
  change: { title: 'Effective from', help: 'When the change should take effect.', time: '09:00', optional: false },
  purchase: { title: 'Needed by', help: 'Optional. Leave blank if there is no particular date.', time: '09:00', optional: true },
};

function Editor({ detail, draft, kind }: { detail: FormDetail; draft: DraftDetail | null; kind: string }) {
  const session = useSession();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const schema = detail.form.schema;
  const timing = TIMING_LABEL[kind] ?? { title: 'Effective from', help: '', time: '09:00', optional: false };
  const canStock = session.can('stock.read.aggregate');
  const stock = useApi<StockList>(canStock ? '/stock' : null);

  const [answers, setAnswers] = useState<Answers>(() => draft?.answers ?? {});
  const [immediate, setImmediate] = useState(draft?.timing?.immediate === true);
  const [date, setDate] = useState(draft?.timing?.effectiveLocal?.slice(0, 10) ?? '');
  const [time, setTime] = useState(draft?.timing?.effectiveLocal?.slice(11, 16) || timing.time);
  const [offset, setOffset] = useState<string | null>(draft?.timing?.offset ?? null);
  const [check, setCheck] = useState<TimeCheck | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const [timeError, setTimeError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ id: string; version: number } | null>(draft ? { id: draft.draftId, version: draft.version } : null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [done, setDone] = useState<Submitted | null>(null);
  const [preset, setPreset] = useState('');
  const intent = useRef<{ key: string; payload: string } | null>(null);
  const summary = useRef<HTMLDivElement>(null);

  const effectiveLocal = date ? `${date}T${time || '00:00'}` : '';

  const catalogue = useMemo<CatalogueItem[]>(() => (detail.catalogue ?? []).map((item) => {
    const level = stock.data?.products.find((product) => product.id === item.id)?.stock;
    return { ...item, available: level?.available ?? null, status: level?.status };
  }), [detail.catalogue, stock.data]);

  // Warn before leaving with unsaved answers. Nothing is stored for later by the browser.
  useEffect(() => {
    if (!dirty || done) return undefined;
    const warn = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, done]);

  // Ask the server what the local time means, so daylight-saving gaps and repeats are caught
  // before submission. The server's answer is the only one that counts.
  useEffect(() => {
    if (immediate || !date || !/^\d{2}:\d{2}$/.test(time)) {
      setCheck(null);
      return undefined;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      api.post<TimeCheck>('/time/resolve', { effectiveLocal: `${date}T${time}`, ...(offset ? { offset } : {}) }, { signal: controller.signal })
        .then((result) => {
          setCheck(result);
          if (result.status === 'ok') setTimeError(null);
        })
        .catch(() => setCheck(null));
    }, 400);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [immediate, date, time, offset]);

  const change = (fieldId: string, value: unknown): void => {
    setDirty(true);
    setAnswers((current) => {
      const next = { ...current };
      if (value === undefined) delete next[fieldId];
      else next[fieldId] = value;
      return next;
    });
    setErrors((current) => {
      if (!(fieldId in current)) return current;
      const next = { ...current };
      delete next[fieldId];
      return next;
    });
  };

  const timingPayload = (): Record<string, unknown> => ({
    ...(immediate ? { immediate: true } : {}),
    ...(!immediate && effectiveLocal ? { effectiveLocal } : {}),
    ...(!immediate && effectiveLocal && offset ? { offset } : {}),
  });

  const showProblems = (): void => {
    window.requestAnimationFrame(() => summary.current?.focus());
  };

  const saveDraft = useAction(async () => {
    const { clean } = validate(schema, answers);
    const result = await api.post<{ draftId: string; version: number; updatedAt: string }>('/drafts', {
      ...(saved ? { draftId: saved.id } : {}), formId: detail.form.id, formVersion: detail.form.version,
      answers: clean, timing: timingPayload(), expectedVersion: saved?.version ?? 0,
    });
    setSaved({ id: result.draftId, version: result.version });
    setSavedAt(result.updatedAt);
    setDirty(false);
    await queryClient.invalidateQueries({ queryKey: ['api'] });
  });

  const submit = useAction(async () => {
    const { clean, issues } = validate(schema, answers);
    const found: Record<string, string> = {};
    for (const issue of issues) found[issue.field] ??= issue.code;
    let whenProblem: string | null = null;
    if (!immediate && !effectiveLocal && !timing.optional) whenProblem = 'required';
    if (!immediate && check && check.status !== 'ok') whenProblem = `time_${check.status}`;
    setErrors(found);
    setFormErrors([]);
    setTimeError(whenProblem);
    if (issues.length > 0 || whenProblem) {
      showProblems();
      return;
    }
    const payload = { kind, formId: detail.form.id, formVersion: detail.form.version, answers: clean, ...(saved ? { draftId: saved.id } : {}), ...timingPayload() };
    // One key per distinct submission: an identical retry is recognised as the same request;
    // a corrected one is a new attempt.
    const text = JSON.stringify(payload);
    if (!intent.current || intent.current.payload !== text) intent.current = { key: newKey(), payload: text };
    try {
      const result = await api.post<Submitted>('/requests', payload, { key: intent.current.key });
      setDirty(false);
      setDone(result);
      await queryClient.invalidateQueries({ queryKey: ['api'] });
    } catch (error) {
      if (error instanceof ApiError && error.status === 422 && error.fields.length > 0) {
        const fromServer: Record<string, string> = {};
        const general: string[] = [];
        for (const item of error.fields) {
          if (item.field === '_time') {
            setTimeError(item.code);
            if (item.offsets?.length) setCheck({ status: 'ambiguous', offsets: item.offsets });
          } else if (item.field === '_form') general.push(item.code);
          else fromServer[item.field] ??= item.code;
        }
        setErrors(fromServer);
        setFormErrors(general);
        showProblems();
        return;
      }
      throw error;
    }
  });

  if (done) {
    return (
      <>
        <PageHeader title="Request saved" />
        <Card>
          <p className="saved" role="status">Saved · {done.reference} · Awaiting approval</p>
          {kind === 'offboard' ? (
            <Banner tone="warning" title="This has not disconnected anyone">
              <p>The request is recorded and waiting for approval. IC Technology removes access at the cutoff after it is approved, and confirms each step here.</p>
              {done.urgent && session.me?.company?.emergencyProcedure ? <p><strong>Urgent cutoff:</strong> {session.me.company.emergencyProcedure}</p> : null}
            </Banner>
          ) : (
            <p>Your request has been recorded and sent for approval. IC Technology actions it once it is approved. You can follow progress from the request page.</p>
          )}
          <div className="row">
            <Button variant="primary" onClick={() => void navigate(`/requests/${done.id}`)}>View request</Button>
            <Link className="btn btn-secondary" to="/requests">All my requests</Link>
          </div>
        </Card>
      </>
    );
  }

  const problemCount = Object.keys(errors).length + formErrors.length + (timeError ? 1 : 0);
  const busy = submit.busy || saveDraft.busy;

  return (
    <>
      <PageHeader title={schema.title ?? detail.form.name}>{schema.intro}</PageHeader>
      {draft?.stale ? <Banner tone="warning"><p>This form was updated after your draft was saved. Your answers were kept where the questions still exist. Check each section before submitting.</p></Banner> : null}
      <form className="stack" noValidate onSubmit={(event) => {
        event.preventDefault();
        void submit.run();
      }}>
        <div ref={summary} tabIndex={-1}>
          {problemCount > 0 ? (
            <Banner tone="danger" title={`${problemCount} thing${problemCount === 1 ? '' : 's'} to fix before this can be submitted`}>
              <ul>
                {Object.entries(errors).map(([fieldId, code]) => (
                  <li key={fieldId}><a href={`#field-${fieldId}`}>{fieldLabel(schema, fieldId)}</a>: {describeField(code)}</li>
                ))}
                {timeError ? <li><a href="#field-timing">{timing.title}</a>: {describeField(timeError)}</li> : null}
                {formErrors.map((code) => <li key={code}>{describeField(code)}</li>)}
              </ul>
            </Banner>
          ) : null}
        </div>

        {schema.presets && schema.presets.length > 0 ? (
          <section className="formsection stack-s">
            <h2>Position profile</h2>
            <SelectField
              label="Start from a position profile" value={preset} placeholder="No profile"
              help="Fills in the usual software and access for that position. You can change anything afterwards."
              options={schema.presets.map((item) => ({ value: item.id, label: item.label }))}
              onChange={(value) => {
                setPreset(value);
                if (value) {
                  setAnswers((current) => applyPreset(schema, current, value));
                  setDirty(true);
                }
              }}
            />
          </section>
        ) : null}

        <FormRenderer schema={schema} answers={answers} errors={errors} catalogue={catalogue} canSearchEmployees={detail.canSearchEmployees} disabled={busy} onChange={change} />

        <section className="formsection stack" id="field-timing" aria-labelledby="timing-title">
          <h2 id="timing-title">{timing.title}</h2>
          <p className="muted">{timing.help} Times are in {detail.timeZone.replace(/_/g, ' ')} time.</p>
          {kind === 'offboard' ? (
            <CheckField
              label="Leaving immediately: treat as urgent" checked={immediate} disabled={busy}
              help="Uses the time the server receives this request. IC Technology is alerted straight away."
              onChange={(value) => {
                setImmediate(value);
                setDirty(true);
                setTimeError(null);
              }}
            />
          ) : null}
          {immediate ? (
            <Banner tone="warning" title="Submitting this form does not disconnect anyone">
              <p>It records the request and alerts IC Technology. {session.me?.company?.emergencyProcedure ?? 'For an urgent cutoff also phone IC Technology.'}</p>
            </Banner>
          ) : (
            <div className="grid-3">
              <TextField label="Date" type="date" value={date} required={!timing.optional} disabled={busy} error={timeError ? describeField(timeError) : null} onChange={(value) => {
                setDate(value);
                setOffset(null);
                setDirty(true);
              }} />
              <TextField label="Time" type="time" value={time} disabled={busy} onChange={(value) => {
                setTime(value);
                setOffset(null);
                setDirty(true);
              }} />
            </div>
          )}
          {!immediate && check?.status === 'ambiguous' && check.offsets ? (
            <SelectField
              label="This time happens twice that day. Which one do you mean?" value={offset ?? ''} placeholder="Choose…" required
              options={check.offsets.map((value, index) => ({ value, label: `${index === 0 ? 'The first' : 'The second'} (UTC${value})` }))}
              onChange={(value) => setOffset(value || null)}
            />
          ) : null}
          {!immediate && check?.status === 'nonexistent' ? <Banner tone="danger"><p>{describeField('time_nonexistent')}</p></Banner> : null}
          {!immediate && check?.status === 'ok' && check.instant ? <p className="muted small" role="status">Understood as {formatDateTime(check.instant, detail.timeZone)} (UTC{check.offset}).</p> : null}
        </section>

        {submit.error ? <Banner tone="danger"><p>{describeError(submit.error)}</p></Banner> : null}
        {saveDraft.error ? <Banner tone="danger"><p>{describeError(saveDraft.error)}</p></Banner> : null}
        <div className="sticky-actions row row-between">
          <span className="muted small" role="status">
            {savedAt ? `Draft saved ${formatDateTime(savedAt, detail.timeZone)}.` : saved ? 'Editing a saved draft.' : 'Not saved yet.'}{dirty ? ' You have unsaved changes.' : ''}
          </span>
          <span className="row">
            {session.can('draft.manage') ? <Button busy={saveDraft.busy} disabled={submit.busy} onClick={() => void saveDraft.run()}>Save draft</Button> : null}
            <Button type="submit" variant="primary" busy={submit.busy} disabled={saveDraft.busy}>Submit for approval</Button>
          </span>
        </div>
      </form>
    </>
  );
}

export function RequestNew() {
  const { kind = '' } = useParams();
  const [params] = useSearchParams();
  const draftId = params.get('draft');
  const forms = useApi<FormsList>('/forms');
  const entry = forms.data?.forms.find((form) => form.kind === kind && form.publishedVersion !== null);
  const detail = useApi<FormDetail>(entry ? `/forms/${entry.id}` : null);
  const draft = useApi<DraftDetail>(draftId && /^[0-9a-f-]{36}$/.test(draftId) ? `/drafts/${draftId}` : null);

  if (!(kind in KIND_LABEL)) {
    return <><PageHeader title="Request type not found" /><Card><p>That request type does not exist. <Link to="/">Back to the dashboard</Link>.</p></Card></>;
  }
  return (
    <QueryState query={forms}>
      {() => (!entry ? (
        <>
          <PageHeader title={KIND_LABEL[kind] ?? 'New request'} />
          <Banner tone="warning"><p>Your company does not have a published {(KIND_LABEL[kind] ?? '').toLowerCase()} form yet. Ask your company administrator or IC Technology to publish one.</p></Banner>
        </>
      ) : (
        <QueryState query={detail}>
          {(form) => (draftId && draft.isPending ? <Card><p>Loading your draft…</p></Card>
            : draftId && draft.isError ? (
              <Banner tone="danger"><p>{describeError(draft.error)} <Link to={`/requests/new/${kind}`}>Start a new {(KIND_LABEL[kind] ?? 'request').toLowerCase()} instead</Link>.</p></Banner>
            ) : <Editor key={`${form.form.id}:${form.form.version}:${draft.data?.draftId ?? 'new'}`} detail={form} draft={draft.data ?? null} kind={kind} />)}
        </QueryState>
      ))}
    </QueryState>
  );
}
