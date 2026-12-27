// User journeys against the real client + server, with fake maps (server/evals/fixtures.js)
// and the fake model (server/src/ai/fakeModel.js). Each test gets a fresh browser context,
// so a fresh anonymous session and an empty history.
import { test, expect } from '@playwright/test';

const DOWNTOWN = { latitude: 47.5615, longitude: -52.7126 };

async function startFromMyLocation(page, context) {
  await context.grantPermissions(['geolocation']);
  await context.setGeolocation(DOWNTOWN);
  await page.getByTestId('use-location').click();
  await expect(page.getByTestId('start-label')).toContainText('My location');
}

async function askAi(page, text) {
  await page.getByTestId('ai-input').fill(text);
  await page.getByTestId('ai-plan').click();
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('history-empty')).toBeVisible();
});

test('location denied: typed start and destination give a route', async ({ page, context }) => {
  await context.clearPermissions();
  await page.getByTestId('use-location').click();
  await expect(page.getByTestId('location-status')).toContainText('Location denied');
  // No browser key in e2e: the map area shows a notice and the rest of the app keeps working.
  await expect(page.getByTestId('map-unavailable')).toBeVisible();

  await page.getByTestId('start-input').fill('Memorial University');
  await page.getByTestId('start-find').click();
  await page.getByTestId('candidate').filter({ hasText: 'Memorial University' }).click();
  await expect(page.getByTestId('start-label')).toContainText('Memorial University');

  await page.getByTestId('dest-input').fill('Avalon Mall');
  await page.getByTestId('dest-find').click();
  await page.getByTestId('candidate').filter({ hasText: 'Avalon Mall' }).click();
  await expect(page.getByTestId('dest-label')).toContainText('Avalon Mall');

  await page.getByTestId('get-route').click();
  await expect(page.getByTestId('route-summary')).toHaveText(/\d+(\.\d)? km · \d+ min/);
});

test('AI ambiguity: pick a mall, confirm, then delete from history', async ({ page, context }) => {
  await startFromMyLocation(page, context);
  await askAi(page, 'take me to the mall and stop for gas');

  await expect(page.getByTestId('ai-question')).toContainText('Which mall');
  const options = page.getByTestId('ai-option');
  await expect(options).toHaveCount(2);
  await options.filter({ hasText: 'Avalon Mall' }).click();

  const stops = page.getByTestId('plan-review').getByTestId('plan-stop');
  await expect(stops).toHaveText([/Gas/, 'Avalon Mall']);
  await page.getByTestId('plan-confirm').click();
  await expect(page.getByTestId('trip-saved')).toContainText('Trip saved');

  const items = page.getByTestId('history-item');
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText('Avalon Mall');
  await items.first().getByTestId('history-delete').click();
  await expect(page.getByTestId('history-empty')).toBeVisible();
  await expect(items).toHaveCount(0);

  // The agent trace stays open after the plan: at least 3 visible rows (model, tool, ... steps).
  const traceRows = page.getByTestId('agent-trace').getByTestId('agent-trace-row');
  await expect(traceRows.nth(2)).toBeVisible();
  await expect(page.getByTestId('agent-trace')).toContainText('planner.v3');
});

test('constraint conflict: three stops in 20 minutes shows alternatives', async ({ page, context }) => {
  await startFromMyLocation(page, context);
  await askAi(page, 'get gas, pharmacy and coffee and arrive at Avalon Mall in 20 minutes');

  // Red conflict box, with the deadline the code read from "in 20 minutes" (the fake model sends none).
  const conflict = page.getByTestId('plan-conflict');
  await expect(conflict).toBeVisible();
  await expect(conflict).toHaveClass(/conflict-box/);
  await expect(conflict).toHaveCSS('background-color', 'rgb(254, 242, 242)');
  await expect(conflict).toContainText(/✗ Misses the 20 min deadline \(\d{1,2}:\d{2} [AP]M\): arrives [\d.]+ min late/);
  await expect(page.getByTestId('plan-review').getByText(/^✓ /)).toHaveCount(0);
  await expect(conflict.getByTestId('plan-alternative').first()).toBeVisible();
});

test('AI outage: planner unavailable, typed text kept, manual entry still works', async ({ page, context }) => {
  await startFromMyLocation(page, context);
  await askAi(page, 'simulate timeout');

  await expect(page.getByTestId('ai-unavailable')).toContainText('AI planner unavailable');
  await expect(page.getByTestId('ai-input')).toHaveValue('simulate timeout');
  await expect(page.getByTestId('ai-plan')).toBeEnabled();
  await expect(page.getByTestId('start-input')).toBeEnabled();
  await expect(page.getByTestId('dest-input')).toBeEnabled();
  await expect(page.getByTestId('use-location')).toBeEnabled();
});

test('mid-trip change: add a pharmacy after the gas station, same trip in history', async ({ page, context }) => {
  await startFromMyLocation(page, context);
  await askAi(page, 'take me to the mall and stop for gas');
  await page.getByTestId('ai-option').filter({ hasText: 'Avalon Mall' }).click();
  await page.getByTestId('plan-confirm').click();
  await expect(page.getByTestId('trip-saved')).toContainText('Trip saved');
  await expect(page.getByTestId('history-item')).toHaveCount(1);

  await page.getByTestId('change-plan-input').fill('add a pharmacy after the gas station, keep my deadline');
  await page.getByTestId('change-plan-submit').click();

  const diff = page.getByTestId('change-diff');
  await expect(diff.getByTestId('change-summary')).toContainText(/Added: .*Pharmacy after .*Gas/);
  await expect(diff.getByTestId('change-summary')).toContainText(/ETA .* → /);
  await diff.getByTestId('change-confirm').click();
  await expect(page.getByTestId('change-saved')).toBeVisible();

  // Still ONE trip: the same one, now start -> gas -> pharmacy -> Avalon Mall (3 stops after the start).
  const items = page.getByTestId('history-item');
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText(/My location → [^→]*Gas[^→]* → [^→]*Pharmacy → Avalon Mall/);
  await expect(page.getByTestId('route-legs').locator('li')).toHaveCount(3);

  // Saved on the server, not only in the page: same after a reload.
  await page.reload();
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText(/My location → [^→]*Gas[^→]* → [^→]*Pharmacy → Avalon Mall/);
});
