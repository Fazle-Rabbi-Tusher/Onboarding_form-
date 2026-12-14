// npm run local:mail [email]: shows the latest messages in the local mail catcher, for
// example the sign-in code just requested. Local only.
import { PEOPLE } from './seed-identities.ts';
import { fail, stackStatus } from './lib/local.ts';
import { mailFor } from './lib/mail.ts';

const status = await stackStatus();
if (!status) fail('The local stack is not running. Start it with `npm run local:start`.');
const filter = process.argv[2]?.toLowerCase();
const addresses = PEOPLE.map((p) => p.email).filter((e) => !filter || e.includes(filter));
if (filter && addresses.length === 0 && filter.endsWith('.example')) addresses.push(filter);
if (addresses.length === 0) fail('No local person matches that address.');
let any = false;
for (const address of addresses) {
  const [latest] = await mailFor(status.mailUrl, address, Date.now() - 15 * 60_000);
  if (!latest) continue;
  any = true;
  const code = /\b(\d{6})\b/.exec(latest.text)?.[1];
  const link = /(https:\/\/localhost:8443\/\S+)/.exec(latest.text)?.[1];
  console.log(`${address}\n  ${latest.subject}${code ? `\n  code: ${code}` : ''}${link ? `\n  link: ${link}` : ''}\n`);
}
if (!any) console.log(`No mail in the last 15 minutes. All local mail: ${status.mailUrl}`);
