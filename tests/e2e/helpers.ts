/// <reference lib="dom" />
// Shared helpers for the end-to-end suite: real sign-in (email code, then authenticator code),
// step-up, the local worker, Mailpit and screenshots. Everything here talks to the local stack.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { awaitSendWindow, latestCode, mailFor, waitForMail } from '../../scripts/lib/mail.ts';
import { nextTotp } from '../../scripts/lib/totp.ts';

export { awaitSendWindow, latestCode, mailFor, waitForMail };

const run = promisify(execFile);

export const ROOT = resolve(import.meta.dirname, '../..');
export const BASE_URL = 'https://localhost:8443';
export const MAIL_URL = 'http://127.0.0.1:54324';
export const SHOTS = '/tmp/claude-0/s/935864858084/scratchpad/shots';
export const E2E_SHOTS = `${SHOTS}/e2e`;

export const PEOPLE = {
  riley: 'riley.requester@acacia.example',
  avery: 'avery.approver@acacia.example',
  taylor: 'taylor.technician@ictechnology.example',
  alex: 'alex.admin@acacia.example',
  audrey: 'audrey.auditor@acacia.example',
  blake: 'blake.requester@banksia.example',
  olivia: 'olivia.operator@ictechnology.example',
} as const;

interface Identity {
  name: string;
  note: string;
  secret: string;
}

function identityFor(email: string): Identity {
  const file = join(ROOT, '.local', 'identities.json');
  const all = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Identity>;
  const found = all[email];
  if (!found) throw new Error(`No local authenticator secret for ${email}.`);
  return found;
}

// An authenticator code is accepted once per 30 s step. `nextTotp` tracks that inside one
// process; this also remembers it on disk so a second `playwright test` run (or a restarted
// worker) started inside the same step waits for the next one.
const STEP_FILE = join(tmpdir(), 'ict-e2e-totp-steps.json');

function readSteps(): Record<string, number> {
  try {
    return existsSync(STEP_FILE) ? (JSON.parse(readFileSync(STEP_FILE, 'utf8')) as Record<string, number>) : {};
  } catch {
    return {};
  }
}

/** A code the person has not used before, even across processes. */
export async function freshCode(email: string): Promise<string> {
  const { secret } = identityFor(email);
  for (;;) {
    const steps = readSteps();
    const last = steps[email] ?? -1;
    if (Math.floor(Date.now() / 30_000) > last) break;
    await new Promise((done) => setTimeout(done, 500));
  }
  const code = await nextTotp(secret);
  const steps = readSteps();
  steps[email] = Math.floor(Date.now() / 30_000);
  writeFileSync(STEP_FILE, JSON.stringify(steps));
  return code;
}

const SEND_FILE = join(tmpdir(), 'ict-e2e-code-sends.json');

/**
 * The server sends one sign-in code per address every few seconds. `awaitSendWindow` knows
 * about this process only, so the last send is also remembered on disk for back-to-back runs.
 * Returns the time to pass to `latestCode`.
 */
export async function sendWindow(email: string): Promise<number> {
  try {
    const sent = (existsSync(SEND_FILE) ? (JSON.parse(readFileSync(SEND_FILE, 'utf8')) as Record<string, number>) : {})[email] ?? 0;
    const wait = sent + 5_500 - Date.now();
    if (wait > 0) await new Promise((done) => setTimeout(done, wait));
  } catch {
    // A missing or unreadable file only means no earlier run to wait for.
  }
  const since = await awaitSendWindow(email);
  try {
    const all = existsSync(SEND_FILE) ? (JSON.parse(readFileSync(SEND_FILE, 'utf8')) as Record<string, number>) : {};
    all[email] = since;
    writeFileSync(SEND_FILE, JSON.stringify(all));
  } catch {
    // Best effort only.
  }
  return since;
}

export interface Problems {
  consoleErrors: string[];
  pageErrors: string[];
  cspViolations: string[];
  failedRequests: string[];
}

/** Records console errors, uncaught errors, CSP violations and failed requests on a page. */
export async function watchPage(page: Page): Promise<Problems> {
  const problems: Problems = { consoleErrors: [], pageErrors: [], cspViolations: [], failedRequests: [] };
  page.on('console', (message) => {
    if (message.type() === 'error') problems.consoleErrors.push(`${message.text()} (${message.location().url})`);
  });
  page.on('pageerror', (error) => problems.pageErrors.push(error.message));
  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText ?? '';
    // Navigating away cancels requests that were still in flight; that is not a failure.
    if (!reason.includes('ERR_ABORTED')) problems.failedRequests.push(`${request.method()} ${request.url()} ${reason}`);
  });
  await page.exposeFunction('__reportCsp', (text: string) => problems.cspViolations.push(text));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const report = (window as unknown as { __reportCsp?: (text: string) => void }).__reportCsp;
      report?.(`${event.violatedDirective} blocked ${event.blockedURI} (${event.sourceFile}:${event.lineNumber})`);
    });
  });
  return problems;
}

export interface Signed {
  context: BrowserContext;
  page: Page;
  email: string;
  name: string;
  problems: Problems;
}

export interface SignInOptions {
  /** When the person belongs to several companies, the one to open. */
  company?: string;
  viewport?: { width: number; height: number };
  /** Skip the final wait for the signed-in frame (used by tests that sign in by hand). */
  noWait?: boolean;
}

/** Walks the sign-in screens in `page`: email, emailed code, authenticator code. */
export async function completeSignIn(page: Page, email: string): Promise<void> {
  await page.getByLabel('Work email address').fill(email);
  const since = await sendWindow(email);
  await page.getByRole('button', { name: 'Email me a sign-in code' }).click();
  const next = page.getByRole('heading', { name: 'Check your email' });
  const refused = page.getByText(/Too many attempts\./);
  await expect(next.or(refused)).toBeVisible();
  if (await refused.isVisible()) {
    throw new Error(`Sign-in for ${email} is rate limited by the portal (${await refused.innerText()}). The server allows 8 codes per address and 30 per client address in 15 and 10 minutes; wait and run again.`);
  }
  const code = await latestCode(MAIL_URL, email, since);
  await page.getByLabel('Email code').fill(code);
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByLabel('Authenticator code').fill(await freshCode(email));
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/** A fresh browser context for one person, signed in. Keep it for the whole spec file. */
export async function signIn(browser: Browser, email: string, options: SignInOptions = {}): Promise<Signed> {
  const identity = identityFor(email);
  const context = await browser.newContext({
    baseURL: BASE_URL,
    ignoreHTTPSErrors: true,
    viewport: options.viewport ?? { width: 1280, height: 900 },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  const problems = await watchPage(page);
  await page.goto('/');
  await completeSignIn(page, email);
  if (!options.noWait) {
    const chooser = page.getByRole('heading', { name: 'Choose a company' });
    const nav = page.getByRole('navigation', { name: 'Main' });
    await expect(nav).toBeVisible({ timeout: 20_000 });
    if (await chooser.isVisible()) {
      if (!options.company) throw new Error(`${email} belongs to several companies; say which one to open.`);
      await page.getByRole('button', { name: `Open ${options.company}` }).click();
      await expect(chooser).toBeHidden();
    }
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  }
  return { context, page, email, name: identity.name, problems };
}

/**
 * Answers the "Confirm it is you" dialog if the server asks for a fresh authenticator code.
 * Waits until either the dialog appears or `settled` becomes visible. Returns true when a
 * code was entered.
 */
export async function stepUp(page: Page, email: string, settled: Locator): Promise<boolean> {
  const dialog = page.getByRole('dialog', { name: 'Confirm it is you' });
  await expect(dialog.or(settled).first()).toBeVisible({ timeout: 20_000 });
  if (!(await dialog.isVisible())) return false;
  await dialog.getByLabel('Authenticator code').fill(await freshCode(email));
  await dialog.getByRole('button', { name: 'Confirm' }).click();
  await expect(dialog).toBeHidden({ timeout: 20_000 });
  return true;
}

/** Runs one pass of the local worker so queued mail and helpdesk tickets are delivered. */
export async function runWorker(): Promise<string> {
  // Started through Node rather than `npm`: on Windows npm is a .cmd file, which execFile cannot
  // launch without a shell. scripts/dev.ts starts the worker the same way.
  const { stdout, stderr } = await run(
    process.execPath,
    [join(ROOT, 'node_modules/tsx/dist/cli.mjs'), join(ROOT, 'scripts/worker-local.ts'), '--once', 'tick'],
    { cwd: ROOT, timeout: 120_000 },
  );
  return `${stdout}${stderr}`;
}

export function ensureShotDirs(): void {
  mkdirSync(E2E_SHOTS, { recursive: true });
}

/** Full-page screenshot for human review (not an assertion). */
export async function shot(page: Page, name: string): Promise<string> {
  ensureShotDirs();
  const path = `${E2E_SHOTS}/${name}.png`;
  await page.screenshot({ path, fullPage: true });
  return path;
}

/** A name that is unique to this run, so tests can be repeated on the same database. */
export function uniqueSuffix(): string {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let out = '';
  let n = Date.now();
  while (n > 0 && out.length < 7) {
    out += letters[n % letters.length];
    n = Math.floor(n / letters.length);
  }
  return out;
}

/** Date a number of days ahead, as YYYY-MM-DD. */
export function daysAhead(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

/** Opens a page by clicking its navigation link, as a person would. */
export async function goNav(page: Page, name: string): Promise<void> {
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name, exact: true }).click();
}

/** Waits until the page heading is there and nothing on the page is still loading. */
export async function settle(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByText('Loading…')).toHaveCount(0);
  await page.waitForLoadState('networkidle');
}

/** A new browser context with nobody signed in. */
export async function anonymous(browser: Browser, viewport = { width: 1280, height: 900 }): Promise<{ context: BrowserContext; page: Page; problems: Problems }> {
  const context = await browser.newContext({ baseURL: BASE_URL, ignoreHTTPSErrors: true, viewport, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const problems = await watchPage(page);
  return { context, page, problems };
}

/** The wizard says "Step N of M" in more than one place (progress line and compact stepper), so take the first. */
export async function expectStep(page: Page, step: number): Promise<void> {
  await expect(page.getByText(new RegExp(`^Step ${step} of \\d+`)).filter({ visible: true }).first()).toBeVisible();
}

/**
 * The address of one of Riley's requests. When Riley has none yet (a fresh database), a minimal
 * New starter is raised through the screens so that tests which only need "a request" can run.
 */
export async function aRequestUrl(page: Page): Promise<string> {
  await page.goto('/requests?scope=all');
  await settle(page);
  const links = page.getByRole('table', { name: 'Requests' }).getByRole('link');
  if ((await links.count()) > 0) {
    const href = await links.first().getAttribute('href');
    if (href) return new URL(href, BASE_URL).toString();
  }
  await page.goto('/requests/new/onboard');
  await page.getByLabel('First name').fill('Casey');
  await page.getByLabel('Last name').fill(`Example${uniqueSuffix()}`);
  await page.getByLabel('Job title').fill('Drafter');
  for (let step = 2; step <= 8; step += 1) {
    await page.getByRole('button', { name: 'Continue' }).click();
    await expectStep(page, step);
  }
  await page.getByRole('textbox', { name: 'Date' }).fill(daysAhead(14));
  await expect(page.getByText(/Understood as/)).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Submit for approval' }).click();
  await page.getByRole('button', { name: 'View request' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText('New starter');
  return page.url();
}
