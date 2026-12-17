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
    const frames = new Set();
    let locationRequests = 0;
    const globals = {
        document,
        requestAnimationFrame(callback) { frames.add(callback); return callback; },
        cancelAnimationFrame(callback) { frames.delete(callback); },
        window: { stations: [initialStation] },
        navigator: { geolocation: {
            getCurrentPosition(callback, onError, options) {
                locationRequests++;
                if (delayLocation) {
                    pendingLocations.push({ callback, onError, options });
                } else {
                    callback({ coords: initialStation });
                }
            },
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
    for (const [key, value] of Object.entries(globals)) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => previous
            ? Object.defineProperty(globalThis, key, previous)
            : delete globalThis[key]);
    }

    const url = pathToFileURL(join(directory, 'map.js'));
    const [{ createMap, startBackgroundUserTracking }, { initSearch }, state] = await Promise.all([
        import(url), import(new URL('search/search.js', url)), import(new URL('shared/state.js', url)),
    ]);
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
        frames, startBackgroundUserTracking,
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
    assert.equal(app.locationRequests, 1);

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
    assert.equal(app.locationRequests, 2);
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
        assert.equal(app.locationRequests, 1);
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
const gpsFix = { coords: { latitude: 48.801, longitude: 2.401 } };

test('GPS search respects the background marker timeline without changing flyTo or results', async (t) => {
    const app = await createHarness(t, loadContours, undefined, { delayLocation: true });
    await app.loadStyle();
    let onFix;
    navigator.geolocation.watchPosition = (callback) => { onFix = callback; return 1; };
    app.startBackgroundUserTracking(app.map);
    const time = Date.now() - 3_000;
    onFix({ coords: initialStation, timestamp: time });
    onFix({ ...gpsFix, timestamp: time + 1_000 });
    assert.equal(app.frames.size, 1);

    await app.locate();
    app.pendingLocations[0].callback({ ...gpsFix, timestamp: time + 500 });
    await setImmediate();
    assert.deepEqual(app.map.marker.getLngLat(), { lng: 2.4, lat: 48.8 });
    assert.equal(app.frames.size, 1);
    assert.deepEqual(app.map.flight, { center: [2.401, 48.801], zoom: 15 });
    assert.match(app.results.innerHTML, /Votre position/);

    await app.locate();
    app.pendingLocations[1].callback({ coords: { longitude: 2.402, latitude: 48.802 }, timestamp: time + 2_000 });
    await setImmediate();
    assert.deepEqual(app.map.marker.getLngLat(), { lng: 2.402, lat: 48.802 });
    assert.equal(app.frames.size, 0);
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
        enableHighAccuracy: true, timeout: 10000, maximumAge: 60000,
    });
});
