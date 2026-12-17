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

/** How long one request may take before it's given up (spec §4.3). */
export const ORS_TIMEOUT_MS = 20_000;

/**
 * `refused`: a 403 whose body doesn't say whether the key or the daily quota is the problem
 * (HeiGIT answers 403 for both). `aborted`: a newer search replaced this one; callers drop it.
 */
export type OrsErrorKind =
	'auth' | 'quota' | 'refused' | 'network' | 'timeout' | 'service' | 'aborted';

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
	quota: 'You’ve used up today’s openrouteservice quota. It renews daily; your key is fine.',
	refused:
		'openrouteservice refused the request: either the key is wrong or today’s quota is used up. Check Settings, or try again later.',
	network: 'Couldn’t reach openrouteservice.',
	timeout: 'openrouteservice took too long to answer.',
	service: 'openrouteservice couldn’t work out travel times here.',
	aborted: 'Replaced by a newer search.'
};

const QUOTA_WORDS = /quota|limit|exceed|too many/i;
const KEY_WORDS = /disallow|invalid|unauthori[sz]|api ?key|token|not allowed|denied/i;

/**
 * HeiGIT answers 403 both for a bad key and for a used-up daily quota, so the body decides.
 * Quota wording wins: telling someone to delete a working key is the worse mistake.
 */
export function classify403(body: string): OrsErrorKind {
	if (QUOTA_WORDS.test(body)) return 'quota';
	if (KEY_WORDS.test(body)) return 'auth';
	return 'refused';
}

const fail = (kind: OrsErrorKind) => new OrsError(kind, MESSAGES[kind]);

export type Fetch = typeof fetch;

export interface RequestOptions {
	fetchImpl?: Fetch;
	/** Aborts the request when a newer search starts. */
	signal?: AbortSignal;
	timeoutMs?: number;
}

async function post(
	path: string,
	body: unknown,
	key: string,
	accept: string,
	{ fetchImpl = fetch, signal, timeoutMs = ORS_TIMEOUT_MS }: RequestOptions
): Promise<unknown> {
	if (signal?.aborted) throw fail('aborted');
	const controller = new AbortController();
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	const onAbort = () => controller.abort();
	signal?.addEventListener('abort', onAbort);
	const why = () => (timedOut ? 'timeout' : signal?.aborted ? 'aborted' : null);
	try {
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
				referrerPolicy: 'no-referrer',
				signal: controller.signal
			});
		} catch {
			throw fail(why() ?? 'network');
		}
		if (res.status === 401) throw fail('auth');
		if (res.status === 403) {
			const text = await res.text().catch(() => '');
			throw fail(classify403(text.slice(0, 2000)));
		}
		if (res.status === 429) throw fail('quota');
		if (!res.ok) throw fail('service');
		try {
			return await res.json();
		} catch {
			throw fail(why() ?? 'service');
		}
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', onAbort);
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
	options: RequestOptions = {}
): Promise<AreaGeometry> {
	const data = (await post(
		`${ORS_BASE_PATH}/isochrones/${ORS_PROFILES[mode]}`,
		{ locations: [[origin.lng, origin.lat]], range: [minutes * 60], range_type: 'time' },
		key,
		'application/geo+json, application/json',
		options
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
	throw fail('service');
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
	options: RequestOptions = {}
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
		'application/json',
		options
	)) as { durations?: unknown };
	const row = Array.isArray(data?.durations) ? data.durations[0] : null;
	if (!Array.isArray(row) || row.length !== destinations.length) throw fail('service');
	return row.map((s) => (typeof s === 'number' && Number.isFinite(s) && s >= 0 ? s : null));
}
