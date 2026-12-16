// Outgoing email: sign-in codes and requests for the helpdesk. Sent over SMTP (always, in
// local development, to the mail catcher) or through Microsoft 365 with Microsoft Graph.
import nodemailer, { type Transporter } from 'nodemailer';
import type { GatewayConfig } from './config.ts';
import { createGraphSender } from './graph-mail.ts';

export interface Message {
  to: string;
  cc?: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
}

let smtp: { url: string; transport: Transporter } | undefined;

function smtpTransport(config: GatewayConfig, url: string): Transporter {
  if (!smtp || smtp.url !== url) {
    const parsed = new URL(url);
    const transport = nodemailer.createTransport({
      host: parsed.hostname,
      port: Number(parsed.port) || (parsed.protocol === 'smtps:' ? 465 : 587),
      secure: parsed.protocol === 'smtps:',
      // Outside local development the connection must be encrypted (STARTTLS on port 587).
      requireTLS: config.env !== 'local' && parsed.protocol === 'smtp:',
      ignoreTLS: config.env === 'local',
      ...(parsed.username ? { auth: { user: decodeURIComponent(parsed.username), pass: decodeURIComponent(parsed.password) } } : {}),
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    smtp = { url, transport };
  }
  return smtp.transport;
}

let graph: { key: string; sender: ReturnType<typeof createGraphSender> } | undefined;

export async function sendMail(config: GatewayConfig, message: Message): Promise<void> {
  const mail = config.mail;
  if (mail.kind === 'smtp') {
    await smtpTransport(config, mail.url).sendMail({ from: config.mailFrom, ...message });
    return;
  }
  // One sender (and so one cached token) per set of credentials.
  const key = `${mail.tenantId}\u0000${mail.clientId}\u0000${mail.clientSecret}`;
  if (!graph || graph.key !== key) graph = { key, sender: createGraphSender(mail) };
  await graph.sender.send(config.mailFromAddress, message);
}
