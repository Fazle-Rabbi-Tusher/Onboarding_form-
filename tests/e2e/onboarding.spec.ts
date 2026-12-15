// New starter, end to end with fictional people: Riley raises it, Avery approves it (with a
// fresh authenticator code), Taylor does the work and completes it, Riley sees the outcome.
import { expect, test, type Page } from '@playwright/test';
import { PEOPLE, daysAhead, runWorker, shot, signIn, stepUp, uniqueSuffix, type Signed } from './helpers.ts';

test.describe.configure({ mode: 'serial' });

interface Level {
  used: number;
  held: number;
  total: number;
  free: number;
}

/** Reads one product's seat line from the licence inventory exactly as the screen words it. */
async function seats(page: Page, product: string): Promise<Level> {
  await page.goto('/inventory');
  const row = page.getByRole('row').filter({ hasText: product }).first();
  await expect(row).toBeVisible();
  const text = (await row.innerText()).replace(/\s+/g, ' ');
  const match = /(\d+) used(?: · (\d+) held)? of (\d+) · (\d+) free/.exec(text);
  if (!match) throw new Error(`No seat line for ${product}: ${text}`);
  return { used: Number(match[1]), held: Number(match[2] ?? 0), total: Number(match[3]), free: Number(match[4]) };
}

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
let before: Level;
let product = '';
const surname = `Example${uniqueSuffix()}`;
const fullName = `Jordan ${surname}`;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000);
  riley = await signIn(browser, PEOPLE.riley);
  avery = await signIn(browser, PEOPLE.avery);
  taylor = await signIn(browser, PEOPLE.taylor, { company: 'Acacia Architects' });
});

test.afterAll(async () => {
  await Promise.all([riley, avery, taylor].map((who) => who?.context.close()));
});

test('Riley raises a New starter with one licensed product and sees the saved confirmation', async () => {
  const { page } = riley;
  await expect(page.getByRole('heading', { name: 'Raise a request' })).toBeVisible();
  await expect(page.getByText('Loading…')).toBeHidden();
  await shot(page, 'onboarding-01-riley-dashboard');

  // Pick the licensed product with the most free seats so the suite can be repeated.
  const candidates = ['Bluebeam Complete', 'Microsoft 365 Business Premium', 'CodeTwo Email Signatures'];
  let best: { name: string; level: Level } | null = null;
  for (const name of candidates) {
    const level = await seats(page, name);
    if (!best || level.free > best.level.free) best = { name, level };
  }
  await shot(page, 'onboarding-02-riley-licence-inventory-before');
  expect(best?.level.free, 'a free seat is needed; this run consumes one').toBeGreaterThan(0);
  product = best?.name ?? '';
  before = best?.level ?? { used: 0, held: 0, total: 0, free: 0 };

  await page.goto('/');
  await page.getByRole('link', { name: /New starter/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'New starter' })).toBeVisible();
  await expect(page.getByText('Step 1 of 9', { exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Employee details' })).toBeVisible();
  await page.getByLabel('First name').fill('Jordan');
  await page.getByLabel('Last name').fill(surname);
  await page.getByLabel('Job title').fill('Graduate Architect');
  await shot(page, 'onboarding-03-new-starter-step1');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Contact details' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Manager and business' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Email and collaboration' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Network and software' })).toBeVisible();
  await page.getByLabel(new RegExp(`^${product}`)).check();
  await shot(page, 'onboarding-04-new-starter-software');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Equipment' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Anything else' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Start date' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Date' }).fill(daysAhead(14));
  await expect(page.getByText(/Understood as/)).toBeVisible();
  await shot(page, 'onboarding-05-new-starter-start-date');
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Check your answers' })).toBeVisible();
  await expect(page.getByText(`${product}`).first()).toBeVisible();
  await shot(page, 'onboarding-06-new-starter-review');
  await page.getByRole('button', { name: 'Submit for approval' }).click();

  const saved = page.getByRole('status').filter({ hasText: /^Saved · .+ · Awaiting approval$/ });
  await expect(saved).toBeVisible();
  reference = /Saved · (\S+) · Awaiting approval/.exec(await saved.innerText())?.[1] ?? '';
  expect(reference).toMatch(/^ICT-\d{4,}$/);
  await shot(page, 'onboarding-07-riley-saved-confirmation');

  await page.getByRole('button', { name: 'View request' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(reference);
  requestUrl = page.url();
});

test('a pending request holds no seat and Riley cannot approve their own request', async () => {
  const { page } = riley;
  await expect(page.getByText('Awaiting approval').first()).toBeVisible();
  await expect(page.getByRole('button', { name: /^Approve/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reject' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Start work' })).toHaveCount(0);
  // Riley may cancel their own request, which is not an approval.
  await expect(page.getByRole('button', { name: 'Cancel request' })).toBeVisible();
  await shot(page, 'onboarding-08-riley-request-awaiting-approval');

  const level = await seats(page, product);
  expect(level.free).toBe(before.free);
  expect(level.held).toBe(before.held);
});

test('queued mail and the helpdesk ticket are delivered by the worker', async () => {
  test.setTimeout(120_000);
  await runWorker();
  const { page } = riley;
  await page.goto(requestUrl);
  await expect(page.getByRole('heading', { name: 'Helpdesk ticket' })).toBeVisible();
  await shot(page, 'onboarding-09-riley-request-after-worker');
});

test('Avery approves with a fresh authenticator code and the seat is held', async () => {
  test.setTimeout(120_000);
  const { page } = avery;
  await openRequest(page, reference);
  await expect(page.getByRole('heading', { name: 'What you can do' })).toBeVisible();
  await shot(page, 'onboarding-10-avery-request-to-approve');
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: `Approve ${reference}` });
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: 'Approve', exact: true }).click();
  const done = page.getByText('Your approval was recorded.');
  await stepUp(page, PEOPLE.avery, done);
  // When the dialog was shown, the original action is retried once the code is accepted.
  await expect(done).toBeVisible();
  await expect(page.getByText('Approved', { exact: true }).first()).toBeVisible();
  await shot(page, 'onboarding-11-avery-approved');
  await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
});

test('after approval the worker delivers the helpdesk ticket and Riley sees its reference', async () => {
  test.setTimeout(120_000);
  const output = await runWorker();
  expect(output).not.toMatch(/\berror\b/i);
  const { page } = riley;
  await page.goto(requestUrl);
  const card = page.locator('section, .card').filter({ has: page.getByRole('heading', { name: 'Helpdesk ticket' }) }).last();
  await expect(card).toContainText('Ticket linked');
  await expect(card).toContainText(/Ticket reference\s*[A-Z]+-[A-Z0-9]+/);
  await shot(page, 'onboarding-12a-riley-ticket-after-approval');
});

test('the licence inventory shows one fewer free seat and one held after approval', async () => {
  const level = await seats(riley.page, product);
  expect(level.free).toBe(before.free - 1);
  expect(level.held).toBe(before.held + 1);
  expect(level.used).toBe(before.used);
  await shot(riley.page, 'onboarding-12-riley-licence-inventory-after-approval');
});

test('Taylor starts work, records every task and completes the request', async () => {
  test.setTimeout(120_000);
  const { page } = taylor;
  await openRequest(page, reference);
  await shot(page, 'onboarding-13-taylor-request-before-start');
  await page.getByRole('button', { name: 'Start work' }).click();
  await expect(page.getByText('Work started. You are now the assignee.')).toBeVisible();
  await expect(page.getByText('Taylor Technician').first()).toBeVisible();

  const tasks = page.getByRole('table', { name: 'Tasks' });
  await expect(tasks).toBeVisible();
  await shot(page, 'onboarding-14-taylor-tasks');

  // Completing is refused while a task still has no outcome.
  await page.getByRole('button', { name: 'Complete request' }).click();
  const confirm = page.getByRole('dialog', { name: `Complete ${reference}` });
  await confirm.getByRole('button', { name: 'Complete request' }).click();
  await expect(confirm.getByText('Every task needs a verified outcome before the request can be completed.')).toBeVisible();
  await confirm.getByRole('button', { name: 'Cancel' }).click();

  const record = page.getByRole('button', { name: /^Record outcome for / });
  const total = await record.count();
  expect(total).toBeGreaterThan(0);
  for (let remaining = total; remaining > 0; remaining -= 1) {
    await record.first().click();
    const dialog = page.getByRole('dialog', { name: /^Record outcome:/ });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Note').fill('Checked and done (end-to-end test).');
    await dialog.getByLabel('Evidence reference').fill('CHK-2001');
    await dialog.getByRole('button', { name: 'Record outcome' }).click();
    await expect(dialog).toBeHidden();
    await expect(record).toHaveCount(remaining - 1);
  }
  await expect(page.getByText(`${total} of ${total}`).first()).toBeVisible();
  await shot(page, 'onboarding-15-taylor-all-tasks-verified');

  await page.getByRole('button', { name: 'Complete request' }).click();
  const finish = page.getByRole('dialog', { name: `Complete ${reference}` });
  await finish.getByRole('button', { name: 'Complete request' }).click();
  await expect(page.getByText('The request was completed.')).toBeVisible();
  await shot(page, 'onboarding-16-taylor-completed');
});

test('Riley sees it completed, the seat used, and no technician-only task detail', async () => {
  const { page } = riley;
  await page.goto(requestUrl);
  await expect(page.getByText('Completed', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('The request was completed.')).toBeHidden();
  await expect(page.getByRole('table', { name: 'Tasks' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Record outcome/ })).toHaveCount(0);
  await expect(page.getByText('Create account and mailbox')).toHaveCount(0);
  await expect(page.getByText('CHK-2001')).toHaveCount(0);
  await expect(page.getByText('Checked and done (end-to-end test).')).toHaveCount(0);
  await expect(page.getByText(fullName.split(' ')[0] ?? '').first()).toBeVisible();
  await shot(page, 'onboarding-17-riley-request-completed');

  const level = await seats(page, product);
  expect(level.used).toBe(before.used + 1);
  expect(level.held).toBe(before.held);
  expect(level.free).toBe(before.free - 1);
  await shot(page, 'onboarding-18-riley-licence-inventory-after-completion');
});

// Regression (found by this suite, since fixed): the "Work progress" meter on a completed request
// was drawn in the error colour. `Meter` marked a full bar with the class `full`, and
// `.meter.full > span { background: var(--err) }` is meant for a licence pool that is used up,
// but the same component shows task progress, where full means every task is done.
// Steps: open any completed request (for example the one this file just completed).
// Expected: a full task meter is drawn in a success or neutral colour.
// Observed: it is drawn in the error red. Screenshot: /tmp/claude-0/s/935864858084/scratchpad/shots/defect-01-task-meter-red-when-complete.png
// Likely files: src/pages/work/common.tsx (Meter), src/pages/RequestDetail.tsx via src/pages/work/requestParts.tsx (TaskCard), src/styles.css (.meter.full).
test('the task progress meter is not drawn in the error colour when every task is done', async () => {
  const { page } = riley;
  await page.goto(requestUrl);
  await expect(page.getByText('Completed', { exact: true }).first()).toBeVisible();
  await expect(page.locator('.meter.full')).toHaveCount(0);
});
