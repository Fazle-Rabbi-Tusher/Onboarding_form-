import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { API_SECURITY_HEADERS, CONTENT_SECURITY_POLICY, PAGE_SECURITY_HEADERS } from '../../shared/security-headers.ts';

const toml = readFileSync(new URL('../../netlify.toml', import.meta.url), 'utf8');

function headerBlock(path: string): Record<string, string> {
  const blocks = toml.split('[[headers]]').slice(1);
  const block = blocks.find((b) => new RegExp(`for\\s*=\\s*"${path.replace(/[/*]/g, '\\$&')}"`).test(b));
  if (!block) throw new Error(`no header block for ${path}`);
  const out: Record<string, string> = {};
  for (const match of block.matchAll(/^\s*([A-Za-z-]+)\s*=\s*"(.*)"\s*$/gm)) {
    if (match[1] !== 'for') out[match[1]!] = match[2]!;
  }
  return out;
}

describe('security headers', () => {
  it('netlify.toml carries exactly the page headers defined in code', () => {
    expect(headerBlock('/*')).toEqual({ ...PAGE_SECURITY_HEADERS });
  });

  it('the policy allows no inline or third-party code', () => {
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/unsafe-inline|unsafe-eval|https?:|\*/);
    expect(CONTENT_SECURITY_POLICY).toContain("default-src 'none'");
    expect(CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
  });

  it('API responses are never cached', () => {
    expect(API_SECURITY_HEADERS['Cache-Control']).toBe('no-store');
  });

  it('the build publishes no secrets through configuration', () => {
    expect(toml).not.toMatch(/KEY\s*=|SECRET\s*=|PASSWORD\s*=|DATABASE_URL\s*=/i);
  });
});
