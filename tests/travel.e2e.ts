import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

const overpass = readFileSync('tests/fixtures/overpass-raleigh.json', 'utf8');
const style = JSON.stringify({
	version: 8,
	sources: {},
	layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#e8e4da' } }]
});
const KEY = '5b3ce3597851110001cf6248testkey0123456789';

/**
 * Reachable on foot in the fixture: Test Taproom, Garden Hall, Bottle Stop and The Corner Pub.
 * Fictional Fox Brewing, Orchard Hollow Cider and Golden Comb Meadery are outside.
 */
const area = {
	type: 'Polygon',
	coordinates: [
		[
			[-78.6395, 35.777],
			[-78.635, 35.777],
			[-78.635, 35.7805],
			[-78.6395, 35.7805],
			[-78.6395, 35.777]
		]
	]
};

test.use({
	geolocation: { latitude: 35.7796, longitude: -78.6382 },
	permissions: ['geolocation'],
	serviceWorkers: 'block'
});

interface OrsCall {
	path: string;
	auth: string | null;
	body: { locations: number[][]; range?: number[]; destinations?: number[] };
}

async function mockServices(page: Page, orsStatus = 200) {
	const ors: OrsCall[] = [];
	await page.route('https://tiles.openfreemap.org/**', (route) =>
		route.fulfill({ contentType: 'application/json', body: style })
	);
	await page.route('https://overpass-api.de/**', (route) =>
		route.fulfill({ contentType: 'application/json', body: overpass })
	);
	await page.route('https://api.heigit.org/**', (route) => {
		const req = route.request();
		const path = new URL(req.url()).pathname;
		const body = req.postDataJSON();
		ors.push({ path, auth: req.headers()['authorization'] ?? null, body });
		if (orsStatus !== 200) return route.fulfill({ status: orsStatus, body: '{}' });
		if (path.includes('/isochrones/'))
			return route.fulfill({
				contentType: 'application/geo+json',
				body: JSON.stringify({ type: 'FeatureCollection', features: [{ geometry: area }] })
			});
		// 1, 4, 3 and 7 minutes, in the order the venues were sent (closest first).
		const seconds = [60, 240, 180, 420];
		return route.fulfill({
			contentType: 'application/json',
			body: JSON.stringify({
				durations: [body.destinations.map((_: number, i: number) => seconds[i] ?? 600)]
			})
		});
	});
	return ors;
}

function trackProblems(page: Page) {
	const problems: string[] = [];
	page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
	page.on('pageerror', (e) => problems.push(e.message));
	return problems;
}

async function saveKey(page: Page, key = KEY) {
	await page.goto('/settings');
	await page.getByLabel('openrouteservice key').fill(key);
	await page.getByRole('button', { name: 'Save key' }).click();
	await expect(page.getByRole('status')).toContainText('Key saved');
}

async function nearMe(page: Page) {
	await page.goto('/map');
	await expect(page.locator('.map canvas')).toBeAttached();
	await page.getByRole('button', { name: 'Near me' }).click();
	// With a key, venues are fetched only for the routed area, so the count varies.
	await expect(page.getByRole('status')).toHaveText(/^\d+ venues in this area$/);
}

const list = (page: Page) => page.getByRole('list', { name: 'Venues' });
const mapRegion = (page: Page) => page.getByRole('region', { name: 'Map of nearby venues' });

test('estimates travel times from distance without a key', async ({ page }) => {
	const problems = trackProblems(page);
	const ors = await mockServices(page);
	await nearMe(page);

	await expect(page.getByText(/venues within 15 min walk \(estimated\)/)).toBeVisible();
	await expect(page.getByRole('link', { name: 'Add a key' })).toBeVisible();
	await expect(mapRegion(page)).toHaveAttribute('data-reach', 'estimated');
	await expect(list(page).getByRole('listitem').first()).toContainText('Test Taproom');
	await expect(list(page).getByRole('listitem').first()).toContainText('≈ 1 min walk');

	// Driving, then a shorter limit; both are remembered on the device.
	await page.getByRole('radio', { name: 'Drive' }).check({ force: true });
	await expect(page.getByText(/venues within 20 min drive \(estimated\)/)).toBeVisible();
	await page.getByRole('slider', { name: 'Time limit in minutes' }).fill('10');
	await expect(page.getByText(/venues within 10 min drive/)).toBeVisible();
	await page.reload();
	await expect(page.getByRole('radio', { name: 'Drive' })).toBeChecked();
	await expect(page.getByText('Within 10 min')).toBeVisible();

	expect(ors).toEqual([]);
	expect(problems).toEqual([]);
});

test('uses openrouteservice for the reachable area and travel times', async ({ page }) => {
	const problems = trackProblems(page);
	const ors = await mockServices(page);
	await saveKey(page);
	await nearMe(page);

	await expect(page.getByText('4 venues within 15 min walk', { exact: true })).toBeVisible();
	await expect(mapRegion(page)).toHaveAttribute('data-reach', 'routed');
	const items = list(page).getByRole('listitem');
	await expect(items).toHaveCount(4);
	await expect(items.nth(0)).toContainText('Test Taproom');
	await expect(items.nth(0)).toContainText('1 min walk');
	await expect(items.nth(1)).toContainText('Bottle Stop');
	await expect(items.nth(1)).toContainText('3 min walk');
	await expect(items.nth(3)).toContainText('The Corner Pub');
	await expect(list(page)).not.toContainText('Orchard Hollow');
	await expect(list(page)).not.toContainText('≈');

	// The key goes in the header, and the location is rounded to about 100 m.
	expect(ors.map((c) => c.path)).toEqual([
		'/openrouteservice/v2/isochrones/foot-walking',
		'/openrouteservice/v2/matrix/foot-walking'
	]);
	expect(ors.every((c) => c.auth === KEY)).toBe(true);
	expect(ors[0].body.locations).toEqual([[-78.638, 35.78]]);
	expect(ors[0].body.range).toEqual([900]);
	expect(ors[1].body.locations[0]).toEqual([-78.638, 35.78]);
	expect(ors[1].body.locations).toHaveLength(5);

	await page.getByRole('radio', { name: 'Drive' }).check({ force: true });
	await expect(page.getByText('4 venues within 20 min drive', { exact: true })).toBeVisible();
	expect(ors.map((c) => c.path).slice(2)).toEqual([
		'/openrouteservice/v2/isochrones/driving-car',
		'/openrouteservice/v2/matrix/driving-car'
	]);

	// Back to walking reuses the saved results.
	await page.getByRole('radio', { name: 'Walk' }).check({ force: true });
	await expect(page.getByText('4 venues within 15 min walk', { exact: true })).toBeVisible();
	expect(ors).toHaveLength(4);
	expect(problems).toEqual([]);
});

test('explains a refused key and falls back to estimates', async ({ page }) => {
	const ors = await mockServices(page, 403);
	await saveKey(page);
	await nearMe(page);
	await expect(page.getByText(/didn’t accept your key/)).toBeVisible();
	await expect(page.getByText(/venues within 15 min walk \(estimated\)/)).toBeVisible();
	await expect(list(page).getByRole('listitem').first()).toContainText('≈');
	expect(ors).toHaveLength(1);
});

test('saves, masks and removes the key in Settings', async ({ page }) => {
	await page.goto('/');
	await page.getByRole('link', { name: 'Settings' }).click();
	await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();

	await page.getByLabel('openrouteservice key').fill('not a key');
	await page.getByRole('button', { name: 'Save key' }).click();
	await expect(page.getByRole('alert')).toContainText('doesn’t look like an openrouteservice key');

	await page.getByLabel('openrouteservice key').fill(`  ${KEY}  `);
	await page.getByRole('button', { name: 'Save key' }).click();
	await expect(page.getByRole('status')).toHaveText(
		`Key saved: ${KEY.slice(0, 4)}…${KEY.slice(-4)}`
	);
	await expect(page.getByText(KEY)).toHaveCount(0);

	await page.reload();
	await expect(page.getByRole('status')).toContainText('Key saved');
	await page.getByRole('button', { name: 'Remove key' }).click();
	await expect(page.getByText('Key removed.')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Remove key' })).toHaveCount(0);
});
