import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cellId, cleanTag, safeHttpUrl, toOsmVenue } from './rules';

const rulesPath = fileURLToPath(new URL('./rules.ts', import.meta.url));

describe('toOsmVenue', () => {
	it('builds a venue with cleaned fields and its grid cell', () => {
		expect(
			toOsmVenue('way', 202, 35.781, -78.64, {
				craft: 'brewery',
				name: '  Fictional   Fox\tBrewing ',
				opening_hours: ' Mo-Su 12:00-22:00 ',
				'contact:website': 'https://fox.example/'
			})
		).toEqual({
			osmId: 'way/202',
			name: 'Fictional Fox Brewing',
			kind: 'brewery',
			lat: 35.781,
			lng: -78.64,
			openingHours: 'Mo-Su 12:00-22:00',
			website: 'https://fox.example/',
			cell: cellId(35.781, -78.64)
		});
	});

	it('drops unnamed, unrecognized and malformed features', () => {
		const pub = { amenity: 'pub', name: 'The Local' };
		expect(toOsmVenue('node', 1, 35, -78, { amenity: 'pub' })).toBeNull();
		expect(toOsmVenue('node', 1, 35, -78, { amenity: 'cafe', name: 'Beans' })).toBeNull();
		expect(toOsmVenue('area', 1, 35, -78, pub)).toBeNull();
		expect(toOsmVenue('node', 1, undefined, -78, pub)).toBeNull();
		expect(toOsmVenue('node', 1, Number.NaN, -78, pub)).toBeNull();
		expect(toOsmVenue('node', 1, 35, -78, undefined)).toBeNull();
	});

	it('keeps only http(s) websites and caps long text', () => {
		expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
		expect(safeHttpUrl('not a url')).toBeNull();
		expect(safeHttpUrl('http://pub.example')).toBe('http://pub.example/');
		expect(cleanTag('x'.repeat(300), 120)).toHaveLength(120);
		expect(cleanTag('   ', 10)).toBeNull();
	});

	it('assigns cells consistently at cell edges and for negative longitudes', () => {
		expect(cellId(35.05, -78.65)).toBe('701:-1573');
		expect(cellId(0, 0)).toBe('0:0');
		expect(cellId(-0.01, -0.01)).toBe('-1:-1');
	});
});

describe('rules.ts as a file the data build copies', () => {
	it('imports nothing', () => {
		expect(readFileSync(rulesPath, 'utf8')).not.toMatch(/^\s*(import|export .* from)\s/m);
	});

	it('runs in plain Node by stripping types, giving the same result', () => {
		const script = `import(${JSON.stringify(rulesPath)}).then((m) => process.stdout.write(JSON.stringify(m.toOsmVenue('node', 7, 35.78, -78.64, { amenity: 'bar', name: 'Bar' }))))`;
		const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
			encoding: 'utf8',
			env: { ...process.env, NODE_NO_WARNINGS: '1' }
		});
		expect(JSON.parse(out)).toEqual(
			toOsmVenue('node', 7, 35.78, -78.64, { amenity: 'bar', name: 'Bar' })
		);
	});
});
