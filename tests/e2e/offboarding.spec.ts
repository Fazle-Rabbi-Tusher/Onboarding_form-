// Leaver, end to end with fictional people: Riley raises it for a seeded Acacia employee and
// is told clearly that submitting does not disconnect anyone; Avery approves; Taylor works it.
import { expect, test, type Page } from '@playwright/test';
import { PEOPLE, daysAhead, runWorker, shot, signIn, stepUp, type Signed } from './helpers.ts';

test.describe.configure({ mode: 'serial' });

const EMERGENCY = /Phone the IC Technology service desk on 02 5550 0199/;
const EMPLOYEE_REF = process.env.E2E_LEAVER_REF ?? 'E1003';

async function openRequest(page: Page, reference: string): Promise<void> {
  await page.goto(`/requests?scope=all&reference=${reference}`);
  await page.getByRole('link', { name: reference, exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(reference);
}

let riley: Signed;
let avery: Signed;
let taylor: Signed;
let reference = '';
let requestUrl = '';

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000);
  riley = await signIn(browser, PEOPLE.riley);
  avery = await signIn(browser, PEOPLE.avery);
  taylor = await signIn(browser, PEOPLE.taylor, { company: 'Acacia Architects' });
});

test.afterAll(async () => {
  await Promise.all([riley, avery, taylor].map((who) => who?.context.close()));
});

test('Riley raises a Leaver request and is warned it does not disconnect anyone', async () => {
  const { page } = riley;
  await expect(page.getByRole('heading', { name: 'Urgent cutoff' })).toBeVisible();
  await expect(page.getByText(EMERGENCY)).toBeVisible();
  await page.getByRole('link', { name: /Leaver/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Leaver' })).toBeVisible();
  await expect(page.getByText('Submitting this form records the request. It does not disconnect anyone. For an urgent cutoff also phone IC Technology.')).toBeVisible();
  await shot(page, 'offboarding-01-leaver-step1');
  await page.getByLabel('Employee reference or work email').fill(EMPLOYEE_REF);
  await page.getByLabel('Last working day').fill(daysAhead(14));
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Account and sessions' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Access removal' })).toBeVisible();
  await page.getByLabel('Revoke all access').check();
  await shot(page, 'offboarding-02-leaver-access-removal');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Mailbox and files' })).toBeVisible();
  await page.getByLabel('Mailbox', { exact: true }).selectOption({ label: 'Keep for 30 days, then review' });
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Access cutoff' })).toBeVisible();
  const urgent = page.getByLabel('Leaving immediately: treat as urgent');
  await urgent.check();
  const warning = page.getByText('Submitting this form does not disconnect anyone');
  await expect(warning).toBeVisible();
  await expect(page.getByText(EMERGENCY)).toBeVisible();
  await shot(page, 'offboarding-03-leaver-immediate-warning');
  await urgent.uncheck();
  await page.getByRole('textbox', { name: 'Date' }).fill(daysAhead(14));
  await expect(page.getByText(/Understood as/)).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Check your answers' })).toBeVisible();
  await shot(page, 'offboarding-04-leaver-review');
  await page.getByRole('button', { name: 'Submit for approval' }).click();
  const saved = page.getByRole('status').filter({ hasText: /^Saved · .+ · Awaiting approval$/ });
  await expect(saved).toBeVisible();
  reference = /Saved · (\S+) · Awaiting approval/.exec(await saved.innerText())?.[1] ?? '';
  await expect(page.getByText('This has not disconnected anyone')).toBeVisible();
  await shot(page, 'offboarding-05-leaver-saved-confirmation');
  await page.getByRole('button', { name: 'View request' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(reference);
  requestUrl = page.url();
});
