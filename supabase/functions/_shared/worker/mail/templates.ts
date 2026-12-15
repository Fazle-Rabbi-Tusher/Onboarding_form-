// Message templates: a plain-text part and a minimal HTML part for every template name the
// database can ask for.
//
// A message says that something needs attention and where to look. It names the request by
// reference, kind, urgency, status and effective time, and links to the portal. It never
// carries form answers, details of the person a request is about, or anything secret; the
// one exception is the invitation, which by its nature carries its own single-use link.
import { formatEffective, formatInstant, invitationUrl, kindLabel, requestUrl, stateLabel } from '../format.ts';
import { type MessageContent, type RequestFacts } from '../instructions.ts';
import { escapeHtml, oneLine } from '../text.ts';

export interface RenderOptions {
  /** Origin of the portal, e.g. https://portal.example. */
  readonly publicUrl: string;
  /** Used in the greeting only. */
  readonly recipientName: string | null;
  /** Required for the invitation template; the caller generated it for this one message. */
  readonly invitationToken?: string | undefined;
}

export interface RenderedEmail {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

interface Draft {
  subject: string;
  paragraphs: string[];
  facts: Array<readonly [string, string]>;
  link: { label: string; url: string } | null;
  closing: string[];
}

const PORTAL_NAME = 'IC Technology client portal';
const FOOTER = `${PORTAL_NAME}. This is an automated message; replies are not monitored.`;
/** Invitation expiry is shown in one named zone, because the message does not know the reader's. */
const NOTICE_ZONE = 'Australia/Sydney';

function requestFactLines(r: RequestFacts): Array<readonly [string, string]> {
  return [
    ['Reference', r.reference],
    ['Request type', kindLabel(r.category)],
    ['Company', r.companyName],
    ['Urgency', r.urgent ? 'Urgent' : 'Standard'],
    ['Status', stateLabel(r.state)],
    ['Effective', formatEffective(r.effectiveLocal, r.timeZone, r.utcOffset)],
  ];
}

function requestDraft(template: string, r: RequestFacts, publicUrl: string): Draft | null {
  const kind = kindLabel(r.category);
  const what = `${kind} request ${r.reference}`;
  const link = { label: 'Open the request in the portal', url: requestUrl(publicUrl, r.requestId) };
  const base = { facts: requestFactLines(r), link, closing: [] as string[] };
  switch (template) {
    case 'approval_needed':
      return {
        ...base,
        subject: `Approval needed: ${what}${r.urgent ? ' (urgent)' : ''}`,
        paragraphs: [`A ${kind.toLowerCase()} request for ${r.companyName} is waiting for your approval.`],
        closing: ['Sign in to the portal to review the details and approve or reject the request.'],
      };
    case 'request_approved':
      return {
        ...base,
        subject: `Approved: ${what}`,
        paragraphs: ['Your request has been approved and has been passed to IC Technology to action.'],
      };
    case 'request_rejected':
      return {
        ...base,
        subject: `Not approved: ${what}`,
        paragraphs: ['Your request was not approved. Sign in to the portal to see the decision.'],
      };
    case 'request_cancelled':
      return { ...base, subject: `Cancelled: ${what}`, paragraphs: ['Your request has been cancelled. No further work will be done on it.'] };
    case 'request_completed':
      return { ...base, subject: `Completed: ${what}`, paragraphs: ['IC Technology has completed the work for your request.'] };
    case 'work_ready':
      return {
        ...base,
        subject: `Ready to action: ${what}${r.urgent ? ' (urgent)' : ''}`,
        paragraphs: [`A ${kind.toLowerCase()} request for ${r.companyName} has been approved and is ready to action.`],
      };
    case 'cancel_review_needed':
      return {
        ...base,
        subject: `Cancellation review needed: ${what}`,
        paragraphs: [`A cancellation has been requested for a ${kind.toLowerCase()} request for ${r.companyName}. Work may already have started, so the cancellation needs your review.`],
      };
    case 'urgent_request':
      return {
        ...base,
        subject: `URGENT: ${what} for ${r.companyName} needs acknowledgement`,
        paragraphs: [`An urgent ${kind.toLowerCase()} request for ${r.companyName} has been submitted and has not been acknowledged yet.`],
        closing: ['Sign in to the portal and acknowledge the request so that everyone can see it is being handled.'],
      };
    case 'urgent_escalation':
      return {
        ...base,
        subject: `ESCALATION: urgent ${what} for ${r.companyName} has not been acknowledged`,
        paragraphs: [`An urgent ${kind.toLowerCase()} request for ${r.companyName} was not acknowledged in time and has been escalated.`],
        closing: ['Sign in to the portal and acknowledge the request, or contact the IC Technology service desk straight away.'],
      };
    default:
      return null;
  }
}

function companyDraft(template: string, companyName: string, publicUrl: string): Draft | null {
  const portal = { label: 'Open the portal', url: publicUrl };
  const notMe = 'If you did not ask for this, contact IC Technology immediately.';
  switch (template) {
    case 'identity_review_pending':
      return {
        subject: 'Authenticator confirmation needed',
        paragraphs: [`A new authenticator for ${companyName} is waiting for independent confirmation in the ${PORTAL_NAME}.`],
        facts: [],
        link: portal,
        closing: ['Sign in to see who is waiting. Confirm only after you have checked with the person directly.'],
      };
    case 'recovery_opened':
      return {
        subject: 'Sign-in recovery started for your portal account',
        paragraphs: [`A recovery of your sign-in to the ${PORTAL_NAME} for ${companyName} has been started. Your identity will be confirmed before a new authenticator can be used.`],
        facts: [],
        link: null,
        closing: [notMe],
      };
    case 'recovery_completed':
      return {
        subject: 'Sign-in recovery completed for your portal account',
        paragraphs: [`The recovery of your sign-in to the ${PORTAL_NAME} for ${companyName} has been completed. Your previous authenticator no longer works.`],
        facts: [],
        link: portal,
        closing: [notMe],
      };
    case 'access_revoked':
      return {
        subject: 'Your portal access has been removed',
        paragraphs: [`Your access to the ${PORTAL_NAME} for ${companyName} has been removed.`],
        facts: [],
        link: null,
        closing: ['If you think this is a mistake, contact your company administrator.'],
      };
    case 'factor_approved':
      return {
        subject: 'Your authenticator has been confirmed',
        paragraphs: [`Your authenticator for the ${PORTAL_NAME} for ${companyName} has been confirmed. You can now sign in.`],
        facts: [],
        link: portal,
        closing: [notMe],
      };
    default:
      return null;
  }
}

function draftFor(content: MessageContent, options: RenderOptions): Draft | null {
  if (content.type === 'request') return requestDraft(content.template, content.request, options.publicUrl);
  if (content.type === 'company') return companyDraft(content.template, content.companyName, options.publicUrl);
  if (content.type === 'reminder') {
    const products = content.count === 1 ? '1 licensed product' : `${content.count} licensed products`;
    return {
      subject: `Licence reconciliation due: ${content.companyName}`,
      paragraphs: [`${products} for ${content.companyName} ${content.count === 1 ? 'has' : 'have'} no automatic source for licence counts. The monthly reconciliation is due.`],
      facts: [],
      link: { label: 'Open the portal', url: options.publicUrl },
      closing: ['Sign in, compare the counts with the vendor portals and record the reconciliation.'],
    };
  }
  // Invitation. Without its token there is nothing to send.
  const token = options.invitationToken;
  if (token === undefined || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) return null;
  const expires = formatInstant(content.expiresAt, NOTICE_ZONE);
  return {
    subject: `You have been invited to the ${PORTAL_NAME}`,
    paragraphs: [`You have been invited to the ${PORTAL_NAME} for ${content.companyName}.`, 'To accept, open the link below and sign in with this email address.'],
    facts: [],
    link: { label: 'Accept the invitation', url: invitationUrl(options.publicUrl, token) },
    closing: [
      expires === null
        ? 'The link can be used once and expires 24 hours after it was sent.'
        : `The link can be used once and expires on ${expires.slice(0, 10)} at ${expires.slice(11)} (${NOTICE_ZONE} time).`,
      'If it has expired, ask the person who invited you to send a new one. If you were not expecting this invitation, you can ignore this message.',
    ],
  };
}

function paragraph(text: string): string {
  return `<p style="margin:0 0 12px">${escapeHtml(text)}</p>`;
}

/** Renders one message for one recipient. Returns null when the template is not known. */
export function renderMessage(content: MessageContent, options: RenderOptions): RenderedEmail | null {
  const draft = draftFor(content, options);
  if (draft === null) return null;
  const greeting = options.recipientName === null ? 'Hello,' : `Hello ${oneLine(options.recipientName, 80)},`;

  const text: string[] = [greeting, '', ...draft.paragraphs.flatMap((p) => [p, ''])];
  if (draft.facts.length > 0) text.push(...draft.facts.map(([name, value]) => `${name}: ${value}`), '');
  if (draft.link !== null) text.push(`${draft.link.label}:`, draft.link.url, '');
  text.push(...draft.closing.flatMap((p) => [p, '']), FOOTER);

  const html: string[] = [
    '<!doctype html>',
    '<html lang="en-AU"><body style="margin:0;padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1a1a1a">',
    paragraph(greeting),
    ...draft.paragraphs.map(paragraph),
  ];
  if (draft.facts.length > 0) {
    html.push(
      '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 12px;border-collapse:collapse">',
      ...draft.facts.map(
        ([name, value]) =>
          `<tr><td style="padding:2px 16px 2px 0;color:#555">${escapeHtml(name)}</td><td style="padding:2px 0">${escapeHtml(value)}</td></tr>`,
      ),
      '</table>',
    );
  }
  if (draft.link !== null) {
    html.push(`<p style="margin:0 0 12px"><a href="${escapeHtml(draft.link.url)}">${escapeHtml(draft.link.label)}</a></p>`);
  }
  html.push(...draft.closing.map(paragraph), `<p style="margin:16px 0 0;font-size:12px;color:#555">${escapeHtml(FOOTER)}</p>`, '</body></html>');

  return { subject: oneLine(draft.subject, 150), text: text.join('\n'), html: html.join('\n') };
}
