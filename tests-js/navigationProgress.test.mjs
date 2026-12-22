import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { LngLat } from '../public/maplibre-assets/maplibre-gl.mjs';

const sourceRoot = new URL('../assets/maplibre/', import.meta.url);
const moduleDirectory = await mkdtemp(join(tmpdir(), 'velib-navigation-test-'));

await writeFile(join(moduleDirectory, 'package.json'), '{"type":"module"}');
await mkdir(join(moduleDirectory, 'navigation'), { recursive: true });
await mkdir(join(moduleDirectory, 'geography'), { recursive: true });
await Promise.all([
    cp(new URL('navigation/navigation.js', sourceRoot), join(moduleDirectory, 'navigation/navigation.js')),
    cp(new URL('navigation/routing.js', sourceRoot), join(moduleDirectory, 'navigation/routing.js')),
    cp(new URL('navigation/routeFormatting.js', sourceRoot), join(moduleDirectory, 'navigation/routeFormatting.js')),
    cp(new URL('geography/geometry.js', sourceRoot), join(moduleDirectory, 'geography/geometry.js')),
]);

const { createNavigationEngine } = await import(
    `${pathToFileURL(join(moduleDirectory, 'navigation/navigation.js')).href}?test=${Date.now()}`
);
const controllerSource = await readFile(
    new URL('../assets/maplibre/navigation/multimodalNavigationController.js', import.meta.url),
    'utf8',
);
const { MultimodalNavigationController } = await import(
    `data:text/javascript;base64,${Buffer.from(controllerSource).toString('base64')}`
);

function createEngine(onProgress = null, overrides = {}) {
    const engine = createNavigationEngine({
        updateNavigationPosition() {},
        updateWalkingRoute() {},
        updateRouteSummary() {},
        ...overrides,
    });

    if (onProgress) {
        engine.subscribeToProgress(onProgress);
    }

    return engine;
}

function routeCoordinates(startLongitude = 0, endLongitude = 0.001) {
    return [
        [startLongitude, 0],
        [endLongitude, 0],
    ];
}

function gpsPosition(longitude, timestamp = Date.now(), accuracy = 5) {
    return { longitude, latitude: 0, timestamp, accuracy, speed: 2 };
}

function encodePolyline(coordinates) {
    let previousLatitude = 0;
    let previousLongitude = 0;
    let encoded = '';

    const encodeValue = (value) => {
        let remaining = value < 0 ? ~(value << 1) : value << 1;
        let result = '';

        while (remaining >= 0x20) {
            result += String.fromCharCode((0x20 | (remaining & 0x1f)) + 63);
            remaining >>= 5;
        }

        return result + String.fromCharCode(remaining + 63);
    };

    for (const [longitude, latitude] of coordinates) {
        const scaledLatitude = Math.round(latitude * 1e6);
        const scaledLongitude = Math.round(longitude * 1e6);
        encoded += encodeValue(scaledLatitude - previousLatitude);
        encoded += encodeValue(scaledLongitude - previousLongitude);
        previousLatitude = scaledLatitude;
        previousLongitude = scaledLongitude;
    }

    return encoded;
}

function deferred() {
    let resolve;
    const promise = new Promise((resolvePromise) => {
        resolve = resolvePromise;
    });
    return { promise, resolve };
}

function valhallaRoute(coordinates) {
    return {
        ok: true,
        json: async () => ({
            trip: {
                legs: [{ shape: encodePolyline(coordinates) }],
                summary: { length: 1, time: 300 },
            },
        }),
    };
}

test.after(async () => {
    await rm(moduleDirectory, { recursive: true, force: true });
});

test('publishes a detached event only after accepting route progress', () => {
    const events = [];
    const engine = createEngine((event) => events.push(event));
    const destination = { longitude: 0.001, latitude: 0, stationId: 'destination' };
    engine.setNavigationRoute(routeCoordinates(), destination, 'bicycle');

    const acceptedPosition = gpsPosition(0.0005);
    engine.updateNavigationProgress(acceptedPosition);

    assert.equal(events.length, 1);
    assert.deepEqual(events[0].position, acceptedPosition);
    assert.deepEqual(events[0].destination, destination);
    assert.equal(events[0].mode, 'bicycle');
    assert.ok(events[0].distanceRemaining > 45 && events[0].distanceRemaining < 65);
    assert.equal(events[0].routeGeneration, 1);

    acceptedPosition.longitude = 42;
    destination.stationId = 'mutated';
    assert.equal(events[0].position.longitude, 0.0005);
    assert.equal(events[0].destination.stationId, 'destination');
});

test('does not publish rejected stale or off-route GPS fixes', () => {
    const events = [];
    const engine = createEngine((event) => events.push(event));
    engine.setNavigationRoute(routeCoordinates(), { longitude: 0.001, latitude: 0 });

    engine.updateNavigationProgress(gpsPosition(0.0005, Date.now() - 11_000));
    engine.updateNavigationProgress(gpsPosition(0.0005, Date.now(), 5));
    engine.updateNavigationProgress(gpsPosition(0.01, Date.now() + 1));

    assert.equal(events.length, 1);
    assert.equal(events[0].position.longitude, 0.0005);
});

for (const [mode, speedLimit, nextLongitude] of [
    ['pedestrian', 3, 0.0004],
    ['bicycle', 10, 0.00055],
]) {
    test(`rejects a late ${mode} fix after a newer off-route fix and preserves plausible progress`, () => {
        const events = [];
        const drawn = [];
        const targets = [];
        const engine = createNavigationEngine({
            updateNavigationPosition: (raw, target) => targets.push({ raw, target }),
            updateWalkingRoute: (_coordinates, _mode, projection) => drawn.push(projection.coordinate),
            updateRouteSummary() {},
        });
        engine.subscribeToProgress((event) => events.push(event));
        engine.setNavigationRoute(routeCoordinates(), { longitude: 0.001, latitude: 0 }, mode);
        const start = Date.now() - 6000;

        engine.updateNavigationProgress(gpsPosition(0.0002, start));
        const outside = { ...gpsPosition(0.00025, start + 2000), latitude: 0.001 };
        engine.updateNavigationProgress(outside);
        engine.updateNavigationProgress(gpsPosition(0.00025, start + 1000));

        assert.deepEqual(events.map(({ position }) => position.timestamp), [start]);
        assert.equal(drawn.length, 1);
        assert.equal(targets.length, 2);
        assert.equal(targets.at(-1).target, outside);

        // The plausible advance uses the time since the last accepted progress.
        engine.updateNavigationProgress(gpsPosition(nextLongitude, start + 3000));
        assert.equal(events.length, 2);
        assert.ok(Math.abs(drawn.at(-1)[0] - nextLongitude) < 1e-8);

        engine.updateNavigationProgress(gpsPosition(nextLongitude - 0.00004, start + 4000));
        assert.equal(events.length, 3);
        assert.equal(events[2].distanceRemaining, events[1].distanceRemaining);

        engine.updateNavigationProgress(gpsPosition(nextLongitude + 0.00025, start + 5000));
        assert.equal(events.length, 4);
        const advance = events[2].distanceRemaining - events[3].distanceRemaining;
        assert.ok(Math.abs(advance - (speedLimit + 15)) < 0.001);
    });
}

test('skips geometry for obsolete, duplicate, stale and invalid GPS fixes', () => {
    let vertexReads = 0;
    const coordinates = new Proxy(routeCoordinates(), {
        get(vertices, key, receiver) {
            if (key === '0' || key === '1') vertexReads++;
            return Reflect.get(vertices, key, receiver);
        },
    });
    const events = [];
    const engine = createEngine((event) => events.push(event));
    engine.setNavigationRoute(coordinates, { longitude: 0.001, latitude: 0 });
    const now = Date.now();
    const start = now - 4000;
    engine.updateNavigationProgress(gpsPosition(0.0002, start));
    assert.equal(events.length, 1);
    assert.ok(vertexReads > 0);

    vertexReads = 0;
    const next = gpsPosition(0.00025, start + 1000);
    for (const fix of [
        gpsPosition(0.00023, start),
        gpsPosition(0.00023, start - 500),
        gpsPosition(0.00023, now - 11_000),
        gpsPosition(0.00023, now + 60_000),
        gpsPosition(0.00023, NaN),
        { ...next, latitude: 91 },
        null,
    ]) {
        engine.updateNavigationProgress(fix);
    }

    assert.equal(vertexReads, 0);
    assert.equal(events.length, 1);
    engine.updateNavigationProgress(next);
    assert.ok(vertexReads > 0);
    assert.deepEqual(events.at(-1).position, next);
    assert.equal(events.length, 2);
});

test('off-route evidence ignores duplicate or late fixes and resets after stale or invalid fixes', async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status: 503 }));
    t.mock.method(console, 'log', () => {});
    t.mock.method(console, 'warn', () => {});
    t.mock.method(console, 'error', () => {});

    const engine = createEngine();
    engine.setNavigationRoute(routeCoordinates(), { longitude: 0.001, latitude: 0 });
    const now = Date.now();
    const start = now - 8000;
    const outside = (offset) => ({
        ...gpsPosition(0.0002, start + offset),
        latitude: 0.001,
    });
    const send = (...offsets) => offsets.forEach((offset) => engine.updateNavigationProgress(outside(offset)));

    send(0, 550);
    send(550, 100);
    assert.equal(fetch.mock.callCount(), 0);
    engine.updateNavigationProgress(gpsPosition(0.0002, now - 11_000));
    send(1100, 1650);
    assert.equal(fetch.mock.callCount(), 0);
    engine.updateNavigationProgress({ ...outside(2200), longitude: 181 });
    send(2200, 2750, 2900);
    assert.equal(fetch.mock.callCount(), 0);
    send(3300);
    assert.equal(fetch.mock.callCount(), 1);

    await new Promise(setImmediate);
    send(3850, 4400);
    engine.updateNavigationProgress(gpsPosition(0.0002, start + 4200));
    send(4950);
    assert.equal(fetch.mock.callCount(), 2);
    await new Promise(setImmediate);
});

test('route replacement advances the event generation and old timestamps emit nothing', () => {
    const events = [];
    const engine = createEngine((event) => events.push(event));
    const destinationA = { longitude: 0.001, latitude: 0 };
    engine.setNavigationRoute(routeCoordinates(), destinationA, 'pedestrian');
    const firstTime = Date.now() - 1000;
    engine.updateNavigationProgress(gpsPosition(0.0003, firstTime));
    const oldGeneration = events[0].routeGeneration;

    const replacementId = engine.beginRouteReplacement();
    assert.ok(replacementId !== null);
    assert.equal(
        engine.commitRouteReplacement(
            replacementId,
            routeCoordinates(0.001, 0.002),
            { longitude: 0.002, latitude: 0 },
            'bicycle',
        ),
        true,
    );
    engine.updateNavigationProgress(gpsPosition(0.0015, Date.now() - 11_000));
    engine.updateNavigationProgress(gpsPosition(0.0015, firstTime - 100));
    engine.updateNavigationProgress(gpsPosition(0.0015, firstTime));
    assert.equal(events.length, 1);

    engine.updateNavigationProgress(gpsPosition(0.0015, firstTime + 500));
    assert.equal(events.length, 2);
    assert.equal(events[1].mode, 'bicycle');
    assert.deepEqual(events[1].destination, { longitude: 0.002, latitude: 0 });
    assert.ok(events[1].routeGeneration > oldGeneration);
});

test('stop invalidates later callbacks and observers cannot break the engine', (t) => {
    const originalConsoleError = console.error;
    console.error = () => {};
    t.after(() => {
        console.error = originalConsoleError;
    });

    const events = [];
    const engine = createEngine((event) => events.push(event));
    engine.setNavigationRoute(routeCoordinates(), { longitude: 0.001, latitude: 0 });
    engine.stopNavigationProcessing();
    engine.updateNavigationProgress(gpsPosition(0.0005));
    assert.equal(events.length, 0);

    const resilientEngine = createEngine(() => {
        throw new Error('observer failure');
    });
    resilientEngine.setNavigationRoute(routeCoordinates(), {
        longitude: 0.001,
        latitude: 0,
    });
    assert.doesNotThrow(() =>
        resilientEngine.updateNavigationProgress(gpsPosition(0.0005)),
    );
});

test('recalculation retains the event contract for the newly installed route', async (t) => {
    const events = [];
    const effects = [];
    t.mock.method(globalThis, 'fetch', async () => valhallaRoute(routeCoordinates(0.01, 0.02)));

    const engine = createEngine((event) => events.push(event), {
        updateWalkingRoute(coordinates, mode) {
            if (coordinates[0][0] === 0.01) {
                    effects.push(['map', engine.getRouteGeneration(), mode]);
            }
            return true;
        },
        updateRouteSummary: (...summary) => effects.push(['summary', ...summary]),
    });
    const routeEvents = [];
    engine.subscribeToRouteRecalculation((event) => {
        effects.push(['event', engine.getRouteGeneration(), event.mode]);
        routeEvents.push(event);
    });
    engine.setNavigationRoute(routeCoordinates(), {
        longitude: 0.001,
        latitude: 0,
    });

    const firstTime = Date.now() - 2200;
    engine.updateNavigationProgress(gpsPosition(0.0002, firstTime));
    engine.updateNavigationProgress(gpsPosition(0.01, firstTime + 550));
    engine.updateNavigationProgress(gpsPosition(0.01, firstTime + 1100));
    engine.updateNavigationProgress(gpsPosition(0.01, firstTime + 1650));
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.deepEqual(effects, [
        ['map', 1, 'pedestrian'],
        ['event', 2, 'pedestrian'],
        ['summary', '1.0 km', '5 min'],
    ]);
    const generationBeforeRecalculation = events[0].routeGeneration;
    assert.equal(events.length, 1);
    engine.updateNavigationProgress(gpsPosition(0.0105, firstTime + 1600));
    assert.equal(events.length, 1);
    engine.updateNavigationProgress(gpsPosition(0.0105, firstTime + 1800));

    assert.equal(events.length, 2);
    assert.equal(events.at(-1).mode, 'pedestrian');
    assert.ok(events.at(-1).routeGeneration > generationBeforeRecalculation);
    assert.deepEqual(events.at(-1).destination, {
        longitude: 0.001,
        latitude: 0,
    });
    assert.equal(routeEvents.length, 1);
    assert.equal(routeEvents[0].previousRouteGeneration, 1);
    assert.equal(routeEvents[0].routeGeneration, 2);
    assert.equal(routeEvents[0].mode, 'pedestrian');
    assert.deepEqual(routeEvents[0].destination, {
        longitude: 0.001,
        latitude: 0,
    });
});

for (const [mode, throws] of [['pedestrian', false], ['bicycle', true]]) {
    test(`keeps the active ${mode} route when the map ${throws ? 'throws' : 'refuses a recalculation'}`, async (t) => {
        const newGeometry = routeCoordinates(0.01, 0.001);
        const fetch = t.mock.method(globalThis, 'fetch', async () => valhallaRoute(newGeometry));
        const errors = t.mock.method(console, 'error', () => {});
        const mapError = new Error('Route source rejected the update');
        const progress = [];
        const recalculations = [];
        const summaries = [];
        const targets = [];
        const mapAttempts = [];
        let acceptsNewRoute = false;
        const engine = createEngine((event) => progress.push(event), {
            updateNavigationPosition: (_raw, target) => targets.push(target),
            updateWalkingRoute(coordinates, routeMode) {
                if (coordinates[0][0] === newGeometry[0][0]) {
                    mapAttempts.push({ coordinates, mode: routeMode });
                    if (!acceptsNewRoute) {
                        if (throws) throw mapError;
                        return false;
                    }
                }
                return true;
            },
            updateRouteSummary: (...summary) => summaries.push(summary),
        });
        engine.subscribeToRouteRecalculation((event) => recalculations.push(event));
        const destination = { longitude: 0.001, latitude: 0 };
        engine.setNavigationRoute(routeCoordinates(), destination, mode);
        const generation = engine.getRouteGeneration();
        const start = Date.now() - 6000;
        engine.updateNavigationProgress(gpsPosition(0.0007, start));
        for (const offset of [550, 1100, 1650]) {
            engine.updateNavigationProgress(gpsPosition(0.01, start + offset));
        }
        await new Promise(setImmediate);

        assert.deepEqual(mapAttempts, [{ coordinates: newGeometry, mode }]);
        assert.equal(engine.getRouteGeneration(), generation);
        assert.equal(engine.getNavigationMode(), mode);
        assert.deepEqual(recalculations, []);
        assert.deepEqual(summaries, []);
        assert.equal(errors.mock.callCount(), throws ? 1 : 0);
        if (throws) assert.equal(errors.mock.calls[0].arguments[1], mapError);

        const position = { ...gpsPosition(0.00065, start + 2200), latitude: 0.00003 };
        engine.updateNavigationProgress(position);
        assert.equal(progress.length, 2);
        assert.equal(progress[1].routeGeneration, generation);
        assert.deepEqual(progress[1].destination, destination);
        assert.equal(progress[1].distanceRemaining, progress[0].distanceRemaining);
        assert.equal(targets.at(-1).latitude, 0);

        acceptsNewRoute = true;
        for (const offset of [2750, 3300, 3850]) {
            engine.updateNavigationProgress(gpsPosition(0.01, start + offset));
        }
        await new Promise(setImmediate);

        assert.equal(fetch.mock.callCount(), 2);
        assert.equal(mapAttempts.length, 2);
        assert.equal(engine.getRouteGeneration(), generation + 1);
        assert.equal(recalculations.length, 1);
        assert.equal(recalculations[0].routeGeneration, generation + 1);
        assert.equal(recalculations[0].mode, mode);
        assert.equal(summaries.length, 1);
    });
}

test('a delayed recalculation cannot replace a newer installed route', async (t) => {
    const originalFetch = globalThis.fetch;
    const routeResponse = deferred();
    const events = [];
    const routeEvents = [];
    globalThis.fetch = () => routeResponse.promise;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    const engine = createEngine((event) => events.push(event));
    engine.subscribeToRouteRecalculation((event) => routeEvents.push(event));
    engine.setNavigationRoute(routeCoordinates(), {
        longitude: 0.001,
        latitude: 0,
    });
    const baseTimestamp = Date.now() - 2200;
    engine.updateNavigationProgress(gpsPosition(0.0002, baseTimestamp));
    engine.updateNavigationProgress(gpsPosition(0.01, baseTimestamp + 550));
    engine.updateNavigationProgress(gpsPosition(0.01, baseTimestamp + 1100));
    engine.updateNavigationProgress(gpsPosition(0.01, baseTimestamp + 1650));

    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(routeEvents.length, 0);
    engine.setNavigationRoute(
        routeCoordinates(0.1, 0.101),
        { longitude: 0.101, latitude: 0, label: 'new route' },
        'bicycle',
    );

    routeResponse.resolve({
        ok: true,
        json: async () => ({
            trip: {
                legs: [{ shape: encodePolyline([[0.01, 0], [0.02, 0]]) }],
                summary: { length: 1, time: 300 },
            },
        }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(routeEvents.length, 0);
    engine.updateNavigationProgress(gpsPosition(0.1005));
    assert.equal(events.at(-1).mode, 'bicycle');
    assert.equal(events.at(-1).destination.label, 'new route');
    assert.equal(events.at(-1).routeGeneration, 2);
});

test('a pending destination change invalidates an automatic recalculation before it writes to the map', async (t) => {
    const response = deferred();
    const fetch = t.mock.method(globalThis, 'fetch', () => response.promise);
    const events = [];
    const recalculations = [];
    const writes = [];
    const summaries = [];
    const engine = createEngine((event) => events.push(event), {
        updateWalkingRoute: (geometry) => { writes.push(geometry); return true; },
        updateRouteSummary: (...summary) => summaries.push(summary),
    });
    engine.subscribeToRouteRecalculation((event) => recalculations.push(event));
    engine.setNavigationRoute(routeCoordinates(), { longitude: 0.001, latitude: 0 }, 'bicycle');
    const start = Date.now() - 3000;
    for (const offset of [0, 550, 1100]) {
        engine.updateNavigationProgress(gpsPosition(0.01, start + offset));
    }
    assert.equal(fetch.mock.callCount(), 1);
    const replacementId = engine.beginRouteReplacement();
    assert.notEqual(replacementId, null);

    response.resolve(valhallaRoute(routeCoordinates(0.01, 0.001)));
    await new Promise(setImmediate);
    assert.equal(engine.getRouteGeneration(), 1);
    assert.deepEqual(writes, []);
    assert.deepEqual(recalculations, []);
    assert.deepEqual(summaries, []);

    const newDestination = { longitude: 0.101, latitude: 0 };
    const geometry = routeCoordinates(0.1, 0.101);
    assert.equal(engine.commitRouteReplacement(replacementId, geometry, newDestination), true);
    assert.deepEqual(writes, [geometry]);
    engine.updateNavigationProgress(gpsPosition(0.1005, start + 1000));
    assert.deepEqual(events, []);
    engine.updateNavigationProgress(gpsPosition(0.1005, start + 1650));
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].destination, newDestination);
    assert.equal(events[0].mode, 'bicycle');
    assert.equal(events[0].routeGeneration, 2);
});

test('progress subscriptions are removable and receive the same accepted event contract', () => {
    const engine = createEngine();
    const events = [];
    const unsubscribe = engine.subscribeToProgress((event) => events.push(event));
    const destination = { longitude: 0.001, latitude: 0 };
    engine.setNavigationRoute(routeCoordinates(), destination, 'pedestrian');
    assert.equal(engine.getRouteGeneration(), 1);

    engine.updateNavigationProgress(gpsPosition(0.0005));
    assert.equal(events.length, 1);
    assert.equal(events[0].mode, 'pedestrian');
    assert.equal(events[0].routeGeneration, engine.getRouteGeneration());
    assert.deepEqual(events[0].destination, destination);

    unsubscribe();
    engine.updateNavigationProgress(gpsPosition(0.0006));
    assert.equal(events.length, 1);
});

test('builds a progress event only for enabled subscribers across navigation restarts', () => {
    const updateNavigationPosition = test.mock.fn();
    const engine = createEngine(null, { updateNavigationPosition });
    let destinationCopies = 0;
    const destination = {
        longitude: 0.001,
        latitude: 0,
        get name() { destinationCopies++; return 'Destination'; },
    };
    const sendFix = () => engine.updateNavigationProgress(gpsPosition(0.0005));

    engine.setNavigationRoute(routeCoordinates(), destination, 'pedestrian');
    sendFix();
    assert.equal(destinationCopies, 0);
    engine.stopNavigationProcessing();

    const events = [];
    let collecting = false;
    engine.subscribeToProgress((event) => events.push(event), {
        isEnabled: () => collecting,
    });
    engine.setNavigationRoute(routeCoordinates(), destination, 'pedestrian');
    sendFix();
    assert.equal(destinationCopies, 0);
    assert.equal(updateNavigationPosition.mock.callCount(), 2);
    engine.stopNavigationProcessing();

    collecting = true;
    for (let index = 0; index < 2; index++) {
        engine.setNavigationRoute(routeCoordinates(), destination, 'bicycle');
        sendFix();
        assert.equal(events.length, index + 1);
        assert.equal(events[index].mode, 'bicycle');
        assert.equal(events[index].routeGeneration, engine.getRouteGeneration());
        engine.stopNavigationProcessing();
        sendFix();
        assert.equal(events.length, index + 1);
    }
});

for (const action of ['stop', 'replace']) {
    test(`records the last bicycle fix before a subscriber can ${action} its route`, () => {
        const engine = createEngine();
        const destination = { longitude: 0.001, latitude: 0 };
        const timestamp = Date.now() - 1000;
        const bicycleFixes = [];
        engine.subscribeToProgress((event) => bicycleFixes.push(event), {
            isEnabled: () => engine.getNavigationMode() === 'bicycle',
        });
        const events = [];
        const unsubscribe = engine.subscribeToProgress((event) => {
            assert.deepEqual(bicycleFixes, [event]);
            unsubscribe();
            engine.subscribeToProgress((nextEvent) => events.push(nextEvent));
            if (action === 'stop') {
                engine.stopNavigationProcessing();
            } else {
                const requestId = engine.beginRouteReplacement();
                assert.equal(engine.commitRouteReplacement(
                    requestId, routeCoordinates(), destination, 'pedestrian',
                ), true);
            }
        });
        engine.setNavigationRoute(routeCoordinates(), destination, 'bicycle');
        engine.updateNavigationProgress(gpsPosition(0.0005, timestamp));
        assert.deepEqual(events, []);
        assert.equal(engine.getRouteGeneration(), 2);

        if (action === 'stop') {
            engine.setNavigationRoute(routeCoordinates(), destination, 'pedestrian');
        }
        engine.updateNavigationProgress(gpsPosition(0.0005, timestamp + 500));
        assert.equal(bicycleFixes.length, 1);
        assert.equal(events.length, 1);
        assert.equal(events[0].mode, 'pedestrian');
        assert.equal(events[0].routeGeneration, engine.getRouteGeneration());
    });
}

test('failed recalculation emits no route-generation event and keeps the active generation', async (t) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: false, status: 503 });
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    const progressEvents = [];
    const routeEvents = [];
    const engine = createEngine((event) => progressEvents.push(event));
    engine.subscribeToRouteRecalculation((event) => routeEvents.push(event));
    engine.setNavigationRoute(routeCoordinates(), { longitude: 0.001, latitude: 0 });
    const baseTimestamp = Date.now() - 2200;
    engine.updateNavigationProgress(gpsPosition(0.0002, baseTimestamp));
    for (let index = 1; index <= 3; index++) {
        engine.updateNavigationProgress(
            gpsPosition(0.01, baseTimestamp + index * 550),
        );
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(engine.getRouteGeneration(), 1);
    assert.equal(routeEvents.length, 0);
    engine.updateNavigationProgress(gpsPosition(0.0005, Date.now()));
    assert.equal(progressEvents.at(-1).routeGeneration, 1);
});

test('stopping while Valhalla is pending suppresses the recalculation event', async (t) => {
    const originalFetch = globalThis.fetch;
    const routeResponse = deferred();
    globalThis.fetch = () => routeResponse.promise;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    const routeEvents = [];
    const writes = [];
    const summaries = [];
    const engine = createEngine(null, {
        updateWalkingRoute: (geometry) => writes.push(geometry),
        updateRouteSummary: (...summary) => summaries.push(summary),
    });
    engine.subscribeToRouteRecalculation((event) => routeEvents.push(event));
    engine.setNavigationRoute(routeCoordinates(), { longitude: 0.001, latitude: 0 });
    const baseTimestamp = Date.now() - 2200;
    engine.updateNavigationProgress(gpsPosition(0.0002, baseTimestamp));
    for (let index = 1; index <= 3; index++) {
        engine.updateNavigationProgress(
            gpsPosition(0.01, baseTimestamp + index * 550),
        );
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    const writesBeforeStop = writes.length;
    engine.stopNavigationProcessing();
    const stoppedGeneration = engine.getRouteGeneration();
    routeResponse.resolve(valhallaRoute(routeCoordinates(0.01, 0.02)));
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(routeEvents.length, 0);
    assert.equal(engine.getRouteGeneration(), stoppedGeneration);
    assert.equal(writes.length, writesBeforeStop);
    assert.deepEqual(summaries, []);
    assert.equal(engine.getNavigationMode(), null);
});

test('multimodal arrival detection resumes on the real engine after successful recalculation', async (t) => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        json: async () => ({
            trip: {
                legs: [{ shape: encodePolyline([[0.01, 0], [0.0101, 0]]) }],
                summary: { length: 0.011, time: 10 },
            },
        }),
    });
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    const engine = createEngine();
    let active = false;
    let controllerProgressListener = null;
    const engineFacade = {
        getRouteGeneration: () => engine.getRouteGeneration(),
        subscribeToProgress(listener) {
            controllerProgressListener = listener;
            return engine.subscribeToProgress(listener);
        },
        subscribeToRouteRecalculation: (listener) =>
            engine.subscribeToRouteRecalculation(listener),
    };
    const navigationSession = {
        isActive: () => active,
        async start({ route, onRouteReady }) {
            const segment = route.segments[0];
            active = true;
            engine.setNavigationRoute(
                segment.geometry,
                segment.destination,
                segment.mode,
            );
            onRouteReady();
            return true;
        },
        async activateSegment(segment) {
            engine.setNavigationRoute(
                segment.geometry,
                segment.destination,
                segment.mode,
            );
            return true;
        },
        stop() {
            active = false;
            engine.stopNavigationProcessing();
            return true;
        },
    };
    const controller = new MultimodalNavigationController({
        navigationSession,
        navigationEngine: engineFacade,
    });
    const controllerEvents = [];
    controller.subscribe((event) => controllerEvents.push(event));
    const station = { id: 'destination', longitude: 0.0101, latitude: 0 };
    const plan = {
        id: 'recalculated-dropoff',
        alreadyOnVelib: true,
        dropoffStation: station,
        segments: [{
            mode: 'bicycle',
            origin: { longitude: 0, latitude: 0 },
            destination: station,
            geometry: routeCoordinates(),
            transfer: { type: 'dropoff', stationId: station.id },
        }],
    };

    assert.equal(await controller.start(plan), true);
    const initialGeneration = engine.getRouteGeneration();
    const initialTimestamp = Date.now() - 5000;
    engine.updateNavigationProgress(gpsPosition(0.0005, initialTimestamp));
    assert.equal(controller.getState().phase, 'navigating');

    for (let index = 1; index <= 3; index++) {
        engine.updateNavigationProgress(
            gpsPosition(0.01, initialTimestamp + index * 550),
        );
    }
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(engine.getRouteGeneration(), initialGeneration + 1);
    assert.equal(
        controllerEvents.filter((event) => event.type === 'segment-route-recalculated').length,
        1,
    );

    controllerProgressListener({
        position: gpsPosition(0.01002),
        destination: station,
        distanceRemaining: 0,
        mode: 'bicycle',
        routeGeneration: initialGeneration,
    });
    assert.equal(controller.getState().phase, 'navigating');

    const arrivalTimestamp = initialTimestamp + 2200;
    for (let index = 0; index < 3; index++) {
        engine.updateNavigationProgress(
            gpsPosition(0.01002 + index * 0.00002, arrivalTimestamp + index * 600),
        );
    }

    assert.equal(controller.getState().phase, 'awaiting-dropoff-confirmation');
    assert.equal(controllerEvents.at(-1).type, 'dropoff-reached');
    assert.equal(await controller.confirmDropoff(), true);
    assert.equal(controller.getState().phase, 'completed');
});

test('confirms pickup before the first GPS fix, orients bicycle navigation and counts its effects', async (t) => {
    // Load the real map and marker wiring with a browser and MapLibre double.
    await Promise.all(['map', 'location', 'search', 'shared'].map((directory) =>
        cp(new URL(directory, sourceRoot), join(moduleDirectory, directory), { recursive: true }),
    ));
    await Promise.all([
        'map.js',
        'map/layers/communeLayer.js',
        'map/layers/routeLayer.js',
        'map/layers/zoneLayer.js',
        'location/geolocation.js',
    ].map(async (path) => {
        const source = await readFile(new URL(path, sourceRoot), 'utf8');
        await writeFile(join(moduleDirectory, path), source.replace(
            "import * as maplibregl from '/maplibre-assets/maplibre-gl.mjs';",
            'const maplibregl = globalThis.__navigationMaplibre;',
        ));
    }));
    await Promise.all([
        'geography/zones.js', 'navigation/compass.js',
        'navigation/navigationSession.js', 'navigation/bicycleDiagnostics.js',
    ].map((path) =>
        cp(new URL(path, sourceRoot), join(moduleDirectory, path)),
    ));

    const markers = [];
    const frames = new Map();
    const calls = { setLngLat: 0, setRotation: 0, jumpTo: 0, setData: 0 };
    let frameId = 0;
    class MapDouble extends EventEmitter {
        bearing = 0;
        center = [0, 0];
        sources = new Map();
        layers = new Map();
        addControl(control) { control.onAdd(this); }
        addSource(id, { data }) {
            this.sources.set(id, {
                data,
                setData(data) {
                    if (id === 'walking-route') calls.setData++;
                    this.data = data;
                    return Promise.resolve();
                },
            });
        }
        getSource(id) { return this.sources.get(id); }
        addLayer(layer) { this.layers.set(layer.id, layer); }
        getLayer(id) { return this.layers.get(id); }
        moveLayer() {}
        setPaintProperty() {}
        setLayoutProperty() {}
        on(type, layerOrHandler, handler) {
            return handler ? this : super.on(type, layerOrHandler);
        }
        getCanvasContainer() { return { addEventListener() {}, ownerDocument: document }; }
        getPitch() { return 55; }
        getCenter() { return LngLat.convert(this.center); }
        getBearing() { return this.bearing; }
        jumpTo({ center, bearing }) {
            assert.deepEqual(center, markers[0].coordinates);
            calls.jumpTo++;
            this.center = center;
            this.bearing = bearing;
        }
    }

    const browser = {
        window: {},
        async fetch() {
            return {
                ok: true,
                status: 200,
                async text() { return '{"type":"FeatureCollection","features":[]}'; },
            };
        },
        document: {
            addEventListener() {},
            createElement() {
                const classes = new Set();
                return {
                    append() {},
                    appendChild() {},
                    addEventListener() {},
                    setAttribute() {},
                    classList: {
                        add: (name) => classes.add(name),
                        toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name),
                        remove: (name) => classes.delete(name),
                        contains: (name) => classes.has(name),
                    },
                };
            },
        },
        requestAnimationFrame(callback) {
            frames.set(++frameId, callback);
            return frameId;
        },
        cancelAnimationFrame(id) { frames.delete(id); },
        __navigationMaplibre: {
            Map: MapDouble,
            Marker: class {
                constructor({ element }) {
                    this.element = element;
                    this.rotation = 0;
                    markers.push(this);
                }
                setLngLat(coordinates) { calls.setLngLat++; this.coordinates = coordinates; return this; }
                getLngLat() { return { lng: this.coordinates[0], lat: this.coordinates[1] }; }
                setPopup() { return this; }
                addTo() { return this; }
                setRotation(rotation) { calls.setRotation++; this.rotation = rotation; return this; }
                getRotation() { return this.rotation; }
            },
            Popup: class {
                setText() { return this; }
            },
        },
    };
    for (const [key, value] of Object.entries(browser)) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => previous
            ? Object.defineProperty(globalThis, key, previous)
            : delete globalThis[key]);
    }

    const mapModule = await import(pathToFileURL(join(moduleDirectory, 'map.js')).href);
    const {
        hideUserMarkerCompass, setUserMarkerNavigationMode,
        showUserMarkerCompass, showUserMarkerDirection,
    } = await import(pathToFileURL(join(moduleDirectory, 'location/geolocation.js')).href);
    const { NavigationSession } = await import(
        pathToFileURL(join(moduleDirectory, 'navigation/navigationSession.js')).href
    );
    const { createBicycleDiagnostics } = await import(
        pathToFileURL(join(moduleDirectory, 'navigation/bicycleDiagnostics.js')).href
    );
    const reports = [];
    const bicycleDiagnostics = createBicycleDiagnostics({
        onReport: (report) => reports.push(report),
    });
    const { map, styleReady } = mapModule.createMap({ bicycleDiagnostics });
    map.emit('style.load');
    await styleReady;
    map.emit('pitch');

    const engine = createNavigationEngine({
        updateNavigationPosition: (...positions) => mapModule.updateNavigationPosition(map, ...positions),
        updateWalkingRoute: (geometry, mode, projection) =>
            mapModule.updateWalkingRoute(map, geometry, mode, bicycleDiagnostics, projection),
        updateRouteSummary() {},
    });
    engine.subscribeToProgress(bicycleDiagnostics.recordProgress, {
        isEnabled: () => bicycleDiagnostics.collecting,
    });
    let onFix;
    let watchStarts = 0;
    let oneShotRequests = 0;
    const session = new NavigationSession({
        navigationEngine: engine,
        bicycleDiagnostics,
        gps: {
            requestPosition() { oneShotRequests++; throw new Error('Unexpected one-shot GPS request'); },
            startWatchingPosition(callback) { watchStarts++; onFix = callback; return 1; },
            clearWatch() {},
        },
        mapEffects: {
            drawNavigationRoute: (route) =>
                mapModule.drawNavigationRouteSegments(map, route.segments, 0, bicycleDiagnostics),
            setActiveNavigationSegment: (index) =>
                mapModule.setActiveNavigationRouteSegment(map, index, bicycleDiagnostics),
            clearPlannerRoutePreview() {},
            clearNavigation: () => mapModule.setNavigationActive(false, null, null, map),
            showUserPosition: (position) => mapModule.showUserMarker(map, position),
            setUserFollowing: mapModule.setUserFollowing,
            startBackgroundTracking() {},
            stopBackgroundTracking() {},
            setNavigationActive: (position, mode) => mapModule.setNavigationActive(true, position, mode, map),
            setNavigationMode: (mode, position) => mapModule.setNavigationTravelMode(map, mode, position),
            showNavigationDestination() {},
        },
        compass: { async activate() {}, stop() {}, reactivateIfEligible() {} },
        wakeLock: { start() {}, stop() {} },
    });
    const journey = new MultimodalNavigationController({
        navigationSession: session,
        navigationEngine: engine,
    });
    const pickup = { id: 'pickup', longitude: 0.001, latitude: 0 };
    const dropoff = { id: 'dropoff', longitude: 0.002, latitude: 0 };

    const cameraPreparation = deferred();
    const starting = journey.start({
        id: 'pickup-before-gps',
        pickupStation: pickup,
        dropoffStation: dropoff,
        segments: [{
            mode: 'pedestrian',
            origin: { longitude: 0, latitude: 0 },
            destination: pickup,
            geometry: routeCoordinates(0, pickup.longitude),
            transfer: { type: 'pickup', stationId: pickup.id },
        }, {
            mode: 'bicycle',
            origin: pickup,
            destination: dropoff,
            geometry: routeCoordinates(pickup.longitude, dropoff.longitude),
            transfer: { type: 'dropoff', stationId: dropoff.id },
        }],
    }, { prepareCamera: () => cameraPreparation.promise });
    assert.equal(engine.getNavigationMode(), 'pedestrian');
    assert.equal(session.getLastKnownPosition(), null);
    assert.equal(bicycleDiagnostics.collecting, false);
    assert.equal(journey.reportMilestoneReached(), true);
    assert.equal(journey.getState().phase, 'awaiting-pickup-confirmation');
    assert.equal(await journey.confirmPickup(), true);
    assert.equal(journey.getState().phase, 'navigating');
    assert.equal(journey.getState().segmentIndex, 1);
    assert.equal(engine.getNavigationMode(), 'bicycle');
    assert.equal(bicycleDiagnostics.collecting, true);
    assert.equal(map.getBearing(), 0);
    assert.equal(markers.length, 0);
    assert.equal(watchStarts, 1);
    assert.equal(oneShotRequests, 0);

    const bicycleStartCalls = { ...calls };
    const progress = [];
    engine.subscribeToProgress((event) => progress.push(event));
    const firstFix = { ...gpsPosition(0.0012, Date.now() - 4500), latitude: 0.00002, speed: 5, heading: 90 };
    onFix(firstFix);
    assert.equal(progress.length, 1);
    assert.equal(progress[0].mode, 'bicycle');
    assert.equal(progress[0].routeGeneration, engine.getRouteGeneration());
    assert.equal(markers.length, 1);
    const [marker] = markers;
    assert.equal(marker.element.classList.contains('is-bicycle-navigation'), true);
    assert.deepEqual(marker.coordinates, [firstFix.longitude, 0]);
    assert.equal(session.getLastKnownPosition(), firstFix);
    assert.equal(session.getLastReliablePosition(), firstFix);
    assert.ok(marker.rotation > 0 && marker.rotation <= firstFix.heading);
    cameraPreparation.resolve();
    assert.equal(await starting, true);
    onFix(firstFix);
    for (let index = 1; index < 10; index++) {
        onFix({ ...firstFix, speed: 0, heading: null, timestamp: firstFix.timestamp + index * 200 });
    }
    assert.equal(progress.length, 10);
    assert.equal(calls.setData - bicycleStartCalls.setData, 1);
    assert.equal(calls.setLngLat - bicycleStartCalls.setLngLat, 1);
    assert.equal(calls.setRotation - bicycleStartCalls.setRotation, 1);

    onFix({ ...firstFix, longitude: 0.00122, timestamp: firstFix.timestamp + 2800 });
    let timestamp = performance.now();
    // Jusqu’à 1 500 ms à 60 Hz pour la convergence du lissage vélo à 250 ms.
    for (let frame = 0; frame < 90 && frames.size; frame++) {
        const pending = [...frames.values()];
        frames.clear();
        timestamp += 1000 / 60;
        pending.forEach((callback) => callback(timestamp));
    }
    assert.equal(frames.size, 0);
    assert.ok(Math.abs(map.getBearing() - marker.rotation) <= 0.5);
    assert.equal(reports.length, 0);
    assert.ok(calls.setLngLat > 1);
    assert.equal(calls.setRotation - bicycleStartCalls.setRotation, 2);
    assert.ok(calls.jumpTo > 0);
    let measuredCalls;
    engine.subscribeToProgress(() => {
        measuredCalls = Object.entries(calls).map(
            ([api, count]) => `${api} ${count - bicycleStartCalls[api]}`,
        ).join(' · ');
        journey.stop();
    });
    // L'observateur métier arrête la session dans le callback du fix.
    // Le fix qui l'a déclenché doit déjà compter dans le bilan.
    const thirdFix = { ...firstFix, longitude: 0.00124, timestamp: firstFix.timestamp + 3300 };
    onFix(thirdFix);
    assert.equal(bicycleDiagnostics.collecting, false);
    assert.match(reports[0], /affichage accepté : 13 \/ 12 \/ 12/);
    assert.match(measuredCalls, /setData 3$/);
    assert.ok(reports[0].includes(measuredCalls));
    assert.match(reports[0], /Intervalles RAF en interpolation : \d+ · moy\./);
    onFix(gpsPosition(0.0013));
    assert.equal(reports.length, 1);

    const rotationCount = calls.setRotation;
    setUserMarkerNavigationMode(map, 'bicycle', bicycleDiagnostics);
    for (const heading of [0, 360, 359, 359, 360, 0, 1, 1]) {
        showUserMarkerDirection(map, heading, bicycleDiagnostics);
    }
    assert.equal(calls.setRotation - rotationCount, 3);
    assert.equal(marker.rotation, 1);
    setUserMarkerNavigationMode(map, 'pedestrian', bicycleDiagnostics);
    assert.equal(marker.rotation, 0);
    assert.equal(calls.setRotation - rotationCount, 4);
    showUserMarkerDirection(map, 90, bicycleDiagnostics);
    assert.equal(calls.setRotation - rotationCount, 4);
    showUserMarkerCompass(map, 42, Date.now());
    assert.equal(marker.rotation, 42);
    assert.equal(marker.element.classList.contains('has-compass-heading'), true);
    hideUserMarkerCompass(map);
});
