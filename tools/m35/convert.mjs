// M3.5 T1 measurement only: GeoJSON sequence of filtered OSM features -> 1° tiles of 0.05° cells.
// The venue rules here are a simplified copy of src/lib/venues/osm.ts for sizing; T2 replaces
// this with the app's own code and an identity test. Usage:
//   osmium export ... -f geojsonseq | node convert.mjs <outDir>   (prints stats as JSON)
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const outDir = process.argv[2];
const CELL = 0.05;
const MEAD = /\bmead/i;
const CIDER = /\bcider/i;

function kind(t) {
	const name = t.name ?? '';
	const craft = t.craft;
	if (craft === 'meadery' || (craft === 'winery' && MEAD.test(name))) return 'meadery';
	if (craft === 'cider' || (craft === 'winery' && CIDER.test(name))) return 'cidery';
	if (craft === 'brewery' || t.microbrewery === 'yes') return 'brewery';
	if (t.amenity === 'pub') return 'pub';
	if (t.amenity === 'biergarten') return 'biergarten';
	if (t.amenity === 'bar') return 'bar';
	if (t.shop === 'alcohol' || t.shop === 'beverages') return 'bottle_shop';
	return null;
}

function center(g) {
	if (g.type === 'Point') return g.coordinates;
	const ring =
		g.type === 'Polygon'
			? g.coordinates[0]
			: g.type === 'MultiPolygon'
				? g.coordinates[0][0]
				: g.type === 'LineString'
					? g.coordinates
					: null;
	if (!ring?.length) return null;
	let x = 0;
	let y = 0;
	for (const [a, b] of ring) {
		x += a;
		y += b;
	}
	return [x / ring.length, y / ring.length];
}

const idx = (d) => Math.floor(d / CELL + 1e-9);
const tiles = new Map();
let read = 0;
let kept = 0;
const kinds = {};

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const raw of rl) {
	// geojsonseq records may start with an ASCII record separator (U+001E).
	const line = (raw.startsWith('\u001e') ? raw.slice(1) : raw).trim();
	if (!line) continue;
	read++;
	const f = JSON.parse(line);
	const t = f.properties ?? {};
	const name = typeof t.name === 'string' ? t.name.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
	const k = kind(t);
	const c = center(f.geometry);
	if (!name || !k || !c) continue;
	const [lng, lat] = c;
	const type = t['@type'];
	const id = t['@id'];
	const venue = {
		osmId: `${type}/${id}`,
		name,
		kind: k,
		lat: Math.round(lat * 1e6) / 1e6,
		lng: Math.round(lng * 1e6) / 1e6,
		openingHours: t.opening_hours ? String(t.opening_hours).slice(0, 200) : null,
		website: t.website ?? t['contact:website'] ?? null,
		cell: `${idx(lat)}:${idx(lng)}`
	};
	const tile = `${Math.floor(lat)}/${Math.floor(lng)}`;
	if (!tiles.has(tile)) tiles.set(tile, new Map());
	// A closed way comes out both as a line and as an area: count it once.
	if (!tiles.get(tile).has(venue.osmId)) {
		kept++;
		kinds[k] = (kinds[k] ?? 0) + 1;
	}
	tiles.get(tile).set(venue.osmId, venue);
}

// Merge into tiles written by earlier regions (extracts overlap at borders).
for (const [tile, byId] of tiles) {
	const file = join(outDir, `${tile}.json`);
	mkdirSync(join(outDir, tile.split('/')[0]), { recursive: true });
	if (existsSync(file)) {
		const prev = JSON.parse(readFileSync(file, 'utf8'));
		for (const list of Object.values(prev.cells))
			for (const v of list) if (!byId.has(v.osmId)) byId.set(v.osmId, v);
	}
	const cells = {};
	for (const v of byId.values()) (cells[v.cell] ??= []).push(v);
	writeFileSync(file, JSON.stringify({ built: 'measure', cells }));
}
console.log(JSON.stringify({ read, kept, tilesTouched: tiles.size, kinds }));
