import { CELL_DEGREES, cellIndex as index } from './rules';
import type { Bbox } from './types';

export { CELL_DEGREES, cellId } from './rules';

/** Upper bound on cells per search, roughly 20 km × 20 km at mid latitudes. */
export const MAX_CELLS_PER_SEARCH = 25;

/** Number of cells covering the box, computed without building the list. */
export function countCells(b: Bbox): number {
	const rows = index(b.north) - index(b.south) + 1;
	const cols = index(b.east) - index(b.west) + 1;
	return rows > 0 && cols > 0 ? rows * cols : 0;
}

/**
 * Cell IDs covering the box. Callers must check `countCells` first: a zoomed-out view covers
 * hundreds of thousands of cells, and building that list would stall the page.
 */
export function cellsForBbox(b: Bbox): string[] {
	const cells: string[] = [];
	for (let y = index(b.south); y <= index(b.north); y++) {
		for (let x = index(b.west); x <= index(b.east); x++) cells.push(`${y}:${x}`);
	}
	return cells;
}

export function cellBbox(id: string): Bbox {
	const [y, x] = id.split(':').map(Number);
	const round = (n: number) => Math.round(n * 1e6) / 1e6;
	return {
		south: round(y * CELL_DEGREES),
		west: round(x * CELL_DEGREES),
		north: round((y + 1) * CELL_DEGREES),
		east: round((x + 1) * CELL_DEGREES)
	};
}

/** Smallest box containing all the given cells. */
export function unionBbox(cells: string[]): Bbox {
	const boxes = cells.map(cellBbox);
	return {
		south: Math.min(...boxes.map((b) => b.south)),
		west: Math.min(...boxes.map((b) => b.west)),
		north: Math.max(...boxes.map((b) => b.north)),
		east: Math.max(...boxes.map((b) => b.east))
	};
}

export function inBbox(lat: number, lng: number, b: Bbox): boolean {
	return lat >= b.south && lat <= b.north && lng >= b.west && lng <= b.east;
}
