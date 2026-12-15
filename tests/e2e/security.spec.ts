/* eslint-disable no-restricted-globals -- the app must not use browser storage; this test inspects those globals to prove it */
// Sign-in and session behaviour that must not leak, and the browser-side protections:
// no account enumeration, generic code errors, company isolation, headers, no CSP violations,
// nothing kept in browser storage, and no protected content after sign-out.
import { expect, test, type Page } from '@playwright/test';
import { CONTENT_SECURITY_POLICY } from '../../shared/security-headers.ts';
import {
  MAIL_URL, PEOPLE, aRequestUrl, anonymous, latestCode, sendWindow, settle, shot, signIn, type Signed,
} from './helpers.ts';

test.describe.configure({ mode: 'serial' });

const UNKNOWN = 'nobody.at.all@acacia.example';
const KNOWN = 'toby.technician@ictechnology.example';

interface Asked {
  status: number;
  next: unknown;
  main: string;
}

/** Asks for a sign-in code for an address and records what the screen and the API said. */
async function askForCode(page: Page, email: string): Promise<Asked> {
  await page.goto('/');
  await page.getByLabel('Work email address').fill(email);
  await sendWindow(email);
  const answered = page.waitForResponse((response) => response.url().endsWith('/api/auth/code') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Email me a sign-in code' }).click();
  const response = await answered;
  const body = (await response.json()) as { next?: unknown };
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  return { status: response.status(), next: body.next, main: (await page.locator('main').innerText()).replace(/\s+/g, ' ') };
}

test('(a) an unknown address gets the same screen and answer as a known one', async ({ browser }) => {
  test.setTimeout(90_000);
  const first = await anonymous(browser);
  const second = await anonymous(browser);
  try {
    const unknown = await askForCode(first.page, UNKNOWN);
    const known = await askForCode(second.page, KNOWN);
    await shot(first.page, 'security-01-unknown-address-check-your-email');
    await shot(second.page, 'security-02-known-address-check-your-email');
    expect(unknown.status).toBe(known.status);
    expect(unknown.next).toBe(known.next);
    expect(unknown.main).toBe(known.main);
    expect(unknown.main).toContain('If that address is registered, a 6-digit code is on its way.');
    // Nothing on the screen echoes whether the address exists.
    expect(unknown.main).not.toMatch(/not registered|no account|unknown|not found|invalid address/i);

    // (b) A wrong code is refused with one generic message, for known and unknown addresses alike.
    const real = await latestCode(MAIL_URL, KNOWN, Date.now() - 30_000);
    const wrong = real === '123456' ? '654321' : '123456';
    const messages: string[] = [];
    for (const { page } of [first, second]) {
      await page.getByLabel('Email code').fill(wrong);
      await page.getByRole('button', { name: 'Continue' }).click();
      const alert = page.locator('.banner-danger, [role="alert"]').filter({ hasText: /code/i }).first();
      await expect(alert).toBeVisible();
      messages.push((await alert.innerText()).replace(/\s+/g, ' ').trim());
      await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
    }
    await shot(second.page, 'security-03-wrong-email-code');
    expect(messages[0]).toBe(messages[1]);
    expect(messages[0]).toContain('That code is not right or has expired.');
    expect(messages[0]).not.toMatch(new RegExp(`${KNOWN}|${UNKNOWN}|attempt`, 'i'));
  } finally {
    await first.context.close();
    await second.context.close();
  }
});

let riley: Signed;
let blake: Signed;
let acaciaRequest = '';

test.describe('signed in', () => {
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    riley = await signIn(browser, PEOPLE.riley);
    blake = await signIn(browser, PEOPLE.blake);
    // Leaving a half-filled form raises the browser's "unsaved changes" prompt; accept it.
    riley.page.on('dialog', (dialog) => void dialog.accept());
    acaciaRequest = await aRequestUrl(riley.page);
  });

  test.afterAll(async () => {
    await Promise.all([riley, blake].map((who) => who?.context.close()));
  });

  test('(c) Blake in another company cannot open an Acacia request and sees what a random id shows', async () => {
    const { page } = blake;
    const probe = async (url: string): Promise<{ status: number; main: string }> => {
      const answered = page.waitForResponse((response) => /\/api\/requests\/[0-9a-f-]{36}$/.test(response.url()));
      await page.goto(url);
      const response = await answered;
      // The not-found screen is a bare notice with no page heading, so wait for the notice itself.
      await expect(page.getByText('That was not found, or you do not have access to it.')).toBeVisible();
      await page.waitForLoadState('networkidle');
      return { status: response.status(), main: (await page.locator('main').innerText()).replace(/\s+/g, ' ') };
    };
    const acacia = await probe(new URL(acaciaRequest).pathname);
    const random = await probe('/requests/3f6c1c0e-8a54-4b1e-9d0b-5a1f0f6f9c11');
    await shot(page, 'security-04-blake-random-request-not-found');
    expect(acacia.status).toBe(404);
    expect(random.status).toBe(404);
    expect(acacia.main).toBe(random.main);
    expect(acacia.main).toContain('That was not found, or you do not have access to it.');
    // Nothing from the Acacia request leaks into the page.
    expect(acacia.main).not.toMatch(/ICT-\d+|Acacia|New starter|Leaver/);
  });

  test('(d) responses carry the security headers', async ({ browser }) => {
    const { context } = await anonymous(browser);
    try {
      const page = await context.request.get('/');
      const headers = page.headers();
      expect(headers['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
      expect(headers['strict-transport-security']).toContain('max-age=');
      expect(headers['x-frame-options']).toBe('DENY');
      expect(headers['x-content-type-options']).toBe('nosniff');
      const api = await context.request.get('/api/session');
      expect(api.status()).toBe(200);
      expect(api.headers()['cache-control']).toContain('no-store');
      expect(api.headers()['x-frame-options']).toBe('DENY');
    } finally {
      await context.close();
    }
  });

  test('(e) browsing the main pages as Riley causes no console errors or CSP violations', async () => {
    const { page, problems } = riley;
    for (const list of Object.values(problems)) list.length = 0;
    const visit = async (url: string): Promise<void> => {
      await page.goto(url);
      await settle(page);
    };
    await visit('/');
    await visit('/requests?scope=all');
    await visit(new URL(acaciaRequest).pathname);
    await visit('/inventory');
    await visit('/requests/new/onboard');
    await visit('/requests/new/offboard');
    await visit('/account');
    await visit('/no-such-page');
    expect(problems.cspViolations, 'CSP violations').toEqual([]);
    expect(problems.consoleErrors, 'console errors').toEqual([]);
    expect(problems.pageErrors, 'uncaught page errors').toEqual([]);
    expect(problems.failedRequests, 'failed requests').toEqual([]);
  });

  test('(f) nothing is kept in browser storage and the session cookie is HttpOnly', async () => {
    const { page, context } = riley;
    await page.goto('/requests/new/onboard');
    await settle(page);
    await page.getByLabel('First name').fill('Storage');
    const stored = await page.evaluate(async () => ({
      local: localStorage.length,
      session: sessionStorage.length,
      cookie: document.cookie,
      databases: 'databases' in indexedDB ? (await indexedDB.databases()).length : 0,
      caches: 'caches' in window ? (await caches.keys()).length : 0,
    }));
    expect(stored).toEqual({ local: 0, session: 0, cookie: '', databases: 0, caches: 0 });
    const cookies = await context.cookies();
    expect(cookies.map((cookie) => cookie.name)).toEqual(['__Host-portal']);
    expect(cookies[0]).toMatchObject({ httpOnly: true, secure: true, path: '/' });
  });

  test('(g) after Sign out, Back and a protected address show sign-in', async () => {
    const { page } = riley;
    await page.goto(new URL(acaciaRequest).pathname);
    await settle(page);
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await shot(page, 'security-05-after-sign-out');
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByText('ICT-')).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await page.goto('/requests');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Main' })).toHaveCount(0);
    const me = await page.request.get('/api/me');
    expect(me.status()).toBe(401);
  });
});
