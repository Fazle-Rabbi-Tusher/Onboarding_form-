// npm run local:totp [email]: shows current authenticator codes for the fictional local
// people. These secrets exist only on this machine, in the git-ignored .local directory.
import { existsSync, readFileSync } from 'node:fs';
import { IDENTITY_FILE, fail } from './lib/local.ts';
import { totp, totpRemainingMs } from './lib/totp.ts';

if (!existsSync(IDENTITY_FILE)) fail('No local identities yet. Run `npm run db:reset:local` first.');
const people = JSON.parse(readFileSync(IDENTITY_FILE, 'utf8')) as Record<string, { name: string; note: string; secret: string }>;
const filter = process.argv[2]?.toLowerCase();
const seconds = Math.ceil(totpRemainingMs() / 1000);
console.log(`Authenticator codes (valid for about ${seconds}s):\n`);
let shown = 0;
for (const [email, person] of Object.entries(people)) {
  if (filter && !email.includes(filter)) continue;
  console.log(`  ${totp(person.secret)}   ${email.padEnd(42)} ${person.note}`);
  shown += 1;
}
if (shown === 0) fail('No local person matches that address.');
