// Raise a request, one short step at a time. Answers stay in this tab's memory until they are
// submitted; nothing is written to browser storage. Submitting emails the helpdesk.
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate, useParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { FORMS, isKind } from '@shared/catalog.ts';
import { answerPresent, fieldLabel, validate, walk, type Answers, type FormSchema } from '@shared/forms.ts';
import { useShellSlots } from '../app/slots.tsx';
import { AnswerSummary, FormSection, fieldMessage, type Licence } from '../forms/FormRenderer.tsx';
import { ApiError, api } from '../lib/api.ts';
import { describeError } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { Banner, Button, Card, PageHeader, QueryState, useAction } from '../ui/index.tsx';

interface Submitted {
  id: string;
  reference: string;
  emailStatus: 'sent' | 'failed' | 'pending';
}

/** One screen: a section of the form, or the final review. */
interface Step {
  id: string;
  title: string;
  sectionId: string | null;
  headingId: string;
  fieldIds: string[];
}

type StepState = 'done' | 'active' | 'problem' | 'todo';

const STEP_STATE_TEXT: Record<StepState, string> = { done: 'Done', active: 'Current step', problem: 'Needs attention', todo: 'Not started' };

interface FocusRequest {
  target: 'heading' | 'summary' | 'field';
  headingId?: string;
  fieldId?: string;
  n: number;
}

function Editor({ schema, licences }: { schema: FormSchema; licences: Licence[] }) {
  const session = useSession();
  const slots = useShellSlots();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [answers, setAnswers] = useState<Answers>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [dirty, setDirty] = useState(false);
  const [done, setDone] = useState<Submitted | null>(null);
  const summary = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ id: string; index: number }>({ id: '', index: 0 });
  // The furthest step reached; steps up to here can be opened from the step list.
  const [reached, setReached] = useState(0);
  const [focusRequest, setFocusRequest] = useState<FocusRequest | null>(null);

  useEffect(() => {
    document.title = `${schema.title} · IC Technology client portal`;
  }, [schema.title]);

  // Warn before leaving with answers that have not been submitted.
  useEffect(() => {
    if (!dirty || done) return undefined;
    const warn = (event: BeforeUnloadEvent): void => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, done]);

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

  const walked = useMemo(() => walk(schema, answers), [schema, answers]);
  const allIssues = useMemo(() => validate(schema, answers).issues, [schema, answers]);
  const steps = useMemo<Step[]>(() => [
    ...schema.sections.map((section) => ({
      id: `section:${section.id}`, title: section.title, sectionId: section.id, headingId: `section-${section.id}`,
      fieldIds: walked.states.filter((state) => state.section.id === section.id && state.visible).map((state) => state.field.id),
    })),
    { id: 'review', title: 'Review and submit', sectionId: null, headingId: 'review-title', fieldIds: [] },
  ], [schema, walked]);
  const found = steps.findIndex((step) => step.id === at.id);
  const index = found >= 0 ? found : Math.min(at.index, steps.length - 1);
  const step = steps[index] as Step;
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

  // Continue checks only this step's questions; everything is checked again at submission.
  const continueStep = (): void => {
    const ids = new Set(step.fieldIds);
    const here: Record<string, string> = {};
    for (const issue of allIssues) if (ids.has(issue.field)) here[issue.field] ??= issue.code;
    setErrors((current) => {
      const next: Record<string, string> = {};
      for (const [fieldId, code] of Object.entries(current)) if (!ids.has(fieldId)) next[fieldId] = code;
      return { ...next, ...here };
    });
    if (Object.keys(here).length > 0) {
      setFocusRequest((current) => ({ target: 'summary', n: (current?.n ?? 0) + 1 }));
      return;
    }
    goTo(index + 1);
  };

  const jumpToProblems = (fieldErrors: Record<string, string>): void => {
    const first = steps.findIndex((item) => item.fieldIds.some((id) => id in fieldErrors));
    goTo(first >= 0 ? first : index, { target: 'summary' });
  };

  const submit = useAction(async () => {
    const { clean, issues } = validate(schema, answers);
    const local: Record<string, string> = {};
    for (const issue of issues) local[issue.field] ??= issue.code;
    setErrors(local);
    if (issues.length > 0) {
      jumpToProblems(local);
      return;
    }
    try {
      const result = await api.post<Submitted>('/requests', { kind: schema.kind, answers: clean });
      setDirty(false);
      setDone(result);
      await queryClient.invalidateQueries({ queryKey: ['api'] });
    } catch (error) {
      if (error instanceof ApiError && error.status === 422 && error.fields.length > 0) {
        const fromServer: Record<string, string> = {};
        for (const item of error.fields) fromServer[item.field.replace(/^answers\./, '')] ??= item.code;
        setErrors(fromServer);
        // Seat counts may have changed under us: show the latest.
        await queryClient.invalidateQueries({ queryKey: ['api', '/licences'] });
        jumpToProblems(fromServer);
        return;
      }
      throw error;
    }
  });

  if (done) {
    return (
      <>
        <PageHeader title="Request sent" eyebrow={schema.title} />
        <Card>
          <p className="saved" role="status">{done.reference} · {done.emailStatus === 'sent' ? 'Sent to the IC Technology helpdesk' : 'Saved, not yet emailed'}</p>
          {done.emailStatus === 'sent'
            ? <p>The helpdesk has your request, and a copy is in your inbox. IC Technology will reply to {session.me?.email}.</p>
            : <Banner tone="warning"><p>Your request is saved, but the email to the helpdesk did not go. Open the request to send it again.</p></Banner>}
          {schema.kind === 'offboard' ? (
            <Banner tone="warning" title="This has not disconnected anyone yet">
              <p>IC Technology removes access as the request asks. For an urgent cutoff, also phone IC Technology.</p>
            </Banner>
          ) : null}
          <div className="row">
            <Button variant="primary" onClick={() => void navigate(`/requests/${done.id}`)}>View request</Button>
            <Link className="btn btn-secondary" to="/">Back to the dashboard</Link>
          </div>
        </Card>
      </>
    );
  }

  const problemCount = Object.keys(errors).length;
  const busy = submit.busy;

  const requiredStates = walked.states.filter((state) => state.required && state.field.type !== 'info');
  const total = requiredStates.length;
  const have = requiredStates.filter((state) => answerPresent(walked.clean[state.field.id])).length;
  const pct = total === 0 ? 100 : Math.round((have / total) * 100);

  const stateOf = (item: Step, position: number): StepState => {
    if (position === index) return 'active';
    if (item.fieldIds.some((id) => id in errors)) return 'problem';
    if (position > reached || item.sectionId === null) return 'todo';
    return allIssues.some((issue) => item.fieldIds.includes(issue.field)) ? 'todo' : 'done';
  };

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

  const stepper = <nav className="stepper" aria-label="Request steps">{stepList}</nav>;
  const rail = (
    <div className="wizrail">
      <Link className="wizrail-exit" to="/">Exit to dashboard</Link>
      <div>
        <p className="wizrail-title">{schema.title}</p>
        <p className="wizrail-desc">{schema.summary}</p>
      </div>
      {stepper}
      <div className="wizrail-foot">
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
  const lead = index === 0 && schema.intro ? <p className="stepnote">{schema.intro}</p> : null;
  const licenceName = (id: string): string => licences.find((item) => item.id === id)?.name ?? 'Unknown licence';

  return (
    <>
      {slots.rail ? createPortal(rail, slots.rail) : null}
      {slots.bar ? createPortal(barStep, slots.bar) : null}
      <div className="wizard">
        {slots.rail ? null : stepper}
        <form className="wizard-body" noValidate onSubmit={(event) => {
          event.preventDefault();
          if (step.sectionId === null) void submit.run();
          else continueStep();
        }}>
          <h1 className="step-eyebrow" id="page-title" tabIndex={-1}>{schema.title}</h1>
          <div ref={summary} tabIndex={-1} className="stepsummary">
            {problemCount > 0 ? (
              <Banner tone="danger" title={`${problemCount} thing${problemCount === 1 ? '' : 's'} to fix before this can be sent`}>
                <ul>
                  {Object.entries(errors).map(([fieldId, code]) => (
                    <li key={fieldId}><a href={`#field-${fieldId}`} onClick={(event) => {
                      const target = stepOfField(fieldId);
                      if (target < 0) return;
                      event.preventDefault();
                      goTo(target, { target: 'field', fieldId });
                    }}>{fieldLabel(schema, fieldId)}</a>: {fieldMessage(schema.sections.flatMap((item) => item.fields).find((item) => item.id === fieldId), code)}</li>
                  ))}
                </ul>
              </Banner>
            ) : null}
          </div>

          {step.sectionId !== null ? (
            <FormSection schema={schema} answers={answers} errors={errors} licences={licences} disabled={busy} section={step.sectionId} lead={lead} onChange={change} />
          ) : (
            <section className="stepscreen" aria-labelledby="review-title">
              <h2 id="review-title" className="step-title" tabIndex={-1}>Check your answers</h2>
              <p className="step-desc">Nothing is sent until you choose Send to helpdesk. Use Edit to change a section; your other answers are kept.</p>
              {steps.map((item, position) => {
                if (item.sectionId === null) return null;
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
                        ? <AnswerSummary schema={{ ...schema, sections: [section] }} answers={walked.clean} licenceName={licenceName} hideTitles />
                        : <p className="muted">No answers given.</p>}
                    </div>
                  </div>
                );
              })}
            </section>
          )}

          {submit.error ? <Banner tone="danger"><p>{describeError(submit.error)}</p></Banner> : null}
          <div className="stepnav">
            <div className="stepnav-back">
              {index > 0 ? <Button className="btn-back" disabled={busy} onClick={() => goTo(index - 1)}>Back</Button> : null}
            </div>
            <div className="stepnav-status">
              <p className="stepcount">Step <strong>{index + 1}</strong> of {steps.length}</p>
              <p className="stepsaved">{dirty ? 'Not sent yet.' : 'Nothing entered yet.'}</p>
            </div>
            <div className="stepnav-go">
              {step.sectionId === null
                ? <Button type="submit" variant="primary" busy={busy}>Send to helpdesk</Button>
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
  const licences = useApi<{ licences: Licence[] }>(isKind(kind) ? '/licences' : null);
  if (!isKind(kind)) {
    return <><PageHeader title="Request type not found" /><Card><p>That request type does not exist. <Link to="/">Back to the dashboard</Link>.</p></Card></>;
  }
  return (
    <QueryState query={licences}>
      {(data) => <Editor key={kind} schema={FORMS[kind]} licences={data.licences} />}
    </QueryState>
  );
}
