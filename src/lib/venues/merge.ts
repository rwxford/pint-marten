/**
 * Adds `incoming` to `current` without dropping anything already there; an incoming item
 * replaces the one with the same id (it may carry fresher data). Used while travel results are
 * shown, so panning or selecting a venue can't shrink the reachable list to the viewport.
 */
export function mergeById<T>(
	current: readonly T[],
	incoming: readonly T[],
	id: (t: T) => string
): T[] {
	const byId = new Map(current.map((t) => [id(t), t]));
	for (const t of incoming) byId.set(id(t), t);
	return [...byId.values()];
}
