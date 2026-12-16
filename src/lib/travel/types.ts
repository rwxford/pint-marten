export type TravelMode = 'walk' | 'drive';

export const TRAVEL_MODES: readonly TravelMode[] = ['walk', 'drive'];

/** Time-limit slider range (spec §4.3). */
export const MIN_MINUTES = 5;
export const MAX_MINUTES = 60;
export const MINUTES_STEP = 5;
export const DEFAULT_MINUTES: Record<TravelMode, number> = { walk: 15, drive: 20 };

export const MODE_LABELS: Record<TravelMode, string> = { walk: 'walk', drive: 'drive' };

export interface LngLat {
	lng: number;
	lat: number;
}

/** GeoJSON polygon geometry: rings of [lng, lat] positions, the first ring the outline. */
export type AreaGeometry =
	| { type: 'Polygon'; coordinates: number[][][] }
	| { type: 'MultiPolygon'; coordinates: number[][][][] };

export interface TravelTime {
	minutes: number;
	/** True when estimated from straight-line distance rather than routed. */
	estimated: boolean;
}
