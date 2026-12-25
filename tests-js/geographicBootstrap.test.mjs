import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const source = new URL('../assets/maplibre/', import.meta.url);
const fuseUrl = new URL('../public/maplibre-assets/fuse.mjs', import.meta.url);
const initialStation = {
    id: '42', name: 'Station des Lilas', longitude: 2.4, latitude: 48.8,
    bikes: 2, electricBikes: 1, mechanicalBikes: 1, docks: 8, capacity: 10,
};
const bounds = [[2.3, 48.7], [2.5, 48.7], [2.5, 48.9], [2.3, 48.9], [2.3, 48.7]];
const feature = (properties) => ({
    type: 'Feature',
    properties,
    geometry: { type: 'Polygon', coordinates: [bounds] },
});
const geoResponse = (properties) => ({
    ok: true, status: 200,
    text: async () => JSON.stringify({ type: 'FeatureCollection', features: [feature(properties)] }),
});
const commune = geoResponse({ code: '93045', nom: 'Les Lilas', stationCount: 1 });
const arrondissement = geoResponse({
    c_ar: 11, l_ar: 'Paris 11e', geom_x_y: { lon: 2.4, lat: 48.8 },
});

function createElement() {
    return Object.assign(new EventTarget(), {
        style: {}, value: '', innerHTML: '',
        classList: { toggle() {}, remove() {} },
        setAttribute() {},
        append() {},
        appendChild() {},
        querySelectorAll: () => [],
    });
}

class MapDouble extends EventEmitter {
    layers = [];
    sources = new Map();
    filters = new Map();

    on(type, layerOrHandler, handler) {
        return handler ? super.on(`${type}:${layerOrHandler}`, handler) : super.on(type, layerOrHandler);
    }

    addControl(control) { control.onAdd(this); }
    getCanvasContainer() { return { addEventListener() {}, ownerDocument: document }; }
    setPaintProperty() {}
    setLayoutProperty() {}
    setFilter(id, filter) { this.filters.set(id, filter); }
    flyTo(options) { this.flight = options; }
    getSource(id) { return this.sources.get(id); }

    addSource(id, { data }) {
        assert.ok(!this.sources.has(id), `Duplicate source: ${id}`);
        this.sources.set(id, { data, async setData(next) { this.data = next; } });
    }

    addLayer(layer, beforeId) {
        assert.ok(!this.layers.some(({ id }) => id === layer.id), `Duplicate layer: ${layer.id}`);
        const index = beforeId ? this.layers.findIndex(({ id }) => id === beforeId) : this.layers.length;
        assert.ok(index >= 0, `Missing insertion anchor: ${beforeId}`);
        this.layers.splice(index, 0, layer);
    }

    moveLayer(id, beforeId) {
        const index = this.layers.findIndex((layer) => layer.id === id);
        assert.ok(index >= 0);
        const [layer] = this.layers.splice(index, 1);
        this.addLayer(layer, beforeId);
    }
}

async function createHarness(t, loadGeo, addressReady, { delayLocation = false } = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'velib-geographic-bootstrap-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    await cp(source, directory, { recursive: true });
    await writeFile(join(directory, 'package.json'), '{"type":"module"}');
    await Promise.all([
        'map.js', 'map/layers/communeLayer.js', 'map/layers/zoneLayer.js',
        'map/layers/routeLayer.js', 'location/geolocation.js', 'search/search.js',
    ].map(async (relativePath) => {
        const path = join(directory, relativePath);
        const code = await readFile(path, 'utf8');
        await writeFile(path, code
            .replace("import * as maplibregl from '/maplibre-assets/maplibre-gl.mjs';", 'const maplibregl = globalThis.__bootstrapMaplibre;')
            .replace('/maplibre-assets/fuse.mjs', fuseUrl.href));
    }));

    const input = createElement();
    const results = createElement();
    const locationButton = createElement();
    const elements = {
        'map-search-input': input,
        'map-search-results': results,
        'map-search-location': locationButton,
    };
    const document = Object.assign(new EventTarget(), {
        getElementById: (id) => elements[id],
        createElement,
    });
    const requests = [];
    const pendingLocations = [];
    const watches = [];
    const clearedWatches = [];
    const frames = new Set();
    let locationRequests = 0;
    const globals = {
        document,
        requestAnimationFrame(callback) { frames.add(callback); return callback; },
        cancelAnimationFrame(callback) { frames.delete(callback); },
        window: { stations: [initialStation] },
        navigator: { geolocation: {
            getCurrentPosition() {
                locationRequests++;
            },
            watchPosition(callback, onError, options) {
                pendingLocations.push({ callback, onError, options });
                watches.push(callback);
                if (!delayLocation) queueMicrotask(() => callback({
                    coords: { ...initialStation, accuracy: 5 }, timestamp: Date.now(),
                }));
                return 1;
            },
            clearWatch(id) { clearedWatches.push(id); },
        } },
        fetch: async (target) => {
            requests.push(String(target));
            if (String(target).startsWith('/data/')) {
                return loadGeo(String(target));
            }
            const isAddress = target.searchParams.get('index') === 'address';
            if (isAddress && addressReady) {
                await addressReady;
            }
            return {
                ok: true,
                json: async () => ({
                    features: isAddress
                        ? [{
                            geometry: { coordinates: [2.4, 48.8] },
                            properties: { label: '10 Rue des Fleurs', score: 1 },
                        }]
                        : [],
                }),
            };
        },
        __bootstrapMaplibre: {
            Map: MapDouble,
            Marker: class {
                setLngLat([lng, lat]) { this.point = { lng, lat }; return this; }
                getLngLat() { return this.point; }
                setPopup() { return this; }
                addTo(map) { map.marker = this; return this; }
            },
            Popup: class { setText() { return this; } },
        },
    };
    let tracking;
    t.after(() => tracking?.stop());
    for (const [key, value] of Object.entries(globals)) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => previous
            ? Object.defineProperty(globalThis, key, previous)
            : delete globalThis[key]);
    }

    const url = pathToFileURL(join(directory, 'map.js'));
    const [{ createMap, startBackgroundUserTracking }, { initSearch }, state, trackingModule] = await Promise.all([
        import(url), import(new URL('search/search.js', url)), import(new URL('shared/state.js', url)),
        import(new URL('location/userTracking.js', url)),
    ]);
    tracking = trackingModule;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { map, styleReady, updateStationData } = createMap();
    const searchApi = await initSearch(map);
    // Same bridge as app.js for a station selected from the result list.
    document.addEventListener('station:selected', ({ detail: station }) => {
        state.setSelectedStation(station);
        map.flyTo({ center: [station.longitude, station.latitude], zoom: 16 });
    });

    function click(element, target) {
        const event = new Event('click');
        Object.defineProperty(event, 'target', { value: target });
        element.dispatchEvent(event);
    }

    return {
        map, results, locationButton, updateStationData, searchApi, requests, state, pendingLocations,
        frames, startBackgroundUserTracking, tracking, watches, clearedWatches,
        get locationRequests() { return locationRequests; },
        async loadStyle() {
            map.emit('style.load');
            await styleReady;
        },
        async search(query) {
            input.value = query;
            input.dispatchEvent(new Event('input'));
            t.mock.timers.tick(300);
            await setImmediate();
        },
        async locate() {
            locationButton.dispatchEvent(new Event('click'));
            await setImmediate();
        },
        closeSearch() { click(document, { closest: () => null }); },
        clickResult() {
            click(results, { closest: () => ({ dataset: { stationIndex: '0' } }) });
        },
        publishResultSelection() {
            document.dispatchEvent(new CustomEvent('station:selected', { detail: initialStation }));
        },
    };
}

test('stations and search are available while shared contours load and retain the current snapshot', async (t) => {
    let resolveContours;
    const contours = new Promise((resolve) => { resolveContours = resolve; });
    let resolveAddress;
    const addressReady = new Promise((resolve) => { resolveAddress = resolve; });
    const app = await createHarness(t, async (url) => {
        await contours;
        return url.includes('arrondissements') ? arrondissement : commune;
    }, addressReady);
    const { map, results, updateStationData, searchApi } = app;
    const interimStation = { ...initialStation, bikes: 5 };
    updateStationData([interimStation]);
    searchApi.updateStations([interimStation]);
    await app.loadStyle();
    assert.equal(map.getSource('stations').data.features[0].properties.bikes, 5);
    assert.equal(map.getSource('communes'), undefined);

    const selections = [];
    app.state.subscribeToSelectedStation((station) => selections.push(station.id));
    map.emit('click:stations', { features: map.getSource('stations').data.features });
    assert.deepEqual(selections, ['42']);
    assert.equal(map.filters.get('station-selected').at(-1), '42');

    await app.search('Station des Lilas');
    assert.match(results.innerHTML, /Stations correspondantes/);
    await app.locate();
    assert.match(results.innerHTML, /Votre position/);
    assert.equal(app.locationRequests, 0);
    assert.deepEqual(app.clearedWatches, [1]);

    const latestStation = { ...interimStation, name: 'Station rénovée', bikes: 7 };
    updateStationData([latestStation]);
    searchApi.updateStations([latestStation]);
    await app.search('10 Rue des Fleurs');
    assert.ok(app.requests.some((url) => url.includes('index=address')));
    assert.match(results.innerHTML, /Recherche des lieux/);
    const displayedResults = results.innerHTML;

    resolveContours();
    await setImmediate();
    assert.equal(results.innerHTML, displayedResults);
    assert.equal(map.getSource('stations').data.features[0].properties.bikes, 7);
    assert.deepEqual(app.requests.filter((url) => url.startsWith('/data/')), [
        '/data/arrondissements.geojson', '/data/communes-velib.geojson',
    ]);
    assert.equal(map.getSource('arrondissement-points').data.features[0].properties.stationCount, 1);
    assert.equal(map.getSource('commune-points').data.features[0].properties.stationCount, 1);
    assert.deepEqual(map.layers.map(({ id }) => id), [
        'commune-fill', 'commune-line', 'station-overview-points',
        'commune-count-shadow', 'commune-count', 'commune-count-label',
        'arrondissement-fill', 'arrondissement-line', 'arrondissement-count-shadow',
        'arrondissement-count', 'arrondissement-count-label', 'station-selected-halo',
        'station-shadow', 'stations', 'station-count', 'station-selected',
    ]);
    const visibleAt = (zoom) => map.layers.filter(({ minzoom, maxzoom }) =>
        (minzoom === undefined || zoom >= minzoom) &&
        (maxzoom === undefined || zoom < maxzoom),
    ).map(({ id }) => id);
    assert.deepEqual(visibleAt(11), map.layers.slice(0, 11).map(({ id }) => id));
    assert.deepEqual(visibleAt(13), map.layers.slice(11).map(({ id }) => id));
    assert.equal(map.listenerCount('click:stations'), 1);
    assert.equal(map.listenerCount('click:commune-count'), 1);
    assert.equal(map.listenerCount('click:arrondissement-count'), 1);
    resolveAddress();
    await setImmediate();
    assert.match(results.innerHTML, /10 Rue des Fleurs/);
    assert.match(results.innerHTML, /Station rénovée/);
    await app.locate();
    assert.equal(app.locationRequests, 0);
    assert.deepEqual(app.clearedWatches, [1, 1]);
    await app.search('Les Lilas');
    assert.match(results.innerHTML, /search-zone-result/);
    assert.match(results.innerHTML, /Station rénovée/);
});

for (const [failure, response] of [
    ['missing file', { ok: false, status: 404 }],
    ['invalid JSON', { ok: true, status: 200, text: async () => '{' }],
    ['invalid collection', { ok: true, status: 200, text: async () => '{"type":"FeatureCollection","features":{}}' }],
]) {
    test(`station search and selection survive a geographic failure: ${failure}`, async (t) => {
        t.mock.method(console, 'error', () => {});
        const app = await createHarness(t, (url) =>
            url.includes('arrondissements') ? arrondissement : response);
        await app.loadStyle();
        await setImmediate();
        assert.equal(app.map.getSource('communes'), undefined);
        app.map.emit('click:stations', { features: app.map.getSource('stations').data.features });
        assert.equal(app.map.filters.get('station-selected').at(-1), '42');
        await app.search('Station des Lilas');
        assert.match(app.results.innerHTML, /Stations correspondantes/);
        await app.search('10 Rue des Fleurs');
        assert.match(app.results.innerHTML, /10 Rue des Fleurs/);
        await app.locate();
        assert.equal(app.locationRequests, 0);
        assert.deepEqual(app.clearedWatches, [1]);
        assert.match(app.results.innerHTML, /Votre position/);
    });
}

test('loads both geographic layers after a shared retry of a transient failure', async (t) => {
    let attempts = 0;
    const app = await createHarness(t, (url) =>
        url.includes('arrondissements')
            ? arrondissement
            : ++attempts === 1 ? { ok: false, status: 503 } : commune);
    await app.loadStyle();
    await setImmediate();
    assert.equal(attempts, 2);
    assert.ok(app.map.getSource('communes'));
    assert.ok(app.map.getSource('arrondissements'));
    assert.equal(app.requests.filter((url) => url === '/data/arrondissements.geojson').length, 1);
});

const loadContours = (url) => url.includes('arrondissements') ? arrondissement : commune;
const gpsFix = {
    coords: { latitude: 48.801, longitude: 2.401, accuracy: 5 },
    get timestamp() { return Date.now(); },
};

const secondStation = {
    ...initialStation, id: '43', name: 'Station des Fleurs', latitude: 48.801, longitude: 2.401,
};

async function setupNearbySearch(t) {
    const app = await createHarness(t, loadContours, undefined, { delayLocation: true });
    await app.loadStyle();
    const time = 1_000_000;
    let now = time;
    t.mock.method(Date, 'now', () => now);
    app.searchApi.updateStations([initialStation, secondStation]);
    return { app, time, watches: app.watches, clearedWatches: app.clearedWatches, advance: (ms) => { now += ms; } };
}

test('GPS search uses the fresh background fix for both ranking and camera without resetting interpolation', async (t) => {
    const { app, time, watches } = await setupNearbySearch(t);
    app.startBackgroundUserTracking(app.map);
    watches[0]({ coords: initialStation, timestamp: time - 6_000 });
    watches[0]({ ...gpsFix, timestamp: time - 500 });
    assert.equal(app.frames.size, 1);

    await app.locate();
    assert.deepEqual({
        flight: app.map.flight,
        ranking: app.results.innerHTML.match(/Station des (?:Lilas|Fleurs)/g),
    }, {
        flight: { center: [2.401, 48.801], zoom: 15 },
        ranking: [secondStation.name, initialStation.name],
    });
    assert.equal(app.locationRequests, 0);
    assert.equal(app.locationButton.disabled, false);
    assert.deepEqual(app.map.marker.getLngLat(), { lng: 2.4, lat: 48.8 });
    assert.equal(app.frames.size, 1);
});

test('GPS search waits for a new admissible fix on the existing watch', async (t) => {
    const { app, time, watches } = await setupNearbySearch(t);
    app.startBackgroundUserTracking(app.map);
    watches[0]({ coords: initialStation, timestamp: time - 6_000 });

    await app.locate();
    assert.equal(app.locationButton.disabled, true);
    watches[0]({ ...gpsFix, timestamp: time - 500 });
    await setImmediate();
    assert.deepEqual(app.map.flight, { center: [2.401, 48.801], zoom: 15 });
    assert.ok(app.results.innerHTML.indexOf(secondStation.name) >= 0);
    assert.ok(app.results.innerHTML.indexOf(secondStation.name) < app.results.innerHTML.indexOf(initialStation.name));
    assert.equal(app.locationRequests, 0);
    assert.equal(watches.length, 1);
    assert.deepEqual(app.clearedWatches, []);
    assert.deepEqual(app.map.marker.getLngLat(), { lng: 2.4, lat: 48.8 });
    assert.equal(app.frames.size, 1);
});

test('GPS search accepts precisely 5 seconds and 50 metres', async (t) => {
    const { app, time, watches } = await setupNearbySearch(t);
    app.startBackgroundUserTracking(app.map);
    watches[0]({ coords: { ...gpsFix.coords, accuracy: 50 }, timestamp: time - 5_000 });

    await app.locate();
    assert.equal(app.locationRequests, 0);
    assert.deepEqual(app.map.flight, { center: [2.401, 48.801], zoom: 15 });
    assert.equal(app.locationButton.disabled, false);
});

for (const [label, readings] of [
    ['85 m puis 10 m', [[60, 85], [1_600, 10]]],
    ['amélioration progressive', [[120, 180], [450, 95], [1_000, 55], [1_800, 25]]],
    ['fix ancien puis récent à 50 m', [[30, 5, 11_000], [650, 50]]],
    ['cache récent mais imprécis', [[20, 120, 400], [650, 15]]],
    ['précision légèrement supérieure à 50 m', [[200, 50.01], [850, 50]]],
    ['57 m puis 10 m à 1 s', [[100, 57], [1_000, 10]]],
]) {
    test(`recherche GPS à froid : ${label}`, async (t) => {
        const { app, time, watches, clearedWatches, advance } = await setupNearbySearch(t);
        assert.equal(watches.length, 0);
        await app.locate();
        assert.equal(watches.length, 1);
        assert.deepEqual(app.pendingLocations[0].options, {
            enableHighAccuracy: true, timeout: 10_000, maximumAge: 0,
        });
        let previous = 0;
        for (const [elapsed, accuracy, age = 0] of readings) {
            advance(elapsed - previous);
            t.mock.timers.tick(elapsed - previous);
            previous = elapsed;
            assert.equal(app.locationButton.disabled, true);
            assert.equal(app.map.flight, undefined);
            watches[0]({ coords: { ...gpsFix.coords, accuracy }, timestamp: time + elapsed - age });
            await setImmediate();
        }
        assert.match(app.results.innerHTML, /Votre position/);
        assert.deepEqual(app.map.flight, { center: [2.401, 48.801], zoom: 15 });
        assert.deepEqual(clearedWatches, [1]);
        assert.equal(app.locationRequests, 0);
        assert.equal(app.locationButton.disabled, false);
        t.mock.timers.tick(10_000);
        assert.deepEqual(clearedWatches, [1]);
    });
}

for (const accuracy of [57, 100]) {
    test(`recherche à froid : accepte ${accuracy} m à 3 s sans nouveau fix`, async (t) => {
        const { app, watches, clearedWatches, advance } = await setupNearbySearch(t);
        await app.locate();
        advance(100);
        t.mock.timers.tick(100);
        watches[0]({ ...gpsFix, coords: { ...gpsFix.coords, accuracy } });
        advance(2_899);
        t.mock.timers.tick(2_899);
        await setImmediate();
        assert.equal(app.locationButton.disabled, true);
        assert.equal(app.map.flight, undefined);
        advance(1);
        t.mock.timers.tick(1);
        await setImmediate();
        assert.match(app.results.innerHTML, /Votre position/);
        assert.equal(app.locationButton.disabled, false);
        assert.equal(app.locationRequests, 0);
        assert.deepEqual(clearedWatches, [1]);
        t.mock.timers.tick(10_000);
        assert.deepEqual(clearedWatches, [1]);
    });
}

for (const delayTimer of [false, true]) {
    test(`le délai global du watch temporaire tient ${delayTimer ? 'quand le timer est retardé' : 'malgré les fixes imprécis'}`, async (t) => {
        const { app, watches, clearedWatches, advance } = await setupNearbySearch(t);
        await app.locate();
        for (let i = 0; i < 3; i++) {
            advance(3_000);
            t.mock.timers.tick(3_000);
            watches[0]({ ...gpsFix, coords: { ...gpsFix.coords, accuracy: 101 } });
            await setImmediate();
            assert.equal(app.locationButton.disabled, true);
        }
        advance(delayTimer ? 1_001 : 1_000);
        if (delayTimer) watches[0](gpsFix);
        else t.mock.timers.tick(1_000);
        await setImmediate();
        assert.match(app.results.innerHTML, /pas assez récente ou précise/);
        assert.equal(app.map.flight, undefined);
        assert.equal(app.locationButton.disabled, false);
        assert.equal(app.locationRequests, 0);
        assert.deepEqual(clearedWatches, [1]);
        t.mock.timers.tick(10_000);
        watches[0](gpsFix);
        await setImmediate();
        assert.equal(app.map.flight, undefined);
        assert.deepEqual(clearedWatches, [1]);
    });
}

for (const age of [500, 2_500]) {
    test(`recherche : réévalue le fix du watch de fond âgé initialement de ${age} ms`, async (t) => {
        const { app, time, watches, clearedWatches, advance } = await setupNearbySearch(t);
        app.startBackgroundUserTracking(app.map);
        watches[0]({ coords: { ...gpsFix.coords, accuracy: 57 }, timestamp: time - age });
        await app.locate();
        advance(1_000);
        t.mock.timers.tick(1_000);
        watches[0]({ coords: { ...gpsFix.coords, accuracy: 101 }, timestamp: time + 1_000 });
        advance(2_000);
        t.mock.timers.tick(2_000);
        await setImmediate();
        assert.equal(app.locationButton.disabled, age === 2_500);
        assert.deepEqual(app.map.flight, age === 500 ? { center: [2.401, 48.801], zoom: 15 } : undefined);
        assert.equal(watches.length, 1);
        assert.deepEqual(clearedWatches, []);
        if (age === 2_500) {
            advance(7_000);
            t.mock.timers.tick(7_000);
            await setImmediate();
            assert.equal(app.locationButton.disabled, false);
            assert.match(app.results.innerHTML, /pas assez récente ou précise/);
        }
    });
}

test('les demandes décalées gardent leurs propres délais et partagent le watch', async (t) => {
    const { app, watches, clearedWatches, advance } = await setupNearbySearch(t);
    const policy = { maximumAge: 5_000, maximumAccuracy: 50 };
    const first = app.tracking.waitForRecentUserPosition(policy);
    advance(1_000);
    t.mock.timers.tick(1_000);
    watches[0]({ coords: { ...gpsFix.coords, accuracy: 57 }, timestamp: Date.now() });
    const second = app.tracking.waitForRecentUserPosition(policy);
    advance(2_000);
    t.mock.timers.tick(2_000);
    assert.equal((await first).position.accuracy, 57);
    assert.deepEqual(clearedWatches, []);
    advance(1_000);
    t.mock.timers.tick(1_000);
    assert.equal((await second).position.accuracy, 57);
    assert.equal(watches.length, 1);
    assert.deepEqual(clearedWatches, [1]);
});

for (const cancelled of [false, true]) {
    test(`le timer de tolérance ${cancelled ? 'est annulé par une nouvelle intention' : 'ne valide rien après l’expiration'}`, async (t) => {
        const { app, watches, clearedWatches, advance } = await setupNearbySearch(t);
        await app.locate();
        watches[0]({ coords: { ...gpsFix.coords, accuracy: 57 }, timestamp: Date.now() });
        if (cancelled) app.closeSearch();
        advance(10_001);
        t.mock.timers.tick(3_000);
        await setImmediate();
        assert.equal(app.locationButton.disabled, false);
        assert.equal(app.map.flight, undefined);
        if (cancelled) assert.equal(app.results.innerHTML, '');
        else assert.match(app.results.innerHTML, /pas assez récente ou précise/);
        assert.deepEqual(clearedWatches, [1]);
    });
}

test('un refus initial libère immédiatement le watch temporaire sans délai additionnel', async (t) => {
    const { app, watches, clearedWatches } = await setupNearbySearch(t);
    await app.locate();
    app.pendingLocations[0].onError({ code: 1 });
    await setImmediate();
    assert.match(app.results.innerHTML, /Autorise la localisation/);
    assert.equal(app.locationButton.disabled, false);
    assert.equal(app.map.flight, undefined);
    assert.deepEqual(clearedWatches, [1]);
    watches[0](gpsFix);
    t.mock.timers.tick(10_000);
    await setImmediate();
    assert.match(app.results.innerHTML, /Autorise la localisation/);
    assert.deepEqual(clearedWatches, [1]);
});

test('un watch de fond refusé ne bloque pas une nouvelle recherche GPS', async (t) => {
    t.mock.method(console, 'error', () => {});
    const { app, watches, clearedWatches } = await setupNearbySearch(t);
    app.startBackgroundUserTracking(app.map);
    await app.locate();
    app.pendingLocations[0].onError({ code: 1 });
    await setImmediate();
    assert.match(app.results.innerHTML, /Autorise la localisation/);
    assert.deepEqual(clearedWatches, [1]);

    await app.locate();
    assert.equal(watches.length, 2);
    watches[0](gpsFix);
    await setImmediate();
    assert.equal(app.locationButton.disabled, true);
    watches[1](gpsFix);
    await setImmediate();
    assert.match(app.results.innerHTML, /Votre position/);
    assert.deepEqual(clearedWatches, [1, 1]);
});

test('GPS search keeps waiting on the same watch when the next fix is inadmissible', async (t) => {
    const { app, time, watches } = await setupNearbySearch(t);
    for (const [label, overrides, coords] of [
        ['stale timestamp', { timestamp: time - 5_001 }],
        ['missing timestamp', { timestamp: undefined }],
        ['NaN timestamp', { timestamp: NaN }],
        ['nonpositive timestamp', { timestamp: 0 }],
        ['future timestamp', { timestamp: time + 1 }],
        ['outside latitude range', {}, { latitude: 91 }],
        ['outside longitude range', {}, { longitude: -181 }],
        ['invalid coordinates', {}, { longitude: NaN }],
        ['poor accuracy', {}, { accuracy: 50.01 }],
        ['missing accuracy', {}, { accuracy: undefined }],
        ['negative accuracy', {}, { accuracy: -1 }],
        ['NaN accuracy', {}, { accuracy: NaN }],
        ['infinite accuracy', {}, { accuracy: Infinity }],
    ]) {
        app.tracking.start();
        const fix = { ...gpsFix, ...overrides, coords: { ...gpsFix.coords, ...coords } };
        watches.at(-1)(fix);
        const watchCount = watches.length;

        await app.locate();
        assert.equal(watches.length, watchCount, label);
        watches.at(-1)(fix);
        await setImmediate();
        assert.match(app.results.innerHTML, /Recherche de votre position/, label);
        assert.equal(app.locationButton.disabled, true, label);
        t.mock.timers.tick(10_000);
        await setImmediate();
        assert.match(app.results.innerHTML, /pas assez récente ou précise/, label);
        assert.equal(app.locationButton.disabled, false, label);
        assert.equal(app.map.flight, undefined, label);
        assert.equal(app.map.marker, undefined, label);
        assert.equal(app.locationRequests, 0, label);
        app.tracking.stop();
    }
});

for (const newer of [false, true]) {
    test(`the legacy positional lookup prefers the ${newer ? 'newer browser fix' : 'watch fix at equal timestamps'}`, async (t) => {
        const { app, time, watches } = await setupNearbySearch(t);
        app.startBackgroundUserTracking(app.map);
        watches[0]({ coords: initialStation, timestamp: time - 6_000 });
        let deliver;
        navigator.geolocation.getCurrentPosition = (callback) => { deliver = callback; };
        const pending = app.tracking.getRecentUserPosition({ maximumAge: 5_000, maximumAccuracy: 50 });
        watches[0]({ ...gpsFix, timestamp: time - 500 });
        deliver({
            coords: { ...initialStation, accuracy: 5 }, timestamp: time - (newer ? 400 : 500),
        });
        const { position, fromWatch } = await pending;
        assert.equal(position.longitude, newer ? 2.4 : 2.401);
        assert.equal(fromWatch, !newer);
    });
}

test('the legacy positional lookup checks both ages again when the browser responds', async (t) => {
    const { app, time, watches, advance } = await setupNearbySearch(t);
    app.startBackgroundUserTracking(app.map);
    let deliver;
    navigator.geolocation.getCurrentPosition = (callback) => { deliver = callback; };
    const pending = app.tracking.getRecentUserPosition({ maximumAge: 5_000, maximumAccuracy: 50 });
    watches[0]({ ...gpsFix, timestamp: time - 4_000 });
    advance(2_000);
    deliver({ ...gpsFix, timestamp: time - 3_001 });
    assert.deepEqual(await pending, { position: null, fromWatch: false });
});

test('the watch retains only chronological raw fixes and forgets them on stop even when its ID is reused', async (t) => {
    const { app, time, watches, clearedWatches } = await setupNearbySearch(t);
    const received = [];
    const watchFix = { ...gpsFix, coords: { ...gpsFix.coords, heading: 120, speed: 4 } };
    app.tracking.start((position) => received.push(position));
    watches[0](watchFix);
    const retained = app.tracking.getLastBackgroundPosition();
    assert.deepEqual(retained, { ...watchFix.coords, timestamp: time });

    watches[0]({ coords: initialStation, timestamp: time });
    watches[0]({ ...gpsFix, timestamp: time - 1 });
    watches[0]({ ...gpsFix, timestamp: time + 1 });
    assert.deepEqual(received.map(({ timestamp }) => timestamp), [time, time, time - 1, time + 1]);
    assert.equal(app.tracking.getLastBackgroundPosition(), retained);

    app.tracking.stop();
    watches[0](watchFix);
    assert.equal(app.tracking.getLastBackgroundPosition(), null);
    assert.deepEqual(clearedWatches, [1]);
    app.tracking.start((position) => received.push(position));
    watches[1]({ ...watchFix, timestamp: time - 2 });
    watches[0](watchFix);
    assert.equal(received.length, 5);
    assert.deepEqual(app.tracking.getLastBackgroundPosition(), { ...watchFix.coords, timestamp: time - 2 });
});

test('GPS search waits after transient errors and stops immediately on permission denial', async (t) => {
    const { app, watches } = await setupNearbySearch(t);
    for (const code of [1, 2, 3]) {
        app.startBackgroundUserTracking(app.map);
        await app.locate();
        app.pendingLocations.at(-1).onError({ code });
        await setImmediate();

        if (code === 1) {
            assert.match(app.results.innerHTML, /Autorise la localisation/);
            assert.equal(app.map.flight, undefined);
        } else {
            assert.equal(app.locationButton.disabled, true);
            watches.at(-1)(gpsFix);
            await setImmediate();
            assert.match(app.results.innerHTML, /Votre position/);
            assert.deepEqual(app.map.flight, { center: [2.401, 48.801], zoom: 15 });
        }
        assert.equal(app.locationRequests, 0);
        assert.equal(app.locationButton.disabled, false);
        app.tracking.stop();
    }
});

test('a GPS timeout with no fresh fix clears loading without ranking or moving the map', async (t) => {
    const { app } = await setupNearbySearch(t);
    await app.locate();
    app.pendingLocations[0].onError({ code: 3 });
    t.mock.timers.tick(10_000);
    await setImmediate();

    assert.match(app.results.innerHTML, /n’a pas pu être récupérée/);
    assert.equal(app.locationButton.disabled, false);
    assert.equal(app.map.flight, undefined);
    assert.equal(app.locationRequests, 0);
    assert.deepEqual(app.clearedWatches, [1]);
});

test('a manual camera gesture during GPS still permits ranking but no camera or marker write', async (t) => {
    const { app } = await setupNearbySearch(t);
    await app.locate();
    app.map.emit('dragstart');
    app.pendingLocations[0].callback(gpsFix);
    await setImmediate();

    assert.deepEqual(app.results.innerHTML.match(/Station des (?:Lilas|Fleurs)/g), [secondStation.name, initialStation.name]);
    assert.equal(app.map.flight, undefined);
    assert.equal(app.map.marker, undefined);
    assert.equal(app.locationButton.disabled, false);
    assert.equal(app.locationRequests, 0);
    assert.deepEqual(app.clearedWatches, [1]);
});

test('a later text query supersedes an in-flight GPS search', async (t) => {
    const app = await createHarness(t, loadContours, undefined, { delayLocation: true });
    await app.loadStyle();
    await app.locate();
    assert.equal(app.locationButton.disabled, true);
    await app.search('10 Rue des Fleurs');
    assert.equal(app.locationButton.disabled, false);
    assert.match(app.results.innerHTML, /10 Rue des Fleurs/);
    const latestHtml = app.results.innerHTML;

    app.pendingLocations[0].callback(gpsFix);
    await setImmediate();
    assert.equal(app.results.innerHTML, latestHtml);
    assert.equal(app.map.flight, undefined);
});

test('a GPS intent supersedes text geocoding in flight', async (t) => {
    let resolveAddress;
    const addressReady = new Promise((resolve) => { resolveAddress = resolve; });
    const app = await createHarness(t, loadContours, addressReady, { delayLocation: true });
    await app.loadStyle();
    await app.search('10 Rue des Fleurs');
    assert.ok(app.requests.some((url) => url.includes('index=address')));
    await app.locate();
    app.pendingLocations[0].callback(gpsFix);
    await setImmediate();

    assert.match(app.results.innerHTML, /Votre position/);
    assert.deepEqual(app.map.flight, { center: [2.401, 48.801], zoom: 15 });
    assert.equal(app.locationButton.disabled, false);
    const latestHtml = app.results.innerHTML;

    resolveAddress();
    await setImmediate();
    assert.equal(app.results.innerHTML, latestHtml);
    assert.deepEqual(app.map.flight, { center: [2.401, 48.801], zoom: 15 });
});

test('closing during GPS allows a new intent and ignores a late GPS rejection', async (t) => {
    const app = await createHarness(t, loadContours, undefined, { delayLocation: true });
    await app.loadStyle();
    await app.locate();
    app.closeSearch();
    assert.equal(app.results.style.display, 'none');
    assert.equal(app.locationButton.disabled, false);

    await app.locate();
    app.pendingLocations[0].onError({ code: 1 });
    await setImmediate();
    assert.match(app.results.innerHTML, /Recherche de votre position/);
    assert.equal(app.locationButton.disabled, true);
    assert.equal(app.map.flight, undefined);
    app.pendingLocations[1].callback(gpsFix);
    await setImmediate();
    assert.match(app.results.innerHTML, /Votre position/);
    assert.equal(app.locationButton.disabled, false);
});

test('station selection from the list invalidates an in-flight GPS search', async (t) => {
    const app = await createHarness(t, loadContours, undefined, { delayLocation: true });
    await app.loadStyle();
    await app.search('Station des Lilas');
    app.clickResult();
    assert.deepEqual(app.map.flight, { center: [2.4, 48.8], zoom: 16 });
    assert.equal(app.results.style.display, 'none');

    await app.locate();
    // The GPS loader replaces the list. Deliver the selection event directly.
    app.publishResultSelection();
    app.pendingLocations[0].callback(gpsFix);
    await setImmediate();
    assert.equal(app.results.innerHTML, '');
    assert.equal(app.locationButton.disabled, false);
    assert.deepEqual(app.map.flight, { center: [2.4, 48.8], zoom: 16 });
});

test('clicking a map station invalidates GPS without a document selection event', async (t) => {
    const app = await createHarness(t, loadContours, undefined, { delayLocation: true });
    await app.loadStyle();
    await app.locate();
    app.map.emit('click:stations', { features: app.map.getSource('stations').data.features });
    app.pendingLocations[0].callback(gpsFix);
    await setImmediate();
    assert.equal(app.map.filters.get('station-selected').at(-1), '42');
    assert.equal(app.results.style.display, 'none');
    assert.equal(app.locationButton.disabled, false);
    assert.equal(app.map.flight, undefined);
});

test('an older GPS fix arriving last cannot replace a newer GPS fix', async (t) => {
    const app = await createHarness(t, loadContours, undefined, { delayLocation: true });
    await app.loadStyle();
    await app.locate();
    app.closeSearch();
    await app.locate();
    app.pendingLocations[1].callback(gpsFix);
    await setImmediate();
    const latestHtml = app.results.innerHTML;

    app.pendingLocations[0].callback({ coords: initialStation });
    await setImmediate();
    assert.equal(app.results.innerHTML, latestHtml);
    assert.deepEqual(app.map.flight, { center: [2.401, 48.801], zoom: 15 });
    assert.deepEqual(app.pendingLocations[1].options, {
        enableHighAccuracy: true, timeout: 10000, maximumAge: 0,
    });
});
