// npm run local:status: shows whether the local services are running. Secrets are never printed.
import { existsSync } from 'node:fs';
import { ENV_FILE, stackStatus } from './lib/local.ts';

const status = await stackStatus();
if (!status) {
  console.log('The local stack is not running. Start it with `npm run local:start`.');
  process.exit(1);
}
console.log(`Local stack is running.
  Database         ${new URL(status.dbUrl).host}
  Mail catcher     ${status.mailUrl}
  Local secrets    ${existsSync(ENV_FILE) ? 'present (.local/env.json)' : 'missing: run npm run local:start'}`);
