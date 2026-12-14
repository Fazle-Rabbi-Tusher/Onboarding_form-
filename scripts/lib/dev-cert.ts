// A self-signed certificate for https://localhost:8443, generated once per machine.
// `__Host-` cookies and the production security headers need HTTPS even locally.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import selfsigned from 'selfsigned';
import { LOCAL_DIR } from './local.ts';

export interface DevCert {
  key: string;
  cert: string;
}

export async function devCertificate(): Promise<DevCert> {
  const file = join(LOCAL_DIR, 'dev-cert.json');
  if (existsSync(file)) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as DevCert & { notAfter?: string };
      if (saved.key && saved.cert && saved.notAfter && new Date(saved.notAfter).getTime() - Date.now() > 7 * 86_400_000) {
        return { key: saved.key, cert: saved.cert };
      }
    } catch {
      // fall through and regenerate
    }
  }
  const notAfter = new Date(Date.now() + 365 * 86_400_000);
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
    keyType: 'ec',
    algorithm: 'sha256',
    notAfterDate: notAfter,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }] },
    ],
  });
  mkdirSync(LOCAL_DIR, { recursive: true });
  writeFileSync(file, JSON.stringify({ key: pems.private, cert: pems.cert, notAfter: notAfter.toISOString() }), { mode: 0o600 });
  return { key: pems.private, cert: pems.cert };
}
