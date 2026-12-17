<script lang="ts">
	import 'maplibre-gl/dist/maplibre-gl.css';
	import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
	import type { GeoJSONSource, Map as MapLibreMap } from 'maplibre-gl';
	import { resolve } from '$app/paths';
	import { onDestroy, onMount } from 'svelte';
	import LogDrink from '#lib/components/LogDrink.svelte';
	import { getDb } from '#lib/data/db.ts';
	import { markVisited, type MapPlace } from '#lib/data/manual.ts';
	import {
		DEFAULT_VIEW,
		GPS_FIX,
		MAP_STYLE_URL,
		QUICK_FIX,
		MIN_SEARCH_ZOOM,
		OVERPASS_URLS
	} from '#lib/map/config.ts';
	import { formatDistance, locationErrorMessage } from '#lib/map/format.ts';
	import { nearestToTap, TAP_RADIUS_PX } from '#lib/map/hit.ts';
	import { AreaTooLargeError, cachedVenues, loadVenues } from '#lib/venues/cache.ts';
	import {
		addCustomVenue,
		asVenue,
		customVenuesIn,
		isCustom,
		poiKind,
		removeCustomVenue,
		setCustomVisited,
		type NewPlace
	} from '#lib/venues/custom.ts';
	import type { CustomVenue } from '#lib/data/db.ts';
	import { distanceMeters, visitedOsmIds, type KnownVenue } from '#lib/venues/match.ts';
	import { fetchOverpassAny, OverpassError } from '#lib/venues/osm.ts';
	import { VENUE_KIND_LABELS, type Bbox, type OsmVenue } from '#lib/venues/types.ts';
	import {
		DEFAULT_TRAVEL_PREFS,
		getRoutingKey,
		getTravelPrefs,
		setTravelPrefs,
		type TravelPrefs
	} from '#lib/travel/settings.ts';
	import { estimateMinutes } from '#lib/travel/estimate.ts';
	import { inArea } from '#lib/travel/geometry.ts';
	import { OrsError } from '#lib/travel/ors.ts';
	import { travelArea, travelTimes } from '#lib/travel/travel.ts';
	import { mergeById } from '#lib/venues/merge.ts';
	import {
		MAX_MINUTES,
		MIN_MINUTES,
		MINUTES_STEP,
		MODE_LABELS,
		TRAVEL_MODES,
		type AreaGeometry,
		type TravelMode,
		type TravelTime
	} from '#lib/travel/types.ts';

	const VIEW_KEY = 'pint-marten:map-view';
	const LIST_LIMIT = 50;

	interface View {
		center: [number, number];
		zoom: number;
		bbox: Bbox;
	}

	let container = $state<HTMLDivElement>();
	let map: MapLibreMap | undefined;
	// `map` isn't reactive, so effects that drive map layers depend on this instead.
	let mapReady = $state(false);
	// The selection actually applied to the map layer, read back from MapLibre (also lets tests
	// confirm the highlight without inspecting the canvas).
	let highlighted = $state<string | null>(null);
	/** What the origin marker shows, for tests and assistive tech: 'you', 'search' or none. */
	let originShown = $state<string | null>(null);
	let mapError = $state<string | null>(null);
	let view = $state<View | null>(null);
	let osmVenues = $state<OsmVenue[]>([]);
	// Places you added yourself, in the current area.
	let customs = $state<CustomVenue[]>([]);
	// A labeled place on the base map you tapped, offered for adding.
	let candidate = $state<NewPlace | null>(null);
	// Bumped by every add, edit or removal, so a slower area reload that began earlier can't put
	// back a place you just removed.
	let customsVersion = 0;
	// Imported venues with coordinates, for "visited" matching. Searches await this so a fast
	// tap on "Near me" can't run before history has loaded.
	let knownLoaded: Promise<KnownVenue[]> = Promise.resolve([]);
	let osmVisited = $state<Set<string>>(new Set());
	let status = $state<string | null>(null);
	let error = $state<string | null>(null);
	let busy = $state(false);
	let onlyNew = $state(false);
	let selectedId = $state<string | null>(null);
	// The "Log a drink" form is open on the selected venue.
	let logging = $state(false);
	// Confirmation after logging a drink or marking a venue visited.
	let notice = $state<string | null>(null);
	// Where distances are measured from: your location after "Near me", otherwise the center of
	// the last search. Selecting a venue moves the map but not this point.
	let origin = $state<{ lng: number; lat: number; you: boolean } | null>(null);
	// Walk or drive, and the time limit for each (spec §4.3); saved on the device.
	let prefs = $state<TravelPrefs>(structuredClone(DEFAULT_TRAVEL_PREFS));
	let routingKey = $state<string | null>(null);
	// Travel times from the current origin. Venues missing from `times` are out of reach.
	let travel = $state<{
		mode: TravelMode;
		minutes: number;
		area: AreaGeometry | null;
		times: Map<string, TravelTime>;
		/**
		 * Venues sent for routed times. Others (places you added, which stay on the device, and
		 * venues panned to later) are estimated here.
		 */
		checked: Set<string>;
		origin: { lng: number; lat: number };
		notice: string | null;
		/** The reachable area is bigger than one search covers, so some of it is left out. */
		clipped: boolean;
	} | null>(null);
	// Bumped by every travel search, so a slower one that began earlier can't overwrite a newer one.
	let travelRun = 0;
	// Aborts the routing requests of a search a newer one has replaced.
	let travelAbort: AbortController | null = null;
	// The slider's value while it is being moved; the search runs once it settles.
	let pendingMinutes = $state<number | null>(null);
	let minutesTimer: ReturnType<typeof setTimeout> | undefined;
	const SLIDER_SETTLE_MS = 400;
	// The saved key and preferences; searches wait for them so a fast "Near me" uses them.
	let settingsLoaded: Promise<unknown> = Promise.resolve();
	/** What the reachable-area layer shows, for tests: 'routed', 'estimated' or none. */
	let reachShown = $state<string | null>(null);

	const minutes = $derived(prefs.minutes[prefs.mode]);
	const shownMinutes = $derived(pendingMinutes ?? minutes);

	const venues = $derived([...osmVenues, ...customs.map(asVenue)]);
	const visited = $derived(
		new Set([...osmVisited, ...customs.filter((c) => c.visited).map((c) => c.id)])
	);

	const canSearch = $derived(!!view && view.zoom >= MIN_SEARCH_ZOOM && !busy);

	const listed = $derived.by(() => {
		const from = origin ?? (view ? { lng: view.center[0], lat: view.center[1] } : null);
		if (!from) return [];
		const { lng, lat } = from;
		const rows = venues
			.filter((v) => !onlyNew || !visited.has(v.osmId))
			.map((v) => ({ v, d: distanceMeters(lat, lng, v.lat, v.lng), t: timeFor(v) }))
			.filter((row) => !travel || row.t);
		// With travel times, quickest first; otherwise closest first.
		rows.sort((a, b) => (a.t && b.t ? a.t.minutes - b.t.minutes : 0) || a.d - b.d);
		return rows.slice(0, LIST_LIMIT);
	});

	/**
	 * A venue's travel time, or null when it's out of reach. Venues the last search didn't see
	 * (a place you just added, or one in an area you panned to) get a local estimate, kept only
	 * if it's inside the routed area or within the estimated reach.
	 */
	function timeFor(v: OsmVenue): TravelTime | null {
		if (!travel) return null;
		if (travel.checked.has(v.osmId)) return travel.times.get(v.osmId) ?? null;
		const m = estimateMinutes(
			distanceMeters(travel.origin.lat, travel.origin.lng, v.lat, v.lng),
			travel.mode
		);
		const reachable = travel.area ? inArea(v, travel.area) : m <= travel.minutes;
		return reachable ? { minutes: Math.max(1, Math.round(m)), estimated: true } : null;
	}

	const reachSummary = $derived.by(() => {
		if (!travel) return null;
		const n = venues.filter((v) => timeFor(v) && (!onlyNew || !visited.has(v.osmId))).length;
		const how = `${travel.minutes} min ${MODE_LABELS[travel.mode]}`;
		return `${n} ${onlyNew ? 'new ' : ''}venue${n === 1 ? '' : 's'} within ${how}${travel.area ? '' : ' (estimated)'}`;
	});

	function travelLabel(t: TravelTime): string {
		return `${t.estimated ? '≈ ' : ''}${t.minutes} min ${MODE_LABELS[travel?.mode ?? prefs.mode]}`;
	}

	const selected = $derived(venues.find((v) => v.osmId === selectedId) ?? null);
	const selectedCustom = $derived(customs.find((c) => c.id === selectedId) ?? null);
	const selectedPlace = $derived<MapPlace | null>(
		selected
			? { ref: selected.osmId, name: selected.name, lat: selected.lat, lng: selected.lng }
			: null
	);

	// A new selection closes the form and clears the last confirmation.
	$effect(() => {
		void selectedId;
		logging = false;
		notice = null;
	});

	function bboxAround(lng: number, lat: number, zoom: number): Bbox {
		// Roughly the visible area of a phone-sized map at this zoom.
		const half = 180 / 2 ** zoom;
		return { south: lat - half / 2, west: lng - half, north: lat + half / 2, east: lng + half };
	}

	function readSavedView(): { center: [number, number]; zoom: number } {
		try {
			const saved = JSON.parse(localStorage.getItem(VIEW_KEY) ?? 'null');
			if (Array.isArray(saved?.center) && typeof saved.zoom === 'number') return saved;
		} catch {
			/* storage unavailable or corrupt; use the default */
		}
		return DEFAULT_VIEW;
	}

	function saveView(v: View) {
		try {
			localStorage.setItem(VIEW_KEY, JSON.stringify({ center: v.center, zoom: v.zoom }));
		} catch {
			/* not critical */
		}
	}

	function syncViewFromMap() {
		if (!map) return;
		const c = map.getCenter();
		const b = map.getBounds();
		view = {
			center: [c.lng, c.lat],
			zoom: map.getZoom(),
			bbox: { south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() }
		};
		saveView(view);
	}

	function setViewWithoutMap(center: [number, number], zoom: number) {
		view = { center, zoom, bbox: bboxAround(center[0], center[1], zoom) };
		saveView(view);
	}

	function toFeatures() {
		return {
			type: 'FeatureCollection' as const,
			features: venues.map((v) => ({
				type: 'Feature' as const,
				geometry: { type: 'Point' as const, coordinates: [v.lng, v.lat] },
				properties: { id: v.osmId, visited: visited.has(v.osmId), name: v.name }
			}))
		};
	}

	function loadKnown(): Promise<KnownVenue[]> {
		return getDb()
			.venues.toArray()
			.then((all) =>
				all.flatMap((v) =>
					v.lat !== null && v.lng !== null ? [{ name: v.name, lat: v.lat, lng: v.lng }] : []
				)
			);
	}

	/** Re-reads history venues after one was added, so the map shows it as visited. */
	async function refreshVisited(place: MapPlace) {
		if (isCustom(place.ref)) {
			customsVersion++;
			customs = customs.map((x) => (x.id === place.ref ? { ...x, visited: true } : x));
			return;
		}
		knownLoaded = loadKnown();
		osmVisited = visitedOsmIds(osmVenues, await latestKnown());
	}

	/**
	 * History venues as of now. Marking a venue visited replaces `knownLoaded` while a search or
	 * map move may already be awaiting the old list, so wait until it stops changing; otherwise the
	 * slower one would finish last and put back the stale "visited" set.
	 */
	async function latestKnown(): Promise<KnownVenue[]> {
		let pending: Promise<KnownVenue[]>;
		let known: KnownVenue[];
		do {
			pending = knownLoaded;
			known = await pending;
		} while (pending !== knownLoaded);
		return known;
	}

	async function hadDrinkHere(place: MapPlace) {
		await markVisited(getDb(), place);
		await refreshVisited(place);
		notice = `Marked ${place.name} as visited.`;
	}

	/**
	 * Shows venues saved on the device for the current view. While travel results are shown it
	 * only adds to them: the search loaded its whole reachable area, which can be far bigger than
	 * the viewport, and a pan or a tap on a list item must not shrink that list. It never writes
	 * while a search is running or after a newer one started.
	 */
	async function showCached() {
		if (!view || busy) return;
		const run = travelRun;
		const bbox = view.bbox;
		await knownLoaded;
		const db = getDb();
		const version = customsVersion;
		const [osm, added] = await Promise.all([cachedVenues(db, bbox), customVenuesIn(db, bbox)]);
		if (run !== travelRun || busy) return;
		if (travel) {
			osmVenues = mergeById(osmVenues, osm, (v) => v.osmId);
			if (version === customsVersion) customs = mergeById(customs, added, (c) => c.id);
		} else {
			osmVenues = osm;
			if (version === customsVersion) customs = added;
		}
		osmVisited = visitedOsmIds(osmVenues, await latestKnown());
	}

	/** "Search this area": always from the center of the map as it is now. */
	async function search() {
		if (!view || busy) return;
		origin = { lng: view.center[0], lat: view.center[1], you: false };
		await searchFrom(origin);
	}

	/**
	 * Works out where you can get to from `from` in the time limit, fetches the venues in that
	 * area, and their travel times (spec §4.3).
	 */
	async function searchFrom(from: { lng: number; lat: number }) {
		const run = ++travelRun;
		travelAbort?.abort();
		const abort = (travelAbort = new AbortController());
		// The old results belong to another origin, mode or limit: don't filter the new area
		// against them while this search runs, or after it fails.
		travel = null;
		busy = true;
		error = null;
		status = 'Working out where you can get to…';
		try {
			const db = getDb();
			await Promise.all([knownLoaded, settingsLoaded]);
			const { mode } = prefs;
			const limit = minutes;
			const query = {
				origin: from,
				mode,
				minutes: limit,
				key: routingKey,
				signal: abort.signal
			};
			const reach = await travelArea(db, query);
			if (run !== travelRun) return;
			status = 'Searching OpenStreetMap…';
			const result = await loadVenues(db, reach.searchBbox, (b) =>
				fetchOverpassAny(b, OVERPASS_URLS)
			);
			if (run !== travelRun) return;
			osmVenues = result.venues;
			osmVisited = visitedOsmIds(osmVenues, await latestKnown());
			const version = customsVersion;
			const added = await customVenuesIn(db, reach.searchBbox);
			if (version === customsVersion) customs = added;
			const count = venues.length;
			status = `${count} venue${count === 1 ? '' : 's'} in this area${result.fetched ? '' : ' (saved on this device)'}`;
			// Places you added stay on the device (§4.3): they get local estimates, not routing.
			const routable = osmVenues;
			const timed = await travelTimes(db, {
				...query,
				area: reach.area,
				destinations: routable.map((v) => ({ id: v.osmId, lat: v.lat, lng: v.lng }))
			});
			if (run !== travelRun) return;
			travel = {
				mode,
				minutes: limit,
				area: reach.area,
				times: timed.times,
				checked: new Set(routable.map((v) => v.osmId)),
				origin: { lng: from.lng, lat: from.lat },
				notice: reach.notice ?? timed.notice,
				clipped: reach.clipped
			};
		} catch (e) {
			if (run !== travelRun || (e instanceof OrsError && e.kind === 'aborted')) return;
			status = null;
			error =
				e instanceof AreaTooLargeError || e instanceof OverpassError
					? e.message
					: 'Venue search failed. Try again in a few minutes.';
		} finally {
			if (run === travelRun) busy = false;
		}
	}

	async function changeTravel(next: TravelPrefs) {
		prefs = next;
		await setTravelPrefs(getDb(), $state.snapshot(next));
		if (origin) await searchFrom(origin);
	}

	function setMode(mode: TravelMode) {
		if (mode !== prefs.mode) changeTravel({ ...prefs, mode });
	}

	function setMinutes(value: number) {
		if (value !== minutes)
			changeTravel({ ...prefs, minutes: { ...prefs.minutes, [prefs.mode]: value } });
	}

	/**
	 * Every slider step updates the label at once; the search waits until the slider has been
	 * still for a moment, so arrow-keying from 15 to 45 costs one routing request, not seven.
	 */
	function slideMinutes(value: number) {
		pendingMinutes = value;
		clearTimeout(minutesTimer);
		minutesTimer = setTimeout(() => {
			pendingMinutes = null;
			setMinutes(value);
		}, SLIDER_SETTLE_MS);
	}

	function reachFeatures() {
		return {
			type: 'FeatureCollection' as const,
			features: travel?.area
				? [{ type: 'Feature' as const, geometry: travel.area, properties: {} }]
				: []
		};
	}

	function currentPosition(options: PositionOptions): Promise<GeolocationPosition> {
		return new Promise((resolve, reject) =>
			navigator.geolocation.getCurrentPosition(resolve, reject, options)
		);
	}

	async function nearMe() {
		if (!('geolocation' in navigator)) {
			error = 'Location is not available on this device.';
			return;
		}
		error = null;
		status = 'Finding your location…';
		let pos: GeolocationPosition;
		try {
			try {
				// Wi-Fi and cell towers answer fast and save battery.
				pos = await currentPosition(QUICK_FIX);
			} catch (err) {
				// Without Wi-Fi or cell signal (a plane, a basement, the countryside) only GPS can
				// answer, and a cold GPS fix can take a while.
				if ((err as GeolocationPositionError).code === 1) throw err;
				status = 'Still looking — trying GPS…';
				pos = await currentPosition(GPS_FIX);
			}
		} catch (err) {
			status = null;
			error = locationErrorMessage(err as GeolocationPositionError);
			return;
		}
		const center: [number, number] = [pos.coords.longitude, pos.coords.latitude];
		origin = { lng: center[0], lat: center[1], you: true };
		if (map) {
			map.jumpTo({ center, zoom: 14 });
			syncViewFromMap();
		} else {
			setViewWithoutMap(center, 14);
		}
		await searchFrom(origin);
	}

	function originFeatures() {
		return {
			type: 'FeatureCollection' as const,
			features: origin
				? [
						{
							type: 'Feature' as const,
							geometry: { type: 'Point' as const, coordinates: [origin.lng, origin.lat] },
							properties: { you: origin.you }
						}
					]
				: []
		};
	}

	function recenter() {
		if (origin) map?.easeTo({ center: [origin.lng, origin.lat] });
	}

	async function addCandidate() {
		if (!candidate) return;
		customsVersion++;
		const added = await addCustomVenue(getDb(), candidate);
		candidate = null;
		if (!customs.some((c) => c.id === added.id)) customs = [...customs, added];
		selectedId = added.id;
	}

	async function toggleVisited(c: CustomVenue) {
		customsVersion++;
		await setCustomVisited(getDb(), c.id, !c.visited);
		customs = customs.map((x) => (x.id === c.id ? { ...x, visited: !c.visited } : x));
	}

	async function removeSelected(c: CustomVenue) {
		customsVersion++;
		await removeCustomVenue(getDb(), c.id);
		customs = customs.filter((x) => x.id !== c.id);
		selectedId = null;
	}

	function select(v: OsmVenue) {
		candidate = null;
		selectedId = v.osmId;
		map?.easeTo({ center: [v.lng, v.lat] });
	}

	// Read every dependency before the readiness check so each effect tracks them all, even on
	// its first run before the map has loaded.
	$effect(() => {
		const data = toFeatures();
		if (!mapReady || !map) return;
		(map.getSource('venues') as GeoJSONSource | undefined)?.setData(data);
	});

	$effect(() => {
		const data = reachFeatures();
		const shown = travel ? (travel.area ? 'routed' : 'estimated') : null;
		if (!mapReady || !map) return;
		(map.getSource('reach') as GeoJSONSource | undefined)?.setData(data);
		reachShown = shown;
	});

	$effect(() => {
		const data = originFeatures();
		if (!mapReady || !map) return;
		const source = map.getSource('origin') as GeoJSONSource | undefined;
		source?.setData(data);
		originShown = source && origin ? (origin.you ? 'you' : 'search') : null;
	});

	$effect(() => {
		const id = selectedId ?? '';
		if (!mapReady || !map?.getLayer('venue-selected')) return;
		map.setFilter('venue-selected', ['==', ['get', 'id'], id]);
		const filter = map.getFilter('venue-selected');
		highlighted =
			Array.isArray(filter) && typeof filter[2] === 'string' && filter[2] ? filter[2] : null;
	});

	onMount(() => {
		const saved = readSavedView();
		let cancelled = false;
		knownLoaded = loadKnown();
		settingsLoaded = Promise.all([
			getTravelPrefs(getDb()).then((p) => (prefs = p)),
			getRoutingKey(getDb()).then((k) => (routingKey = k))
		]);

		(async () => {
			try {
				const maplibre = await import('maplibre-gl');
				if (cancelled || !container) return;
				maplibre.setWorkerUrl(workerUrl);
				// "Near me" may have run while the map library was loading; start from that view.
				const start = view ?? saved;
				map = new maplibre.Map({
					container,
					style: MAP_STYLE_URL,
					center: start.center,
					zoom: start.zoom,
					attributionControl: { compact: true }
				});
				map.addControl(new maplibre.NavigationControl({ showCompass: false }), 'top-right');
				map.on('load', () => {
					// Where distances are measured from: a blue "you are here" dot after Near me, or a
					// ring at the center of a searched area. Drawn under the venues so it never blocks a tap.
					// The area you can reach in the time limit, under everything else.
					map!.addSource('reach', { type: 'geojson', data: reachFeatures() });
					map!.addLayer({
						id: 'reach-fill',
						type: 'fill',
						source: 'reach',
						paint: { 'fill-color': '#2575e6', 'fill-opacity': 0.08 }
					});
					map!.addLayer({
						id: 'reach-line',
						type: 'line',
						source: 'reach',
						paint: { 'line-color': '#2575e6', 'line-width': 1.5, 'line-opacity': 0.6 }
					});
					map!.addSource('origin', { type: 'geojson', data: originFeatures() });
					map!.addLayer({
						id: 'origin-halo',
						type: 'circle',
						source: 'origin',
						filter: ['get', 'you'],
						paint: { 'circle-radius': 16, 'circle-color': 'rgba(37, 117, 230, 0.18)' }
					});
					map!.addLayer({
						id: 'origin-point',
						type: 'circle',
						source: 'origin',
						paint: {
							'circle-radius': ['case', ['get', 'you'], 7, 9],
							'circle-color': ['case', ['get', 'you'], '#2575e6', 'rgba(0,0,0,0)'],
							'circle-stroke-width': ['case', ['get', 'you'], 2.5, 2],
							'circle-stroke-color': ['case', ['get', 'you'], '#ffffff', '#2575e6']
						}
					});
					map!.addSource('venues', { type: 'geojson', data: toFeatures() });
					map!.addLayer({
						id: 'venue-points',
						type: 'circle',
						source: 'venues',
						paint: {
							'circle-radius': 8,
							'circle-color': ['case', ['get', 'visited'], '#8d948a', '#e9a23b'],
							'circle-stroke-width': 2,
							'circle-stroke-color': '#1f3a2e'
						}
					});
					map!.addLayer({
						id: 'venue-selected',
						type: 'circle',
						source: 'venues',
						filter: ['==', ['get', 'id'], ''],
						paint: {
							'circle-radius': 11,
							'circle-color': 'rgba(0,0,0,0)',
							'circle-stroke-width': 3,
							'circle-stroke-color': '#1f3a2e'
						}
					});
					// Dots are small targets for a finger: take the nearest one within a finger's
					// width of the tap instead of requiring a pixel-exact hit.
					map!.on('click', (e) => {
						const r = TAP_RADIUS_PX;
						const near = map!.queryRenderedFeatures([
							[e.point.x - r, e.point.y - r],
							[e.point.x + r, e.point.y + r]
						]);
						const onScreen = (f: (typeof near)[number]) => {
							if (f.geometry.type !== 'Point') return null;
							const p = map!.project(f.geometry.coordinates as [number, number]);
							return { f, x: p.x, y: p.y };
						};
						const venueHit = nearestToTap(
							e.point,
							near.flatMap((f) => {
								const s = f.layer.id === 'venue-points' && onScreen(f);
								return s && typeof f.properties?.id === 'string' ? [s] : [];
							})
						);
						if (venueHit) {
							selectedId = venueHit.f.properties.id;
							candidate = null;
							return;
						}
						// Otherwise offer a labeled place from the base map (a restaurant, say) for adding.
						// OpenFreeMap's places of interest are in the "poi" layer of its vector tiles.
						const isPoi = (f: (typeof near)[number]) =>
							f.source !== 'venues' &&
							f.source !== 'origin' &&
							(f.sourceLayer === undefined || f.sourceLayer === 'poi') &&
							typeof f.properties?.name === 'string' &&
							f.geometry.type === 'Point';
						// A tap on the label or icon itself counts, however far the text runs from the
						// place's point; only near misses fall back to the closest point.
						const direct = map!.queryRenderedFeatures(e.point).find(isPoi);
						const poiHit = direct
							? { f: direct }
							: nearestToTap(
									e.point,
									near.flatMap((f) => {
										const s = isPoi(f) && onScreen(f);
										return s ? [s] : [];
									})
								);
						if (!poiHit) {
							candidate = null;
							return;
						}
						const [lng, lat] = (poiHit.f.geometry as { coordinates: [number, number] }).coordinates;
						candidate = {
							name: poiHit.f.properties.name,
							kind: poiKind(poiHit.f.properties),
							lat,
							lng
						};
						selectedId = null;
					});
					mapReady = true;
				});
				map.on('moveend', async () => {
					syncViewFromMap();
					await showCached();
				});
				syncViewFromMap();
			} catch {
				mapError = 'The map can’t be shown on this device, but venue search still works.';
				if (!view) setViewWithoutMap(saved.center, saved.zoom);
			}
			await showCached();
		})();

		return () => {
			cancelled = true;
		};
	});

	onDestroy(() => {
		clearTimeout(minutesTimer);
		travelAbort?.abort();
		mapReady = false;
		map?.remove();
	});
</script>

<svelte:head>
	<title>Map · Pint Marten</title>
</svelte:head>

<main class="map-page">
	<div
		class="map"
		bind:this={container}
		aria-label="Map of nearby venues"
		role="region"
		data-highlighted={highlighted ?? undefined}
		data-origin={originShown ?? undefined}
		data-reach={reachShown ?? undefined}
	>
		{#if mapError}<p class="map-error">{mapError}</p>{/if}
	</div>

	<div class="page panel">
		<div class="travel">
			<fieldset class="modes">
				<legend class="visually-hidden">Travel mode</legend>
				{#each TRAVEL_MODES as m (m)}
					<label class="mode" class:active={prefs.mode === m}>
						<input
							type="radio"
							name="mode"
							value={m}
							checked={prefs.mode === m}
							onchange={() => setMode(m)}
						/>
						{m === 'walk' ? 'Walk' : 'Drive'}
					</label>
				{/each}
			</fieldset>
			<label class="minutes">
				<span>Within <strong>{shownMinutes} min</strong></span>
				<input
					type="range"
					min={MIN_MINUTES}
					max={MAX_MINUTES}
					step={MINUTES_STEP}
					value={shownMinutes}
					aria-label="Time limit in minutes"
					aria-valuetext={`${shownMinutes} minutes`}
					oninput={(e) => slideMinutes(Number((e.currentTarget as HTMLInputElement).value))}
					onchange={(e) => slideMinutes(Number((e.currentTarget as HTMLInputElement).value))}
				/>
			</label>
		</div>
		<div class="toolbar">
			<button class="button button-primary" type="button" onclick={nearMe} disabled={busy}>
				Near me
			</button>
			<button class="button" type="button" onclick={search} disabled={!canSearch}>
				Search this area
			</button>
			{#if origin && mapReady}
				<button class="button" type="button" onclick={recenter}>
					{origin.you ? 'Back to me' : 'Back to search'}
				</button>
			{/if}
			<label class="toggle">
				<input type="checkbox" bind:checked={onlyNew} />
				New to me only
			</label>
		</div>

		{#if error}
			<p class="error" role="alert">{error}</p>
		{:else if status}
			<p class="muted" role="status">{status}</p>
		{:else if view && view.zoom < MIN_SEARCH_ZOOM}
			<p class="muted">Zoom in, or tap “Near me”, to search for venues.</p>
		{/if}

		{#if candidate}
			<section class="card selected" aria-label="Add a place">
				<h2>{candidate.name}</h2>
				<p class="muted">
					{VENUE_KIND_LABELS[candidate.kind]} · not in the beer venue search
				</p>
				<div class="toolbar">
					<button class="button button-primary" type="button" onclick={addCandidate}>
						Add as a beer spot
					</button>
					<button class="button" type="button" onclick={() => (candidate = null)}>Cancel</button>
				</div>
			</section>
		{/if}

		{#if selected}
			<section class="card selected" aria-label="Selected venue">
				<h2>{selected.name}</h2>
				<p class="muted">
					{VENUE_KIND_LABELS[selected.kind]} ·
					{visited.has(selected.osmId) ? 'You’ve been here' : 'New to you'}
				</p>
				{#if selected.openingHours}<p>Hours: {selected.openingHours}</p>{/if}
				{#if selected.website}
					<p>
						<a href={selected.website} rel="noopener noreferrer external" target="_blank">Website</a
						>
					</p>
				{/if}
				{#if notice}<p role="status">{notice}</p>{/if}
				{#if logging && selectedPlace}
					<LogDrink
						place={selectedPlace}
						onlogged={async (_, summary) => {
							const place = selectedPlace!;
							logging = false;
							await refreshVisited(place);
							notice = summary;
						}}
						oncancel={() => (logging = false)}
					/>
				{:else if selectedPlace}
					<div class="toolbar">
						<button class="button button-primary" type="button" onclick={() => (logging = true)}>
							Log a drink…
						</button>
						{#if !visited.has(selectedPlace.ref) && !selectedCustom}
							<button class="button" type="button" onclick={() => hadDrinkHere(selectedPlace!)}>
								I had a drink here
							</button>
						{/if}
					</div>
				{/if}
				{#if selectedCustom}
					<p class="muted small">Added by you, saved on this device.</p>
					<label class="toggle">
						<input
							type="checkbox"
							checked={selectedCustom.visited}
							onchange={() => toggleVisited(selectedCustom!)}
						/>
						I’ve been here
					</label>
					<button class="button" type="button" onclick={() => removeSelected(selectedCustom!)}>
						Remove this place
					</button>
				{/if}
			</section>
		{/if}

		{#if reachSummary}
			<p class="reach">{reachSummary}</p>
		{/if}
		{#if travel?.notice}
			<p class="muted small">
				{travel.notice}
				<a href={resolve('/settings')}>{routingKey ? 'Check Settings' : 'Add a key'}</a>
			</p>
		{/if}
		{#if travel?.clipped}
			<p class="muted small">
				The reachable area is bigger than one search covers (about 20 km across), so venues beyond
				that aren’t listed.
			</p>
		{/if}

		{#if listed.length}
			<p class="muted small">
				{travel ? 'Travel times' : 'Distances'} from {origin?.you
					? 'your location'
					: 'the center of your search'}.
			</p>
			<ul class="venues" aria-label="Venues">
				{#each listed as { v, d, t } (v.osmId)}
					<li>
						<button
							type="button"
							class="venue"
							aria-pressed={v.osmId === selectedId}
							onclick={() => select(v)}
						>
							<span class="name">{v.name}</span>
							<span class="meta muted"
								>{VENUE_KIND_LABELS[v.kind]} · {t ? travelLabel(t) : formatDistance(d)}</span
							>
							<span class="badge" class:visited={visited.has(v.osmId)}>
								{visited.has(v.osmId) ? 'Visited' : 'New'}
							</span>
						</button>
					</li>
				{/each}
			</ul>
		{/if}
		<p class="muted small">
			Venue data © <a href="https://www.openstreetmap.org/copyright" rel="noopener noreferrer"
				>OpenStreetMap contributors</a
			>. Venue searches send only the map area; travel times send your location rounded to about 100
			m. Never your history.
		</p>
	</div>
</main>

<style>
	.map {
		position: relative;
		height: 55vh;
		min-height: 18rem;
		background: var(--color-border);
	}

	.map-error {
		position: absolute;
		inset: 0;
		display: grid;
		place-items: center;
		margin: 0;
		padding: 1rem;
		text-align: center;
	}

	.panel {
		padding-top: 1rem;
	}

	.toolbar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem;
	}

	.travel {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0.5rem 1rem;
		margin-bottom: 0.75rem;
	}

	.modes {
		display: inline-flex;
		margin: 0;
		padding: 0;
		border: 1px solid var(--color-border);
		border-radius: 0.5rem;
		overflow: hidden;
	}

	.mode {
		display: inline-flex;
		align-items: center;
		min-height: 2.75rem;
		padding: 0 1rem;
		font-weight: 600;
		cursor: pointer;
	}

	.mode input {
		position: absolute;
		opacity: 0;
		pointer-events: none;
	}

	.mode.active {
		background: var(--color-accent);
		color: var(--color-accent-text);
	}

	.mode:has(input:focus-visible) {
		outline: 2px solid var(--color-accent);
		outline-offset: -4px;
	}

	.minutes {
		display: grid;
		flex: 1 1 10rem;
		gap: 0.125rem;
		font-size: 0.875rem;
	}

	.minutes input {
		width: 100%;
		min-height: 1.75rem;
		accent-color: var(--color-accent);
	}

	.reach {
		margin: 0.75rem 0 0;
		font-weight: 600;
	}

	.visually-hidden {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}

	.toggle {
		display: inline-flex;
		align-items: center;
		gap: 0.375rem;
		min-height: 2.75rem;
	}

	.selected h2 {
		margin: 0;
		font-size: 1.125rem;
	}

	.venues {
		margin: 1rem 0 0;
		padding: 0;
		list-style: none;
		border-top: 1px solid var(--color-border);
	}

	.venue {
		display: grid;
		grid-template-columns: 1fr auto;
		gap: 0.125rem 0.75rem;
		width: 100%;
		padding: 0.75rem 0.25rem;
		border: 0;
		border-bottom: 1px solid var(--color-border);
		background: none;
		color: inherit;
		font: inherit;
		text-align: left;
		cursor: pointer;
	}

	.venue[aria-pressed='true'] {
		background: var(--color-surface);
	}

	.name {
		font-weight: 600;
	}

	.meta {
		grid-column: 1;
		font-size: 0.875rem;
	}

	.badge {
		grid-column: 2;
		grid-row: 1 / span 2;
		align-self: center;
		padding: 0.125rem 0.5rem;
		border-radius: 999px;
		background: var(--color-accent);
		color: var(--color-accent-text);
		font-size: 0.75rem;
		font-weight: 700;
	}

	.badge.visited {
		background: var(--color-border);
		color: var(--color-text);
	}

	.small {
		font-size: 0.75rem;
	}
</style>
