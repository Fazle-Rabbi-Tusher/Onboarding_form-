// Outgoing email over SMTP: sign-in codes and requests for the helpdesk.
import nodemailer, { type Transporter } from 'nodemailer';
import type { GatewayConfig } from './config.ts';

let transport: Transporter | undefined;
let transportFor: string | undefined;

function getTransport(config: GatewayConfig): Transporter {
  if (!transport || transportFor !== config.smtpUrl) {
    const url = new URL(config.smtpUrl);
    transport = nodemailer.createTransport({
      host: url.hostname,
      port: Number(url.port) || (url.protocol === 'smtps:' ? 465 : 587),
      secure: url.protocol === 'smtps:',
      // Outside local development the connection must be encrypted (STARTTLS on port 587).
      requireTLS: config.env !== 'local' && url.protocol === 'smtp:',
      ignoreTLS: config.env === 'local',
      ...(url.username ? { auth: { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) } } : {}),
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    transportFor = config.smtpUrl;
  }
  return transport;
}

export interface Message {
  to: string;
  cc?: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
}

export async function sendMail(config: GatewayConfig, message: Message): Promise<void> {
  await getTransport(config).sendMail({ from: config.mailFrom, ...message });
}
