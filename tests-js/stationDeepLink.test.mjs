import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

// Exécuter le démarrage réel avec une carte contrôlée et une recherche encore en attente.
const sources = await Promise.all(['shared/state.js', 'shared/stationDeepLink.js', 'app.js']
    .map((file) => readFile(new URL('../assets/maplibre/' + file, import.meta.url), 'utf8')));
const bootstrap = sources.join('\n')
    .replace(/^import [^;]+;/gm, '')
    .replace(/^export /gm, '');

const station = { id: '1062250686', longitude: 2.37, latitude: 48.85, bikes: 2 };

function start(search = '?station=1062250686', initial = station) {
    const layer = Promise.withResolvers();
    const flights = [];
    const selections = [];
    const document = Object.assign(new EventTarget(), { getElementById: () => null });
    let refresh;
    const context = {
        document, CustomEvent, URLSearchParams, AbortController,
        window: { location: { search }, stations: [initial] },
        console: { log() {}, error() {} },
        initBicycleDiagnostics() {},
        MultimodalRoutePlanner: class {},
        findNearbyStations() {}, getRoute() {},
        isStationEligibleForPickup() {}, isStationEligibleForDropoff() {},
        createMap: () => ({
            map: { flyTo: ({ center, zoom }) => flights.push([...center, zoom]) },
            styleReady: Promise.resolve(),
            stationLayerReady: layer.promise,
            updateStationData() {},
        }),
        initStationPanel() {
            context.subscribeToSelectedStation((value) => selections.push(value));
            return { updateAvailability() {} };
        },
        initSearch: () => new Promise(() => {}),
        startStationRefresh: ({ onSnapshot }) => { refresh = onSnapshot; },
        getCameraInteractionId: () => 0,
        isUserFollowing: () => false,
        isNavigationActive: false,
    };
    runInNewContext(bootstrap, context);
    return {
        layer, context, selections, flights,
        update: (value) => refresh({ stations: [value] }, { dataChanged: true }),
    };
}

for (const id of [station.id, Number(station.id)]) {
    test('lien station : identifiant ' + typeof id + ', centrage et sélection uniques', async () => {
        const query = '?diagVelo=1&station=' + id + '&utm_source=test';
        const value = { ...station, id };
        const app = start(query, value);
        app.layer.resolve(true);
        await setImmediate();
        app.update({ ...value, bikes: 9 });
        await setImmediate();
        assert.deepEqual(app.selections, [value]);
        assert.deepEqual(app.flights, [[2.37, 48.85, 16]]);
        assert.equal(app.context.window.location.search, query);
    });
}

test('lien station : URL absente, vide, invalide, ambiguë ou inconnue', async () => {
    for (const search of ['', '?station=', '?station=abc', '?station=-2',
        '?station=1062250686&station=2', '?station=42', '?station=01062250686']) {
        const app = start(search);
        app.layer.resolve(true);
        await setImmediate();
        assert.deepEqual(app.selections, [], search);
        assert.deepEqual(app.flights, [], search);
    }
});

test('lien station : ignorer les coordonnées absentes ou hors limites', async () => {
    for (const latitude of [null, 100, NaN]) {
        const app = start(undefined, { ...station, latitude });
        app.layer.resolve(true);
        await setImmediate();
        assert.deepEqual(app.selections, []);
    }
});

test('lien station : attendre la couche puis utiliser le dernier instantané', async () => {
    const app = start();
    const updated = { ...station, bikes: 7 };
    app.update(updated);
    await setImmediate();
    assert.deepEqual(app.selections, []);
    app.layer.resolve(true);
    await setImmediate();
    assert.deepEqual(app.selections, [updated]);
});

test('lien station : abandon après échec du style ou de la couche', async () => {
    for (const fail of [layer => layer.resolve(false), layer => layer.reject(new Error('layer'))]) {
        const app = start();
        fail(app.layer);
        await setImmediate();
        assert.deepEqual(app.selections, []);
        assert.deepEqual(app.flights, []);
    }
});

test('lien station : priorité à la sélection manuelle pendant le chargement', async () => {
    const app = start();
    const manual = { ...station, id: '42' };
    app.context.setSelectedStation(manual);
    app.layer.resolve(true);
    await setImmediate();
    assert.deepEqual(app.selections, [manual]);
    assert.deepEqual(app.flights, []);
    assert.equal(app.context.window.location.search, '?station=1062250686');
});

for (const [action, interrupt] of Object.entries({
    camera: c => { c.getCameraInteractionId = () => 1; },
    GPS: c => { c.isUserFollowing = () => true; },
    navigation: c => { c.isNavigationActive = true; },
    planner: c => c.document.dispatchEvent(new Event('click')),
    search: c => c.document.dispatchEvent(new Event('input')),
})) {
    test('lien station : priorité à ' + action, async () => {
        const app = start();
        interrupt(app.context);
        app.layer.resolve(true);
        await setImmediate();
        assert.deepEqual(app.selections, []);
        assert.deepEqual(app.flights, []);
    });
}
