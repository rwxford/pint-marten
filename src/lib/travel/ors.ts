import type { AreaGeometry, LngLat, TravelMode } from './types';

/**
 * openrouteservice hosted API (spec §5), served by HeiGIT. Must match connect-src in
 * vite.config.ts. The old host, api.openrouteservice.org, has answered 410 Gone since
 * 2026-11-24.
 */
export const ORS_ORIGIN = 'https://api.heigit.org';
/** Path prefix for openrouteservice on the shared HeiGIT API host. */
export const ORS_BASE_PATH = '/openrouteservice/v2';

export const ORS_PROFILES: Record<TravelMode, string> = {
	walk: 'foot-walking',
	drive: 'driving-car'
};

/** Venues per travel-time matrix request (spec §4.3: "the top ~25 candidates"). */
export const MATRIX_LIMIT = 25;

export type OrsErrorKind = 'auth' | 'quota' | 'network' | 'service';

export class OrsError extends Error {
	constructor(
		readonly kind: OrsErrorKind,
		message: string
	) {
		super(message);
	}
}

const MESSAGES: Record<OrsErrorKind, string> = {
	auth: 'openrouteservice didn’t accept your key. Check it in Settings.',
	quota: 'You’ve reached openrouteservice’s request limit for now.',
	network: 'Couldn’t reach openrouteservice.',
	service: 'openrouteservice couldn’t work out travel times here.'
};

export type Fetch = typeof fetch;

async function post(
	path: string,
	body: unknown,
	key: string,
	fetchImpl: Fetch,
	accept: string
): Promise<unknown> {
	let res: Response;
	try {
		res = await fetchImpl(`${ORS_ORIGIN}${path}`, {
			method: 'POST',
			headers: {
				Authorization: key,
				'Content-Type': 'application/json',
				Accept: accept
			},
			body: JSON.stringify(body),
			credentials: 'omit',
			referrerPolicy: 'no-referrer'
		});
	} catch {
		throw new OrsError('network', MESSAGES.network);
	}
	if (res.status === 401 || res.status === 403) throw new OrsError('auth', MESSAGES.auth);
	if (res.status === 429) throw new OrsError('quota', MESSAGES.quota);
	if (!res.ok) throw new OrsError('service', MESSAGES.service);
	try {
		return await res.json();
	} catch {
		throw new OrsError('service', MESSAGES.service);
	}
}

const isPosition = (p: unknown): p is number[] =>
	Array.isArray(p) && p.length >= 2 && p.every((n) => typeof n === 'number' && Number.isFinite(n));
const isRing = (r: unknown): r is number[][] =>
	Array.isArray(r) && r.length >= 4 && r.every(isPosition);
const isRings = (r: unknown): r is number[][][] =>
	Array.isArray(r) && r.length > 0 && r.every(isRing);

/** The area reachable from `origin` within `minutes`, as a polygon. */
export async function fetchIsochrone(
	origin: LngLat,
	mode: TravelMode,
	minutes: number,
	key: string,
	fetchImpl: Fetch = fetch
): Promise<AreaGeometry> {
	const data = (await post(
		`${ORS_BASE_PATH}/isochrones/${ORS_PROFILES[mode]}`,
		{ locations: [[origin.lng, origin.lat]], range: [minutes * 60], range_type: 'time' },
		key,
		fetchImpl,
		'application/geo+json, application/json'
	)) as { features?: { geometry?: { type?: string; coordinates?: unknown } }[] };
	const g = data?.features?.[0]?.geometry;
	if (g?.type === 'Polygon' && isRings(g.coordinates))
		return { type: 'Polygon', coordinates: g.coordinates };
	if (
		g?.type === 'MultiPolygon' &&
		Array.isArray(g.coordinates) &&
		g.coordinates.length > 0 &&
		g.coordinates.every(isRings)
	)
		return { type: 'MultiPolygon', coordinates: g.coordinates as number[][][][] };
	throw new OrsError('service', MESSAGES.service);
}

/**
 * Travel time in seconds from `origin` to each destination, in order; null where no route was
 * found. At most MATRIX_LIMIT destinations per call.
 */
export async function fetchMatrix(
	origin: LngLat,
	destinations: readonly LngLat[],
	mode: TravelMode,
	key: string,
	fetchImpl: Fetch = fetch
): Promise<(number | null)[]> {
	if (destinations.length === 0) return [];
	if (destinations.length > MATRIX_LIMIT) throw new RangeError('Too many destinations');
	const data = (await post(
		`${ORS_BASE_PATH}/matrix/${ORS_PROFILES[mode]}`,
		{
			locations: [origin, ...destinations].map((p) => [p.lng, p.lat]),
			sources: [0],
			destinations: destinations.map((_, i) => i + 1),
			metrics: ['duration']
		},
		key,
		fetchImpl,
		'application/json'
	)) as { durations?: unknown };
	const row = Array.isArray(data?.durations) ? data.durations[0] : null;
	if (!Array.isArray(row) || row.length !== destinations.length)
		throw new OrsError('service', MESSAGES.service);
	return row.map((s) => (typeof s === 'number' && Number.isFinite(s) && s >= 0 ? s : null));
}
