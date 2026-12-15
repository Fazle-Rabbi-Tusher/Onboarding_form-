// npm run dev
//
// One command for local development, against the local stack only:
//   https://localhost:8443       the React app (Vite, hot reload)
//   https://localhost:8443/api   proxied to the API gateway on a loopback-only port
//   the worker loop              sends queued mail to the local Mailpit and runs the mock adapters
//
// Vite's development client needs an inline script, so this server does not send the
// production Content-Security-Policy. `npm run build && npm run preview:gateway` serves the
// built app with exactly the production headers; the browser tests run against that.
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import { createServer } from 'vite';
import { startGateway } from './dev-gateway.ts';
import { devCertificate } from './lib/dev-cert.ts';
import { LOCAL_MAIL, LOCAL_ORIGIN, ROOT, fail, loadLocalEnv } from './lib/local.ts';

const GATEWAY_PORT = 8444;

async function main(): Promise<void> {
  const env = loadLocalEnv();
  if (env.PORTAL_ENV !== 'local') fail('npm run dev only runs with the local configuration.');

  const gateway = await startGateway({ serveStatic: false, port: GATEWAY_PORT, env });
  const { key, cert } = await devCertificate();

  const vite = await createServer({
    root: ROOT,
    server: {
      host: 'localhost',
      port: 8443,
      strictPort: true,
      https: { key, cert },
      proxy: {
        '/api': {
          target: `https://localhost:${GATEWAY_PORT}`,
          // The target is this machine's own self-signed development certificate.
          secure: false,
          changeOrigin: false,
          xfwd: false,
        },
      },
    },
  });
  await vite.listen();

  let worker: ChildProcess | null = null;
  if (!process.argv.includes('--no-worker')) {
    worker = spawn(process.execPath, [join(ROOT, 'node_modules/tsx/dist/cli.mjs'), join(ROOT, 'scripts/worker-local.ts')], {
      cwd: ROOT,
      stdio: 'inherit',
      env: process.env,
    });
    worker.on('exit', (code) => {
      if (code !== null && code !== 0) console.error('The local worker stopped. Queued mail and tickets will wait until it runs again (npm run worker:local).');
    });
  }

  console.log('');
  console.log(`  Portal      ${LOCAL_ORIGIN}   (self-signed certificate: accept it once in the browser)`);
  console.log(`  Local mail  ${LOCAL_MAIL}   (sign-in codes and invitations arrive here; nothing leaves this machine)`);
  console.log('  Sign-in     npm run local:totp -- <email>   prints the authenticator code for a seeded person');
  console.log('');

  const stop = (): void => {
    worker?.kill('SIGTERM');
    void Promise.allSettled([vite.close(), gateway.close()]).then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : 'Unexpected error'));
