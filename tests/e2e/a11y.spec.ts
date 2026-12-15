// Accessibility: automated axe checks (WCAG 2.0/2.1/2.2 A and AA) on the main screens, plus a
// keyboard-only sign-in step. Serious and critical findings fail the test; every finding is
// printed and written to the screenshots folder for review.
import { mkdirSync, writeFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { E2E_SHOTS, PEOPLE, aRequestUrl, anonymous, settle, shot, signIn, type Signed } from './helpers.ts';

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'];

interface Finding {
  page: string;
  id: string;
  impact: string;
  targets: string[];
  help: string;
}

const findings: Finding[] = [];

// @axe-core/playwright resolves the top-level playwright-core (1.66) while the test runner brings
// its own 1.63, so their Page types differ although the calls used here are the same.
type AxePage = ConstructorParameters<typeof AxeBuilder>[0]['page'];

async function audit(page: Page, name: string): Promise<void> {
  await shot(page, `screen-${name}`);
  const result = await new AxeBuilder({ page: page as unknown as AxePage }).withTags(TAGS).analyze();
  const mine: Finding[] = result.violations.flatMap((violation) => violation.nodes.map((node) => ({
    page: name,
    id: violation.id,
    impact: violation.impact ?? 'unknown',
    targets: node.target.map(String),
    help: violation.help,
  })));
  console.log(`AXE ${name}: ${result.passes.length} rules passed, ${result.violations.length} violated, ${result.incomplete.length} need manual review (${result.incomplete.map((item) => item.id).join(', ')})`);
  findings.push(...mine);
  for (const item of mine) console.log(`AXE ${item.page} | ${item.id} | ${item.impact} | ${item.targets.join(' ')} | ${item.help}`);
  const blocking = mine.filter((item) => item.impact === 'serious' || item.impact === 'critical');
  expect(blocking, `serious or critical axe violations on ${name}`).toEqual([]);
}

let riley: Signed;
let alex: Signed;
let olivia: Signed;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000);
  riley = await signIn(browser, PEOPLE.riley);
  alex = await signIn(browser, PEOPLE.alex);
  olivia = await signIn(browser, PEOPLE.olivia);
});

test.afterAll(async () => {
  mkdirSync(E2E_SHOTS, { recursive: true });
  writeFileSync(`${E2E_SHOTS}/axe-findings.json`, JSON.stringify(findings, null, 2));
  await Promise.all([riley, alex, olivia].map((who) => who?.context.close()));
});

test('axe: sign-in page', async ({ browser }) => {
  const { context, page } = await anonymous(browser);
  try {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await audit(page, 'sign-in');
  } finally {
    await context.close();
  }
});

test('keyboard only: the email step of sign-in works with Tab and Enter and focus is visible', async ({ browser }) => {
  const { context, page } = await anonymous(browser);
  try {
    await page.goto('/');
    const email = page.getByLabel('Work email address');
    await expect(email).toBeFocused();
    await page.keyboard.type('ashton.approver@acacia.example');
    await page.keyboard.press('Tab');
    const button = page.getByRole('button', { name: 'Email me a sign-in code' });
    await expect(button).toBeFocused();
    const indicator = await button.evaluate((element) => {
      const style = getComputedStyle(element);
      return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth, boxShadow: style.boxShadow };
    });
    const visible = (indicator.outlineStyle !== 'none' && indicator.outlineWidth !== '0px') || indicator.boxShadow !== 'none';
    expect(visible, `focus indicator on the primary button: ${JSON.stringify(indicator)}`).toBe(true);
    await shot(page, 'a11y-01-keyboard-focus-primary-button');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
    await expect(page.getByLabel('Email code')).toBeFocused();
  } finally {
    await context.close();
  }
});

test('axe: Riley dashboard', async () => {
  await riley.page.goto('/');
  await settle(riley.page);
  await audit(riley.page, 'dashboard');
});

test('axe: Riley new starter step 1', async () => {
  await riley.page.goto('/requests/new/onboard');
  await settle(riley.page);
  await expect(riley.page.getByText('Step 1 of 7', { exact: true })).toBeVisible();
  await audit(riley.page, 'new-starter-step-1');
});

test('axe: Riley request list', async () => {
  await riley.page.goto('/requests?scope=all');
  await settle(riley.page);
  await audit(riley.page, 'request-list');
});

test('axe: Riley request detail', async () => {
  const url = await aRequestUrl(riley.page);
  await riley.page.goto(url);
  await settle(riley.page);
  await audit(riley.page, 'request-detail');
});

test('axe: Riley licence inventory', async () => {
  await riley.page.goto('/inventory');
  await settle(riley.page);
  await audit(riley.page, 'licence-inventory');
});

test('axe: Riley account', async () => {
  await riley.page.goto('/account');
  await settle(riley.page);
  await audit(riley.page, 'account');
});

test('axe: Alex people and access', async () => {
  await alex.page.goto('/people');
  await settle(alex.page);
  await audit(alex.page, 'people');
});

test('axe: Alex company settings', async () => {
  await alex.page.goto('/company');
  await settle(alex.page);
  await audit(alex.page, 'company-settings');
});

test('axe: Olivia workspace home', async () => {
  await olivia.page.goto('/');
  await settle(olivia.page);
  await expect(olivia.page.getByRole('heading', { level: 1, name: 'Client companies' })).toBeVisible();
  await audit(olivia.page, 'workspace-home');
});
