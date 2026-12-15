// Phone-sized smoke test: the sign-in page and the dashboard fit the screen and the menu opens.
import { expect, test } from '@playwright/test';
import { anonymous, completeSignIn, settle, shot } from './helpers.ts';

const PHONE = { width: 390, height: 844 };
const noSideScroll = (): boolean => document.documentElement.scrollWidth <= document.documentElement.clientWidth;

test('sign-in and dashboard have no horizontal scroll at 390x844 and the menu toggle opens navigation', async ({ browser }) => {
  test.setTimeout(120_000);
  const { context, page } = await anonymous(browser, PHONE);
  try {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    expect(await page.evaluate(noSideScroll), 'sign-in page scrolls sideways').toBe(true);
    await shot(page, 'mobile-01-sign-in');

    // Robin is an ordinary requester who is not used by the other specs.
    await completeSignIn(page, 'robin.requester@acacia.example');
    await expect(page.getByRole('heading', { name: 'Acacia Architects' })).toBeVisible();
    await settle(page);
    expect(await page.evaluate(noSideScroll), 'dashboard scrolls sideways').toBe(true);
    await shot(page, 'mobile-02-dashboard');

    const toggle = page.getByRole('button', { name: 'Menu' });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByRole('link', { name: 'My requests' })).toBeHidden();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const link = page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'My requests' });
    await expect(link).toBeVisible();
    await shot(page, 'mobile-03-menu-open');
    await link.click();
    await expect(page).toHaveURL(/\/requests$/);
    await settle(page);
    expect(await page.evaluate(noSideScroll), 'request list scrolls sideways').toBe(true);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await shot(page, 'mobile-04-my-requests');
  } finally {
    await context.close();
  }
});
