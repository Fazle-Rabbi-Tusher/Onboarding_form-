// Leaver, end to end with fictional people: Riley raises it for a seeded Acacia employee and
// is told clearly that submitting does not disconnect anyone; Avery approves; Taylor works it.
//
// Two requests are raised. A scheduled leaver shows how far the screens go before the cutoff
// time (steps due at the cutoff cannot be confirmed early, so the request cannot complete).
// An immediate (urgent) leaver has its cutoff now, so it can be worked through to completion.
import { expect, test, type Page } from '@playwright/test';
import { PEOPLE, daysAhead, runWorker, shot, signIn, stepUp, type Signed } from './helpers.ts';

test.describe.configure({ mode: 'serial' });

const EMERGENCY = /Phone the IC Technology service desk on 02 5550 0199/;
const TOO_EARLY = 'This step cannot be confirmed before the effective time.';
// Seeded Acacia employees (supabase/seed.sql); none is a portal user.
const SCHEDULED_LEAVER = 'E1003';
// Completing a leaver request ends that employee, so each run uses one from this pool that has
// not left yet (found through the employee directory). The seed holds three.
const URGENT_POOL = ['E1005', 'E1002', 'E1001'];

let riley: Signed;
let avery: Signed;
let taylor: Signed;

interface Raised {
  reference: string;
  url: string;
}

async function openRequest(page: Page, reference: string): Promise<void> {
  await page.goto(`/requests?scope=all&reference=${reference}`);
  await page.getByRole('link', { name: reference, exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(reference);
}

/** The first employee in the list who has not left, according to the directory Taylor can search. */
async function firstWhoHasNotLeft(page: Page, refs: string[]): Promise<string> {
  for (const ref of refs) {
    await page.goto('/employees');
    await page.getByLabel('Search', { exact: true }).fill(ref);
    await page.getByRole('button', { name: 'Search' }).click();
    const row = page.getByRole('table', { name: `Employees matching ${ref}` }).getByRole('row').filter({ hasText: ref });
    await expect(row).toBeVisible();
    if (!/\bLeft\b/.test(await row.innerText())) return ref;
  }
  throw new Error(`Every seeded leaver candidate (${refs.join(', ')}) has already left on this database; reset it to run the immediate leaver again.`);
}

/** Walks the Leaver form as Riley and submits it. Ends on the "Request saved" screen. */
async function raiseLeaver(page: Page, employeeRef: string, immediate: boolean): Promise<string> {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Raise a request' })).toBeVisible();
  await page.getByRole('link', { name: /Leaver/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Leaver' })).toBeVisible();
  await expect(page.getByText('Submitting this form records the request. It does not disconnect anyone. For an urgent cutoff also phone IC Technology.')).toBeVisible();
  await shot(page, `offboarding-${immediate ? 'urgent' : 'scheduled'}-01-form-step1`);
  await page.getByLabel('Employee reference or work email').fill(employeeRef);
  await page.getByLabel('Last working day').fill(daysAhead(immediate ? 0 : 14));
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Account and sessions' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Access removal' })).toBeVisible();
  await page.getByLabel('Revoke all access').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Mailbox and files' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Mailbox' }).selectOption({ label: 'Keep for 30 days, then review' });
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Licences and equipment' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Anything else' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();

  await expect(page.getByRole('heading', { name: 'Access cutoff' })).toBeVisible();
  const urgent = page.getByLabel('Leaving immediately: treat as urgent');
  await urgent.check();
  await expect(page.getByText('Submitting this form does not disconnect anyone')).toBeVisible();
  await expect(page.getByText(EMERGENCY)).toBeVisible();
  await shot(page, `offboarding-${immediate ? 'urgent' : 'scheduled'}-02-immediate-warning`);
  if (!immediate) {
    await urgent.uncheck();
    await page.getByRole('textbox', { name: 'Date' }).fill(daysAhead(14));
    await expect(page.getByText(/Understood as/)).toBeVisible();
  }
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Check your answers' })).toBeVisible();
  await shot(page, `offboarding-${immediate ? 'urgent' : 'scheduled'}-03-review`);
  await page.getByRole('button', { name: 'Submit for approval' }).click();
  const saved = page.getByRole('status').filter({ hasText: /^Saved · .+ · Awaiting approval$/ });
  await expect(saved).toBeVisible();
  return /Saved · (\S+) · Awaiting approval/.exec(await saved.innerText())?.[1] ?? '';
}

/** Riley opens the request from the saved screen. */
async function viewSaved(page: Page, reference: string): Promise<Raised> {
  await page.getByRole('button', { name: 'View request' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toContainText(reference);
  return { reference, url: page.url() };
}

async function approve(page: Page, reference: string): Promise<void> {
  await openRequest(page, reference);
  await page.getByRole('button', { name: 'Approve', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: `Approve ${reference}` });
  await confirm.getByRole('button', { name: 'Approve', exact: true }).click();
  const done = page.getByText('Your approval was recorded.');
  await stepUp(page, PEOPLE.avery, done);
  await expect(done).toBeVisible();
}

/**
 * Records every task Taylor is shown a button for. Returns the tasks that were accepted and
 * the ones the server refused because their time has not come.
 */
async function recordAll(page: Page, evidence: string, employeeRef: string): Promise<{ accepted: string[]; tooEarly: string[] }> {
  const accepted: string[] = [];
  const tooEarly: string[] = [];
  const buttons = page.getByRole('button', { name: /^Record outcome for / });
  await expect(buttons.first()).toBeVisible();
  const names = (await buttons.allInnerTexts()).map((text) => text.replace(/^Record\s*outcome for\s*/i, '').trim());
  for (const label of names) {
    await page.getByRole('button', { name: `Record outcome for ${label}`, exact: true }).click();
    const dialog = page.getByRole('dialog', { name: `Record outcome: ${label}` });
    await expect(dialog).toBeVisible();
    // When the reference did not match the directory (for example the person already left in
    // an earlier run), the first task asks the technician to pick the directory entry.
    if (await dialog.getByText('Choose the directory entry for the person this request is about.').isVisible()) {
      await dialog.getByLabel('Employee').fill(employeeRef);
      await dialog.getByRole('button', { name: /^Select/ }).first().click();
    }
    await dialog.getByLabel('Note').fill('Checked and done (end-to-end test).');
    await dialog.getByLabel('Evidence reference').fill(evidence);
    await dialog.getByRole('button', { name: 'Record outcome' }).click();
    const refused = dialog.getByText(TOO_EARLY);
    // The dialog closes when the outcome is accepted; it stays open with a message when refused.
    await expect.poll(async () => ((await refused.isVisible()) ? 'refused' : (await dialog.isVisible()) ? 'open' : 'closed'), { timeout: 10_000 }).not.toBe('open');
    if (await refused.isVisible()) {
      tooEarly.push(label);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(dialog).toBeHidden();
    } else {
      accepted.push(label);
    }
  }
  return { accepted, tooEarly };
}

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000);
  riley = await signIn(browser, PEOPLE.riley);
  avery = await signIn(browser, PEOPLE.avery);
  taylor = await signIn(browser, PEOPLE.taylor, { company: 'Acacia Architects' });
});

test.afterAll(async () => {
  await Promise.all([riley, avery, taylor].map((who) => who?.context.close()));
});

test.describe('scheduled leaver', () => {
  let request: Raised;

  test('Riley raises a Leaver request and is warned it does not disconnect anyone', async () => {
    const { page } = riley;
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Urgent cutoff' })).toBeVisible();
    await expect(page.getByText(EMERGENCY)).toBeVisible();
    const reference = await raiseLeaver(page, SCHEDULED_LEAVER, false);
    await expect(page.getByText('This has not disconnected anyone')).toBeVisible();
    await expect(page.getByText(/IC Technology removes access at the cutoff after it is approved/)).toBeVisible();
    await shot(page, 'offboarding-scheduled-04-saved-confirmation');
    request = await viewSaved(page, reference);
  });

  test('the request page repeats the warning and the phone procedure, and Riley cannot approve it', async () => {
    const { page } = riley;
    await expect(page.getByText('Access removal is not yet confirmed')).toBeVisible();
    await expect(page.getByText('Raising this request did not disconnect anyone.')).toBeVisible();
    await expect(page.getByText(/If access must stop now:/)).toBeVisible();
    await expect(page.getByText(EMERGENCY).first()).toBeVisible();
    await expect(page.getByText('Priya Raman').or(page.getByText(SCHEDULED_LEAVER)).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0);
    await expect(page.getByRole('table', { name: 'Tasks' })).toHaveCount(0);
    await shot(page, 'offboarding-scheduled-05-riley-request');
  });

  test('Avery approves with a fresh authenticator code', async () => {
    test.setTimeout(120_000);
    await approve(avery.page, request.reference);
    await expect(avery.page.getByText('Approved', { exact: true }).first()).toBeVisible();
    await shot(avery.page, 'offboarding-scheduled-06-avery-approved');
    await runWorker();
  });

  test('Taylor records what can be done now; steps due at the cutoff are refused until then', async () => {
    test.setTimeout(120_000);
    const { page } = taylor;
    await openRequest(page, request.reference);
    await page.getByRole('button', { name: 'Start work' }).click();
    await expect(page.getByText('Work started. You are now the assignee.')).toBeVisible();
    await expect(page.getByText('Access removal is not yet confirmed')).toBeVisible();
    const tasks = page.getByRole('table', { name: 'Tasks' });
    await expect(tasks).toBeVisible();
    await shot(page, 'offboarding-scheduled-07-taylor-tasks');
    const timed = await tasks.getByRole('row').filter({ hasText: 'at the effective time' }).count();
    expect(timed).toBeGreaterThan(0);

    const result = await recordAll(page, 'CHK-3001', SCHEDULED_LEAVER);
    expect(result.tooEarly).toHaveLength(timed);
    expect(result.accepted.length).toBeGreaterThan(0);
    await shot(page, 'offboarding-scheduled-08-taylor-after-recording');

    // The request cannot be completed while cutoff steps are open.
    await page.getByRole('button', { name: 'Complete request' }).click();
    const confirm = page.getByRole('dialog', { name: `Complete ${request.reference}` });
    await confirm.getByRole('button', { name: 'Complete request' }).click();
    await expect(confirm.getByText('Every task needs a verified outcome before the request can be completed.')).toBeVisible();
    await shot(page, 'offboarding-scheduled-09-taylor-cannot-complete-yet');
    await confirm.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByText('Assigned to').locator('xpath=following-sibling::*[1]')).toContainText('Taylor Technician');
  });
});

test.describe('immediate (urgent) leaver', () => {
  let request: Raised;
  let leaver = '';

  test('Riley raises an immediate Leaver request and sees the urgent phone procedure', async () => {
    const { page } = riley;
    leaver = await firstWhoHasNotLeft(taylor.page, URGENT_POOL);
    const reference = await raiseLeaver(page, leaver, true);
    await expect(page.getByText('This has not disconnected anyone')).toBeVisible();
    await expect(page.getByText('Urgent cutoff:')).toBeVisible();
    await expect(page.getByText(EMERGENCY).first()).toBeVisible();
    await shot(page, 'offboarding-urgent-04-saved-confirmation');
    request = await viewSaved(page, reference);
    await expect(page.getByText('Urgent', { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/Urgent: IC Technology is due to acknowledge this by/)).toBeVisible();
    await expect(page.getByText(EMERGENCY).first()).toBeVisible();
    await shot(page, 'offboarding-urgent-05-riley-request');
  });

  test('Avery approves, Taylor acknowledges, works every task and completes it', async () => {
    test.setTimeout(150_000);
    await approve(avery.page, request.reference);
    await runWorker();

    const { page } = taylor;
    await openRequest(page, request.reference);
    await page.getByRole('button', { name: 'Acknowledge urgent request' }).click();
    await expect(page.getByText('Urgent request acknowledged.')).toBeVisible();
    await page.getByRole('button', { name: 'Start work' }).click();
    await expect(page.getByText('Work started. You are now the assignee.')).toBeVisible();
    const result = await recordAll(page, 'CHK-3002', leaver);
    expect(result.tooEarly, 'an immediate cutoff is already due').toEqual([]);
    expect(result.accepted.length).toBeGreaterThan(0);
    await shot(page, 'offboarding-urgent-06-taylor-all-tasks-recorded');
    await page.getByRole('button', { name: 'Complete request' }).click();
    const confirm = page.getByRole('dialog', { name: `Complete ${request.reference}` });
    await confirm.getByRole('button', { name: 'Complete request' }).click();
    await expect(page.getByText('The request was completed.')).toBeVisible();
    await shot(page, 'offboarding-urgent-07-taylor-completed');
  });

  test('Riley sees it completed and no technician task detail', async () => {
    const { page } = riley;
    await page.goto(request.url);
    await expect(page.getByText('Completed', { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('table', { name: 'Tasks' })).toHaveCount(0);
    await expect(page.getByText('CHK-3002')).toHaveCount(0);
    await shot(page, 'offboarding-urgent-08-riley-completed');
  });
});
