// One request: what was asked, who approved it, the work done and the helpdesk ticket.
// Every action shown here is one the server said this person may take right now.
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { fieldLabel, validate, type Answers } from '@shared/forms.ts';
import { ApiError, api } from '../lib/api.ts';
import { KIND_LABEL, STATE_LABEL, describeField, formatDateTime, formatLocal, sentence } from '../lib/format.ts';
import { useApi } from '../lib/query.ts';
import { useSession } from '../lib/session.tsx';
import { AnswerSummary, FormRenderer, type CatalogueItem } from '../forms/FormRenderer.tsx';
import {
  Badge, Banner, Button, Card, CheckField, ConfirmDialog, DataTable, PageHeader, QueryState, SelectField, StateBadge, TextAreaField, TextField,
  type Column,
} from '../ui/index.tsx';
import { TIMING_LABEL, type FormDetail } from './RequestNew.tsx';
import { RequestFlags } from './shared.tsx';
import { ActionError, useCommand, useIntentKey } from './work/common.tsx';
import { FilesCard, TaskCard, TicketCard } from './work/requestParts.tsx';
import type { RequestDetailData } from './work/requestTypes.ts';

const STOCK_STATE: Record<string, string> = {
  none: '—', pending: 'Held once approved', reserved: 'Seat held', short: 'No seat free', unverified: 'Availability not verified',
  not_tracked: 'No seat limit', converted: 'Assigned', released: 'Released', pending_return: 'Awaiting return', returned: 'Returned',
  unowned: 'No holder found',
};
const LINE_KIND: Record<string, string> = {
  software: 'Software', licence_return: 'Licence return', access_add: 'Add access', access_remove: 'Remove access', purchase: 'Purchase',
};
const CANCEL_REASONS = [
  { value: 'no_longer_required', label: 'No longer required' },
  { value: 'entered_in_error', label: 'Entered in error' },
  { value: 'details_changed', label: 'Details changed (a corrected request will be raised)' },
  { value: 'duplicate', label: 'Duplicate of another request' },
  { value: 'other', label: 'Other' },
];

type Line = RequestDetailData['lines'][number];

// The server checks the change reason against this length; the gateway allows a little more.
const CHANGE_REASON_MAX = 300;

/**
 * Change the answers of a request the viewer raised. The form is the company's currently
 * published version, pre-filled with this revision's answers. Sending creates a new revision:
 * earlier approvals no longer apply. The server decides whether this is allowed.
 */
function ReviseForm({ data, onDone, onCancel }: { data: RequestDetailData; onDone(message: string): void; onCancel(): void }) {
  const form = useApi<FormDetail>(`/forms/${data.form.id}`);
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    headingRef.current?.focus();
  }, []);
  return (
    <section className="formsection stack" aria-labelledby="revise-title">
      <h2 id="revise-title" ref={headingRef} tabIndex={-1}>Revise {data.request.reference}</h2>
      <p className="muted">Change the answers below and say what changed. Sending creates revision {data.request.revision + 1}: any approval already given no longer applies, so the request goes back for approval.</p>
      <QueryState query={form}>
        {(detail) => <ReviseEditor key={`${detail.form.id}:${detail.form.version}`} data={data} detail={detail} onDone={onDone} onCancel={onCancel} />}
      </QueryState>
      {form.isError ? <div className="row"><Button onClick={onCancel}>Close</Button></div> : null}
    </section>
  );
}

function ReviseEditor({ data, detail, onDone, onCancel }: {
  data: RequestDetailData; detail: FormDetail; onDone(message: string): void; onCancel(): void;
}) {
  const { request } = data;
  const schema = detail.form.schema;
  const timing = TIMING_LABEL[request.kind] ?? { title: 'Effective from', help: '', time: '09:00', optional: false };
  const originalLocal = request.immediate ? '' : (request.effectiveLocal ?? '').slice(0, 16);
  const [answers, setAnswers] = useState<Answers>(() => data.answers ?? {});
  const [immediate, setImmediate] = useState(request.kind === 'offboard' && request.immediate);
  const [date, setDate] = useState(originalLocal.slice(0, 10));
  const [time, setTime] = useState(originalLocal.slice(11, 16) || timing.time);
  const [offsets, setOffsets] = useState<string[] | null>(null);
  const [offset, setOffset] = useState('');
  const [changeReason, setChangeReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [timeError, setTimeError] = useState<string | null>(null);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [formErrors, setFormErrors] = useState<string[]>([]);
  const summary = useRef<HTMLDivElement>(null);
  const intent = useIntentKey();
  const catalogue: CatalogueItem[] = detail.catalogue ?? [];
  const effectiveLocal = date ? `${date}T${time || '00:00'}` : '';

  const change = (fieldId: string, value: unknown): void => {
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
  const changeTime = (): void => {
    setTimeError(null);
    setOffsets(null);
    setOffset('');
  };
  const showProblems = (): void => {
    window.requestAnimationFrame(() => summary.current?.focus());
  };

  const send = useCommand(async () => {
    const { clean, issues } = validate(schema, answers);
    const found: Record<string, string> = {};
    for (const issue of issues) found[issue.field] ??= issue.code;
    const reason = changeReason.trim();
    const whenProblem = !immediate && !effectiveLocal && !timing.optional ? 'required' : null;
    setErrors(found);
    setFormErrors([]);
    setTimeError(whenProblem);
    setReasonError(reason ? null : 'Say what changed, so approvers can see why.');
    if (issues.length > 0 || whenProblem || !reason) {
      showProblems();
      return;
    }
    // The original offset still disambiguates the original local time; a new time is
    // resolved afresh by the server, which asks if it happens twice.
    const keepOffset = !immediate && effectiveLocal === originalLocal && request.utcOffset ? request.utcOffset : null;
    const chosenOffset = !immediate && offset ? offset : keepOffset;
    const payload = {
      expectedRevision: request.revision,
      changeReason: reason,
      formVersion: detail.form.version,
      answers: clean,
      ...(immediate ? { immediate: true } : {}),
      ...(!immediate && effectiveLocal ? { effectiveLocal } : {}),
      ...(!immediate && effectiveLocal && request.timeZone ? { timeZone: request.timeZone } : {}),
      ...(!immediate && effectiveLocal && chosenOffset ? { offset: chosenOffset } : {}),
    };
    try {
      const result = await api.post<{ revision?: number }>(`/requests/${request.id}/revise`, payload, { key: intent.keyFor(payload) });
      intent.clear();
      onDone(`Your changes were saved as revision ${result.revision ?? request.revision + 1}. Earlier approvals no longer apply, so the request is waiting for approval again.`);
    } catch (error) {
      if (error instanceof ApiError && error.status === 422 && error.fields.length > 0) {
        const fromServer: Record<string, string> = {};
        const general: string[] = [];
        for (const item of error.fields) {
          if (item.field === '_time') {
            setTimeError(item.code);
            if (item.offsets?.length) setOffsets(item.offsets);
          } else if (item.field === '_form' || item.field === 'changeReason') general.push(item.code);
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

  const problemCount = Object.keys(errors).length + formErrors.length + (timeError ? 1 : 0) + (reasonError ? 1 : 0);
  const busy = send.busy;

  return (
    <form className="stack" noValidate onSubmit={(event) => {
      event.preventDefault();
      void send.run();
    }}>
      {detail.form.version !== data.form.version ? (
        <Banner tone="warning"><p>The form was updated after this request was raised. Your answers were kept where the questions still exist. Check each section before sending.</p></Banner>
      ) : null}
      <div ref={summary} tabIndex={-1}>
        {problemCount > 0 ? (
          <Banner tone="danger" title={`${problemCount} thing${problemCount === 1 ? '' : 's'} to fix before this can be sent`}>
            <ul>
              {Object.entries(errors).map(([fieldId, code]) => (
                <li key={fieldId}><a href={`#field-${fieldId}`}>{fieldLabel(schema, fieldId)}</a>: {describeField(code)}</li>
              ))}
              {timeError ? <li><a href="#field-revise-timing">{timing.title}</a>: {describeField(timeError)}</li> : null}
              {reasonError ? <li><a href="#field-revise-reason">What changed</a>: {reasonError}</li> : null}
              {formErrors.map((code) => <li key={code}>{describeField(code)}</li>)}
            </ul>
          </Banner>
        ) : null}
      </div>

      <FormRenderer schema={schema} answers={answers} errors={errors} catalogue={catalogue} canSearchEmployees={detail.canSearchEmployees} disabled={busy} onChange={change} />

      <section className="formsection stack" id="field-revise-timing" aria-labelledby="revise-timing-title">
        <h2 id="revise-timing-title">{timing.title}</h2>
        <p className="muted">{timing.help} Times are in {(request.timeZone ?? detail.timeZone).replace(/_/g, ' ')} time.</p>
        {request.kind === 'offboard' ? (
          <CheckField
            label="Leaving immediately: treat as urgent" checked={immediate} disabled={busy}
            help="Uses the time the server receives this change. IC Technology is alerted straight away."
            onChange={(value) => {
              setImmediate(value);
              changeTime();
            }}
          />
        ) : null}
        {immediate ? null : (
          <div className="grid-3">
            <TextField label="Date" type="date" value={date} required={!timing.optional} disabled={busy} error={timeError ? describeField(timeError) : null} onChange={(value) => {
              setDate(value);
              changeTime();
            }} />
            <TextField label="Time" type="time" value={time} disabled={busy} onChange={(value) => {
              setTime(value);
              changeTime();
            }} />
          </div>
        )}
        {!immediate && offsets ? (
          <SelectField
            label="This time happens twice that day. Which one do you mean?" value={offset} placeholder="Choose…" required
            options={offsets.map((value, position) => ({ value, label: `${position === 0 ? 'The first' : 'The second'} (UTC${value})` }))}
            onChange={(value) => {
              setOffset(value);
              setTimeError(null);
            }}
          />
        ) : null}
      </section>

      <div id="field-revise-reason">
        <TextAreaField
          label="What changed" required value={changeReason} maxLength={CHANGE_REASON_MAX} disabled={busy}
          help="Approvers see this next to the new revision."
          onChange={(value) => {
            setChangeReason(value);
            setReasonError(null);
          }} error={reasonError}
        />
      </div>

      <ActionError error={send.error} />
      <div className="row">
        <Button type="submit" variant="primary" busy={busy}>Send revision for approval</Button>
        <Button disabled={busy} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  );
}

function Actions({ data }: { data: RequestDetailData }) {
  const { can, request } = data;
  const [deciding, setDeciding] = useState<'approve' | 'reject' | null>(null);
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [reasonCode, setReasonCode] = useState('');
  const [reviewing, setReviewing] = useState<'approve' | 'reject' | null>(null);
  const [confirmComplete, setConfirmComplete] = useState(false);
  const [revising, setRevising] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const intent = useIntentKey();
  const stopRevising = (message?: string): void => {
    setRevising(false);
    if (message) setDone(message);
    // Focus goes back to where the person started, once the form has gone.
    window.requestAnimationFrame(() => document.getElementById('revise-open')?.focus());
  };
  const close = (): void => {
    setDeciding(null);
    setCancelling(false);
    setReviewing(null);
    setConfirmComplete(false);
    setReasonError(null);
  };

  const decide = useCommand(async () => {
    const text = reason.trim();
    if (deciding === 'reject' && !text) {
      setReasonError('Give a reason so the requester knows what to change.');
      return;
    }
    const payload = { decision: deciding, revision: request.revision, ...(text ? { reason: text } : {}) };
    await api.post(`/requests/${request.id}/decide`, payload, { key: intent.keyFor(payload) });
    intent.clear();
    setDone(deciding === 'approve' ? 'Your approval was recorded.' : 'The request was rejected.');
    setReason('');
    close();
  });
  const simple = useCommand(async (path: string, message: string, keyed: boolean) => {
    if (keyed) {
      await api.post(`/requests/${request.id}/${path}`, {}, { key: intent.keyFor({ path, revision: request.revision }) });
      intent.clear();
    } else {
      await api.post(`/requests/${request.id}/${path}`, {});
    }
    setDone(message);
    close();
  });
  const cancel = useCommand(async () => {
    const payload = { reasonCode };
    await api.post(`/requests/${request.id}/cancel`, payload, { key: intent.keyFor({ cancel: reasonCode }) });
    intent.clear();
    setDone(request.state === 'in_progress' ? 'Cancellation was requested. It will be reviewed because work has started.' : 'The request was cancelled.');
    close();
  });
  const review = useCommand(async () => {
    const payload = { decision: reviewing, revision: request.revision };
    await api.post(`/requests/${request.id}/cancel-review`, payload, { key: intent.keyFor({ review: payload }) });
    intent.clear();
    setDone(reviewing === 'approve' ? 'Cancellation approved.' : 'Cancellation declined. Work continues.');
    close();
  });

  const shortLines = data.lines.some((line) => line.stockState === 'short');
  const any = can.decide || can.acknowledge || can.start || can.complete || can.cancel || can.cancelReview || ((can.work || can.decide) && shortLines) || can.revise;
  if (!any && !done) return null;
  const errors = [decide.error, simple.error, cancel.error, review.error].find(Boolean);

  return (
    <Card title="What you can do">
      {done ? <Banner tone="success" live><p>{done}</p></Banner> : null}
      {!deciding && !cancelling && !reviewing && !confirmComplete ? <ActionError error={errors} /> : null}
      <div className="row">
        {can.decide ? <>
          <Button variant="primary" onClick={() => setDeciding('approve')}>Approve</Button>
          <Button variant="danger" onClick={() => setDeciding('reject')}>Reject</Button>
        </> : null}
        {can.acknowledge ? <Button variant="primary" busy={simple.busy} onClick={() => void simple.run('acknowledge', 'Urgent request acknowledged.', false)}>Acknowledge urgent request</Button> : null}
        {can.start ? <Button variant="primary" busy={simple.busy} onClick={() => void simple.run('start', 'Work started. You are now the assignee.', true)}>Start work</Button> : null}
        {(can.work || can.decide) && shortLines ? <Button busy={simple.busy} onClick={() => void simple.run('stock-retry', 'Stock was checked again.', false)}>Re-check stock</Button> : null}
        {can.complete ? <Button variant="primary" onClick={() => setConfirmComplete(true)}>Complete request</Button> : null}
        {can.cancelReview ? <>
          <Button variant="primary" onClick={() => setReviewing('approve')}>Approve cancellation</Button>
          <Button onClick={() => setReviewing('reject')}>Decline cancellation</Button>
        </> : null}
        {can.revise && !revising ? (
          <Button id="revise-open" onClick={() => {
            setDone(null);
            setRevising(true);
          }}>Revise request</Button>
        ) : null}
        {can.cancel ? <Button variant="danger" onClick={() => setCancelling(true)}>Cancel request</Button> : null}
      </div>
      {can.revise && revising ? <ReviseForm data={data} onDone={(message) => stopRevising(message)} onCancel={() => stopRevising()} /> : null}

      <ConfirmDialog
        open={deciding !== null} title={deciding === 'approve' ? `Approve ${request.reference}` : `Reject ${request.reference}`}
        confirmLabel={deciding === 'approve' ? 'Approve' : 'Reject'} danger={deciding === 'reject'} busy={decide.busy}
        onConfirm={() => void decide.run()} onClose={() => {
          close();
          decide.reset();
        }}
      >
        <p>You are deciding revision {request.revision}. {deciding === 'approve' ? 'IC Technology will action the request once every required approval is given.' : 'The requester will see your reason.'}</p>
        <TextAreaField
          label={deciding === 'reject' ? 'Reason' : 'Comment (optional)'} required={deciding === 'reject'} value={reason} maxLength={500}
          onChange={(value) => {
            setReason(value);
            setReasonError(null);
          }} error={reasonError}
        />
        <p className="muted small">You may be asked for a fresh authenticator code.</p>
        <ActionError error={decide.error} />
      </ConfirmDialog>

      <ConfirmDialog
        open={cancelling} title={`Cancel ${request.reference}`} confirmLabel={request.state === 'in_progress' ? 'Ask for cancellation' : 'Cancel request'}
        danger busy={cancel.busy}
        onConfirm={() => {
          if (reasonCode) void cancel.run();
          else setReasonError('Choose a reason.');
        }}
        onClose={() => {
          close();
          cancel.reset();
        }}
      >
        {request.state === 'in_progress' ? <p>Work has already started, so this asks for a cancellation review. Work pauses until it is decided.</p> : <p>The request will be closed and no work will be done.</p>}
        <SelectField label="Reason" required value={reasonCode} placeholder="Choose…" options={CANCEL_REASONS} error={reasonError} onChange={(value) => {
          setReasonCode(value);
          setReasonError(null);
        }} />
        <ActionError error={cancel.error} />
      </ConfirmDialog>

      <ConfirmDialog
        open={reviewing !== null} title={reviewing === 'approve' ? 'Approve the cancellation' : 'Decline the cancellation'}
        confirmLabel={reviewing === 'approve' ? 'Approve cancellation' : 'Decline cancellation'} danger={reviewing === 'approve'}
        busy={review.busy} onConfirm={() => void review.run()} onClose={() => {
          close();
          review.reset();
        }}
      >
        <p>{reviewing === 'approve'
          ? 'The request will be cancelled. Any work already done may need corrective tasks, which are listed afterwards.'
          : 'The request stays open and work continues.'}</p>
        <ActionError error={review.error} />
      </ConfirmDialog>

      <ConfirmDialog
        open={confirmComplete} title={`Complete ${request.reference}`} confirmLabel="Complete request" busy={simple.busy}
        onConfirm={() => void simple.run('complete', 'The request was completed.', true)} onClose={() => {
          close();
          simple.reset();
        }}
      >
        <p>Every task has a verified outcome. Completing closes the request and tells the requester.</p>
        <ActionError error={simple.error} />
      </ConfirmDialog>
    </Card>
  );
}

function Detail({ data }: { data: RequestDetailData }) {
  const session = useSession();
  const zone = session.me?.company?.timeZone;
  const { request, ticket } = data;
  const productName = (id: string): string => data.lines.find((line) => line.productId === id)?.productName ?? 'Product';
  const lineColumns: Column<Line>[] = [
    { key: 'kind', header: 'Type', render: (line) => LINE_KIND[line.kind] ?? sentence(line.kind) },
    { key: 'item', header: 'Item', render: (line) => line.productName ?? line.resourceLabel ?? '—' },
    { key: 'qty', header: 'Quantity', numeric: true, render: (line) => line.quantity },
    { key: 'stock', header: 'Seat', render: (line) => (line.stockState === 'short'
      ? <Badge tone="danger">No seat free</Badge>
      : line.stockState === 'unverified' ? <Badge tone="warning">Availability not verified</Badge> : STOCK_STATE[line.stockState] ?? sentence(line.stockState)) },
  ];
  const kind = KIND_LABEL[request.kind] ?? request.kind;
  const leaver = request.kind === 'offboard';

  return (
    <>
      <PageHeader title={`${request.reference} · ${kind}`}>
        {request.subjectLabel ?? data.subject?.name ?? ''}
      </PageHeader>
      <div className="stack">
        <p className="row">
          <span className="saved">{request.reference}</span><span aria-hidden="true">·</span><span>{kind}</span><span aria-hidden="true">·</span>
          <RequestFlags row={request} />
        </p>

        {leaver && request.accessRemovalUnconfirmed ? (
          <Banner tone="danger" title="Access removal is not yet confirmed">
            <p>Raising this request did not disconnect anyone. Access stays in place until IC Technology removes it and records each step here.</p>
            {data.emergencyProcedure ? <p><strong>If access must stop now:</strong> {data.emergencyProcedure}</p> : null}
          </Banner>
        ) : null}
        {!leaver && request.urgent && data.emergencyProcedure ? <Banner tone="warning" title="Urgent request"><p>{data.emergencyProcedure}</p></Banner> : null}
        {ticket.pendingMarker ? <Banner tone="warning" title="Pending approval · Do not action"><p>The helpdesk ticket exists only so IC Technology can see what is coming. Nothing is done until this request is approved.</p></Banner> : null}
        {request.subjectUnresolved ? <Banner tone="warning"><p>The person this request is about has not been matched to the directory yet. The identification task must be finished before other work.</p></Banner> : null}
        {request.urgent && !request.acknowledgedAt && request.acknowledgeDueAt ? (
          <Banner tone="warning"><p>Urgent: IC Technology is due to acknowledge this by {formatDateTime(request.acknowledgeDueAt, zone)}{request.escalatedAt ? ' and it has been escalated' : ''}.</p></Banner>
        ) : null}

        <Actions data={data} />

        <Card title="Summary">
          <dl className="dl">
            <div className="dl-row"><dt>Status</dt><dd>{STATE_LABEL[request.state] ?? sentence(request.state)}</dd></div>
            <div className="dl-row"><dt>Requested by</dt><dd>{request.createdByName ?? '—'}</dd></div>
            <div className="dl-row"><dt>Submitted</dt><dd>{formatDateTime(request.submittedAt, zone)}</dd></div>
            <div className="dl-row"><dt>{leaver ? 'Access cutoff' : 'Effective'}</dt><dd>{request.immediate ? 'Immediately (urgent)' : formatLocal(request.effectiveLocal, request.timeZone, request.utcOffset)}</dd></div>
            {data.subject ? <div className="dl-row"><dt>Person</dt><dd>{data.subject.name} ({data.subject.employeeRef}{data.subject.jobTitle ? `, ${data.subject.jobTitle}` : ''})</dd></div> : null}
            <div className="dl-row"><dt>Revision</dt><dd>{request.revision}</dd></div>
            <div className="dl-row"><dt>Assigned to</dt><dd>{request.assigneeName ?? 'Not yet assigned'}</dd></div>
            <div className="dl-row"><dt>Helpdesk ticket</dt><dd>{ticket.externalRef ?? sentence(ticket.state === 'none' ? 'no ticket yet' : ticket.state)}</dd></div>
            {request.acknowledgedAt ? <div className="dl-row"><dt>Acknowledged</dt><dd>{formatDateTime(request.acknowledgedAt, zone)}</dd></div> : null}
            {request.completedAt ? <div className="dl-row"><dt>Completed</dt><dd>{formatDateTime(request.completedAt, zone)}</dd></div> : null}
            {request.cancelledAt ? <div className="dl-row"><dt>Cancelled</dt><dd>{formatDateTime(request.cancelledAt, zone)}</dd></div> : null}
            {request.sensitiveForwarding ? <div className="dl-row"><dt>Mail forwarding</dt><dd>Forwards outside the company</dd></div> : null}
          </dl>
        </Card>

        {data.taskSummary.total > 0 || data.tasks ? <TaskCard data={data} /> : null}

        <Card title={`What was asked${data.form.name ? ` (${data.form.name}, form version ${data.form.version})` : ''}`}>
          {data.form.schema && data.answers ? <AnswerSummary schema={data.form.schema} answers={data.answers} productName={productName} /> : <p className="muted">The answers are not available to you.</p>}
        </Card>

        {data.lines.length > 0 ? (
          <Card title="Items and access">
            <DataTable caption="Request lines" columns={lineColumns} rows={data.lines} rowKey={(line) => String(line.lineNo)} attention={(line) => line.stockState === 'short'} />
          </Card>
        ) : null}

        <Card title="Approvals">
          {data.requirements.length === 0 ? <p className="muted">No approvals recorded as needed yet.</p> : (
            <ul className="checklist">
              {data.requirements.map((item) => (
                <li key={item.authority}>
                  <span className={`tick ${item.satisfiedAt ? 'yes' : 'no'}`}>{item.satisfiedAt ? '✓ Given' : '✗ Needed'}</span>
                  <span>{sentence(item.authority)} approval{item.satisfiedAt ? ` · ${item.satisfiedBy ?? '—'}, ${formatDateTime(item.satisfiedAt, zone)}` : ''}</span>
                </li>
              ))}
            </ul>
          )}
          {data.decisions.length > 0 ? (
            <>
              <h3>Decisions</h3>
              <ul className="timeline">
                {data.decisions.map((item) => (
                  <li key={`${item.revision}-${item.decidedAt}`} className={item.decision === 'approve' ? 'done' : undefined}>
                    <StateBadge state={item.decision === 'approve' ? 'approved' : 'rejected'} label={item.decision === 'approve' ? 'Approved' : 'Rejected'} />{' '}
                    {item.actor ?? '—'} · {formatDateTime(item.decidedAt, zone)} · revision {item.revision}{item.current ? '' : ' (earlier revision)'}
                    {item.reason ? <p className="pre small">{item.reason}</p> : null}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </Card>

        <TicketCard data={data} />
        <FilesCard data={data} can={data.can} />

        <Card title="History">
          {data.revisions.length > 1 ? (
            <ul>
              {data.revisions.map((item) => <li key={item.revision}>Revision {item.revision} · {formatDateTime(item.createdAt, zone)}{item.changeReason ? ` · ${item.changeReason}` : ''}</li>)}
            </ul>
          ) : null}
          <ol className="timeline">
            {data.timeline.map((event, index) => (
              <li key={`${event.at}-${index}`}>
                <strong>{sentence(event.action)}</strong>
                {event.from && event.to && event.from !== event.to ? ` · ${STATE_LABEL[event.from] ?? sentence(event.from)} → ${STATE_LABEL[event.to] ?? sentence(event.to)}` : ''}
                <br />
                <span className="muted small">{formatDateTime(event.at, zone)} · {event.actor ?? (event.actorKind === 'user' ? 'Someone' : event.actorKind === 'operator' ? 'IC Technology' : 'The portal')}</span>
              </li>
            ))}
          </ol>
        </Card>
        <p><Link to="/requests">Back to requests</Link></p>
      </div>
    </>
  );
}

export function RequestDetail() {
  const { id = '' } = useParams();
  const valid = /^[0-9a-f-]{36}$/i.test(id);
  const query = useApi<RequestDetailData>(valid ? `/requests/${id}` : null);
  if (!valid) return <><PageHeader title="Request not found" /><Card><p>That request does not exist. <Link to="/requests">Back to requests</Link>.</p></Card></>;
  // The same generic notice whether the request does not exist or is not visible to this
  // person; only the page heading is added so the page still has a title.
  if (query.isError) return <><PageHeader title="Request" /><QueryState query={query}>{() => null}</QueryState></>;
  return <QueryState query={query}>{(data) => <Detail data={data} />}</QueryState>;
}
