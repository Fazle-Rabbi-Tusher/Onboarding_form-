// Raise a request from the company's published form. Answers stay in this tab's memory until
// saved as a draft or submitted; nothing is written to browser storage.
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { answerPresent, applyPreset, fieldLabel, validate, walk, type Answers, type FormSchema } from '@shared/forms.ts';
import { useShellSlots } from '../app/slots.tsx';
import { ApiError, api, newKey } from '../lib/api.ts';
import { KIND_HELP, KIND_LABEL, describeError, describeField, formatDateTime, formatLocal } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { AnswerSummary, FormRenderer, type CatalogueItem } from '../forms/FormRenderer.tsx';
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

export const TIMING_LABEL: Record<string, { title: string; help: string; time: string; optional: boolean }> = {
  onboard: { title: 'Start date', help: 'When the new starter needs their account and equipment ready.', time: '09:00', optional: false },
  offboard: { title: 'Access cutoff', help: 'The date and time from which the leaver should no longer have access.', time: '17:00', optional: false },
  change: { title: 'Effective from', help: 'When the change should take effect.', time: '09:00', optional: false },
  purchase: { title: 'Needed by', help: 'Optional. Leave blank if there is no particular date.', time: '09:00', optional: true },
};

/** One screen of the guided form: a visible form section, the timing, or the final review. */
interface Step {
  id: string;
  kind: 'section' | 'when' | 'review';
  title: string;
  sectionId?: string;
  headingId: string;
  fieldIds: string[];
}

const REVIEW_STEP: Step = { id: 'review', kind: 'review', title: 'Review and submit', headingId: 'review-title', fieldIds: [] };

type StepState = 'done' | 'active' | 'problem' | 'todo';

const STEP_STATE_TEXT: Record<StepState, string> = {
  done: 'Done', active: 'Current step', problem: 'Needs attention', todo: 'Not started',
};

interface FocusRequest {
  target: 'heading' | 'summary' | 'field';
  headingId?: string;
  fieldId?: string;
  n: number;
}

function Editor({ detail, draft, kind }: { detail: FormDetail; draft: DraftDetail | null; kind: string }) {
  const session = useSession();
  const slots = useShellSlots();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const schema = detail.form.schema;
  const title = schema.title ?? detail.form.name;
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
  // Which step is showing. The index is a fallback for when the step's section is hidden
  // by a later change of answer.
  const [at, setAt] = useState<{ id: string; index: number }>({ id: '', index: 0 });
  // The furthest step reached; steps up to here can be opened from the stepper. A saved
  // draft has already been through the form, so every step is open.
  const [reached, setReached] = useState(draft ? Number.MAX_SAFE_INTEGER : 0);
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);

  const effectiveLocal = date ? `${date}T${time || '00:00'}` : '';

  const catalogue = useMemo<CatalogueItem[]>(() => (detail.catalogue ?? []).map((item) => {
    const level = stock.data?.products.find((product) => product.id === item.id)?.stock;
    return { ...item, available: level?.available ?? null, status: level?.status };
  }), [detail.catalogue, stock.data]);

  useEffect(() => {
    document.title = `${title} · IC Technology client portal`;
  }, [title]);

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

  // Steps follow the form: one per section that has something visible, then timing, then review.
  const walked = useMemo(() => walk(schema, answers), [schema, answers]);
  const allIssues = useMemo(() => validate(schema, answers).issues, [schema, answers]);
  const steps = useMemo<Step[]>(() => {
    const list: Step[] = [];
    for (const section of schema.sections) {
      const fieldIds = walked.states.filter((state) => state.section.id === section.id && state.visible).map((state) => state.field.id);
      if (fieldIds.length === 0) continue;
      list.push({ id: `section:${section.id}`, kind: 'section', title: section.title, sectionId: section.id, headingId: `section-${section.id}`, fieldIds });
    }
    list.push({ id: 'when', kind: 'when', title: timing.title, headingId: 'timing-title', fieldIds: ['timing'] });
    list.push(REVIEW_STEP);
    return list;
  }, [schema, walked, timing.title]);
  const found = steps.findIndex((step) => step.id === at.id);
  const index = found >= 0 ? found : Math.min(at.index, steps.length - 1);
  const step = steps[index] ?? REVIEW_STEP;
  const whenIndex = steps.findIndex((item) => item.kind === 'when');
  const stepOfField = (fieldId: string): number => steps.findIndex((item) => item.fieldIds.includes(fieldId));

  useEffect(() => {
    if (!focusRequest) return undefined;
    const frame = window.requestAnimationFrame(() => {
      if (focusRequest.target === 'summary' && summary.current) {
        summary.current.focus();
        return;
      }
      if (focusRequest.target === 'field' && focusRequest.fieldId) {
        const control = document.getElementById(`field-${focusRequest.fieldId}`)?.querySelector<HTMLElement>('input, select, textarea, button');
        if (control) {
          control.focus();
          return;
        }
      }
      if (focusRequest.headingId) document.getElementById(focusRequest.headingId)?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusRequest]);

  const goTo = (target: number, focus: Omit<FocusRequest, 'n' | 'headingId'> = { target: 'heading' }): void => {
    const bounded = Math.max(0, Math.min(target, steps.length - 1));
    const next = steps[bounded];
    if (!next) return;
    setAt({ id: next.id, index: bounded });
    setReached((current) => Math.max(current, bounded));
    setFocusRequest((current) => ({ ...focus, headingId: next.headingId, n: (current?.n ?? 0) + 1 }));
  };

  const showProblems = (): void => {
    setFocusRequest((current) => ({ target: 'summary', n: (current?.n ?? 0) + 1 }));
  };

  const whenProblemNow = (): string | null => {
    let problem: string | null = null;
    if (!immediate && !effectiveLocal && !timing.optional) problem = 'required';
    if (!immediate && check && check.status !== 'ok') problem = `time_${check.status}`;
    return problem;
  };

  // Continue checks only this step's questions; the full check still runs at submission.
  const continueStep = (): void => {
    if (step.kind === 'section') {
      const ids = new Set(step.fieldIds);
      const here: Record<string, string> = {};
      for (const issue of validate(schema, answers).issues) {
        if (ids.has(issue.field)) here[issue.field] ??= issue.code;
      }
      setErrors((current) => {
        const next: Record<string, string> = {};
        for (const [fieldId, code] of Object.entries(current)) if (!ids.has(fieldId)) next[fieldId] = code;
        return { ...next, ...here };
      });
      if (Object.keys(here).length > 0) {
        showProblems();
        return;
      }
    } else if (step.kind === 'when') {
      const problem = whenProblemNow();
      setTimeError(problem);
      if (problem) {
        showProblems();
        return;
      }
    }
    goTo(index + 1);
  };

  /** After a failed submission, open the first step that has a problem and show the list. */
  const jumpToProblems = (fieldErrors: Record<string, string>, timeProblem: boolean): void => {
    const first = steps.findIndex((item) => item.kind === 'section' && item.fieldIds.some((id) => id in fieldErrors));
    const target = first >= 0 ? first : timeProblem && whenIndex >= 0 ? whenIndex : index;
    goTo(target, { target: 'summary' });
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
      jumpToProblems(found, whenProblem !== null);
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
        let timeFromServer = false;
        for (const item of error.fields) {
          if (item.field === '_time') {
            timeFromServer = true;
            setTimeError(item.code);
            if (item.offsets?.length) setCheck({ status: 'ambiguous', offsets: item.offsets });
          } else if (item.field === '_form') general.push(item.code);
          else fromServer[item.field] ??= item.code;
        }
        setErrors(fromServer);
        setFormErrors(general);
        jumpToProblems(fromServer, timeFromServer);
        return;
      }
      throw error;
    }
  });

  if (done) {
    return (
      <>
        <PageHeader title="Request saved" eyebrow={KIND_LABEL[kind]} />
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

  // Progress: required questions that are currently shown, plus the date when it is needed.
  const requiredStates = walked.states.filter((state) => state.required && state.field.type !== 'info');
  let total = requiredStates.length;
  let have = requiredStates.filter((state) => answerPresent(walked.clean[state.field.id])).length;
  if (!timing.optional) {
    total += 1;
    if (immediate || effectiveLocal) have += 1;
  }
  const pct = total === 0 ? 100 : Math.round((have / total) * 100);

  const stateOf = (item: Step, at: number): StepState => {
    if (at === index) return 'active';
    if (item.kind === 'section' && item.fieldIds.some((id) => id in errors)) return 'problem';
    if (item.kind === 'when' && timeError) return 'problem';
    if (at > reached || item.kind === 'review') return 'todo';
    if (item.kind === 'section') return allIssues.some((issue) => item.fieldIds.includes(issue.field)) ? 'todo' : 'done';
    return whenProblemNow() === null ? 'done' : 'todo';
  };

  const progress = (
    <span className="stepper-progress">
      <svg className="ring" viewBox="0 0 36 36" aria-hidden="true" focusable="false">
        <circle className="ring-track" cx="18" cy="18" r="15.9155" />
        {pct > 0 ? <circle className="ring-fill" cx="18" cy="18" r="15.9155" pathLength={100} strokeDasharray={`${pct} 100`} /> : null}
      </svg>
      <span className="txt">
        <span className="pct">{pct}%</span>
        <span className="of">{total === 0 ? 'No required details' : `${have} of ${total} required details`}</span>
      </span>
    </span>
  );

  const stepList = (
    <ol className="stepper-list">
      {steps.map((item, position) => {
        const state = stateOf(item, position);
        return (
          <li key={item.id} data-state={state}>
            <button
              type="button" className="stepper-item" aria-current={position === index ? 'step' : undefined}
              disabled={position > reached || busy} onClick={() => {
                slots.closeMenu();
                goTo(position);
              }}
            >
              <span className="stepper-num" aria-hidden="true">{state === 'done' ? '✓' : state === 'problem' ? '!' : position + 1}</span>
              <span>
                <span className="sr-only">Step {position + 1}: </span>
                <span className="stepper-title">{item.title}</span>
                <span className="stepper-state">{STEP_STATE_TEXT[state]}</span>
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );

  const productName = (id: string): string => catalogue.find((item) => item.id === id)?.name ?? 'Unknown product';
  const whenText = immediate
    ? 'Immediately: treated as urgent'
    : effectiveLocal
      ? (check?.status === 'ok' && check.instant ? formatDateTime(check.instant, detail.timeZone) : formatLocal(effectiveLocal, detail.timeZone))
      : timing.optional ? 'No particular date' : 'Not set yet';

  // The numbered steps and the progress ring sit in the dark rail, in place of the main
  // navigation, while a request is being filled in. On a small screen the rail is the menu.
  const stepper = <nav className="stepper" aria-label="Request steps">{stepList}</nav>;
  const rail = (
    <div className="wizrail">
      <Link className="wizrail-exit" to="/">Exit to dashboard</Link>
      <div>
        <p className="wizrail-title">{title}</p>
        <p className="wizrail-desc">{KIND_HELP[kind] ?? ''}</p>
      </div>
      {stepper}
      <div className="wizrail-foot">
        {progress}
        {session.me?.company ? (
          <p className="wizrail-box">
            <span className="k">Raising for</span>
            <span className="v">{session.me.company.name}</span>
          </p>
        ) : null}
      </div>
    </div>
  );
  // The same words are read out from the line beside the buttons, so this copy is visual only.
  const barStep = <span className="barstep" aria-hidden="true">Step <strong>{index + 1}</strong> of {steps.length} · {step.title}</span>;

  // Shown once, on the first screen: the form's introduction and the position profiles.
  const lead = index === 0 ? (
    <>
      {schema.intro ? <p className="stepnote">{schema.intro}</p> : null}
      {schema.presets && schema.presets.length > 0 ? (
        <div className="stepaside">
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
        </div>
      ) : null}
    </>
  ) : null;

  return (
    <>
      {slots.rail ? createPortal(rail, slots.rail) : null}
      {slots.bar ? createPortal(barStep, slots.bar) : null}
      <div className="wizard">
        {slots.rail ? null : stepper}
        <form className="wizard-body" noValidate onSubmit={(event) => {
          event.preventDefault();
          if (step.kind === 'review') void submit.run();
          else continueStep();
        }}>
          <h1 className="step-eyebrow" id="page-title" tabIndex={-1}>{title}</h1>
          {draft?.stale ? <Banner tone="warning"><p>This form was updated after your draft was saved. Your answers were kept where the questions still exist. Check each section before submitting.</p></Banner> : null}
          <div ref={summary} tabIndex={-1}>
            {problemCount > 0 ? (
              <Banner tone="danger" title={`${problemCount} thing${problemCount === 1 ? '' : 's'} to fix before this can be submitted`}>
                <ul>
                  {Object.entries(errors).map(([fieldId, code]) => (
                    <li key={fieldId}><a href={`#field-${fieldId}`} onClick={(event) => {
                      const target = stepOfField(fieldId);
                      if (target < 0) return;
                      event.preventDefault();
                      goTo(target, { target: 'field', fieldId });
                    }}>{fieldLabel(schema, fieldId)}</a>: {describeField(code)}</li>
                  ))}
                  {timeError ? <li><a href="#field-timing" onClick={(event) => {
                    if (whenIndex < 0) return;
                    event.preventDefault();
                    goTo(whenIndex, { target: 'field', fieldId: 'timing' });
                  }}>{timing.title}</a>: {describeField(timeError)}</li> : null}
                  {formErrors.map((code) => <li key={code}>{describeField(code)}</li>)}
                </ul>
              </Banner>
            ) : null}
          </div>

          {step.kind === 'section' && step.sectionId ? (
            <FormRenderer schema={schema} answers={answers} errors={errors} catalogue={catalogue} canSearchEmployees={detail.canSearchEmployees} disabled={busy} onlySection={step.sectionId} lead={lead} onChange={change} />
          ) : null}

          {step.kind === 'when' ? (
            <section className="stepscreen" id="field-timing" aria-labelledby="timing-title">
              <h2 id="timing-title" className="step-title" tabIndex={-1}>{timing.title}</h2>
              <p className="step-desc">{timing.help} Times are in {detail.timeZone.replace(/_/g, ' ')} time.</p>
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
                <div className="fieldgrid">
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
                  options={check.offsets.map((value, position) => ({ value, label: `${position === 0 ? 'The first' : 'The second'} (UTC${value})` }))}
                  onChange={(value) => setOffset(value || null)}
                />
              ) : null}
              {!immediate && check?.status === 'nonexistent' ? <Banner tone="danger"><p>{describeField('time_nonexistent')}</p></Banner> : null}
              {!immediate && check?.status === 'ok' && check.instant ? <p className="muted small" role="status">Understood as {formatDateTime(check.instant, detail.timeZone)} (UTC{check.offset}).</p> : null}
            </section>
          ) : null}

          {step.kind === 'review' ? (
            <section className="stepscreen" aria-labelledby="review-title">
              <h2 id="review-title" className="step-title" tabIndex={-1}>Check your answers</h2>
              <p className="step-desc">Nothing is sent until you choose Submit for approval. Use Edit to change a section; your other answers are kept.</p>
              {steps.map((item, position) => {
                if (item.kind !== 'section') return null;
                const section = schema.sections.find((entry) => entry.id === item.sectionId);
                if (!section) return null;
                const answered = section.fields.some((field) => field.type !== 'info' && field.id in walked.clean);
                return (
                  <div key={item.id} className="reviewblock">
                    <div className="reviewhead">
                      <h3>{section.title}</h3>
                      <Button small variant="quiet" disabled={busy} onClick={() => goTo(position)}>Edit<span className="sr-only"> {section.title}</span></Button>
                    </div>
                    <div className="reviewbody">
                      {answered
                        ? <AnswerSummary schema={{ ...schema, sections: [section] }} answers={walked.clean} productName={productName} hideTitles />
                        : <p className="muted">No answers given.</p>}
                    </div>
                  </div>
                );
              })}
              <div className="reviewblock">
                <div className="reviewhead">
                  <h3>{timing.title}</h3>
                  {whenIndex >= 0 ? <Button small variant="quiet" disabled={busy} onClick={() => goTo(whenIndex)}>Edit<span className="sr-only"> {timing.title}</span></Button> : null}
                </div>
                <div className="reviewbody"><p>{whenText}</p></div>
              </div>
            </section>
          ) : null}

          {submit.error ? <Banner tone="danger"><p>{describeError(submit.error)}</p></Banner> : null}
          {saveDraft.error ? <Banner tone="danger"><p>{describeError(saveDraft.error)}</p></Banner> : null}
          <div className="stepnav">
            <div className="stepnav-back">
              {index > 0 ? <Button className="btn-back" disabled={busy} onClick={() => goTo(index - 1)}>Back</Button> : null}
            </div>
            <div className="stepnav-status">
              <p className="stepcount">Step <strong>{index + 1}</strong> of {steps.length}</p>
              <p className="stepsaved" role="status">
                {savedAt ? `Draft saved ${formatDateTime(savedAt, detail.timeZone)}.` : saved ? 'Editing a saved draft.' : 'Not saved yet.'}{dirty ? ' You have unsaved changes.' : ''}
              </p>
            </div>
            <div className="stepnav-go">
              {session.can('draft.manage') ? <Button busy={saveDraft.busy} disabled={submit.busy} onClick={() => void saveDraft.run()}>Save draft</Button> : null}
              {step.kind === 'review'
                ? <Button type="submit" variant="primary" busy={submit.busy} disabled={saveDraft.busy}>Submit for approval</Button>
                : <Button type="submit" variant="primary" className="btn-arrow" disabled={busy}>Continue</Button>}
            </div>
          </div>
        </form>
      </div>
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
