// Revise a request: Riley changes one answer on her own submitted request, the request goes back
// for approval as a new revision, and nobody else can revise or even open it.
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { PEOPLE, daysAhead, expectStep, settle, shot, signIn, uniqueSuffix, type Signed } from './helpers.ts';

test.describe.configure({ mode: 'serial' });

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'];
// @axe-core/playwright resolves a different playwright-core than the runner; the calls are the same.
type AxePage = ConstructorParameters<typeof AxeBuilder>[0]['page'];

/** The value next to a label in the Summary card. */
function summaryValue(page: Page, label: string): Locator {
  return page.locator('.dl-row').filter({ has: page.getByText(label, { exact: true }) }).locator('dd').first();
}

let riley: Signed;
let avery: Signed;
let robin: Signed;
let requestUrl = '';
let reference = '';
const surname = `Example${uniqueSuffix()}`;
const newTitle = `Senior Architect ${uniqueSuffix()}`;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000);
  riley = await signIn(browser, PEOPLE.riley);
  avery = await signIn(browser, PEOPLE.avery);
  robin = await signIn(browser, 'robin.requester@acacia.example');
});

test.afterAll(async () => {
  await Promise.all([riley, avery, robin].map((who) => who?.context.close()));
});

test('Riley raises a New starter that awaits approval', async () => {
  const { page } = riley;
  await page.goto('/requests/new/onboard');
  await page.getByLabel('First name').fill('Morgan');
  await page.getByLabel('Last name').fill(surname);
  await page.getByLabel('Job title').fill('Drafter');
  for (let step = 2; step <= 8; step += 1) {
    await page.getByRole('button', { name: 'Continue' }).click();
    await expectStep(page, step);
  }
  await page.getByRole('textbox', { name: 'Date' }).fill(daysAhead(14));
  await expect(page.getByText(/Understood as/)).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: 'Submit for approval' }).click();
  const saved = page.getByRole('status').filter({ hasText: /^Saved · .+ · Awaiting approval$/ });
  await expect(saved).toBeVisible();
  reference = /Saved · (\S+) · Awaiting approval/.exec(await saved.innerText())?.[1] ?? '';
  expect(reference).toMatch(/^ICT-\d{4,}$/);
  await page.getByRole('button', { name: 'View request' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(reference);
  requestUrl = page.url();
  await settle(page);
  await expect(summaryValue(page, 'Revision')).toHaveText('1');
});

test('Avery, the approver, is offered Approve but no Revise request button', async () => {
  const { page } = avery;
  await page.goto(requestUrl);
  await settle(page);
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Revise request' })).toHaveCount(0);
});

test('an empty "What changed" is refused with a visible, labelled error; the open form passes axe', async () => {
  const { page } = riley;
  await page.goto(requestUrl);
  await settle(page);
  await page.getByRole('button', { name: 'Revise request' }).click();
  await expect(page.getByRole('heading', { level: 2, name: `Revise ${reference}` })).toBeVisible();
  await expect(page.getByLabel('Job title')).toHaveValue('Drafter');
  await expect(page.getByLabel('What changed')).toBeVisible();

  const result = await new AxeBuilder({ page: page as unknown as AxePage }).withTags(TAGS).analyze();
  const blocking = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  console.log(`AXE revise-form: ${result.passes.length} passed, ${result.violations.length} violated: ${result.violations.map((v) => `${v.id}/${v.impact}`).join(', ')}`);
  expect(blocking.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`)).toEqual([]);
  await shot(page, 'revise-01-form');

  await page.getByLabel('Job title').fill(newTitle);
  await page.getByRole('button', { name: 'Send revision for approval' }).click();
  const summary = page.getByText('1 thing to fix before this can be sent');
  await expect(summary).toBeVisible();
  await expect(page.getByRole('link', { name: 'What changed' }).first()).toBeVisible();
  const field = page.getByLabel('What changed');
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByText('Say what changed, so approvers can see why.').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send revision for approval' })).toBeVisible();
  await shot(page, 'revise-02-empty-reason-refused');
});

test('Riley revises the job title, sees the success banner, revision 2 and awaiting approval', async () => {
  const { page } = riley;
  // Still on the open form from the previous test (same page); the reason is still empty.
  await page.getByLabel('What changed').fill('Job title corrected after the offer letter was updated.');
  await page.getByRole('button', { name: 'Send revision for approval' }).click();
  await expect(page.getByRole('status').filter({ hasText: /saved as revision 2/ })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: /waiting for approval again/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send revision for approval' })).toHaveCount(0);
  await shot(page, 'revise-03-saved');

  await page.reload();
  await settle(page);
  await expect(summaryValue(page, 'Revision')).toHaveText('2');
  await expect(summaryValue(page, 'Status')).toHaveText('Awaiting approval');
  await expect(page.getByText(newTitle).first()).toBeVisible();
  await expect(page.getByText('Job title corrected after the offer letter was updated.')).toBeVisible();
});

test('another requester (Robin) has no access to the request', async () => {
  const { page } = robin;
  await page.goto(requestUrl);
  await expect(page.getByText('Loading…')).toHaveCount(0);
  await expect(page.getByRole('heading', { level: 1, name: new RegExp(reference) })).toHaveCount(0);
  await expect(page.getByText(newTitle)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Revise request' })).toHaveCount(0);
  await expect(page.getByRole('alert').or(page.getByText(/not found|does not exist|cannot be found|can.t find/i)).first()).toBeVisible();
  await shot(page, 'revise-04-robin-no-access');
});
