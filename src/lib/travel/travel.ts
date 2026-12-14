import type { PintMartenDB } from '../data/db';
import { distanceMeters } from '../venues/match';
import type { Bbox } from '../venues/types';
import { estimateMinutes, estimateReachMeters } from './estimate';
import { areaBbox, bboxAroundMeters, clipToSearchLimit, inArea, roundForRouting } from './geometry';
import { fetchIsochrone, fetchMatrix, MATRIX_LIMIT, OrsError, type Fetch } from './ors';
import type { AreaGeometry, LngLat, TravelMode, TravelTime } from './types';

/** Routing responses are reused for a day (spec §5, "Rate limits"). */
export const ROUTE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export const NO_KEY_NOTICE =
	'Times are estimated from distance. Add a free openrouteservice key in Settings for real travel times.';

export interface TravelQuery {
	origin: LngLat;
	mode: TravelMode;
	minutes: number;
	/** The user's openrouteservice key; null to estimate from distance. */
	key: string | null;
	fetchImpl?: Fetch;
	now?: number;
}

export interface TravelArea {
	/** The routed reachable area; null when estimating from distance. */
	area: AreaGeometry | null;
	/** Where to look for venues: the area's bounds, clipped to the per-search limit. */
	searchBbox: Bbox;
	/** Why times are estimates, or other routing trouble; null when all went well. */
	notice: string | null;
}

async function cached<T>(db: PintMartenDB, key: string, now: number): Promise<T | null> {
	const hit = await db.routeCache.get(key);
	return hit && now - hit.fetchedAt <= ROUTE_CACHE_TTL_MS ? (hit.data as T) : null;
}

async function store(db: PintMartenDB, key: string, data: unknown, now: number) {
	await db.transaction('rw', db.routeCache, async () => {
		await db.routeCache
			.where('fetchedAt')
			.below(now - ROUTE_CACHE_TTL_MS)
			.delete();
		await db.routeCache.put({ key, fetchedAt: now, data });
	});
}

const place = (p: LngLat) => `${p.lat.toFixed(3)},${p.lng.toFixed(3)}`;

function routingNotice(e: unknown): string {
	const base = e instanceof OrsError ? e.message : 'Couldn’t reach openrouteservice.';
	return `${base} Times are estimated from distance for now.`;
}

/**
 * Works out the area reachable in the time limit: an openrouteservice isochrone when there is a
 * key, else a circle from the distance estimate. Routed areas are cached for a day by rounded
 * origin, mode and minutes.
 */
export async function travelArea(db: PintMartenDB, q: TravelQuery): Promise<TravelArea> {
	const now = q.now ?? Date.now();
	const estimate = (notice: string): TravelArea => ({
		area: null,
		searchBbox: clipToSearchLimit(
			bboxAroundMeters(q.origin, estimateReachMeters(q.minutes, q.mode)),
			q.origin
		),
		notice
	});
	if (!q.key) return estimate(NO_KEY_NOTICE);

	const from = roundForRouting(q.origin);
	const cacheKey = `iso|${place(from)}|${q.mode}|${q.minutes}`;
	let area = await cached<AreaGeometry>(db, cacheKey, now);
	if (!area) {
		try {
			area = await fetchIsochrone(from, q.mode, q.minutes, q.key, q.fetchImpl);
		} catch (e) {
			return estimate(routingNotice(e));
		}
		await store(db, cacheKey, area, now);
	}
	return { area, searchBbox: clipToSearchLimit(areaBbox(area), q.origin), notice: null };
}

export interface Destination {
	id: string;
	lat: number;
	lng: number;
}

/**
 * Travel times to the venues you can reach: those inside the routed area (or within the
 * estimated distance). The closest MATRIX_LIMIT get routed times from openrouteservice, cached
 * per rounded origin and mode; the rest, and all of them without a key, are estimates.
 */
export async function travelTimes(
	db: PintMartenDB,
	q: TravelQuery & { area: AreaGeometry | null; destinations: readonly Destination[] }
): Promise<{ times: Map<string, TravelTime>; notice: string | null }> {
	const now = q.now ?? Date.now();
	const withDistance = q.destinations.map((d) => ({
		d,
		meters: distanceMeters(q.origin.lat, q.origin.lng, d.lat, d.lng)
	}));
	const reachable = withDistance
		.filter(({ d, meters }) =>
			q.area ? inArea(d, q.area) : estimateMinutes(meters, q.mode) <= q.minutes
		)
		.sort((a, b) => a.meters - b.meters);

	const times = new Map<string, TravelTime>();
	for (const { d, meters } of reachable)
		times.set(d.id, {
			minutes: Math.max(1, Math.round(estimateMinutes(meters, q.mode))),
			estimated: true
		});
	if (!q.key || !q.area || reachable.length === 0) return { times, notice: null };

	const from = roundForRouting(q.origin);
	const cacheKey = `mtx|${place(from)}|${q.mode}`;
	const known = (await cached<Record<string, number | null>>(db, cacheKey, now)) ?? {};
	const nearest = reachable.slice(0, MATRIX_LIMIT).map(({ d }) => d);
	const missing = nearest.filter((d) => !(d.id in known));
	let notice: string | null = null;
	if (missing.length) {
		try {
			const seconds = await fetchMatrix(from, missing, q.mode, q.key, q.fetchImpl);
			missing.forEach((d, i) => (known[d.id] = seconds[i]));
			await store(db, cacheKey, known, now);
		} catch (e) {
			notice = routingNotice(e);
		}
	}
	for (const d of nearest) {
		const s = known[d.id];
		if (typeof s === 'number')
			times.set(d.id, { minutes: Math.max(1, Math.round(s / 60)), estimated: false });
	}
	return { times, notice };
}
