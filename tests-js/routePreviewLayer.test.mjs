import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { GeoJSONSource } from '../public/maplibre-assets/maplibre-gl.mjs';

const source = await readFile(
    new URL('../assets/maplibre/map/layers/routeLayer.js', import.meta.url),
    'utf8',
);
const markers = [];
class MarkerDouble {
    constructor(options) {
        this.options = options;
        markers.push(this);
    }

    setLngLat(position) {
        this.position = position;
        return this;
    }

    setPopup(popup) {
        this.popup = popup;
        return this;
    }

    addTo(map) {
        this.map = map;
        return this;
    }

    remove() {
        this.removed = true;
    }
}
class PopupDouble {
    constructor(options) {
        this.options = options;
    }

    setText(text) {
        this.text = text;
        return this;
    }
}
globalThis.__routeLayerMaplibre = {
    Marker: MarkerDouble,
    Popup: PopupDouble,
};
const moduleSource = source.replace(
    "import * as maplibregl from '/maplibre-assets/maplibre-gl.mjs';",
    'const maplibregl = globalThis.__routeLayerMaplibre;',
);
const {
    clearDestinationMarker,
    clearRouteLayer,
    clearRoutePreview,
    drawRoutePreviewSegments,
    drawNavigationRouteSegments,
    drawWalkingRoute,
    showDestinationMarker,
    setActiveNavigationRouteSegment,
    updateWalkingRoute,
} = await import(
    `data:text/javascript;base64,${Buffer.from(moduleSource).toString('base64')}`
);

function createMapDouble() {
    const sources = new Map();
    const layers = new Map();

    return {
        sources,
        layers,
        markers,
        getSource: (id) => sources.get(id),
        getLayer: (id) => layers.get(id),
        addSource(id, options) {
            sources.set(id, {
                data: options.data,
                setData(data) {
                    this.data = data;
                },
            });
        },
        addLayer(layer) {
            layers.set(layer.id, { ...layer, visibility: 'visible' });
        },
        setLayoutProperty(id, property, value) {
            layers.get(id)[property] = value;
        },
        removeLayer(id) {
            layers.delete(id);
        },
        removeSource(id) {
            sources.delete(id);
        },
    };
}

const segment = (mode, coords) => ({
    mode,
    geometry: coords,
    origin: { latitude: coords[0][1], longitude: coords[0][0] },
    destination: {
        latitude: coords.at(-1)[1],
        longitude: coords.at(-1)[0],
    },
});

test('un aperçu multimodal conserve chaque géométrie, son mode et son ordre dans une source', () => {
    const map = createMapDouble();
    const segments = [
        segment('pedestrian', [[2.0, 48.0], [2.01, 48.01]]),
        segment('bicycle', [[2.01, 48.01], [2.04, 48.02]]),
        segment('pedestrian', [[2.04, 48.02], [2.05, 48.03]]),
    ];

    assert.equal(drawRoutePreviewSegments(map, segments), true);

    const preview = map.sources.get('walking-route-preview').data;
    const layer = map.layers.get('walking-route-preview');

    assert.equal(preview.type, 'FeatureCollection');
    assert.deepEqual(
        preview.features.map((feature) => feature.geometry.coordinates),
        segments.map(({ geometry }) => geometry),
    );
    assert.deepEqual(
        preview.features.map(({ properties }) => properties),
        [
            { mode: 'pedestrian', segmentIndex: 0 },
            { mode: 'bicycle', segmentIndex: 1 },
            { mode: 'pedestrian', segmentIndex: 2 },
        ],
    );
    assert.deepEqual(layer.paint['line-color'], [
        'match',
        ['get', 'mode'],
        'bicycle',
        '#9250DE',
        '#198754',
    ]);
    assert.deepEqual(layer.layout['line-sort-key'], ['get', 'segmentIndex']);
});

test('les aperçus simples restent compatibles et les remplacements réutilisent la couche', () => {
    const map = createMapDouble();
    const activeCoordinates = [[2, 48], [2.01, 48.01]];
    const previewSegments = [
        segment('bicycle', [[2.01, 48.01], [2.02, 48.02]]),
    ];

    drawWalkingRoute(map, activeCoordinates, 'pedestrian');
    const activeSource = map.sources.get('walking-route');
    const previewSourceCreated = drawRoutePreviewSegments(map, previewSegments);

    assert.equal(previewSourceCreated, true);
    assert.equal(map.sources.get('walking-route'), activeSource);
    assert.deepEqual(
        activeSource.data.geometry.coordinates,
        activeCoordinates,
    );
    assert.equal(map.layers.get('walking-route').visibility, 'none');
    assert.equal(map.layers.get('walking-route-preview').visibility, 'visible');
    assert.equal(
        map.sources.get('walking-route-preview').data.features[0].properties.mode,
        'bicycle',
    );

    const previewSource = map.sources.get('walking-route-preview');
    assert.equal(
        drawRoutePreviewSegments(map, [
            segment('pedestrian', [[2.02, 48.02], [2.03, 48.03]]),
        ]),
        true,
    );
    assert.equal(map.sources.get('walking-route-preview'), previewSource);
    assert.equal(map.layers.size, 2);

    clearRoutePreview(map);
    assert.equal(map.sources.has('walking-route-preview'), false);
    assert.equal(map.layers.has('walking-route-preview'), false);
    assert.equal(map.sources.get('walking-route'), activeSource);
    assert.equal(map.layers.has('walking-route'), true);
});

test('refuse un aperçu sans tronçon ou avec un mode non pris en charge', () => {
    const map = createMapDouble();

    assert.equal(drawRoutePreviewSegments(map, []), false);
    assert.equal(
        drawRoutePreviewSegments(map, [
            segment('driving', [[2, 48], [2.1, 48.1]]),
        ]),
        false,
    );
    assert.equal(map.sources.size, 0);
    assert.equal(map.layers.size, 0);
});

test('installe les parcours actifs à un, deux ou trois segments sans fusionner leur géométrie', () => {
    for (const count of [1, 2, 3]) {
        const map = createMapDouble();
        const segments = Array.from({ length: count }, (_, index) =>
            segment(
                index % 2 === 0 ? 'pedestrian' : 'bicycle',
                [[2 + index * 0.01, 48], [2.005 + index * 0.01, 48.005]],
            ),
        );

        assert.equal(drawNavigationRouteSegments(map, segments), true);
        const route = map.sources.get('walking-route').data;
        assert.equal(route.type, 'FeatureCollection');
        assert.deepEqual(
            route.features.map((feature) => feature.geometry.coordinates),
            segments.map((value) => value.geometry),
        );
        assert.deepEqual(
            route.features.map((feature) => feature.properties.isActive),
            [true, ...Array(count - 1).fill(false)],
        );
        assert.equal(map.layers.get('walking-route').visibility, 'visible');
    }
});

test('met en évidence le segment actif et actualise sa géométrie sans toucher aux autres', () => {
    const map = createMapDouble();
    const segments = [
        segment('pedestrian', [[2, 48], [2.01, 48.01]]),
        segment('bicycle', [[2.01, 48.01], [2.03, 48.03]]),
        segment('pedestrian', [[2.03, 48.03], [2.04, 48.04]]),
    ];
    drawNavigationRouteSegments(map, segments);
    const source = map.sources.get('walking-route');
    const originalFirstGeometry = source.data.features[0].geometry;
    const originalLastGeometry = source.data.features[2].geometry;

    assert.equal(setActiveNavigationRouteSegment(map, 1), 0);
    assert.deepEqual(
        source.data.features.map((feature) => feature.properties.isActive),
        [false, true, false],
    );

    const recalculatedGeometry = [[2.015, 48.015], [2.031, 48.031]];
    assert.equal(updateWalkingRoute(map, recalculatedGeometry, 'bicycle'), true);
    assert.deepEqual(source.data.features[0].geometry, originalFirstGeometry);
    assert.deepEqual(source.data.features[1].geometry.coordinates, recalculatedGeometry);
    assert.deepEqual(source.data.features[2].geometry, originalLastGeometry);
    assert.equal(source.data.features[1].properties.mode, 'bicycle');
    assert.deepEqual(map.layers.get('walking-route').paint['line-width'], [
        'case', ['boolean', ['get', 'isActive'], true], 6, 4,
    ]);
    assert.deepEqual(map.layers.get('walking-route').paint['line-opacity'], [
        'case', ['boolean', ['get', 'isActive'], true], 0.9, 0.45,
    ]);
});

test('réutilise le tracé restant sans recopier la géométrie pour une projection identique', () => {
    const map = createMapDouble();
    let copies = 0;
    const geometry = Object.assign([[2, 48], [2.01, 48.01], [2.02, 48.02]], {
        slice(start) {
            copies++;
            return Array.prototype.slice.call(this, start);
        },
    });
    let updates = 0;
    const diagnostics = { countRouteUpdate: () => { updates++; } };
    drawWalkingRoute(map, geometry, 'pedestrian');

    assert.equal(updateWalkingRoute(map, geometry, 'pedestrian', diagnostics, {
        segmentIndex: 0, coordinate: [...geometry[0]],
    }), true);
    assert.equal(updates, 0);
    assert.equal(copies, 0);

    for (let index = 0; index < 10; index++) {
        assert.equal(updateWalkingRoute(map, geometry, 'pedestrian', diagnostics, {
            segmentIndex: 0, coordinate: [2.003, 48.003],
        }), true);
    }
    assert.equal(updates, 1);
    assert.equal(copies, 1);

    const projection = { segmentIndex: 1, coordinate: [2.014, 48.014] };
    assert.equal(updateWalkingRoute(map, geometry, 'pedestrian', diagnostics, projection), true);
    assert.equal(updates, 2);
    assert.equal(copies, 2);
    const source = map.getSource('walking-route');
    assert.deepEqual(source.data.geometry.coordinates, [
        projection.coordinate, geometry[2],
    ]);

    assert.equal(updateWalkingRoute(map, geometry, 'pedestrian', diagnostics), true);
    assert.equal(updateWalkingRoute(map, geometry, 'pedestrian', diagnostics, projection), true);
    assert.equal(updates, 4);
    assert.deepEqual(source.data.geometry.coordinates, [
        projection.coordinate, geometry[2],
    ]);
});

test('retente une projection non publiée et réécrit le tracé sur une source recréée', (t) => {
    const map = createMapDouble();
    const geometry = [[2, 48], [2.01, 48.01]];
    const projection = { segmentIndex: 0, coordinate: [2.003, 48.003] };
    const update = () => updateWalkingRoute(map, geometry, 'bicycle', undefined, projection);
    assert.equal(update(), false);
    drawWalkingRoute(map, geometry, 'bicycle');
    const source = map.getSource('walking-route');
    const error = new Error('source update failed');
    const fail = t.mock.method(source, 'setData', () => { throw error; });
    assert.throws(update, error);
    fail.mock.restore();
    assert.equal(update(), true);
    assert.deepEqual(source.data.geometry.coordinates, [projection.coordinate, geometry[1]]);

    map.removeLayer('walking-route');
    map.removeSource('walking-route');
    assert.equal(update(), false);
    map.addSource('walking-route', { data: source.data });
    map.addLayer({ id: 'walking-route' });
    const rebuiltSource = map.getSource('walking-route');
    const write = t.mock.method(rebuiltSource, 'setData');
    assert.equal(update(), true);
    assert.equal(write.mock.callCount(), 1);
    assert.equal(update(), true);
    assert.equal(write.mock.callCount(), 1);
});

test('un rejet de setData permet de republier sur la même source, même quand il est tardif', async (t) => {
    t.mock.method(console, 'error', () => {});
    const map = createMapDouble();
    const geometry = [[2, 48], [2.01, 48.01]];
    drawWalkingRoute(map, geometry, 'bicycle');
    const source = map.getSource('walking-route');
    const reject = [];
    const setData = source.setData.bind(source);
    const write = t.mock.method(source, 'setData', (data) => new Promise((resolve, fail) => {
        reject.push(fail);
        if (reject.length !== 1 && reject.length !== 3) {
            setData(data);
            resolve();
        }
    }));
    const update = (longitude) => updateWalkingRoute(map, geometry, 'bicycle', undefined, {
        segmentIndex: 0, coordinate: [longitude, 48],
    });

    assert.equal(update(2.003), true);
    assert.equal(update(2.003), true);
    assert.equal(write.mock.callCount(), 1);
    const first = write.mock.calls[0].result;
    reject[0](new Error('failed current publication'));
    await assert.rejects(first, /failed current publication/);
    assert.equal(update(2.003), true);
    assert.equal(write.mock.callCount(), 2);

    assert.equal(update(2.004), true);
    assert.equal(update(2.005), true);
    await write.mock.calls[3].result;
    const currentData = source.data;
    const obsolete = write.mock.calls[2].result;
    reject[2](new Error('failed older publication'));
    await assert.rejects(obsolete, /failed older publication/);
    assert.equal(source.data, currentData);
    assert.equal(write.mock.callCount(), 4);
    assert.equal(update(2.005), true);
    assert.equal(update(2.005), true);
    assert.equal(write.mock.callCount(), 5);
});

test('les erreurs d’une ancienne source ne provoquent aucune réécriture sur sa remplaçante', async (t) => {
    t.mock.method(console, 'error', () => {});
    const map = createMapDouble();
    const geometry = [[2, 48], [2.01, 48.01]];
    let reject;
    const pending = new Promise((_, fail) => { reject = fail; });
    const oldSource = Object.assign(new EventEmitter(), { setData: () => pending });
    map.sources.set('walking-route', oldSource);
    const update = (longitude) => updateWalkingRoute(map, geometry, 'bicycle', undefined, {
        segmentIndex: 0, coordinate: [longitude, 48],
    });

    assert.equal(update(2.003), true);
    assert.equal(update(2.004), true);
    assert.equal(oldSource.listenerCount('error'), 1);
    map.removeSource('walking-route');
    map.addSource('walking-route', { data: null });
    const currentSource = map.getSource('walking-route');
    const write = t.mock.method(currentSource, 'setData');
    assert.equal(update(2.004), true);
    const currentData = currentSource.data;

    oldSource.emit('error', { error: new Error('error from removed source') });
    assert.equal(update(2.004), true);
    assert.equal(write.mock.callCount(), 1);

    reject(new Error('rejection from removed source'));
    await assert.rejects(pending, /rejection from removed source/);
    assert.equal(update(2.004), true);
    assert.equal(write.mock.callCount(), 1);
    assert.equal(currentSource.data, currentData);
});

for (const queued of [false, true]) {
    test(`un échec du worker MapLibre permet de republier ${queued ? 'après un rejet partagé' : 'après un événement error'}`, async (t) => {
        t.mock.method(console, 'error', () => {});
        const map = createMapDouble();
        const geometry = [[2, 48], [2.01, 48.01]];
        let failWorker;
        const failed = new Promise((resolve, reject) => { failWorker = reject; });
        const requests = [];
        const source = new GeoJSONSource(
            'walking-route',
            { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
            { async getActor() {
                return { sendAsync({ data }) {
                    requests.push(data);
                    return requests.length === 1 ? failed : Promise.resolve({});
                } };
            } },
        );
        map.sources.set('walking-route', source);
        const write = t.mock.method(source, 'setData');
        const errors = [];
        const update = (longitude) => updateWalkingRoute(map, geometry, 'bicycle', undefined, {
            segmentIndex: 0, coordinate: [longitude, 48],
        });
        assert.equal(update(2.003), true);
        source.on('error', ({ error }) => {
            errors.push(error);
            if (queued) throw new Error('an error listener rejected the shared promise');
        });
        if (queued) assert.equal(update(2.004), true);
        await new Promise(setImmediate);
        assert.equal(requests.length, 1);
        const workerError = new Error('worker rejected the data');
        failWorker(workerError);

        const writesBeforeRetry = queued ? 2 : 1;
        if (queued) {
            const results = await Promise.allSettled(write.mock.calls.map(({ result }) => result));
            assert.deepEqual(results.map(({ status }) => status), ['rejected', 'rejected']);
        } else {
            await write.mock.calls[0].result; // Le worker échoue et setData résout la promesse.
        }
        assert.deepEqual(errors, [workerError]);
        assert.equal(requests.length, writesBeforeRetry);
        assert.equal(write.mock.callCount(), writesBeforeRetry);

        assert.equal(update(queued ? 2.004 : 2.003), true);
        await write.mock.calls.at(-1).result;
        assert.equal(requests.length, writesBeforeRetry + 1);
        assert.equal(update(queued ? 2.004 : 2.003), true);
        assert.equal(write.mock.callCount(), writesBeforeRetry + 1);
    });
}

test('republie une même projection après un changement de tronçon actif', (t) => {
    const map = createMapDouble();
    const geometry = [[2, 48], [2.01, 48.01]];
    const projection = { segmentIndex: 0, coordinate: [2.003, 48.003] };
    drawNavigationRouteSegments(map, [
        segment('bicycle', geometry), segment('bicycle', geometry),
    ]);
    const source = map.getSource('walking-route');
    const write = t.mock.method(source, 'setData');
    assert.equal(updateWalkingRoute(map, geometry, 'bicycle', undefined, projection), true);
    assert.equal(setActiveNavigationRouteSegment(map, 1), 0);
    assert.equal(updateWalkingRoute(map, geometry, 'bicycle', undefined, projection), true);
    assert.equal(updateWalkingRoute(map, geometry, 'bicycle', undefined, projection), true);
    assert.equal(write.mock.callCount(), 3);
    assert.deepEqual(source.data.features[1].geometry.coordinates, [projection.coordinate, geometry[1]]);
});

test('refuse un index invalide ou devenu obsolète et nettoie le plan actif', () => {
    const map = createMapDouble();
    drawNavigationRouteSegments(map, [
        segment('pedestrian', [[2, 48], [2.01, 48.01]]),
        segment('bicycle', [[2.01, 48.01], [2.02, 48.02]]),
    ]);
    const source = map.sources.get('walking-route');
    const previousData = source.data;

    assert.equal(setActiveNavigationRouteSegment(map, 2), false);
    assert.equal(source.data, previousData);

    drawNavigationRouteSegments(map, [
        segment('bicycle', [[3, 49], [3.01, 49.01]]),
    ]);
    const replacementData = source.data;
    assert.equal(setActiveNavigationRouteSegment(map, 1), false);
    assert.equal(source.data, replacementData);

    clearRouteLayer(map);
    assert.equal(map.sources.has('walking-route'), false);
    assert.equal(map.layers.has('walking-route'), false);
    assert.equal(setActiveNavigationRouteSegment(map, 0), false);
});

test('le marqueur final est remplacé puis nettoyé sans laisser de doublon', () => {
    const previousDocument = globalThis.document;
    globalThis.document = {
        createElement: () => ({
            append() {},
        }),
    };

    try {
        const initialMarkerCount = markers.length;
        showDestinationMarker({}, { longitude: 2, latitude: 48 });
        const firstMarker = markers.at(-1);
        showDestinationMarker({}, { longitude: 2.1, latitude: 48.1 });
        const currentMarker = markers.at(-1);

        assert.equal(firstMarker.removed, true);
        assert.equal(currentMarker.removed, undefined);
        assert.equal(markers.length, initialMarkerCount + 2);

        clearDestinationMarker();
        assert.equal(currentMarker.removed, true);

        clearDestinationMarker();
        assert.equal(currentMarker.removed, true);
    } finally {
        if (previousDocument === undefined) {
            delete globalThis.document;
        } else {
            globalThis.document = previousDocument;
        }
    }
});
