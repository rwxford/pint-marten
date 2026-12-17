import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

const overpass = readFileSync('tests/fixtures/overpass-raleigh.json', 'utf8');
/** Every Overpass instance the app may try (src/lib/map/config.ts), so none is reached for real. */
const OVERPASS =
	/^https:\/\/(overpass-api\.de|overpass\.private\.coffee|overpass\.kumi\.systems)\//;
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

/** What the mocked openrouteservice answers; null for the default happy path. */
type OrsReply = (call: OrsCall) => { status: number; json: unknown } | null;

async function mockServices(page: Page, reply: OrsReply | number = () => null) {
	const custom: OrsReply =
		typeof reply === 'number'
			? () => ({ status: reply, json: { error: 'Access to this API has been disallowed' } })
			: reply;
	const ors: OrsCall[] = [];
	await page.route('https://tiles.openfreemap.org/**', (route) =>
		route.fulfill({ contentType: 'application/json', body: style })
	);
	await page.route(OVERPASS, (route) =>
		route.fulfill({ contentType: 'application/json', body: overpass })
	);
	await page.route('https://api.heigit.org/**', (route) => {
		const req = route.request();
		const path = new URL(req.url()).pathname;
		const body = req.postDataJSON();
		const call = { path, auth: req.headers()['authorization'] ?? null, body };
		ors.push(call);
		const answer = custom(call);
		if (answer)
			return route.fulfill({
				status: answer.status,
				contentType: 'application/json',
				body: JSON.stringify(answer.json)
			});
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
	// Venues go to the matrix closest-first from the rounded origin: Taproom, Bottle Stop,
	// Garden Hall, Corner Pub, getting 1, 4, 3 and 7 minutes from the mock.
	await expect(items.nth(1)).toContainText('Garden Hall');
	await expect(items.nth(1)).toContainText('3 min walk');
	await expect(items.nth(2)).toContainText('Bottle Stop');
	await expect(items.nth(2)).toContainText('4 min walk');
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
	await expect(page.getByRole('link', { name: 'Check Settings' })).toBeVisible();
	await expect(page.getByText(/venues within 15 min walk \(estimated\)/)).toBeVisible();
	await expect(list(page).getByRole('listitem').first()).toContainText('≈');
	expect(ors).toHaveLength(1);
});

test('a used-up daily quota (also a 403) does not blame the key', async ({ page }) => {
	await mockServices(page, () => ({ status: 403, json: { error: 'Quota exceeded' } }));
	await saveKey(page);
	await nearMe(page);
	await expect(page.getByText(/today’s openrouteservice quota.*your key is fine/)).toBeVisible();
	await expect(page.getByText(/didn’t accept your key/)).toHaveCount(0);
	await expect(page.getByRole('link', { name: 'Check Settings' })).toBeVisible();
	await expect(page.getByText(/venues within 15 min walk \(estimated\)/)).toBeVisible();
});

test('a list tap or zoom keeps every reachable venue listed', async ({ page }) => {
	const problems = trackProblems(page);
	await mockServices(page);
	await saveKey(page);
	await nearMe(page);
	const summary = page.getByText('4 venues within 15 min walk', { exact: true });
	await expect(summary).toBeVisible();
	await expect(list(page).getByRole('listitem')).toHaveCount(4);

	// Zoom right in, so the viewport holds far less than the reachable area, then select a venue:
	// both move the map and fire moveend, which used to reload only the venues in view.
	for (let i = 0; i < 4; i++) await page.getByRole('button', { name: 'Zoom in' }).click();
	await expect
		.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('pint-marten:map-view')!).zoom))
		.toBeGreaterThanOrEqual(17);
	await list(page)
		.getByRole('button', { name: /The Corner Pub/ })
		.click();
	await expect(page.getByRole('region', { name: 'Selected venue' })).toContainText(
		'The Corner Pub'
	);
	await page.waitForTimeout(800);
	await expect(summary).toBeVisible();
	await expect(list(page).getByRole('listitem')).toHaveCount(4);
	expect(problems).toEqual([]);
});

test('"Search this area" after "Near me" searches where the map now is', async ({ page }) => {
	const ors = await mockServices(page);
	await saveKey(page);
	await nearMe(page);
	await expect(mapRegion(page)).toHaveAttribute('data-origin', 'you');
	const before = ors.filter((c) => c.path.includes('/isochrones/')).length;

	// Selecting a venue eases the map onto it, just as a pan moves the center.
	await list(page)
		.getByRole('button', { name: /The Corner Pub/ })
		.click();
	await expect
		.poll(() =>
			page.evaluate(() => JSON.parse(localStorage.getItem('pint-marten:map-view')!).center[0])
		)
		.toBeGreaterThan(-78.637);
	await page.getByRole('button', { name: 'Search this area' }).click();
	await expect(mapRegion(page)).toHaveAttribute('data-origin', 'search');
	await expect(page.getByText('Travel times from the center of your search.')).toBeVisible();
	const isochrones = ors.filter((c) => c.path.includes('/isochrones/'));
	expect(isochrones).toHaveLength(before + 1);
	// Not the GPS fix (rounded to -78.638, 35.78): the panned map's center.
	expect(isochrones.at(-1)!.body.locations[0]).not.toEqual([-78.638, 35.78]);
});

test('a failed search clears the previous travel results', async ({ page }) => {
	await mockServices(page);
	await nearMe(page);
	await expect(page.getByText(/venues within 15 min walk \(estimated\)/)).toBeVisible();

	// The next venue search fails: driving covers cells not saved yet, so Overpass is asked.
	await page.unroute(OVERPASS);
	await page.route(OVERPASS, (route) => route.fulfill({ status: 500, body: '' }));
	await page.getByRole('radio', { name: 'Drive' }).check({ force: true });
	await expect(page.getByRole('alert')).toBeVisible();
	await expect(page.getByText(/venues within \d+ min (walk|drive)/)).toHaveCount(0);
	await expect(mapRegion(page)).not.toHaveAttribute('data-reach', /.+/);
});

test('moving the slider searches once it settles, not on every step', async ({ page }) => {
	const ors = await mockServices(page);
	await saveKey(page);
	await nearMe(page);
	await expect(page.getByText('4 venues within 15 min walk', { exact: true })).toBeVisible();
	const isochrones = () => ors.filter((c) => c.path.includes('/isochrones/')).length;
	expect(isochrones()).toBe(1);

	const slider = page.getByRole('slider', { name: 'Time limit in minutes' });
	await slider.focus();
	for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight');
	// The label follows each step at once.
	await expect(page.getByText('Within 30 min')).toBeVisible();
	await expect(page.getByText('4 venues within 30 min walk', { exact: true })).toBeVisible();
	expect(isochrones()).toBe(2);
	expect(ors.filter((c) => c.path.includes('/isochrones/')).at(-1)!.body.range).toEqual([1800]);
});

test('says when a long drive reaches beyond one search', async ({ page }) => {
	const huge = {
		type: 'Polygon',
		coordinates: [
			[
				[-79.2, 35.3],
				[-78.1, 35.3],
				[-78.1, 36.2],
				[-79.2, 36.2],
				[-79.2, 35.3]
			]
		]
	};
	await mockServices(page, (call) =>
		call.path.endsWith('/isochrones/driving-car')
			? { status: 200, json: { type: 'FeatureCollection', features: [{ geometry: huge }] } }
			: null
	);
	await saveKey(page);
	await nearMe(page);
	const note = page.getByText(/bigger than one search covers/);
	await expect(note).toHaveCount(0);
	await page.getByRole('radio', { name: 'Drive' }).check({ force: true });
	await expect(page.getByText(/venues within 20 min drive/)).toBeVisible();
	await expect(note).toBeVisible();
});

test('places you added get local estimates and are never sent for routing', async ({ page }) => {
	const ors = await mockServices(page);
	await saveKey(page);
	await page.goto('/map');
	await expect(page.locator('.map canvas')).toBeAttached();
	// A place added by hand, inside the reachable area.
	await page.evaluate(
		() =>
			new Promise<void>((resolve, reject) => {
				const open = indexedDB.open('pint-marten');
				open.onerror = () => reject(open.error);
				open.onsuccess = () => {
					const tx = open.result.transaction('customVenues', 'readwrite');
					tx.objectStore('customVenues').put({
						id: 'custom/test-place',
						name: "TGI Friday's",
						kind: 'restaurant',
						lat: 35.7786,
						lng: -78.6375,
						visited: false,
						addedAt: 0
					});
					tx.oncomplete = () => {
						open.result.close();
						resolve();
					};
				};
			})
	);
	await nearMe(page);
	await expect(list(page).getByRole('button', { name: /TGI Friday's/ })).toContainText('≈');
	const matrix = ors.filter((c) => c.path.includes('/matrix/'));
	expect(matrix).toHaveLength(1);
	expect(matrix[0].body.locations).not.toContainEqual([-78.6375, 35.7786]);
	expect(ors.every((c) => !JSON.stringify(c.body).includes('-78.6375'))).toBe(true);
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
	await expect(page.getByRole('status')).toHaveText(`Key saved: …${KEY.slice(-8)}`);
	await expect(page.getByText(KEY)).toHaveCount(0);
	await expect(page.getByText(KEY.slice(0, 4))).toHaveCount(0);

	await page.reload();
	await expect(page.getByRole('status')).toContainText('Key saved');
	await page.getByRole('button', { name: 'Remove key' }).click();
	await expect(page.getByText('Key removed.')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Remove key' })).toHaveCount(0);
});

test('a long HeiGIT key (over 400 characters) is saved whole', async ({ page }) => {
	const long = `eyJvcmciOi${'Q'.repeat(560)}tail1234`;
	expect(long.length).toBeGreaterThan(400);
	await page.goto('/settings');
	const input = page.getByLabel('openrouteservice key');
	await input.fill(long);
	await expect(input).toHaveValue(long);
	await page.getByRole('button', { name: 'Save key' }).click();
	// The last 8 characters survive only if nothing was cut off.
	await expect(page.getByRole('status')).toHaveText('Key saved: …tail1234');
	await page.reload();
	await expect(page.getByRole('status')).toHaveText('Key saved: …tail1234');
});
