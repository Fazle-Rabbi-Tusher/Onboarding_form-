// The portal in a real browser: sign in with an emailed code, raise a new starter step by
// step, see the helpdesk email, and edit licence counts as IC Technology.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { latestCode, waitForMail } from '../../scripts/lib/mail.ts';
import { MAIL, closeDb, seats, tag, testCompany } from '../helpers/portal.ts';

test.afterAll(async () => {
  await closeDb();
});

async function signIn(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await page.getByLabel('Work email address').fill(email);
  const since = Date.now();
  await page.getByRole('button', { name: 'Email me a sign-in code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  await page.getByLabel('Email code').fill(await latestCode(MAIL, email, since));
  await page.getByRole('button', { name: 'Sign in' }).click();
}

// The checker bundles its own copy of the Playwright types.
type AxePage = ConstructorParameters<typeof AxeBuilder>[0]['page'];

async function noViolations(page: Page): Promise<void> {
  const result = await new AxeBuilder({ page: page as unknown as AxePage }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.flatMap((item) => item.nodes.map((node) => `${item.id}: ${node.target.join(' ')}`))).toEqual([]);
}

test('a domain that is not set up cannot sign in', async ({ page }) => {
  await page.goto('/');
  await noViolations(page);
  await page.getByLabel('Work email address').fill(`someone@nowhere-${tag()}.example`);
  await page.getByRole('button', { name: 'Email me a sign-in code' }).click();
  await expect(page.getByText('Your email domain is not set up for this portal')).toBeVisible();
});

test('a client raises a new starter, a seat is taken and the helpdesk is emailed', async ({ page }) => {
  const company = await testCompany([{ name: 'Microsoft 365', total: 4, used: 1 }, { name: 'Adobe Acrobat', total: 1, used: 1 }]);
  const email = `pat-${tag()}@${company.domain}`;
  await signIn(page, email);

  await expect(page.getByRole('heading', { name: company.name, level: 1 })).toBeVisible();
  await noViolations(page);
  await page.getByRole('link', { name: /New starter/ }).click();

  // Step 1: required answers are checked before moving on.
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('3 things to fix before this can be sent')).toBeVisible();
  await page.getByLabel('First name').fill('Jordan');
  await page.getByLabel('Last name').fill('Lee');
  await page.getByLabel('Job title').fill('Graduate architect');
  await noViolations(page);
  await page.getByRole('button', { name: 'Continue' }).click();

  for (const heading of ['Contact details', 'Manager and business', 'Email and collaboration']) {
    await expect(page.getByRole('heading', { name: heading, level: 2 })).toBeVisible();
    await page.getByRole('button', { name: 'Continue' }).click();
  }

  await expect(page.getByRole('heading', { name: 'Licences and software' })).toBeVisible();
  await expect(page.getByLabel('Adobe Acrobat — None free')).toBeDisabled();
  await page.getByLabel('Microsoft 365 — 3 of 4 free').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Start date', level: 2 })).toBeVisible();
  await page.getByRole('textbox', { name: 'Start date' }).fill('2027-01-11');
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Check your answers' })).toBeVisible();
  await expect(page.getByText('Graduate architect')).toBeVisible();
  await expect(page.getByText('11/01/2027')).toBeVisible();
  const since = Date.now();
  await page.getByRole('button', { name: 'Send to helpdesk' }).click();

  await expect(page.getByRole('heading', { name: 'Request sent' })).toBeVisible();
  const status = await page.getByRole('status').filter({ hasText: 'ICT-' }).textContent();
  const reference = /ICT-\d+/.exec(status ?? '')?.[0] as string;
  expect(status).toContain('Sent to the IC Technology helpdesk');

  const mail = await waitForMail(MAIL, 'helpdesk@ictechnology.com.au', new RegExp(reference), since);
  expect(mail.subject).toBe(`${reference} New starter: Jordan Lee (${company.name})`);
  expect(mail.cc).toEqual([email]);
  expect(mail.text).toContain('Job title: Graduate architect');
  expect(mail.text).toContain('Seat taken: Microsoft 365 (now 2 of 4 used)');
  expect(await seats(company.licences['Microsoft 365'] as string)).toEqual({ total: 4, used: 2 });

  await page.getByRole('button', { name: 'View request' }).click();
  await expect(page.getByText('Sent to helpdesk')).toBeVisible();
  await page.getByRole('link', { name: 'Licences', exact: true }).click();
  const row = page.getByRole('row', { name: /Microsoft 365/ });
  await expect(row).toContainText('2');
  await expect(row).toContainText('4');
});

test('IC Technology staff edit a company’s licence count', async ({ page }) => {
  const company = await testCompany([{ name: 'Microsoft 365', total: 10, used: 9 }]);
  await signIn(page, `tech-${tag()}@ictechnology.com.au`);
  await expect(page.getByRole('heading', { name: 'Client companies' })).toBeVisible();
  await noViolations(page);
  await page.getByRole('link', { name: company.name }).click();
  await expect(page.getByRole('heading', { name: company.name, level: 1 })).toBeVisible();

  await page.getByRole('button', { name: 'Edit Microsoft 365' }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit Microsoft 365' });
  await dialog.getByLabel('Total seats').fill('15');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('row', { name: /Microsoft 365/ }).first()).toContainText('15');
  await expect(page.getByText('total 10 → 15')).toBeVisible();
  await noViolations(page);
  expect(await seats(company.licences['Microsoft 365'] as string)).toEqual({ total: 15, used: 9 });
});
