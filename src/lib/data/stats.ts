import { CATEGORIES, type Category } from '../import/types';
import type { PintMartenDB } from './db';

export interface Stats {
	consumptions: number;
	drinks: number;
	producers: number;
	venues: number;
	byCategory: Record<Category, number>;
	naDrinks: number;
	openReviews: number;
	firstDate: string | null;
	lastDate: string | null;
}

export async function getStats(db: PintMartenDB): Promise<Stats> {
	const drinks = await db.drinks.toArray();
	const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, 0])) as Record<Category, number>;
	for (const d of drinks) byCategory[d.category]++;
	const first = await db.consumptions.orderBy('ts').first();
	const last = await db.consumptions.orderBy('ts').last();
	return {
		consumptions: await db.consumptions.count(),
		drinks: drinks.length,
		producers: await db.producers.count(),
		venues: await db.venues.count(),
		byCategory,
		naDrinks: drinks.filter((d) => d.isNA).length,
		openReviews: await db.reviewItems.where('status').equals('open').count(),
		firstDate: first?.date ?? null,
		lastDate: last?.date ?? null
	};
}

/**
 * Removes every record. Settings (such as the routing key) stay; cached routes go, since they
 * hold places you searched from. The database itself stays so the app keeps working.
 */
export async function deleteAllData(db: PintMartenDB): Promise<void> {
	const tables = db.tables.filter((t) => t.name !== 'settings');
	await db.transaction('rw', tables, async () => {
		await Promise.all(tables.map((t) => t.clear()));
	});
}
