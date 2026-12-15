// npm run local:mail [email]: shows the latest messages in the local mail catcher, for
// example the sign-in code just requested. Local only.
import { fail, stackStatus } from './lib/local.ts';
import { mailFor, recentMail } from './lib/mail.ts';

const status = await stackStatus();
if (!status) fail('The local stack is not running. Start it with `npm run local:start`.');
const address = process.argv[2]?.trim().toLowerCase();
const messages = address
  ? (await mailFor(status.mailUrl, address, Date.now() - 60 * 60_000)).slice(0, 5)
  : await recentMail(status.mailUrl, 10);
if (messages.length === 0) {
  console.log(`No mail${address ? ` for ${address}` : ''} in the last hour. All local mail: ${status.mailUrl}`);
}
for (const mail of messages) {
  const code = /sign-in code/i.test(mail.subject) ? /\b(\d{6})\b/.exec(mail.text)?.[1] : undefined;
  console.log(`${mail.created.toLocaleTimeString()}  to ${mail.to}\n  ${mail.subject}${code ? `\n  code: ${code}` : ''}\n`);
}
