// npm run db:reset:local: rebuilds the LOCAL database from the migrations and loads the
// fictional companies in supabase/seed.sql. It verifies the target is this machine before
// doing anything and has no option to point anywhere else.
import { ensureLocalEnv, fail, stackStatus, supabaseCli } from './lib/local.ts';

async function main(): Promise<void> {
  if (process.argv.length > 2) fail('This command takes no arguments. It only ever resets the local database.');
  for (const name of ['SUPABASE_DB_URL', 'SUPABASE_ACCESS_TOKEN', 'SUPABASE_PROJECT_ID', 'SUPABASE_DB_PASSWORD']) {
    if (process.env[name]) fail(`${name} is set in this shell. Unset it first: local reset refuses to run next to remote credentials.`);
  }
  const status = await stackStatus();
  if (!status) fail('The local stack is not running. Start it with `npm run local:start`.');
  console.log('Resetting the local database (migrations, then the fictional companies)...');
  const reset = await supabaseCli(['db', 'reset'], true);
  if (reset.code !== 0) fail('The reset failed. The output above shows the failing migration.');
  await ensureLocalEnv(status);
  console.log(`
Local database is ready.

  Sign in as anyone @acacia.example or @banksia.example (client companies),
  or anyone @ictechnology.com.au (IC Technology staff: the admin screens).
  Sign-in codes and helpdesk emails arrive at ${status.mailUrl}
  Print the latest sign-in code: npm run local:mail -- <email>
`);
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : 'Unexpected error'));
