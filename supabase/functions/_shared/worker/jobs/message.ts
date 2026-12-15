// Every kind that ends in an email to people: notify.email, alert.urgent, alert.escalate,
// invitation.send, notify.security and reminder.reconcile.
import { sha256Hex } from '../crypto.ts';
import { parseMessageInstruction, type Recipient } from '../instructions.ts';
import { sendAll, stableMessageId } from '../mail/send.ts';
import { renderMessage } from '../mail/templates.ts';
import { type Runtime } from '../runtime.ts';
import { type MailMessage } from '../types.ts';
import { delivered, failed, retry, unknown, type JobCall, type JobResult } from './types.ts';

export async function handleMessage(runtime: Runtime, instruction: Readonly<Record<string, unknown>>, call: JobCall): Promise<JobResult> {
  const parsed = parseMessageInstruction(instruction);
  if (!parsed.ok) return failed(parsed.errorCode);
  const { content, includeOnCall } = parsed.value;
  const log = { template: content.template };

  // Outbound policy first. A message that may not leave is neither sent nor recorded as sent.
  const decision = runtime.policy.email();
  if (!decision.allowed) return retry(decision.errorCode, log);
  const mailer = runtime.mailer;
  const mail = runtime.config.mail;
  if (mailer === null || mail === null) return retry('mailer_unavailable', log);

  const recipients: Recipient[] = [...parsed.value.recipients];
  if (includeOnCall && runtime.config.onCallEmail !== null) {
    // The IC Technology on-call address is worker configuration, not company data.
    const onCall = runtime.config.onCallEmail;
    if (!recipients.some((r) => r.email === onCall)) recipients.push({ email: onCall, name: null });
  }
  // Nobody to tell is a failure a person must see, above all for an urgent alert.
  if (recipients.length === 0) return failed('no_recipients', log);

  if (content.type === 'invitation' && call.invitationToken === null) return failed('instruction_invalid', log);

  const messages: MailMessage[] = [];
  for (const recipient of recipients) {
    const rendered = renderMessage(content, {
      publicUrl: runtime.config.publicUrl,
      recipientName: recipient.name,
      invitationToken: call.invitationToken ?? undefined,
    });
    if (rendered === null) return failed('unknown_template', log);
    const addressTag = (await sha256Hex(recipient.email)).slice(0, 16);
    // The same event to the same mailbox always carries the same id, so a repeat can be
    // recognised. An invitation is different on every attempt (a new link each time), so
    // its id includes the attempt.
    const idParts = content.type === 'invitation' ? [call.eventId, addressTag, String(call.attempt)] : [call.eventId, addressTag];
    messages.push({
      from: mail.from,
      to: recipient.email,
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      messageId: stableMessageId(idParts, mail.from),
    });
  }

  call.markSendStarted();
  const sent = await sendAll(mailer, messages, call.signal);
  const counts = { ...log, recipients: sent.sent, rejected: sent.rejected };
  switch (sent.outcome) {
    case 'delivered':
      return delivered(undefined, counts);
    case 'retry':
      return retry(sent.errorCode ?? 'smtp_temporary', counts);
    case 'unknown':
      return unknown(sent.errorCode ?? 'smtp_interrupted', counts);
    case 'failed':
      return failed(sent.errorCode ?? 'smtp_rejected', counts);
  }
}
