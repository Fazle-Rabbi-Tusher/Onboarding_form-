/// <reference lib="dom" />
// The portal in a real browser: sign in with an emailed code, raise a new starter step by
// step, see the helpdesk email, and edit licence counts as ICTechnology.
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

  for (const heading of ['Contact details', 'Manager and business']) {
    await expect(page.getByRole('heading', { name: heading, level: 2 })).toBeVisible();
    await page.getByRole('button', { name: 'Continue' }).click();
  }

  // Access: several entries per question, or Not applicable.
  await expect(page.getByRole('heading', { name: 'Access', level: 2 })).toBeVisible();
  const groups = page.getByRole('textbox', { name: 'Email / distribution groups' });
  await groups.fill('All Staff');
  await groups.press('Enter');
  await groups.fill('Operations Team');
  await page.getByRole('button', { name: 'Add to Email / distribution groups' }).click();
  await groups.fill('all staff');
  await groups.press('Enter');
  await expect(page.getByRole('list', { name: 'Email / distribution groups: added' }).getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'Remove Operations Team' }).click();
  await groups.fill('Design Studio');
  await groups.press('Enter');
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('2 things to fix before this can be sent')).toBeVisible();
  await expect(page.getByText('Add at least one, or choose Not applicable.').first()).toBeVisible();
  await page.getByRole('button', { name: 'Not applicable for Shared mailbox access' }).click();
  await expect(page.getByRole('button', { name: 'Not applicable for Shared mailbox access' })).toHaveAttribute('aria-pressed', 'true');
  // An entry typed but not yet added is kept when moving on.
  await page.getByRole('textbox', { name: 'SharePoint / Teams permissions' }).fill('Project Site');
  await noViolations(page);
  await page.getByRole('button', { name: 'Continue' }).click();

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
  expect(status).toContain('Sent to the ICTechnology helpdesk');

  const mail = await waitForMail(MAIL, 'helpdesk@ictechnology.com.au', new RegExp(reference), since);
  expect(mail.subject).toBe(`${reference} New starter: Jordan Lee (${company.name})`);
  expect(mail.cc).toEqual([email]);
  expect(mail.text).toContain('Job title: Graduate architect');
  expect(mail.text).toContain('Email / distribution groups: \n  All Staff\n  Design Studio');
  expect(mail.text).toContain('Shared mailbox access: Not applicable');
  expect(mail.text).toContain('SharePoint / Teams permissions: Project Site');
  expect(mail.text).toContain('Seat taken: Microsoft 365 (now 2 of 4 used)');
  expect(await seats(company.licences['Microsoft 365'] as string)).toEqual({ total: 4, used: 2 });

  await page.getByRole('button', { name: 'View request' }).click();
  await expect(page.getByText('Sent to helpdesk')).toBeVisible();
  await page.getByRole('link', { name: 'Licences', exact: true }).click();
  const row = page.getByRole('row', { name: /Microsoft 365/ });
  await expect(row).toContainText('2');
  await expect(row).toContainText('4');
});

test('ICTechnology staff edit a company’s licence count', async ({ page }) => {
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

/** A small wordmark drawn in the browser, as PNG bytes. */
async function demoLogo(page: Page, text: string): Promise<Buffer> {
  const dataUrl = await page.evaluate((label) => {
    const canvas = document.createElement('canvas');
    canvas.width = 360;
    canvas.height = 96;
    const g = canvas.getContext('2d') as CanvasRenderingContext2D;
    g.fillStyle = '#2e7d4f';
    g.beginPath();
    g.arc(48, 48, 34, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#1d3340';
    g.font = 'bold 40px Segoe UI, Arial, sans-serif';
    g.textBaseline = 'middle';
    g.fillText(label, 98, 50);
    return canvas.toDataURL('image/png');
  }, text);
  return Buffer.from(dataUrl.replace(/^data:image\/png;base64,/, ''), 'base64');
}

test('each company sees its own logo, uploaded by ICTechnology', async ({ page, browser }) => {
  const company = await testCompany([{ name: 'Microsoft 365', total: 5, used: 1 }]);
  await signIn(page, `brand-${tag()}@ictechnology.com.au`);
  await page.getByRole('link', { name: company.name }).click();
  await expect(page.getByText('No logo yet')).toBeVisible();
  await page.getByLabel('Choose a logo file').setInputFiles({ name: 'logo.png', mimeType: 'image/png', buffer: await demoLogo(page, 'Test Co') });
  const preview = page.getByRole('img', { name: `${company.name} logo` });
  await expect(preview).toBeVisible();
  expect(await preview.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(360);
  // A file that is not an image is refused before it is sent.
  await page.getByLabel('Choose a logo file').setInputFiles({ name: 'logo.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') });
  await expect(page.getByText('Choose a PNG, JPEG or WebP image.')).toBeVisible();

  // The client signs in from a separate browser profile.
  const profile = await browser.newContext({ baseURL: 'https://localhost:8443', ignoreHTTPSErrors: true, reducedMotion: 'reduce' });
  const client = await profile.newPage();
  await signIn(client, `pat-${tag()}@${company.domain}`);
  const logo = client.getByRole('img', { name: `${company.name} home` });
  await expect(logo).toBeVisible();
  expect(await logo.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  await noViolations(client);
  await profile.close();
});

test('ICTechnology staff record a company’s backups and work a leaver from its plan', async ({ page, browser }) => {
  const company = await testCompany([{ name: 'Microsoft 365', total: 4, used: 2 }]);
  const leaverEmail = `sam.patel-${tag()}@${company.domain}`;

  // Staff: setup notes, a backup for only some people, and a note marking the leaver as covered.
  await signIn(page, `runbook-${tag()}@ictechnology.com.au`);
  await expect(page.getByRole('heading', { name: 'Client companies' })).toBeVisible();
  await page.goto(`/admin/companies/${company.id}`);
  await page.getByLabel('Setup notes').fill('Cloud only, Intune laptops');
  await page.getByRole('button', { name: 'Save setup' }).click();
  await expect(page.getByRole('button', { name: 'Save setup' })).toBeDisabled();
  await page.getByRole('button', { name: 'Add a backup' }).click();
  const backup = page.getByRole('dialog', { name: 'Add a backup' });
  await backup.getByLabel('Backup product').selectOption({ label: 'Acronis Cyber Protect' });
  await backup.getByLabel('Who it covers').selectOption('some');
  await backup.getByLabel('How to handle it').fill('Keep 12 months');
  await noViolations(page);
  await backup.getByRole('button', { name: 'Add backup' }).click();
  await expect(page.getByRole('cell', { name: 'Keep 12 months' })).toBeVisible();
  await page.getByRole('button', { name: 'Add notes on a person' }).click();
  const person = page.getByRole('dialog', { name: 'Add notes on a person' });
  await person.getByLabel('Work email').fill(leaverEmail);
  await person.getByLabel('Acronis Cyber Protect').check();
  await person.getByLabel('Notes').fill('Holds the Autodesk admin login');
  await person.getByRole('button', { name: 'Save notes' }).click();
  await expect(page.getByRole('cell', { name: leaverEmail, exact: true })).toBeVisible();
  await noViolations(page);

  // The client raises the leaver, and sees nothing of the plan.
  const client = await browser.newContext({ ignoreHTTPSErrors: true });
  const clientPage = await client.newPage();
  await signIn(clientPage, `office-${tag()}@${company.domain}`);
  await clientPage.getByRole('link', { name: /Leaver/ }).click();
  await clientPage.getByLabel('Full name').fill('Sam Patel');
  await clientPage.getByLabel('Work email').fill(leaverEmail);
  await clientPage.getByLabel('Last working day').fill('2027-02-05');
  for (let i = 0; i < 2; i += 1) await clientPage.getByRole('button', { name: 'Continue' }).click();
  await clientPage.getByRole('combobox', { name: /^Mailbox/ }).selectOption('convert_shared');
  for (let i = 0; i < 2; i += 1) await clientPage.getByRole('button', { name: 'Continue' }).click();
  await clientPage.getByRole('button', { name: 'Send to helpdesk' }).click();
  await expect(clientPage.getByRole('heading', { name: 'Request sent' })).toBeVisible();
  await clientPage.getByRole('button', { name: 'View request' }).click();
  await expect(clientPage.getByRole('heading', { name: 'What was asked' })).toBeVisible();
  const requestUrl = new URL(clientPage.url()).pathname;
  await expect(clientPage.getByRole('heading', { name: 'How to complete it' })).toHaveCount(0);
  await client.close();

  // Staff open it: the steps include the Acronis backup, the person is looked up, the note shows.
  await page.goto(requestUrl);
  await expect(page.getByRole('heading', { name: 'How to complete it' })).toBeVisible();
  await expect(page.getByText(/Backup — Acronis Cyber Protect .* covers Sam Patel/)).toBeVisible();
  await expect(page.getByText('Sample data')).toBeVisible();
  await expect(page.getByText('Microsoft 365 Business Premium')).toBeVisible();
  await expect(page.getByText('Holds the Autodesk admin login')).toBeVisible();
  await page.getByLabel(/^Block sign-in for/).check();
  await expect(page.getByText('1 of 10 done')).toBeVisible();
  await noViolations(page);

  // The engineer finishes it: with steps unticked, the portal asks first. It moves to Done.
  await page.getByRole('button', { name: 'Mark as done' }).click();
  const confirm = page.getByRole('dialog', { name: 'Mark as done with steps unticked?' });
  await expect(confirm.getByText('9 steps are not ticked')).toBeVisible();
  await confirm.getByRole('button', { name: 'Mark as done' }).click();
  await expect(page.getByRole('button', { name: 'Reopen' })).toBeVisible();
  await page.getByRole('link', { name: 'All requests' }).click();
  const reference = /ICT-\d+/;
  await expect(page.getByRole('link', { name: 'Open', exact: false }).first()).toHaveAttribute('aria-current', 'page');
  await page.getByRole('link', { name: /^Done \(/ }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Sam Patel' }).filter({ hasText: company.name })).toContainText(reference);
  await noViolations(page);
});
