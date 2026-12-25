import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../assets/maplibre/navigation/compass.js', import.meta.url), 'utf8');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
let moduleId = 0;

async function createHarness(t, { canRequestPermission = () => true } = {}) {
    const permissions = [];
    const listeners = new Map([
        ['deviceorientation', new Set()],
        ['deviceorientationabsolute', new Set()],
    ]);
    const DeviceOrientationEvent = {
        requestPermission() {
            if (!canRequestPermission()) {
                return Promise.reject(new Error('A user gesture is required'));
            }
            return new Promise((resolve) => permissions.push(resolve));
        },
    };
    let frame;
    const globals = {
        requestAnimationFrame(callback) { frame = callback; return 1; },
        cancelAnimationFrame() { frame = undefined; },
        DeviceOrientationEvent,
        screen: { orientation: { angle: 0 } },
        window: {
            DeviceOrientationEvent,
            addEventListener(type, handler) { listeners.get(type).add(handler); },
            removeEventListener(type, handler) { listeners.get(type).delete(handler); },
        },
    };
    for (const [key, value] of Object.entries(globals)) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => previous
            ? Object.defineProperty(globalThis, key, previous)
            : delete globalThis[key]);
    }

    return {
        ...await import(`${moduleUrl}#${++moduleId}`),
        permissions,
        stepFrame() {
            const callback = frame;
            frame = undefined;
            callback(16);
        },
        assertListeners(count) {
            assert.deepEqual([...listeners.values()].map((handlers) => handlers.size), [count, count]);
        },
        emitReading(heading) {
            for (const handler of listeners.get('deviceorientation')) {
                handler({ webkitCompassHeading: heading });
            }
        },
    };
}

test('requests permission during start and receives readings after grant', async (t) => {
    const compass = await createHarness(t);
    const readings = [];
    const starting = compass.startCompass((reading) => readings.push(reading.compassHeading));
    assert.equal(compass.permissions.length, 1);
    compass.assertListeners(0);

    compass.permissions[0]('granted');
    await starting;
    compass.assertListeners(1);
    compass.emitReading(42);
    assert.deepEqual(readings, [42]);
    assert.equal(compass.canReactivateCompass(), true);
});

test('concurrent starts share permission and only the latest callback receives readings', async (t) => {
    const compass = await createHarness(t);
    const first = compass.startCompass(() => assert.fail('Outdated reading callback'));
    const readings = [];
    const second = compass.startCompass((reading) => readings.push(reading.compassHeading));
    assert.equal(compass.permissions.length, 1);

    compass.permissions[0]('granted');
    await Promise.all([first, second]);
    compass.assertListeners(1);
    compass.emitReading(90);
    assert.deepEqual(readings, [90]);

    compass.stopCompass();
    compass.assertListeners(0);
});

test('stop before grant prevents listening but remembers the granted permission', async (t) => {
    const compass = await createHarness(t);
    const starting = compass.startCompass();
    compass.stopCompass();
    compass.permissions[0]('granted');
    await starting;

    compass.assertListeners(0);
    assert.equal(compass.canReactivateCompass(), true);
    await compass.startCompass();
    compass.assertListeners(1);
    assert.equal(compass.permissions.length, 1);
    compass.stopCompass();
    compass.assertListeners(0);
});

test('restart during the prompt uses the original request and the newest callback', async (t) => {
    const compass = await createHarness(t);
    const first = compass.startCompass(() => assert.fail('Stopped reading callback'));
    compass.stopCompass();
    const readings = [];
    const second = compass.startCompass((reading) => readings.push(reading.compassHeading));
    assert.equal(compass.permissions.length, 1);

    compass.permissions[0]('granted');
    await Promise.all([first, second]);
    compass.assertListeners(1);
    compass.emitReading(180);
    assert.deepEqual(readings, [180]);
    compass.stopCompass();
    compass.assertListeners(0);
});

test('permission refusal reports once and allows a later retry', async (t) => {
    const compass = await createHarness(t);
    t.mock.method(console, 'error', () => {});
    const errors = [];
    const first = compass.startCompass(undefined, () => assert.fail('Outdated error callback'));
    const second = compass.startCompass(undefined, (error) => errors.push(error));
    assert.equal(compass.permissions.length, 1);
    compass.permissions[0]('denied');
    await Promise.all([first, second]);

    compass.assertListeners(0);
    assert.equal(compass.canReactivateCompass(), false);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /refusée/);

    const retry = compass.startCompass();
    assert.equal(compass.permissions.length, 2);
    compass.permissions[1]('granted');
    await retry;
    compass.assertListeners(1);
    compass.stopCompass();
    compass.assertListeners(0);
});

test('stop removes both listeners and a later start reuses permission', async (t) => {
    const compass = await createHarness(t);
    const starting = compass.startCompass(() => assert.fail('Reading after stop'));
    compass.permissions[0]('granted');
    await starting;
    compass.stopCompass();
    compass.assertListeners(0);
    compass.emitReading(90);
    compass.stopCompass();

    await compass.startCompass();
    compass.assertListeners(1);
    assert.equal(compass.permissions.length, 1);
    compass.stopCompass();
    compass.assertListeners(0);
});

const panelSource = await readFile(new URL('../assets/maplibre/navigation/stationPanel.js', import.meta.url), 'utf8');
const mapSource = await readFile(new URL('../assets/maplibre/map.js', import.meta.url), 'utf8');
const sessionSource = await readFile(new URL('../assets/maplibre/navigation/navigationSession.js', import.meta.url), 'utf8');
const { NavigationSession } = await import(`data:text/javascript;base64,${Buffer.from(sessionSource).toString('base64')}`);

function fromSource(source, start, end) {
    const first = source.indexOf(start);
    const last = end ? source.indexOf(end, first) : source.length;
    assert.ok(first >= 0 && last > first, start);
    return source.slice(first, last);
}

const geometrySource = await readFile(new URL('../assets/maplibre/geography/geometry.js', import.meta.url), 'utf8');
const geometryUrl = `data:text/javascript;base64,${Buffer.from(geometrySource).toString('base64')}`;
const cameraSource = await readFile(new URL('../assets/maplibre/map/cameraController.js', import.meta.url), 'utf8');
const { createCameraController } = await import(
    `data:text/javascript;base64,${Buffer.from(cameraSource.replace('../geography/geometry.js', geometryUrl)).toString('base64')}`
);

async function createBackgroundCompassHarness(t) {
    let handlingClick = false;
    const compass = await createHarness(t, { canRequestPermission: () => handlingClick });
    t.mock.method(console, 'error', () => {});
    const noop = () => {};
    const controls = [];
    const readings = [];
    const gps = [];
    const position = { longitude: 2, latitude: 48, timestamp: Date.now() };
    class MapDouble extends EventEmitter {
        pitch = 0;
        zoom = 13;
        center = [2, 48];
        movement = null;
        addControl(control) { controls.push(control); control.onAdd(this); }
        addSource() {}
        moveLayer() {}
        getContainer() { return { clientWidth: 390, clientHeight: 844 }; }
        getCanvasContainer() {
            return { clientWidth: 390, clientHeight: 0, addEventListener: noop, ownerDocument: { addEventListener: noop } };
        }
        getPitch() { return this.pitch; }
        getZoom() { return this.zoom; }
        bearing = 0;
        getBearing() { return this.bearing; }
        jumpTo({ bearing }) { this.bearing = bearing; }
        getCenter() { return { toArray: () => this.center }; }
        isMoving() { return this.movement !== null; }
        project() { return { x: 195, y: 422 }; }
        flyTo(options, event) { this.easeTo(options, event); }
        easeTo(options, event = {}) {
            this.stop();
            this.movement = { options, event };
            this.emit('movestart', event);
        }
        stop() {
            if (this.movement) {
                const { event } = this.movement;
                this.movement = null;
                this.emit('moveend', event);
            }
        }
        finishMovement() {
            assert.ok(this.movement);
            const { options } = this.movement;
            this.pitch = options.pitch ?? this.pitch;
            this.zoom = options.zoom ?? this.zoom;
            this.center = options.center ?? this.center;
            this.emit('pitch');
            this.stop();
        }
    }
    const requestUserPosition = () => new Promise((resolve) => gps.push(() => resolve(position)));
    const api = runInNewContext(
        fromSource(mapSource, 'let isNavigationActive').replace(/^export /gm, '') +
        '\n({ createMap, activateCompass, reactivateCompassIfEligible, setNavigationActive, clearNavigationMap, setUserFollowing, updateNavigationPosition })',
        {
            ...compass, console, window, setTimeout, clearTimeout, queueMicrotask, AbortController, createCameraController,
            maplibregl: { Map: MapDouble }, STYLE_URL: '',
            document: {
                createElement: () => ({
                    setAttribute: noop, appendChild: noop,
                    addEventListener(type, handler) { this[type] = handler; },
                }),
            },
            userTracking: {
                start: noop, stop: noop,
                STANDARD_GPS_POSITION_POLICY: { maximumAge: 10_000, maximumAccuracy: 50 },
                waitForRecentUserPosition: async () => ({ position: await requestUserPosition() }),
                isUsableGpsPosition: Boolean,
            },
            updateUserMarker: noop,
            subscribeToSelectedStation: () => noop,
            showUserMarkerDirection: noop, showUserMarkerCompass: (_, heading) => readings.push(heading),
            hideUserMarkerCompass: noop, setUserMarkerNavigationMode: noop, clearRouteLayer: noop,
            stationsToGeoJSON: noop, addStationLayer: noop, addCommuneLayer: noop, addZoneLayer: noop,
            loadGeographicData: async () => ({}),
        },
    );
    const { map, styleReady } = api.createMap();
    map.emit('style.load');
    await styleReady;
    const [view, recenter] = controls;
    function gesture(action) {
        handlingClick = true;
        try { return action(); } finally { handlingClick = false; }
    }
    return {
        ...compass, ...api, map, readings, gps, camera: view.cameraController,
        gesture,
        changeView: () => gesture(() => view.button.click()),
        recenter: () => gesture(() => recenter.button.click()),
        async finishMovement() { map.finishMovement(); await new Promise(setImmediate); },
    };
}

for (const recenterFirst of [true, false]) {
    const order = recenterFirst ? 'recentrage puis 3D' : '3D puis recentrage';
    test(`première boussole hors navigation (${order}) demandée pendant le second geste`, async (t) => {
        const app = await createBackgroundCompassHarness(t);
        assert.equal(app.permissions.length, 0);
        app.assertListeners(0);

        let recentered;
        if (recenterFirst) {
            recentered = app.recenter();
            assert.equal(app.permissions.length, 0);
            app.gps[0]();
            await recentered;
            await app.finishMovement();
            app.changeView();
        } else {
            app.changeView();
            await app.finishMovement();
            assert.equal(app.permissions.length, 0);
            recentered = app.recenter();
        }

        assert.equal(app.permissions.length, 1);
        app.permissions[0]('granted');
        await new Promise(setImmediate);
        app.assertListeners(0);
        if (!recenterFirst) {
            app.gps[0]();
            await recentered;
        }
        await app.finishMovement();
        app.assertListeners(1);
        app.emitReading(84);
        assert.deepEqual(app.readings, [84]);
        app.stepFrame();
        assert.ok(app.map.getBearing() > 0);
    });
}

for (const interruption of ['la 2D', 'un geste manuel']) {
    test(`un accord tardif après ${interruption} attend une reprise du suivi en 3D`, async (t) => {
        const app = await createBackgroundCompassHarness(t);
        app.setUserFollowing(true);
        app.changeView();
        await app.finishMovement();
        assert.equal(app.permissions.length, 1);

        if (interruption === 'la 2D') {
            app.changeView();
            await app.finishMovement();
        } else {
            app.map.emit('touchstart');
        }
        app.permissions[0]('granted');
        await new Promise(setImmediate);
        app.assertListeners(0);

        if (interruption === 'la 2D') {
            app.changeView();
        } else {
            const recentered = app.recenter();
            app.gps[0]();
            await recentered;
        }
        await app.finishMovement();
        app.assertListeners(1);
        assert.equal(app.permissions.length, 1);

        app.changeView();
        app.assertListeners(0);
        await app.finishMovement();
    });
}

test('un retour programmatique en 3D ne rend pas une ancienne demande valide', async (t) => {
    const app = await createBackgroundCompassHarness(t);
    app.setUserFollowing(true);
    app.changeView();
    await app.finishMovement();
    app.changeView();
    await app.finishMovement();
    const returnTo3D = app.camera.setView(true);
    await app.finishMovement();
    assert.equal(await returnTo3D, true);

    app.permissions[0]('granted');
    await new Promise(setImmediate);
    assert.equal(app.canReactivateCompass(), true);
    app.assertListeners(0);
});

test('la 3D pendant le GPS et un nouveau recentrage partagent une seule permission', async (t) => {
    const app = await createBackgroundCompassHarness(t);
    const first = app.recenter();
    app.changeView();
    await app.finishMovement();
    assert.equal(app.permissions.length, 1);
    app.assertListeners(0);

    app.gps[0]();
    await first;
    await app.finishMovement();
    const second = app.recenter();
    app.gps[1]();
    await second;
    assert.equal(app.map.movement, null);
    assert.equal(app.permissions.length, 1);
    app.permissions[0]('granted');
    await new Promise(setImmediate);
    app.assertListeners(1);
    app.emitReading(84);
    assert.deepEqual(app.readings, [84]);
});

test('la permission tardive reste mémorisée après un vol interrompu au même pitch', async (t) => {
    const app = await createBackgroundCompassHarness(t);
    app.changeView();
    await app.finishMovement();
    app.map.center = [2.4, 48];
    app.map.zoom = 17.5;
    const pending = app.recenter();
    app.gps[0]();
    await pending;
    assert.equal(app.map.movement.options.pitch, 55);
    assert.equal(app.permissions.length, 1);
    // Interruption sans geste, donc avec le même identifiant d’interaction.
    app.map.stop();
    app.permissions[0]('granted');
    await new Promise(setImmediate);
    app.assertListeners(0);
    assert.equal(app.canReactivateCompass(), true);

    const retry = app.recenter();
    app.gps[1]();
    await retry;
    await app.finishMovement();
    app.assertListeners(1);
    assert.equal(app.permissions.length, 1);
    assert.equal(app.map.listenerCount('moveend'), 0);
});

test('un recentrage qui remplace la bascule 3D conserve la demande de permission', async (t) => {
    const app = await createBackgroundCompassHarness(t);
    app.changeView();
    const recentered = app.recenter();
    assert.equal(app.permissions.length, 1);
    app.gps[0]();
    await recentered;
    await app.finishMovement();
    app.assertListeners(0);

    app.permissions[0]('granted');
    await new Promise(setImmediate);
    app.assertListeners(1);
});

test('un geste pendant le GPS de recentrage invalide aussi l’activation tardive de la boussole', async (t) => {
    const app = await createBackgroundCompassHarness(t);
    app.changeView();
    await app.finishMovement();
    const recentering = app.recenter();
    assert.equal(app.permissions.length, 1);
    app.map.emit('touchstart');
    app.permissions[0]('granted');
    app.gps[0]();
    await recentering;
    if (app.map.movement) await app.finishMovement();
    assert.equal(app.camera.isFollowing(), false);
    app.assertListeners(0);
    assert.equal(app.canReactivateCompass(), true);

    const retry = app.recenter();
    app.gps[1]();
    await retry;
    await app.finishMovement();
    app.assertListeners(1);
    assert.equal(app.permissions.length, 1);
});

for (const sensor of ['refusé', 'indisponible', 'sans demande explicite']) {
    test(`le recentrage 3D se termine avec un capteur ${sensor}`, async (t) => {
        const app = await createBackgroundCompassHarness(t);
        if (sensor === 'indisponible') delete window.DeviceOrientationEvent;
        if (sensor === 'sans demande explicite') delete window.DeviceOrientationEvent.requestPermission;
        app.changeView();
        await app.finishMovement();
        const recentered = app.recenter();
        assert.equal(app.permissions.length, sensor === 'refusé' ? 1 : 0);
        app.permissions[0]?.('denied');
        app.gps[0]();
        await recentered;
        assert.equal(app.map.movement.options.zoom, 17.5);
        await app.finishMovement();
        app.assertListeners(sensor === 'sans demande explicite' ? 1 : 0);
        assert.equal(app.permissions.length, sensor === 'refusé' ? 1 : 0);
    });
}

test('après la navigation piétonne, le suivi 3D réutilise la permission et le vélo la suspend', async (t) => {
    const app = await createBackgroundCompassHarness(t);
    app.changeView();
    await app.finishMovement();
    app.setNavigationActive(true, null, 'pedestrian', app.map);
    app.setUserFollowing(true);
    const starting = app.gesture(() => app.activateCompass(app.map));
    assert.equal(app.permissions.length, 1);
    app.permissions[0]('granted');
    await starting;
    app.assertListeners(1);

    app.stopCompass();
    app.setUserFollowing(app.clearNavigationMap(app.map));
    await app.reactivateCompassIfEligible(app.map);
    app.assertListeners(1);
    app.emitReading(84);
    assert.deepEqual(app.readings, [84]);
    app.map.stop();

    app.stopCompass();
    app.setNavigationActive(true, null, 'bicycle', app.map);
    await app.recenter();
    assert.equal(app.gps.length, 0);
    const fix = { longitude: 2, latitude: 48, timestamp: Date.now() };
    assert.equal(app.updateNavigationPosition(app.map, fix, fix), true);
    await app.finishMovement();
    app.assertListeners(0);
    assert.equal(app.permissions.length, 1);
});

const plannerFunctions = [
    fromSource(panelSource, 'function cancelPlannerCalculation(', 'function handleRoutePlannerStateChange('),
    fromSource(panelSource, 'async function startNavigationSession(', 'export function initStationPanel('),
    fromSource(panelSource, 'function showRoutePlanner(', 'async function calculatePlannerRoute('),
    fromSource(panelSource, 'async function startPlannerNavigation(', 'function renderEmptyPanel('),
    fromSource(mapSource, 'export async function activateCompass(').replaceAll('export async', 'async'),
].join('\n');

async function createPlannerHarness(t, { canUseCompass = false, startMultimodal } = {}) {
    const compass = await createHarness(t);
    const route = {
        type: startMultimodal ? 'multimodal' : 'pedestrian',
        segments: [{
            mode: 'pedestrian', geometry: [[2, 48], [2.01, 48.01]],
            destination: { longitude: 2.01, latitude: 48.01 }, distance: 1, duration: 600,
        }],
    };
    const button = {};
    const readings = [];
    const installedRoutes = [];
    const previewRenders = [];
    let watchCount = 0;
    let clearedWatchCount = 0;
    let cameraInteractionId = 0;
    let isFollowing = false;
    let onPrepareCamera;
    const noop = () => {};
    const navigationSession = new NavigationSession({
        navigationEngine: {
            setNavigationRoute: (geometry) => installedRoutes.push(geometry),
            getNavigationMode: () => 'pedestrian', stopNavigationProcessing: noop, updateNavigationProgress: noop,
            beginRouteReplacement: noop, cancelRouteReplacement: noop, commitRouteReplacement: noop,
        },
        gps: {
            requestPosition: noop,
            startWatchingPosition: () => ++watchCount,
            clearWatch: () => clearedWatchCount++,
        },
        mapEffects: {
            drawNavigationRoute: noop, clearPlannerRoutePreview: noop, clearNavigation: noop,
            showUserPosition: noop, startBackgroundTracking: noop, stopBackgroundTracking: noop,
            setUserFollowing: (enabled) => { isFollowing = enabled; },
            setNavigationActive: noop, setNavigationMode: noop, showNavigationDestination: noop,
        },
        compass: {
            activate: (canControl, onError, canActivate) =>
                panel.activateCompass(map, onError, canControl, canActivate),
            stop: compass.stopCompass,
            reactivateIfEligible: noop,
        },
        wakeLock: { start: noop, stop: noop },
    });
    const isNavigationStarted = () => navigationSession.isActive();
    const panel = runInNewContext(`${plannerFunctions}\n({ startPlannerNavigation, showRoutePlanner, closeRoutePlanner, activateCompass })`, {
        console, ...compass, navigationSession,
        element: { hidden: true }, plannerElement: { hidden: true, querySelector: () => null },
        routePreviewElement: { hidden: false, querySelector: () => button },
        routePreviewData: route, routePreviewRequestId: 0, navigationSessionId: 0,
        routePreviewAbortController: null, routePlannerController: null, activeRouteCalculationRequestId: null,
        isRoutePlannerOpen: true, isRoutePreviewOpen: true, isPlannerRouteOutdated: false,
        isPlannerNavigationStarting: false, finishJoinCalculation: null, isNavigationActive: false,
        activeNavigationStation: null, activeNavigationRouteSummary: null,
        multimodalNavigationMessage: '', multimodalNavigationMessageIsError: false,
        isNavigationStarted, isNavigationFlowActive: isNavigationStarted, isPlannerNavigationActive: isNavigationStarted,
        isValidPlannerPreview: () => true, isValidPlannerRoute: () => true,
        renderPlannerPreview: (active) => previewRenders.push(active),
        setPlannerPreviewMessage: noop, drawRoutePreview: noop,
        getCameraController: () => ({ canUseCompass: () => canUseCompass }),
        getCameraInteractionId: () => cameraInteractionId,
        invalidateCameraInteraction: () => ++cameraInteractionId,
        multimodalJourneyPlan: null,
        ensureMultimodalNavigationSubscription: noop,
        multimodalNavigationController: { start: startMultimodal },
        isUserFollowing: () => isFollowing,
        updateCameraFromCompass: (_, reading) => { readings.push(reading.compassHeading); return true; },
        showUserMarkerCompass: noop, hideUserMarkerCompass: noop,
        formatDistance: String, formatDuration: String,
        restoreNavigationCamera: () => onPrepareCamera?.(),
    });
    const map = {};
    return {
        ...compass, route, readings, installedRoutes, navigationSession, previewRenders,
        get watchCount() { return watchCount; },
        get clearedWatchCount() { return clearedWatchCount; },
        get isFollowing() { return isFollowing; },
        get cameraInteractionId() { return cameraInteractionId; },
        moveCamera() { cameraInteractionId++; isFollowing = false; },
        resumeCamera() { isFollowing = true; },
        start: () => panel.startPlannerNavigation(map, Promise.resolve()),
        open: () => panel.showRoutePlanner(false, map),
        close: () => panel.closeRoutePlanner(false),
        setCameraPreparation: (callback) => { onPrepareCamera = callback; },
    };
}

test('la demande de démarrage multimodal invalide le recentrage avant la confirmation de prise', async (t) => {
    let followOnStart;
    const app = await createPlannerHarness(t, { startMultimodal: (_, options) => {
        followOnStart = options.shouldFollowOnStart;
        return true;
    } });
    const recenterInteraction = app.cameraInteractionId;
    await app.start();
    assert.equal(app.watchCount, 0);
    assert.notEqual(app.cameraInteractionId, recenterInteraction);
    assert.equal(followOnStart(), true);
    app.moveCamera();
    assert.equal(followOnStart(), false);
});

for (const reopen of [false, true]) {
    test(`un accord tardif ne réactive pas la boussole après arrêt et ${reopen ? 'fermeture puis réouverture' : 'fermeture'} du planificateur`, async (t) => {
        const planner = await createPlannerHarness(t, { canUseCompass: reopen });
        const start = planner.start();
        assert.equal(planner.permissions.length, 1);
        assert.equal(planner.watchCount, 1);
        planner.navigationSession.stop();
        planner.close();
        if (reopen) planner.open();
        planner.permissions[0]('granted');
        await start;
        await new Promise(setImmediate);

        planner.assertListeners(0);
        assert.equal(planner.installedRoutes.length, 1);
        assert.equal(planner.clearedWatchCount, 1);
        assert.equal(planner.canReactivateCompass(), true);
        await planner.startCompass();
        assert.equal(planner.permissions.length, 1);
        planner.assertListeners(1);
    });
}

test('le refus tardif d’une permission annulée laisse le planificateur réessayer', async (t) => {
    const planner = await createPlannerHarness(t);
    const errors = t.mock.method(console, 'error', () => {});
    const first = planner.start();
    planner.navigationSession.stop();
    planner.close();
    planner.open();
    planner.permissions[0]('denied');
    await first;

    planner.assertListeners(0);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(planner.canReactivateCompass(), false);

    const retry = planner.start();
    assert.equal(planner.permissions.length, 2);
    planner.permissions[1]('granted');
    await retry;
    assert.deepEqual(planner.installedRoutes, Array(2).fill(planner.route.segments[0].geometry));
    assert.equal(planner.watchCount, 2);
    assert.equal(planner.isFollowing, true);
    planner.assertListeners(1);
    planner.emitReading(84);
    assert.deepEqual(planner.readings, [84]);
});

test('l’ancienne demande du planificateur laisse une demande de boussole plus récente aux commandes', async (t) => {
    const planner = await createPlannerHarness(t, { canUseCompass: true });
    const outdated = planner.start();
    planner.navigationSession.stop();
    planner.close();
    const readings = [];
    const current = planner.startCompass((reading) => readings.push(reading.compassHeading));
    assert.equal(planner.permissions.length, 1);

    planner.permissions[0]('granted');
    await Promise.all([outdated, current]);
    await new Promise(setImmediate);
    planner.assertListeners(1);
    assert.equal(planner.installedRoutes.length, 1);
    planner.emitReading(110);
    assert.deepEqual(readings, [110]);
    assert.deepEqual(planner.readings, []);
});

for (const permission of ['granted', 'denied']) {
    test(`un geste pendant la permission du planificateur (${permission}) laisse le suivi suspendu`, async (t) => {
        const planner = await createPlannerHarness(t);
        t.mock.method(console, 'error', () => {});
        assert.equal(planner.isFollowing, false); // L’aperçu suspend déjà le suivi.
        const start = planner.start();
        planner.moveCamera();
        planner.permissions[0](permission);
        await start;

        assert.deepEqual(planner.installedRoutes, [planner.route.segments[0].geometry]);
        assert.equal(planner.isFollowing, false);
        assert.equal(planner.watchCount, 1);
    });
}

test('un recentrage volontaire pendant la permission du planificateur conserve le suivi', async (t) => {
    const planner = await createPlannerHarness(t);
    const start = planner.start();
    planner.moveCamera();
    planner.resumeCamera();
    planner.permissions[0]('granted');
    await start;

    assert.equal(planner.isFollowing, true);
    assert.equal(planner.watchCount, 1);
});

test('le planificateur démarre entièrement avec une permission encore en attente', async (t) => {
    const planner = await createPlannerHarness(t);
    await planner.start();
    assert.equal(planner.permissions.length, 1);
    assert.equal(planner.watchCount, 1);
    planner.assertListeners(0);

    planner.permissions[0]('granted');
    await new Promise(setImmediate);
    planner.assertListeners(1);
    planner.emitReading(91);
    assert.deepEqual(planner.readings, [91]);
});

test('un planificateur piéton sans capteur démarre quand même le watch', async (t) => {
    const planner = await createPlannerHarness(t);
    t.mock.method(console, 'error', () => {});
    delete window.DeviceOrientationEvent;
    await planner.start();
    assert.equal(planner.permissions.length, 0);
    assert.equal(planner.watchCount, 1);
    planner.assertListeners(0);
});

test('le planificateur piéton affiche la navigation active une seule fois pendant le démarrage', async (t) => {
    const planner = await createPlannerHarness(t);
    let finishCamera;
    planner.setCameraPreparation(() => new Promise((resolve) => {
        finishCamera = resolve;
    }));

    const start = planner.start();
    assert.equal(planner.watchCount, 1);
    assert.deepEqual(planner.previewRenders, [true]);

    finishCamera();
    await start;
    assert.deepEqual(planner.previewRenders, [true]);
    planner.navigationSession.stop();
    planner.permissions[0]('granted');
    await new Promise(setImmediate);
    planner.assertListeners(0);
});

test('arrêter le démarrage du planificateur pendant la préparation caméra libère les écouteurs', async (t) => {
    const planner = await createPlannerHarness(t);
    let finishCamera;
    let cameraStarted;
    const preparing = new Promise((resolve) => { cameraStarted = resolve; });
    planner.setCameraPreparation(() => {
        cameraStarted();
        return new Promise((resolve) => { finishCamera = resolve; });
    });
    const start = planner.start();
    assert.equal(planner.watchCount, 1);
    planner.permissions[0]('granted');
    await preparing;
    await new Promise(setImmediate);
    planner.assertListeners(1);

    planner.navigationSession.stop();
    finishCamera();
    await start;
    planner.assertListeners(0);
    assert.equal(planner.clearedWatchCount, 1);
    assert.equal(planner.canReactivateCompass(), true);
});
