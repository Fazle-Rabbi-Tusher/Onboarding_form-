// npm run dev
//
// One command for local development, against the local stack only:
//   https://localhost:8443       the React app (Vite, hot reload)
//   https://localhost:8443/api   proxied to the API on a loopback-only port
//
// Vite's development client needs an inline script, so this server does not send the
// production Content-Security-Policy. `npm run build && npm run preview:gateway` serves the
// built app with exactly the production headers; the browser tests run against that.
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

  console.log('');
  console.log(`  Portal      ${LOCAL_ORIGIN}   (self-signed certificate: accept it once in the browser)`);
  console.log(`  Local mail  ${LOCAL_MAIL}   (sign-in codes and helpdesk emails arrive here; nothing leaves this machine)`);
  console.log('  Sign in     anyone@acacia.example, anyone@banksia.example, or anyone@ictechnology.com.au for the admin screens');
  console.log('');

  const stop = (): void => {
    void Promise.allSettled([vite.close(), gateway.close()]).then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : 'Unexpected error'));
