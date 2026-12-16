import type { PintMartenDB } from '../data/db';
import {
	DEFAULT_MINUTES,
	MAX_MINUTES,
	MIN_MINUTES,
	MINUTES_STEP,
	TRAVEL_MODES,
	type TravelMode
} from './types';

const ROUTING_KEY = 'routingKey';
const TRAVEL_PREFS = 'travel';

export interface TravelPrefs {
	mode: TravelMode;
	/** The time limit for each mode, so switching back restores what you had. */
	minutes: Record<TravelMode, number>;
}

export const DEFAULT_TRAVEL_PREFS: TravelPrefs = { mode: 'walk', minutes: { ...DEFAULT_MINUTES } };

export function clampMinutes(n: number): number {
	if (!Number.isFinite(n)) return MIN_MINUTES;
	const stepped = Math.round(n / MINUTES_STEP) * MINUTES_STEP;
	return Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, stepped));
}

/** Reads stored preferences, falling back field by field to the defaults for anything invalid. */
export async function getTravelPrefs(db: PintMartenDB): Promise<TravelPrefs> {
	const stored = (await db.settings.get(TRAVEL_PREFS))?.value as Partial<TravelPrefs> | undefined;
	const mode = TRAVEL_MODES.includes(stored?.mode as TravelMode)
		? (stored!.mode as TravelMode)
		: DEFAULT_TRAVEL_PREFS.mode;
	const minutes = { ...DEFAULT_MINUTES };
	for (const m of TRAVEL_MODES) {
		const v = stored?.minutes?.[m];
		if (typeof v === 'number') minutes[m] = clampMinutes(v);
	}
	return { mode, minutes };
}

export async function setTravelPrefs(db: PintMartenDB, prefs: TravelPrefs): Promise<void> {
	await db.settings.put({ key: TRAVEL_PREFS, value: prefs });
}

/**
 * Keys are printable ASCII tokens (HeiGIT's are long base64 strings); anything with spaces or
 * controls is a paste mistake.
 */
const KEY_PATTERN = /^[\x21-\x7e]{16,1000}$/;

export function normalizeRoutingKey(input: string): string | null {
	const key = input.trim();
	return KEY_PATTERN.test(key) ? key : null;
}

export async function getRoutingKey(db: PintMartenDB): Promise<string | null> {
	const v = (await db.settings.get(ROUTING_KEY))?.value;
	return typeof v === 'string' && normalizeRoutingKey(v) ? v : null;
}

export async function setRoutingKey(db: PintMartenDB, key: string | null): Promise<void> {
	if (key === null) await db.settings.delete(ROUTING_KEY);
	else await db.settings.put({ key: ROUTING_KEY, value: key });
}
