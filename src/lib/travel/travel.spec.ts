import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, type PintMartenDB } from '../data/db';
import { deleteAllData } from '../data/stats';
import { countCells, MAX_CELLS_PER_SEARCH } from '../venues/grid';
import { estimateMinutes, estimateReachMeters } from './estimate';
import { areaBbox, clipToSearchLimit, inArea, roundForRouting } from './geometry';
import {
	classify403,
	fetchIsochrone,
	fetchMatrix,
	MATRIX_LIMIT,
	ORS_ORIGIN,
	ORS_TIMEOUT_MS,
	OrsError
} from './ors';
import {
	clampMinutes,
	getRoutingKey,
	getTravelPrefs,
	normalizeRoutingKey,
	setRoutingKey,
	setTravelPrefs
} from './settings';
import { NO_KEY_NOTICE, ROUTE_CACHE_TTL_MS, travelArea, travelTimes } from './travel';
import type { AreaGeometry } from './types';

const KEY = '5b3ce3597851110001cf6248abcdef0123456789';
const origin = { lat: 35.77961, lng: -78.63824 };
/** A square about 1.1 km across around the origin. */
const square: AreaGeometry = {
	type: 'Polygon',
	coordinates: [
		[
			[-78.645, 35.775],
			[-78.632, 35.775],
			[-78.632, 35.785],
			[-78.645, 35.785],
			[-78.645, 35.775]
		]
	]
};

function jsonResponse(body: unknown, status = 200) {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json' }
	});
}

let db: PintMartenDB;
let n = 0;
beforeEach(() => {
	db = openDatabase(`travel-${n++}`);
});

describe('geometry', () => {
	it('tests points against polygons with holes and multipolygons', () => {
		expect(inArea({ lng: -78.64, lat: 35.78 }, square)).toBe(true);
		expect(inArea({ lng: -78.65, lat: 35.78 }, square)).toBe(false);
		const holed: AreaGeometry = {
			type: 'Polygon',
			coordinates: [
				square.coordinates[0],
				[
					[-78.641, 35.779],
					[-78.639, 35.779],
					[-78.639, 35.781],
					[-78.641, 35.781],
					[-78.641, 35.779]
				]
			]
		};
		expect(inArea({ lng: -78.64, lat: 35.78 }, holed)).toBe(false);
		const multi: AreaGeometry = {
			type: 'MultiPolygon',
			coordinates: [
				square.coordinates,
				[
					[
						[0, 0],
						[1, 0],
						[1, 1],
						[0, 1],
						[0, 0]
					]
				]
			]
		};
		expect(inArea({ lng: 0.5, lat: 0.5 }, multi)).toBe(true);
		expect(areaBbox(square)).toEqual({
			south: 35.775,
			west: -78.645,
			north: 35.785,
			east: -78.632
		});
	});

	it('keeps travel searches within the venue cache limit', () => {
		const huge = { south: 35, west: -79.5, north: 36.5, east: -77.5 };
		const clipped = clipToSearchLimit(huge, origin);
		expect(countCells(clipped)).toBeLessThanOrEqual(MAX_CELLS_PER_SEARCH);
		expect(clipped.south).toBeLessThan(origin.lat);
		expect(clipped.east).toBeGreaterThan(origin.lng);
	});

	it('rounds locations to about 110 m before sending them', () => {
		expect(roundForRouting(origin)).toEqual({ lat: 35.78, lng: -78.638 });
	});
});

describe('estimates', () => {
	it('turns distance into minutes and back', () => {
		expect(Math.round(estimateMinutes(1000, 'walk'))).toBe(16);
		expect(Math.round(estimateMinutes(10_000, 'drive'))).toBe(25);
		for (const mode of ['walk', 'drive'] as const)
			expect(estimateMinutes(estimateReachMeters(20, mode), mode)).toBeCloseTo(20);
	});
});

describe('openrouteservice client', () => {
	it('requests an isochrone with the key and rounded inputs', async () => {
		const fetchImpl = vi.fn(async () =>
			jsonResponse({ type: 'FeatureCollection', features: [{ geometry: square }] })
		);
		const area = await fetchIsochrone({ lat: 35.78, lng: -78.638 }, 'walk', 15, KEY, {
			fetchImpl
		});
		expect(area).toEqual(square);
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe('https://api.heigit.org/openrouteservice/v2/isochrones/foot-walking');
		expect(url.startsWith(ORS_ORIGIN)).toBe(true);
		expect((init.headers as Record<string, string>).Authorization).toBe(KEY);
		expect(JSON.parse(init.body as string)).toEqual({
			locations: [[-78.638, 35.78]],
			range: [900],
			range_type: 'time'
		});
	});

	it('requests a one-to-many matrix', async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({ durations: [[120, null]] }));
		const seconds = await fetchMatrix(
			{ lat: 1, lng: 2 },
			[
				{ lat: 3, lng: 4 },
				{ lat: 5, lng: 6 }
			],
			'drive',
			KEY,
			{ fetchImpl }
		);
		expect(seconds).toEqual([120, null]);
		const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe('https://api.heigit.org/openrouteservice/v2/matrix/driving-car');
		expect(JSON.parse(init.body as string)).toEqual({
			locations: [
				[2, 1],
				[4, 3],
				[6, 5]
			],
			sources: [0],
			destinations: [1, 2],
			metrics: ['duration']
		});
	});

	it('maps failures to kinds the app can explain', async () => {
		const run = (f: typeof fetch) => fetchIsochrone(origin, 'walk', 15, KEY, { fetchImpl: f });
		await expect(run(async () => jsonResponse({}, 401))).rejects.toMatchObject({ kind: 'auth' });
		await expect(run(async () => jsonResponse({}, 403))).rejects.toMatchObject({
			kind: 'refused'
		});
		await expect(run(async () => jsonResponse({}, 429))).rejects.toMatchObject({ kind: 'quota' });
		await expect(run(async () => jsonResponse({}, 500))).rejects.toMatchObject({ kind: 'service' });
		await expect(run(async () => jsonResponse({ features: [] }))).rejects.toBeInstanceOf(OrsError);
		await expect(
			run(async () => {
				throw new TypeError('offline');
			})
		).rejects.toMatchObject({ kind: 'network' });
	});
});

describe('403 responses (HeiGIT uses 403 for a bad key and for a used-up quota)', () => {
	const run = (body: unknown) =>
		fetchIsochrone(origin, 'walk', 15, KEY, { fetchImpl: async () => jsonResponse(body, 403) });

	it('blames the key only when the body says so', async () => {
		await expect(run({ error: 'Access to this API has been disallowed' })).rejects.toMatchObject({
			kind: 'auth',
			message: expect.stringMatching(/Check it in Settings/)
		});
	});

	it('reports a used-up quota without blaming the key', async () => {
		for (const error of [
			'Quota exceeded',
			'Daily limit reached',
			{ message: 'Rate limit exceeded' }
		])
			await expect(run({ error })).rejects.toMatchObject({
				kind: 'quota',
				message: expect.stringMatching(/your key is fine/)
			});
	});

	it('stays neutral when the body says neither', async () => {
		await expect(run('')).rejects.toMatchObject({ kind: 'refused' });
		expect(classify403('<html>Forbidden</html>')).toBe('refused');
		// Quota wording wins over key wording: deleting a working key is the worse mistake.
		expect(classify403('API key over quota')).toBe('quota');
	});
});

describe('cancelling and timing out', () => {
	/** A fetch that only settles when its signal aborts. */
	const hanging: typeof fetch = (_url, init) =>
		new Promise((_resolve, reject) => {
			init?.signal?.addEventListener('abort', () =>
				reject(new DOMException('aborted', 'AbortError'))
			);
		});

	it('reports a request superseded by a newer search as aborted', async () => {
		const controller = new AbortController();
		const p = fetchIsochrone(origin, 'walk', 15, KEY, {
			fetchImpl: hanging,
			signal: controller.signal
		});
		controller.abort();
		await expect(p).rejects.toMatchObject({ kind: 'aborted' });
		// Already aborted: no request at all.
		const fetchImpl = vi.fn(hanging);
		await expect(
			fetchMatrix(origin, [origin], 'walk', KEY, { fetchImpl, signal: controller.signal })
		).rejects.toMatchObject({ kind: 'aborted' });
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('gives up on a request that takes too long', async () => {
		await expect(
			fetchIsochrone(origin, 'walk', 15, KEY, { fetchImpl: hanging, timeoutMs: 20 })
		).rejects.toMatchObject({ kind: 'timeout', message: expect.stringMatching(/too long/) });
		expect(ORS_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000);
	});

	it('passes an abort up instead of falling back to estimates', async () => {
		const controller = new AbortController();
		controller.abort();
		const q = { origin, mode: 'walk' as const, minutes: 15, key: KEY, signal: controller.signal };
		await expect(travelArea(db, { ...q, fetchImpl: hanging })).rejects.toMatchObject({
			kind: 'aborted'
		});
		await expect(
			travelTimes(db, {
				...q,
				fetchImpl: hanging,
				area: square,
				destinations: [{ id: 'node/1', lat: 35.7797, lng: -78.6381 }]
			})
		).rejects.toMatchObject({ kind: 'aborted' });
	});
});

describe('travelArea', () => {
	it('estimates a search area without a key, without any request', async () => {
		const fetchImpl = vi.fn();
		const r = await travelArea(db, { origin, mode: 'walk', minutes: 15, key: null, fetchImpl });
		expect(r).toMatchObject({ area: null, notice: NO_KEY_NOTICE });
		expect(r.searchBbox.north - r.searchBbox.south).toBeGreaterThan(0.015);
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('caches routed areas for a day per rounded origin, mode and minutes', async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({ features: [{ geometry: square }] }));
		const q = { origin, mode: 'walk' as const, minutes: 15, key: KEY, fetchImpl, now: 1_000 };
		expect((await travelArea(db, q)).area).toEqual(square);
		await travelArea(db, { ...q, origin: { lat: 35.7798, lng: -78.6381 } });
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		await travelArea(db, { ...q, minutes: 20 });
		await travelArea(db, { ...q, mode: 'drive' });
		await travelArea(db, { ...q, now: 1_000 + ROUTE_CACHE_TTL_MS + 1 });
		expect(fetchImpl).toHaveBeenCalledTimes(4);
	});

	it('says when the reachable area is bigger than one search covers', async () => {
		const walk = await travelArea(db, { origin, mode: 'walk', minutes: 15, key: null });
		expect(walk.clipped).toBe(false);
		const longDrive = await travelArea(db, { origin, mode: 'drive', minutes: 60, key: null });
		expect(longDrive.clipped).toBe(true);
		expect(countCells(longDrive.searchBbox)).toBeLessThanOrEqual(MAX_CELLS_PER_SEARCH);

		const huge: AreaGeometry = {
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
		const routed = await travelArea(db, {
			origin,
			mode: 'drive',
			minutes: 60,
			key: KEY,
			fetchImpl: async () => jsonResponse({ features: [{ geometry: huge }] })
		});
		expect(routed).toMatchObject({ area: huge, clipped: true });
		const small = await travelArea(db, {
			origin,
			mode: 'walk',
			minutes: 15,
			key: KEY,
			fetchImpl: async () => jsonResponse({ features: [{ geometry: square }] })
		});
		expect(small.clipped).toBe(false);
	});

	it('falls back to estimates when routing fails', async () => {
		const r = await travelArea(db, {
			origin,
			mode: 'walk',
			minutes: 15,
			key: KEY,
			fetchImpl: async () => jsonResponse({}, 401)
		});
		expect(r.area).toBeNull();
		expect(r.notice).toMatch(/didn’t accept your key.*estimated/);
	});
});

describe('travelTimes', () => {
	const inside = { id: 'node/1', lat: 35.7797, lng: -78.6381 };
	const alsoInside = { id: 'node/2', lat: 35.783, lng: -78.635 };
	const outside = { id: 'node/3', lat: 35.8, lng: -78.6 };

	it('keeps venues inside the area and routes the nearest', async () => {
		const fetchImpl = vi.fn(async () => jsonResponse({ durations: [[95, 610]] }));
		const q = {
			origin,
			mode: 'walk' as const,
			minutes: 15,
			key: KEY,
			area: square,
			destinations: [outside, alsoInside, inside],
			fetchImpl
		};
		const { times, notice } = await travelTimes(db, q);
		expect(notice).toBeNull();
		expect([...times.keys()]).toEqual(['node/1', 'node/2']);
		expect(times.get('node/1')).toEqual({ minutes: 2, estimated: false });
		expect(times.get('node/2')).toEqual({ minutes: 10, estimated: false });
		// Closest first in the request.
		const body = JSON.parse(
			(fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string
		);
		expect(body.locations[1]).toEqual([inside.lng, inside.lat]);

		// Cached: a second look sends nothing.
		await travelTimes(db, q);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it('routes at most MATRIX_LIMIT venues and estimates the rest', async () => {
		const many = Array.from({ length: MATRIX_LIMIT + 5 }, (_, i) => ({
			id: `node/${100 + i}`,
			lat: 35.776 + i * 0.0002,
			lng: -78.64
		}));
		const fetchImpl = vi.fn(async () =>
			jsonResponse({ durations: [Array(MATRIX_LIMIT).fill(300)] })
		);
		const { times } = await travelTimes(db, {
			origin,
			mode: 'walk',
			minutes: 15,
			key: KEY,
			area: square,
			destinations: many,
			fetchImpl
		});
		const values = [...times.values()];
		expect(values.filter((t) => !t.estimated)).toHaveLength(MATRIX_LIMIT);
		expect(values.filter((t) => t.estimated)).toHaveLength(5);
	});

	it('picks matrix venues by distance from the rounded origin, not the exact one', async () => {
		// Exact origin rounds to (35.780, -78.638). A is nearer the exact point, B the rounded one.
		const exact = { lat: 35.7796, lng: -78.6384 };
		const a = { id: 'node/a', lat: 35.7792, lng: -78.6388 };
		const b = { id: 'node/b', lat: 35.7806, lng: -78.6378 };
		const fetchImpl = vi.fn(async () => jsonResponse({ durations: [[60, 120]] }));
		await travelTimes(db, {
			origin: exact,
			mode: 'walk',
			minutes: 15,
			key: KEY,
			area: square,
			destinations: [a, b],
			fetchImpl
		});
		const body = JSON.parse(
			(fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string
		);
		expect(body.locations).toEqual([
			[-78.638, 35.78],
			[b.lng, b.lat],
			[a.lng, a.lat]
		]);
	});

	it('expires each cached matrix time on its own schedule', async () => {
		const a = { id: 'node/a', lat: 35.7797, lng: -78.6381 };
		const b = { id: 'node/b', lat: 35.783, lng: -78.635 };
		const sent: number[][][] = [];
		const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
			const body = JSON.parse(init!.body as string);
			sent.push(body.locations.slice(1));
			return jsonResponse({ durations: [body.destinations.map(() => 300)] });
		});
		const hour = 60 * 60 * 1000;
		const q = { origin, mode: 'walk' as const, minutes: 15, key: KEY, area: square, fetchImpl };
		await travelTimes(db, { ...q, destinations: [a], now: 0 });
		// 20 h later B is new: only B is fetched, and A's time is reused.
		await travelTimes(db, { ...q, destinations: [a, b], now: 20 * hour });
		// 25 h after A was fetched it has expired, though the record was rewritten at 20 h.
		const late = await travelTimes(db, { ...q, destinations: [a, b], now: 25 * hour });
		expect(sent).toEqual([[[a.lng, a.lat]], [[b.lng, b.lat]], [[a.lng, a.lat]]]);
		expect(late.times.get('node/b')).toEqual({ minutes: 5, estimated: false });
	});

	it('treats matrix cache records from before per-venue expiry as expired', async () => {
		const a = { id: 'node/a', lat: 35.7797, lng: -78.6381 };
		await db.routeCache.put({
			key: 'mtx|35.780,-78.638|walk',
			fetchedAt: 0,
			data: { 'node/a': 60 }
		});
		const fetchImpl = vi.fn(async () => jsonResponse({ durations: [[300]] }));
		const { times } = await travelTimes(db, {
			origin,
			mode: 'walk',
			minutes: 15,
			key: KEY,
			area: square,
			destinations: [a],
			fetchImpl,
			now: 1000
		});
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(times.get('node/a')).toEqual({ minutes: 5, estimated: false });
	});

	it('estimates without a key, keeping only venues within the limit', async () => {
		const { times } = await travelTimes(db, {
			origin,
			mode: 'walk',
			minutes: 15,
			key: null,
			area: null,
			destinations: [inside, outside]
		});
		expect([...times.keys()]).toEqual(['node/1']);
		expect(times.get('node/1')!.estimated).toBe(true);
	});

	it('keeps estimates when the matrix request fails', async () => {
		const { times, notice } = await travelTimes(db, {
			origin,
			mode: 'walk',
			minutes: 15,
			key: KEY,
			area: square,
			destinations: [inside],
			fetchImpl: async () => jsonResponse({}, 429)
		});
		expect(times.get('node/1')!.estimated).toBe(true);
		expect(notice).toMatch(/quota/);
	});
});

describe('settings', () => {
	it('stores travel preferences and repairs bad values', async () => {
		expect(await getTravelPrefs(db)).toEqual({ mode: 'walk', minutes: { walk: 15, drive: 20 } });
		await setTravelPrefs(db, { mode: 'drive', minutes: { walk: 25, drive: 45 } });
		expect(await getTravelPrefs(db)).toEqual({ mode: 'drive', minutes: { walk: 25, drive: 45 } });
		await db.settings.put({ key: 'travel', value: { mode: 'fly', minutes: { walk: 999 } } });
		expect(await getTravelPrefs(db)).toEqual({ mode: 'walk', minutes: { walk: 60, drive: 20 } });
		expect(clampMinutes(7)).toBe(5);
		expect(clampMinutes(NaN)).toBe(5);
	});

	it('stores the routing key and keeps it when history is deleted', async () => {
		expect(normalizeRoutingKey(`  ${KEY}\n`)).toBe(KEY);
		expect(normalizeRoutingKey('two words here and more')).toBeNull();
		expect(normalizeRoutingKey('short')).toBeNull();
		// HeiGIT keys are long base64 strings.
		const long = `ey${'A'.repeat(180)}NDYy${'B'.repeat(20)}0=`;
		expect(normalizeRoutingKey(long)).toBe(long);
		expect(normalizeRoutingKey('k'.repeat(1000))).toHaveLength(1000);
		expect(normalizeRoutingKey('k'.repeat(1001))).toBeNull();
		await setRoutingKey(db, KEY);
		await db.routeCache.put({ key: 'x', fetchedAt: 1, data: {} });
		await deleteAllData(db);
		expect(await getRoutingKey(db)).toBe(KEY);
		expect(await db.routeCache.count()).toBe(0);
		await setRoutingKey(db, null);
		expect(await getRoutingKey(db)).toBeNull();
	});
});
