import type { Bbox } from '../venues/types';
import type { AreaGeometry, LngLat } from './types';

/** Ray casting on one ring of [lng, lat] positions. */
function inRing(lng: number, lat: number, ring: number[][]): boolean {
	let inside = false;
	for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
		const [xi, yi] = ring[i];
		const [xj, yj] = ring[j];
		if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
	}
	return inside;
}

function inPolygon(lng: number, lat: number, rings: number[][][]): boolean {
	if (!rings.length || !inRing(lng, lat, rings[0])) return false;
	// Later rings are holes.
	return !rings.slice(1).some((hole) => inRing(lng, lat, hole));
}

export function inArea(p: LngLat, area: AreaGeometry): boolean {
	return area.type === 'Polygon'
		? inPolygon(p.lng, p.lat, area.coordinates)
		: area.coordinates.some((poly) => inPolygon(p.lng, p.lat, poly));
}

export function areaBbox(area: AreaGeometry): Bbox {
	const rings = area.type === 'Polygon' ? area.coordinates : area.coordinates.flat();
	const b: Bbox = { south: Infinity, west: Infinity, north: -Infinity, east: -Infinity };
	for (const ring of rings)
		for (const [lng, lat] of ring) {
			b.south = Math.min(b.south, lat);
			b.north = Math.max(b.north, lat);
			b.west = Math.min(b.west, lng);
			b.east = Math.max(b.east, lng);
		}
	return b;
}

/**
 * The largest box a travel search fetches venues for: 0.2° square, which never spans more than
 * 5 × 5 venue-cache cells, the per-search limit (about 20 × 20 km at mid latitudes).
 */
export const MAX_SEARCH_HALF_DEGREES = 0.1;

/** Clips a box to the largest search box around the origin, keeping the origin inside. */
export function clipToSearchLimit(b: Bbox, origin: LngLat): Bbox {
	const h = MAX_SEARCH_HALF_DEGREES - 1e-6;
	return {
		south: Math.min(Math.max(b.south, origin.lat - h), origin.lat),
		north: Math.max(Math.min(b.north, origin.lat + h), origin.lat),
		west: Math.min(Math.max(b.west, origin.lng - h), origin.lng),
		east: Math.max(Math.min(b.east, origin.lng + h), origin.lng)
	};
}

/** A box reaching `meters` from the origin in every direction. */
export function bboxAroundMeters(origin: LngLat, meters: number): Bbox {
	const dLat = meters / 111_320;
	const dLng = meters / (111_320 * Math.max(Math.cos((origin.lat * Math.PI) / 180), 0.01));
	return {
		south: origin.lat - dLat,
		north: origin.lat + dLat,
		west: origin.lng - dLng,
		east: origin.lng + dLng
	};
}

/**
 * Rounds a coordinate to 3 decimals (about 110 m) before it is sent to the routing service or
 * used as a cache key (spec §6: location is rounded before sending).
 */
export function roundForRouting(p: LngLat): LngLat {
	const r = (n: number) => Math.round(n * 1000) / 1000;
	return { lng: r(p.lng), lat: r(p.lat) };
}
