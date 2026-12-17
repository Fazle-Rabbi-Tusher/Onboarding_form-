// The two emails the portal sends. Every value from a person is escaped for the HTML part.
import { answerText, walk, type Answers, type FormSchema } from '../../shared/forms.ts';
import type { Message } from './mail.ts';

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const TIME_ZONE = 'Australia/Sydney';

export function formatWhen(value: Date): string {
  const parts = new Intl.DateTimeFormat('en-AU', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: TIME_ZONE, timeZoneName: 'short',
  }).formatToParts(value);
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('day')}/${get('month')}/${get('year')} ${get('hour')}:${get('minute')} ${get('timeZoneName')}`;
}

const FRAME_START = '<!doctype html><html><body style="margin:0;padding:24px;background:#f4f5f7;font-family:Segoe UI,Arial,sans-serif;color:#1d2433">'
  + '<div style="max-width:680px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px">';
const FRAME_END = '</div></body></html>';

export function signInCodeEmail(to: string, code: string): Message {
  return {
    to,
    subject: 'Your ICTechnology portal sign-in code',
    text: `Your sign-in code for the ICTechnology client portal is ${code}\n\nIt expires in 10 minutes and works once. If you did not ask for it, you can ignore this email.\n`,
    html: `${FRAME_START}<p style="margin:0 0 12px">Your sign-in code for the ICTechnology client portal is</p>`
      + `<p style="font-size:32px;letter-spacing:6px;font-weight:700;margin:0 0 16px">${escapeHtml(code)}</p>`
      + '<p style="margin:0;color:#5b6475">It expires in 10 minutes and works once. If you did not ask for it, you can ignore this email.</p>'
      + FRAME_END,
  };
}

export interface LicenceChangeLine {
  name: string;
  change: number;
  usedAfter: number;
  totalAfter: number;
}

export interface RequestEmail {
  reference: string;
  schema: FormSchema;
  subject: string;
  companyName: string;
  requestedBy: string;
  createdAt: Date;
  answers: Answers;
  licenceName(id: string): string;
  licenceChanges: LicenceChangeLine[];
  link: string;
  helpdesk: string;
}

/** The request as the helpdesk receives it. Replies go to the person who raised it. */
export function requestEmail(input: RequestEmail): Message {
  const { schema, answers } = input;
  const { states } = walk(schema, answers);
  const heading = `${schema.title}: ${input.subject}`;
  const facts: Array<[string, string]> = [
    ['Reference', input.reference],
    ['Company', input.companyName],
    ['Requested by', input.requestedBy],
    ['Submitted', formatWhen(input.createdAt)],
  ];
  const seatLines = input.licenceChanges.map((line) => `${line.change > 0 ? 'Seat taken' : 'Seat returned'}: ${line.name}${Math.abs(line.change) > 1 ? ` × ${Math.abs(line.change)}` : ''} (now ${line.usedAfter} of ${line.totalAfter} used)`);

  const text: string[] = [heading, '='.repeat(Math.min(heading.length, 70)), ''];
  for (const [k, v] of facts) text.push(`${k}: ${v}`);
  if (seatLines.length > 0) text.push('', 'Licence counts', ...seatLines);

  let html = `${FRAME_START}<p style="margin:0 0 4px;color:#c2570c;font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase">${escapeHtml(schema.title)}</p>`
    + `<h1 style="margin:0 0 16px;font-size:22px">${escapeHtml(input.subject)}</h1>`
    + '<table style="border-collapse:collapse;width:100%;margin:0 0 16px">'
    + facts.map(([k, v]) => `<tr><td style="padding:4px 12px 4px 0;color:#5b6475;width:180px;vertical-align:top">${escapeHtml(k)}</td><td style="padding:4px 0">${escapeHtml(v)}</td></tr>`).join('')
    + '</table>';
  if (seatLines.length > 0) {
    html += '<div style="background:#fff4ec;border-radius:8px;padding:12px 16px;margin:0 0 16px"><strong>Licence counts</strong><ul style="margin:6px 0 0;padding-left:18px">'
      + seatLines.map((line) => `<li>${escapeHtml(line)}</li>`).join('') + '</ul></div>';
  }

  for (const section of schema.sections) {
    const rows = states.filter((state) => state.section.id === section.id && state.visible && state.field.type !== 'info' && state.field.id in answers);
    if (rows.length === 0) continue;
    text.push('', section.title, '-'.repeat(Math.min(section.title.length, 70)));
    html += `<h2 style="font-size:16px;margin:20px 0 8px;border-bottom:1px solid #e3e6ec;padding-bottom:6px">${escapeHtml(section.title)}</h2>`
      + '<table style="border-collapse:collapse;width:100%">';
    for (const { field } of rows) {
      const value = answerText(field, answers[field.id], input.licenceName);
      text.push(`${field.label}: ${value.includes('\n') ? `\n  ${value.split('\n').join('\n  ')}` : value}`);
      html += `<tr><td style="padding:4px 12px 4px 0;color:#5b6475;width:180px;vertical-align:top">${escapeHtml(field.label)}</td>`
        // Explicit line breaks: classic Outlook ignores white-space, so newlines alone would run entries together.
        + `<td style="padding:4px 0">${escapeHtml(value).replace(/\r?\n/g, '<br>')}</td></tr>`;
    }
    html += '</table>';
  }

  text.push('', `View in the portal: ${input.link}`, '', 'Reply to this email to reach the person who raised the request.');
  html += `<p style="margin:24px 0 0"><a href="${escapeHtml(input.link)}" style="color:#c2570c">View ${escapeHtml(input.reference)} in the portal</a></p>`
    + '<p style="margin:8px 0 0;color:#5b6475;font-size:13px">Reply to this email to reach the person who raised the request.</p>'
    + FRAME_END;

  return {
    to: input.helpdesk,
    cc: input.requestedBy,
    replyTo: input.requestedBy,
    subject: `${input.reference} ${schema.title}: ${input.subject} (${input.companyName})`.replace(/[\r\n]+/g, ' ').slice(0, 250),
    text: `${text.join('\n')}\n`,
    html,
  };
}
