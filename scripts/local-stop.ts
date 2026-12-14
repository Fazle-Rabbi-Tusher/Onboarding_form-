// npm run local:stop: stops the local Supabase stack. Local data is kept for the next start.
import { fail, supabaseCli } from './lib/local.ts';

supabaseCli(['stop'], true)
  .then((result) => {
    if (result.code !== 0) fail('The local stack did not stop cleanly.');
  })
  .catch((error: unknown) => fail(error instanceof Error ? error.message : 'Unexpected error'));
