// npm run local:status: shows where the local services are. Keys are never printed.
import { existsSync } from 'node:fs';
import { ENV_FILE, IDENTITY_FILE, stackStatus } from './lib/local.ts';

const status = await stackStatus();
if (!status) {
  console.log('The local stack is not running. Start it with `npm run local:start`.');
  process.exit(1);
}
console.log(`Local stack is running.
  Supabase API     ${status.apiUrl}
  Mail catcher     ${status.mailUrl}
  Local secrets    ${existsSync(ENV_FILE) ? 'present (.local/env.json)' : 'missing: run npm run local:start'}
  Demo identities  ${existsSync(IDENTITY_FILE) ? 'present (.local/identities.json)' : 'missing: run npm run db:reset:local'}`);
