import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../assets/maplibre/navigation/compass.js', import.meta.url), 'utf8');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
let moduleId = 0;

async function createHarness(t) {
    const permissions = [];
    const listeners = new Map([
        ['deviceorientation', new Set()],
        ['deviceorientationabsolute', new Set()],
    ]);
    const DeviceOrientationEvent = {
        requestPermission() {
            return new Promise((resolve) => permissions.push(resolve));
        },
    };
    const globals = {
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

const plannerFunctions = [
    fromSource(panelSource, 'function cancelPlannerCalculation(', 'function handleRoutePlannerStateChange('),
    fromSource(panelSource, 'async function startNavigationSession(', 'export function initStationPanel('),
    fromSource(panelSource, 'function showRoutePlanner(', 'async function calculatePlannerRoute('),
    fromSource(panelSource, 'async function startPlannerNavigation(', 'function renderEmptyPanel('),
    fromSource(mapSource, 'export async function activateCompass(').replaceAll('export async', 'async'),
].join('\n');

async function createPlannerHarness(t, { canUseCompass = false } = {}) {
    const compass = await createHarness(t);
    const route = {
        type: 'pedestrian',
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
        moveCamera() { cameraInteractionId++; isFollowing = false; },
        resumeCamera() { isFollowing = true; },
        start: () => panel.startPlannerNavigation(map, Promise.resolve()),
        open: () => panel.showRoutePlanner(false, map),
        close: () => panel.closeRoutePlanner(false),
        setCameraPreparation: (callback) => { onPrepareCamera = callback; },
    };
}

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
