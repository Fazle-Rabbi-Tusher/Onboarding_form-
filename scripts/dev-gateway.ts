// npm run gateway            API only, https://localhost:8443/api/*
// npm run preview:gateway    API plus the built app from dist/, with the production headers
//
// A small local HTTPS server around the same request handler the Netlify Function uses.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:https';
import { extname, join, normalize, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { handle } from '../netlify/gateway/app.ts';
import { PAGE_SECURITY_HEADERS } from '../shared/security-headers.ts';
import { devCertificate } from './lib/dev-cert.ts';
import { LOCAL_ORIGIN, ROOT, fail, loadLocalEnv } from './lib/local.ts';
import { sendWebResponse, toWebRequest } from './lib/node-adapter.ts';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export interface GatewayServer {
  origin: string;
  close(): Promise<void>;
}

export async function startGateway(options: { serveStatic: boolean; port?: number; env?: Record<string, string> }): Promise<GatewayServer> {
  const env = { ...(options.env ?? loadLocalEnv()) };
  const { key, cert } = await devCertificate();
  const dist = join(ROOT, 'dist');
  if (options.serveStatic && !existsSync(join(dist, 'index.html'))) {
    throw new Error('dist/ is missing. Run `npm run build` first.');
  }

  const server = createServer({ key, cert }, (req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', LOCAL_ORIGIN);
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        const response = await handle(toWebRequest(req, LOCAL_ORIGIN), { clientIp: req.socket.remoteAddress ?? null }, env as NodeJS.ProcessEnv);
        await sendWebResponse(res, response);
        return;
      }
      if (!options.serveStatic || (req.method !== 'GET' && req.method !== 'HEAD')) {
        res.writeHead(404, { ...PAGE_SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Not found');
        return;
      }
      // Static files from dist/, with the single-page fallback for application routes.
      let relative = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
      let file = join(dist, relative);
      if (!file.startsWith(dist + sep) || !existsSync(file) || !statSync(file).isFile()) {
        if (extname(relative) !== '') {
          res.writeHead(404, { ...PAGE_SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end('Not found');
          return;
        }
        relative = 'index.html';
        file = join(dist, relative);
      }
      const hashed = relative.startsWith(`assets${sep}`) || relative.startsWith('assets/');
      res.writeHead(200, {
        ...PAGE_SECURITY_HEADERS,
        'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
        'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : readFileSync(file));
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Server error');
    });
  });

  const port = options.port ?? 8443;
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, 'localhost', () => resolvePromise());
  });
  return {
    origin: LOCAL_ORIGIN,
    close: () => new Promise<void>((resolvePromise) => server.close(() => resolvePromise())),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const serveStatic = process.argv.includes('--static');
  startGateway({ serveStatic })
    .then((gateway) => {
      console.log(`${serveStatic ? 'Portal preview' : 'API gateway'} listening on ${gateway.origin} (local, self-signed certificate)`);
    })
    .catch((error: unknown) => fail(error instanceof Error ? error.message : 'Unexpected error'));
}
