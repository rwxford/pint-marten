import { cleanString } from '../import/normalize';
import { cellId } from './grid';
import type { Bbox, OsmVenue, VenueKind } from './types';

/**
 * Overpass QL for drinking venues in a box: bars, pubs and beer gardens; breweries, cideries
 * and wineries (some meaderies are tagged as wineries); and bottle shops. `out center` gives
 * buildings (ways) a single point.
 */
export function buildOverpassQuery(b: Bbox): string {
	const box = [b.south, b.west, b.north, b.east].map((n) => n.toFixed(5)).join(',');
	return [
		'[out:json][timeout:25];',
		'(',
		`  nwr["amenity"~"^(bar|pub|biergarten)$"](${box});`,
		`  nwr["craft"~"^(brewery|cider|winery|meadery)$"](${box});`,
		`  nwr["microbrewery"="yes"](${box});`,
		`  nwr["shop"~"^(alcohol|beverages)$"](${box});`,
		');',
		'out center tags;'
	].join('\n');
}

interface OverpassElement {
	type: string;
	id: number;
	lat?: number;
	lon?: number;
	center?: { lat: number; lon: number };
	tags?: Record<string, string>;
}

const MEAD = /\bmead/i;
const CIDER = /\bcider/i;

export function venueKind(tags: Record<string, string>): VenueKind | null {
	const name = tags.name ?? '';
	const craft = tags.craft;
	if (craft === 'meadery' || (craft === 'winery' && MEAD.test(name))) return 'meadery';
	if (craft === 'cider' || (craft === 'winery' && CIDER.test(name))) return 'cidery';
	if (craft === 'brewery' || tags.microbrewery === 'yes') return 'brewery';
	if (tags.amenity === 'pub') return 'pub';
	if (tags.amenity === 'biergarten') return 'biergarten';
	if (tags.amenity === 'bar') return 'bar';
	if (tags.shop === 'alcohol' || tags.shop === 'beverages') return 'bottle_shop';
	return null;
}

/** Converts an Overpass JSON response to venues. Unnamed and unrecognized features are dropped. */
export function parseOverpass(data: unknown): OsmVenue[] {
	const elements = (data as { elements?: unknown })?.elements;
	if (!Array.isArray(elements)) throw new Error('Unexpected Overpass response');
	const venues: OsmVenue[] = [];
	for (const el of elements as OverpassElement[]) {
		const tags = el?.tags;
		if (!tags || !['node', 'way', 'relation'].includes(el.type)) continue;
		const lat = el.lat ?? el.center?.lat;
		const lng = el.lon ?? el.center?.lon;
		const name = cleanString(tags.name, 120);
		const kind = venueKind(tags);
		if (!name || !kind || typeof lat !== 'number' || typeof lng !== 'number') continue;
		venues.push({
			osmId: `${el.type}/${el.id}`,
			name,
			kind,
			lat,
			lng,
			openingHours: cleanString(tags.opening_hours, 200),
			website: safeHttpUrl(tags.website ?? tags['contact:website']),
			cell: cellId(lat, lng)
		});
	}
	return venues;
}

/** Only http(s) links are kept, so a crafted tag can't become a javascript: link. */
function safeHttpUrl(value: string | undefined): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
	} catch {
		return null;
	}
}

export class OverpassError extends Error {
	constructor(
		message: string,
		readonly busy: boolean
	) {
		super(message);
	}
}

/** Shown when every Overpass instance failed; venues saved on the device still show. */
export const OVERPASS_UNAVAILABLE =
	'The OpenStreetMap venue search isn’t answering right now. Try again in a few minutes; places you’ve already searched still show.';

/** How long one Overpass instance gets before the next is tried. */
export const OVERPASS_TIMEOUT_MS = 30_000;

/**
 * Overpass reports a query it gave up on (timeout, memory) as HTTP 200 with a `remark`, and
 * partial or no results; treat that as a failure rather than "no venues here".
 */
const RUNTIME_ERROR = /runtime error|timed out|out of memory/i;

/** Queries one Overpass API instance. Only the bounding box is sent. */
export async function fetchOverpass(
	b: Bbox,
	endpoint: string,
	fetchFn: typeof fetch = fetch
): Promise<OsmVenue[]> {
	let res: Response;
	try {
		res = await fetchFn(endpoint, {
			method: 'POST',
			headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
			body: `data=${encodeURIComponent(buildOverpassQuery(b))}`,
			credentials: 'omit',
			referrerPolicy: 'no-referrer',
			signal: AbortSignal.timeout(OVERPASS_TIMEOUT_MS)
		});
	} catch {
		// A reset connection, a timeout, or an error page without CORS headers (which the browser
		// won't let the page read) all land here.
		throw new OverpassError('The venue search service didn’t answer.', true);
	}
	if (res.status === 429 || res.status === 504) {
		throw new OverpassError('The venue search service is busy. Try again in a minute.', true);
	}
	if (!res.ok) throw new OverpassError(`Venue search failed (${res.status}).`, res.status >= 500);
	let data: unknown;
	try {
		data = await res.json();
	} catch {
		throw new OverpassError('The venue search service sent an unreadable answer.', true);
	}
	const remark = (data as { remark?: unknown })?.remark;
	if (typeof remark === 'string' && RUNTIME_ERROR.test(remark))
		throw new OverpassError('The venue search service gave up on the query.', true);
	return parseOverpass(data);
}

/**
 * Queries each instance in turn until one answers. When all fail, one plain message says so
 * (never "check your connection": the device is usually online, the service isn't).
 */
export async function fetchOverpassAny(
	b: Bbox,
	endpoints: readonly string[],
	fetchFn: typeof fetch = fetch
): Promise<OsmVenue[]> {
	for (const endpoint of endpoints) {
		try {
			return await fetchOverpass(b, endpoint, fetchFn);
		} catch (e) {
			if (!(e instanceof OverpassError)) throw e;
		}
	}
	throw new OverpassError(OVERPASS_UNAVAILABLE, true);
}
