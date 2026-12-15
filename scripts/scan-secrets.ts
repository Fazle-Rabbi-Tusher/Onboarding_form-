// npm run scan:secrets
//
// Looks for anything secret-shaped in the files git tracks, and in dist/ when a build is
// present (the browser bundle must carry no configuration at all). Prints file:line and the
// rule for each finding with the value masked, and exits 1 if there is anything to look at.
//
// Usage: npm run scan:secrets [-- file ...]   (named files replace the default set)
//
// The patterns are assembled from fragments at run time so that this file does not match
// itself, and so that repository push protection does not mistake it for a leaked key.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { ROOT } from './lib/local.ts';

interface Rule {
  id: string;
  description: string;
  pattern: RegExp;
  /** Only files whose repository path matches are checked for this rule. */
  scope?: RegExp;
  /** Returns true when a match is a known, harmless value. */
  allow?: (match: RegExpExecArray, file: string, line: string) => boolean;
}

interface Finding {
  file: string;
  line: number;
  rule: string;
  masked: string;
}

const MAX_BYTES = 5 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const PLACEHOLDER_HOST = /\.(invalid|example|test|localhost)$/;

/** Digests (SHA-256 hex) of public, well-known local demo values that may appear in files. */
const ALLOWED_DIGESTS = new Set<string>([]);

const re = (parts: string[], flags = 'g'): RegExp => new RegExp(parts.join(''), flags);
const digest = (value: string): string => createHash('sha256').update(value).digest('hex');

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) {
    const p = n / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/** Test fixtures such as "abcdefghij…" contain a long run of consecutive characters; random keys do not. */
function isObviouslySynthetic(value: string): boolean {
  let run = 1;
  for (let i = 1; i < value.length; i += 1) {
    run = value.charCodeAt(i) === value.charCodeAt(i - 1) + 1 ? run + 1 : 1;
    if (run >= 8) return true;
  }
  return false;
}

/** The Supabase CLI's published demo tokens carry the issuer "supabase-demo" and open nothing. */
function isSupabaseDemoToken(token: string): boolean {
  const payload = token.split('.')[1];
  if (!payload) return false;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { iss?: unknown };
    return claims.iss === ['supabase', 'demo'].join('-');
  } catch {
    return false;
  }
}

const B64URL = '[A-Za-z0-9_-]';
const JWT_HEAD = ['e', 'y', 'J'].join('');

const RULES: Rule[] = [
  {
    id: 'jwt',
    description: 'JSON Web Token',
    pattern: re([JWT_HEAD, B64URL, '{10,}\\.', JWT_HEAD, B64URL, '{10,}\\.', B64URL, '{10,}']),
    allow: (m) => isSupabaseDemoToken(m[0]),
  },
  {
    id: 'service-role-in-browser-code',
    description: 'service role named in browser-facing code',
    pattern: re(['\\bservice', '_role\\b'], 'gi'),
    scope: /^(src\/|dist\/|public\/|index\.html$)/,
  },
  {
    id: 'private-key',
    description: 'PEM private key',
    pattern: re(['-----BEGIN ', '(?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?', 'PRIVATE KEY', '( BLOCK)?-----']),
  },
  {
    id: 'postgres-password',
    description: 'postgres connection string with a password',
    pattern: re(['postgres(?:ql)?://([^\\s:/@\'"`]+):([^\\s@\'"`]+)@([^\\s:/\'"`?]+)']),
    allow: (m) => {
      const password = m[2] ?? '';
      const host = (m[3] ?? '').toLowerCase();
      // Template placeholders, the local stack and reserved example domains are fine.
      return password.includes('${') || LOOPBACK.has(host) || PLACEHOLDER_HOST.test(host);
    },
  },
  { id: 'aws-access-key', description: 'AWS access key id', pattern: re(['\\b(?:A', 'KIA|A', 'SIA)[0-9A-Z]{16}\\b']) },
  { id: 'github-token', description: 'GitHub token', pattern: re(['\\bgh[pousr]', '_[A-Za-z0-9]{36,}\\b|\\bgithub', '_pat_[A-Za-z0-9_]{40,}']) },
  { id: 'slack-token', description: 'Slack token', pattern: re(['\\bxox[abprs]', '-[A-Za-z0-9-]{10,}']) },
  { id: 'stripe-key', description: 'Stripe live key', pattern: re(['\\b(?:sk|rk)', '_live_[A-Za-z0-9]{16,}']) },
  { id: 'google-api-key', description: 'Google API key', pattern: re(['\\bAI', 'za[0-9A-Za-z_-]{35}']) },
  { id: 'llm-api-key', description: 'LLM provider API key', pattern: re(['\\bsk-(?:ant|proj)', '-[A-Za-z0-9_-]{20,}']) },
  { id: 'sendgrid-key', description: 'SendGrid key', pattern: re(['\\bSG', '\\.[A-Za-z0-9_-]{22}\\.[A-Za-z0-9_-]{43}']) },
  { id: 'npm-token', description: 'npm token', pattern: re(['\\bnp', 'm_[A-Za-z0-9]{36}\\b']) },
  {
    id: 'supabase-key',
    description: 'Supabase API key',
    pattern: re(['\\bsb', '_(?:secret|publishable)_[A-Za-z0-9_-]{16,}']),
    allow: (m) => ALLOWED_DIGESTS.has(digest(m[0])),
  },
  {
    id: 'vite-env',
    description: 'VITE_ environment variable (would be compiled into the browser bundle)',
    pattern: re(['\\bVI', 'TE_[A-Z0-9_]*[A-Z0-9]\\b']),
  },
  {
    id: 'assigned-secret',
    description: 'long random value assigned to a key or secret name',
    pattern: re([
      '\\b([A-Za-z0-9_]*(?:key|secret|token|password|pepper)[A-Za-z0-9_]*)',
      '["\']?\\s*[:=]\\s*["\'`]?',
      '([A-Za-z0-9+/_-]{32,}={0,2})(?![A-Za-z0-9+/_=-])',
    ], 'gi'),
    allow: (m) => {
      const value = m[2] ?? '';
      // Identifiers and constant names are not secrets; random material has high entropy.
      if (/^[A-Z0-9_]+$/.test(value) || !/[0-9]/.test(value) || !/[A-Za-z]/.test(value)) return true;
      if (isObviouslySynthetic(value)) return true;
      return entropy(value) < 3.5 || ALLOWED_DIGESTS.has(digest(value));
    },
  },
];

/** .env.example lists names with empty values; a filled-in value there is still reported. */
function isEmptyExampleLine(file: string, line: string): boolean {
  return /(^|\/)\.env\.[a-z]+\.?example$|(^|\/)\.env\.example$/.test(file) && /^\s*[A-Z0-9_]+=\s*(#.*)?$/.test(line);
}

function mask(value: string): string {
  if (value.length <= 8) return '*'.repeat(value.length);
  return `${value.slice(0, 4)}…(${value.length} chars)`;
}

function trackedFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
  return out.toString('utf8').split('\0').filter((f) => f.length > 0);
}

function walkDir(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkDir(full));
    else if (entry.isFile()) out.push(relative(ROOT, full).split('\\').join('/'));
  }
  return out;
}

function scanFile(file: string, findings: Finding[]): boolean {
  const full = isAbsolute(file) ? file : join(ROOT, file);
  if (!existsSync(full)) return false;
  const stat = statSync(full);
  if (!stat.isFile() || stat.size > MAX_BYTES) return false;
  const bytes = readFileSync(full);
  if (bytes.subarray(0, 8192).includes(0)) return false;
  const lines = bytes.toString('utf8').split(/\r?\n/);
  lines.forEach((line, index) => {
    if (isEmptyExampleLine(file, line)) return;
    for (const rule of RULES) {
      if (rule.scope && !rule.scope.test(file)) continue;
      rule.pattern.lastIndex = 0;
      for (let m = rule.pattern.exec(line); m; m = rule.pattern.exec(line)) {
        if (!rule.allow?.(m, file, line)) {
          const value = rule.id === 'assigned-secret' ? (m[2] ?? m[0]) : m[0];
          findings.push({ file, line: index + 1, rule: rule.id, masked: mask(value) });
        }
        if (m[0].length === 0) rule.pattern.lastIndex += 1;
      }
    }
  });
  return true;
}

function main(): void {
  // Named files (for checking the rules themselves) replace the default set.
  const named = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  const files = new Set(named.length > 0 ? named.map((f) => resolve(f)) : trackedFiles());
  const dist = join(ROOT, 'dist');
  const hasDist = named.length === 0 && existsSync(dist) && statSync(dist).isDirectory();
  if (hasDist) for (const f of walkDir(dist)) files.add(f);

  const findings: Finding[] = [];
  let scanned = 0;
  for (const file of [...files].sort()) if (scanFile(file, findings)) scanned += 1;

  if (findings.length === 0) {
    console.log(`Secret scan: ${scanned} files checked${hasDist ? ' (including dist/)' : ''}, nothing found.`);
    return;
  }
  console.error(`Secret scan: ${findings.length} finding(s) in ${scanned} files checked${hasDist ? ' (including dist/)' : ''}:`);
  for (const f of findings) {
    const rule = RULES.find((r) => r.id === f.rule);
    console.error(`  ${f.file}:${f.line}  ${f.rule} (${rule?.description ?? ''})  ${f.masked}`);
  }
  console.error('\nRemove the value, rotate it if it was real, and keep secrets in the environment or Vault.');
  process.exit(1);
}

main();
