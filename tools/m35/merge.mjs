// M3.5: merge per-region tile directories into one (regions overlap at their borders), then
// write v1/manifest.json and report sizes. Usage: node merge.mjs <outDir> <regionDir>...
// Output: <outDir>/v1/tiles/{lat}/{lng}.json and <outDir>/v1/manifest.json.
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const [outDir, ...regionDirs] = process.argv.slice(2);
const built = new Date().toISOString();
const tiles = new Map(); // "lat/lng" -> Map(osmId -> venue)

for (const dir of regionDirs) {
	if (!existsSync(dir)) continue;
	for (const lat of readdirSync(dir, { withFileTypes: true })) {
		if (!lat.isDirectory()) continue;
		for (const f of readdirSync(join(dir, lat.name))) {
			if (!f.endsWith('.json')) continue;
			const key = `${lat.name}/${f.slice(0, -5)}`;
			const { cells } = JSON.parse(readFileSync(join(dir, lat.name, f), 'utf8'));
			if (!tiles.has(key)) tiles.set(key, new Map());
			const byId = tiles.get(key);
			for (const list of Object.values(cells)) for (const v of list) byId.set(v.osmId, v);
		}
	}
}

const root = join(outDir, 'v1');
let venues = 0;
let raw = 0;
let gz = 0;
let largest = { tile: '', bytes: 0 };
const keys = [...tiles.keys()].sort();
for (const key of keys) {
	const list = [...tiles.get(key).values()].sort((a, b) => a.osmId.localeCompare(b.osmId));
	venues += list.length;
	const cells = {};
	for (const v of list) {
		const { cell, ...rest } = v;
		(cells[cell] ??= []).push(rest);
	}
	const body = JSON.stringify({ built, cells });
	const [lat] = key.split('/');
	mkdirSync(join(root, 'tiles', lat), { recursive: true });
	writeFileSync(join(root, 'tiles', `${key}.json`), body);
	const bytes = Buffer.byteLength(body);
	raw += bytes;
	gz += gzipSync(body, { level: 9 }).length;
	if (bytes > largest.bytes) largest = { tile: key, bytes };
}
writeFileSync(join(root, 'manifest.json'), JSON.stringify({ version: 1, built, tiles: keys }));
console.log(JSON.stringify({ venues, tiles: keys.length, raw, gz, largest }));
