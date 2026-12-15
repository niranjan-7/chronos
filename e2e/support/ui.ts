import { expect, Locator, Page } from '@playwright/test';

/** The tenant/persona button in the header, e.g. "Acme Corp / Sarah". */
export function switcher(page: Page, tenantName?: string, firstName?: string): Locator {
  const t = tenantName ?? '(?:Acme Corp|Stark Industries|Globex Corp)';
  const p = firstName ?? '\\w+';
  return page.getByRole('button', { name: new RegExp(`${t}\\s*/\\s*${p}`) });
}

/** Opens the switcher and signs in as another persona (a real /auth/dev-token round trip). */
export async function switchPersona(page: Page, tenantName: string, personaName: string): Promise<void> {
  await switcher(page).click();
  await page.getByRole('button', { name: new RegExp(personaName) }).click();
  await expect(switcher(page, tenantName, personaName.split(' ')[0])).toBeVisible();
}

/** The clickable card of one of "my" tickets, found by its (unique) title. */
export const myTicket = (page: Page, title: string) => page.locator('div.cursor-pointer', { hasText: title });

/** The card of an unassigned ticket in the incoming queue, found by its (unique) title. */
// the page card that wraps the whole queue also matches, so take the innermost (last in document order)
export const queuedTicket = (page: Page, title: string) =>
  page
    .locator('div.rounded-xl', { hasText: title, has: page.getByRole('button', { name: 'Claim', exact: true }) })
    .last();
