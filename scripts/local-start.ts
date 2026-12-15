// npm run local:start: starts the local database and mail catcher (Supabase CLI, in Docker)
// and prepares local-only secrets. Nothing here can reach a deployed environment.
import { STACK_EXCLUDES, ensureLocalEnv, fail, stackStatus, supabaseCli } from './lib/local.ts';
import { devCertificate } from './lib/dev-cert.ts';

async function main(): Promise<void> {
  let status = await stackStatus();
  if (!status) {
    console.log('Starting the local database and mail catcher (first run downloads container images)...');
    const started = await supabaseCli(['start', '-x', STACK_EXCLUDES], true);
    if (started.code !== 0) fail('The local stack did not start. Is Docker running?');
    status = await stackStatus();
  }
  if (!status) fail('The local stack is not reporting its status.');
  await ensureLocalEnv(status);
  await devCertificate();
  console.log(`
Local stack is ready.

  Portal (after \`npm run dev\`)   https://localhost:8443
  Mail catcher                    ${status.mailUrl}

Next:
  npm run db:reset:local    create the tables and load the fictional companies
  npm run dev               start the portal
`);
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : 'Unexpected error'));
