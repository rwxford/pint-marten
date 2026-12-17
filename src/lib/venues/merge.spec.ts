import { describe, expect, it } from 'vitest';
import { mergeById } from './merge';

describe('mergeById', () => {
	it('keeps everything already loaded and adds what is new', () => {
		const loaded = [
			{ id: 'a', v: 1 },
			{ id: 'b', v: 1 }
		];
		// The viewport after a pan or a list tap holds only part of the travel search's venues.
		const inView = [
			{ id: 'b', v: 2 },
			{ id: 'c', v: 1 }
		];
		expect(mergeById(loaded, inView, (x) => x.id)).toEqual([
			{ id: 'a', v: 1 },
			{ id: 'b', v: 2 },
			{ id: 'c', v: 1 }
		]);
		expect(mergeById(loaded, [], (x) => x.id)).toEqual(loaded);
	});
});
