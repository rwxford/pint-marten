import type { TravelMode } from './types';

/**
 * Straight-line travel estimates, used without a routing key or when routing fails. Streets
 * wander, so the straight line is stretched by a detour factor; driving adds a couple of
 * minutes for getting going and parking.
 */
const WALK_KMH = 4.8;
const WALK_DETOUR = 1.25;
const DRIVE_KMH = 35;
const DRIVE_DETOUR = 1.35;
const DRIVE_OVERHEAD_MIN = 2;

export function estimateMinutes(meters: number, mode: TravelMode): number {
	const km = meters / 1000;
	return mode === 'walk'
		? ((km * WALK_DETOUR) / WALK_KMH) * 60
		: ((km * DRIVE_DETOUR) / DRIVE_KMH) * 60 + DRIVE_OVERHEAD_MIN;
}

/** The straight-line distance an estimate allows within `minutes` (inverse of the above). */
export function estimateReachMeters(minutes: number, mode: TravelMode): number {
	const km =
		mode === 'walk'
			? ((minutes / 60) * WALK_KMH) / WALK_DETOUR
			: ((Math.max(minutes - DRIVE_OVERHEAD_MIN, 0) / 60) * DRIVE_KMH) / DRIVE_DETOUR;
	return km * 1000;
}
