// Support access: Olivia requests a grant for Acacia, Oscar (a different operator) approves it,
// then revokes it early. Both steps ask for a fresh authenticator code.
import { expect, test } from '@playwright/test';
import { PEOPLE, goNav, settle, shot, signIn, stepUp, type Signed } from './helpers.ts';

test.describe.configure({ mode: 'serial' });

const OSCAR = 'oscar.operator@ictechnology.example';
let olivia: Signed;
let oscar: Signed;
const reference = `E2E-REVOKE-${Date.now()}`;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(240_000);
  olivia = await signIn(browser, PEOPLE.olivia);
  oscar = await signIn(browser, OSCAR);
});

test.afterAll(async () => {
  await Promise.all([olivia, oscar].map((who) => who?.context.close()));
});

test('Olivia requests support access to Acacia and waits for another operator', async () => {
  const { page } = olivia;
  await goNav(page, 'Support access');
  await settle(page);
  await page.getByRole('button', { name: 'Request support access' }).click();
  const dialog = page.getByRole('dialog', { name: 'Request support access' });
  await dialog.getByLabel('Find the company').fill('Acacia');
  await dialog.getByLabel(/^Company/).selectOption({ label: 'Acacia Architects' });
  await dialog.getByLabel('Reason').selectOption({ label: 'A request is stuck' });
  await dialog.getByLabel('Reference').fill(reference);
  await dialog.getByLabel('Read requests in the work queue').check();
  await dialog.getByRole('button', { name: 'Request access' }).click();
  await stepUp(page, PEOPLE.olivia, page.getByRole('cell', { name: new RegExp(reference) }));
  const row = page.getByRole('row').filter({ hasText: reference });
  await expect(row).toBeVisible();
  await expect(row).toContainText('Acacia Architects');
  await expect(row).toContainText('Waiting for another operator');
  await expect(row.getByRole('button', { name: /Approve|Revoke/ })).toHaveCount(0);
});

test('Oscar approves it as the independent reviewer', async () => {
  const { page } = oscar;
  await goNav(page, 'Support access');
  await settle(page);
  const row = page.getByRole('row').filter({ hasText: reference });
  await expect(row).toContainText('Requested');
  await row.getByRole('button', { name: 'Approve' }).click();
  const dialog = page.getByRole('dialog', { name: 'Approve support access' });
  await dialog.getByRole('button', { name: 'Approve' }).click();
  await stepUp(page, OSCAR, row.getByText('Approved'));
  await expect(page.getByRole('dialog', { name: 'Approve support access' })).toBeHidden();
  await expect(row).toContainText('Approved');
  await expect(row.getByRole('button', { name: /^Revoke/ })).toBeVisible();
  await shot(page, 'grant-01-approved');
});

test('Oscar revokes the grant and the Revoke button is gone', async () => {
  const { page } = oscar;
  const row = page.getByRole('row').filter({ hasText: reference });
  await row.getByRole('button', { name: /^Revoke/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Revoke support access' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Revoke access' }).click();
  await stepUp(page, OSCAR, row.getByText('Revoked'));
  await expect(dialog).toBeHidden();
  await expect(row).toContainText('Revoked');
  await expect(row.getByRole('button', { name: /Revoke/ })).toHaveCount(0);
  await shot(page, 'grant-02-grants-table-revoked');

  await page.reload();
  await settle(page);
  const after = page.getByRole('row').filter({ hasText: reference });
  await expect(after).toContainText('Revoked');
  await expect(after.getByRole('button')).toHaveCount(0);
});
