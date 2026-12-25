import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const panelSource = await readFile(new URL('../assets/maplibre/navigation/stationPanel.js', import.meta.url), 'utf8');
const mapSource = await readFile(new URL('../assets/maplibre/map.js', import.meta.url), 'utf8');
const sessionSource = await readFile(new URL('../assets/maplibre/navigation/navigationSession.js', import.meta.url), 'utf8');
const { NavigationSession } = await import(`data:text/javascript;base64,${Buffer.from(sessionSource).toString('base64')}`);
const [geolocation, tracking, routing] = await Promise.all([
    'location/geolocation.js', 'location/userTracking.js', 'navigation/routing.js',
].map((path) => readFile(new URL(`../assets/maplibre/${path}`, import.meta.url), 'utf8')));

// Exercise the real panel and presentation functions without loading browser-only imports.
function fromSource(source, start, end) {
    const first = source.indexOf(start);
    const last = end ? source.indexOf(end, first) : source.length;
    assert.ok(first >= 0 && last > first, start);
    return source.slice(first, last);
}

const functions = [
    fromSource(geolocation, 'export function isValidGpsPosition(', 'export function showUserMarker('),
    fromSource(geolocation, 'export function requestUserPosition('),
    tracking,
    routing.replace('function getRoute(', 'function getValhallaRoute('),
    fromSource(panelSource, 'function getSessionGpsPositions(', 'function isValidRouteCoordinates('),
    fromSource(panelSource, 'function cancelPlannerCalculation(', 'function handleRoutePlannerStateChange('),
    fromSource(panelSource, 'function updateRouteSummary(', 'function renderActiveNavigationControls('),
    fromSource(panelSource, 'async function calculateJoinRoute(', 'function resumeNavigation('),
    fromSource(panelSource, 'async function startNavigationSession(', 'export function initStationPanel('),
    fromSource(panelSource, 'function showRoutePlanner(', 'async function calculatePlannerRoute('),
    fromSource(panelSource, 'function stopNavigation(', 'function isCurrentDestinationChange('),
    fromSource(panelSource, 'async function updateStationPanelBottomHeight('),
    fromSource(mapSource, 'async function presentRoute(', 'class RecenterControl'),
].join('\n').replace(/^import\s+[\s\S]*?;\r?\n/gm, '').replace(/^export /gm, '');
const onUserBreakChange = fromSource(panelSource, 'onUserBreakChange: (currentBreak)', '    });');

const station = { id: 'B', latitude: 48, longitude: 2 };
const gps = { latitude: 48.01, longitude: 2.01, accuracy: 5 };
const otherStation = { id: 'C', latitude: 48.02, longitude: 2.02 };

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((complete, fail) => {
        resolve = complete;
        reject = fail;
    });
    return { promise, resolve, reject };
}

function setup(waitAt, mode = 'bicycle', plannerPreview = null, mobile = false, {
    gpsFix = { ...gps, timestamp: Date.now() },
} = {}) {
    const effects = [];
    const calls = [];
    const paneCalls = [];
    const installedRoutes = [];
    const routingRequests = [];
    const valhallaPayloads = [];
    const gpsRequests = [];
    const markerPositions = [];
    const watches = new Set();
    const camera = { view: '3D', following: true };
    let selectedStation = station;
    let lastRoute;
    let onBackgroundFix;
    let activeGpsWatch = null;
    const clearedGpsWatches = [];
    let startingBackground = false;
    let watchId = 0;
    let pendingPause;
    const pauseNext = (stage) => {
        const waiting = deferred();
        const release = deferred();
        pendingPause = { stage, waiting, release };
        return { waiting: waiting.promise, release: release.resolve, reject: release.reject };
    };
    const initialPause = pauseNext(waitAt);
    const pauseAt = (stage) => {
        if (stage === pendingPause?.stage) {
            const { waiting, release } = pendingPause;
            pendingPause = null;
            waiting.resolve();
            return release.promise;
        }
        return Promise.resolve();
    };

    function createControls() {
        const choices = ['pedestrian', 'bicycle'].map((routeMode) => ({
            dataset: { routeMode }, innerHTML: '<svg></svg> Rejoindre', disabled: false,
            setAttribute(name, value) { this[name] = value; },
            removeAttribute(name) { delete this[name]; },
        }));
        return {
            '.station-panel-content': {
                getBoundingClientRect() { paneCalls.push('mesure'); return { height: 340 }; },
            },
            '.station-panel-join-option': choices,
            '.station-panel-join-options': { hidden: false },
            '.station-panel-join-start': { hidden: true, dataset: {} },
            '.station-panel-change-mode': { hidden: true },
            '.station-panel-route-summary': { style: {} },
            '.station-panel-message': { hidden: true, textContent: '' },
        };
    }

    let controls = createControls();
    const element = {
        hidden: false,
        querySelectorAll: (selector) => controls[selector],
        querySelector: (selector) => selector.endsWith('[aria-busy="true"]')
            ? controls['.station-panel-join-option'].some((choice) => choice['aria-busy'] === 'true')
            : controls[selector] ?? null,
        set innerHTML(_) { controls = createControls(); },
    };
    const plannerElement = { hidden: true, querySelector: () => null };
    const map = { stop: () => effects.push('stop') };
    let engineMode = null;
    const navigationEngine = {
        getNavigationMode: () => engineMode,
        setNavigationRoute: (geometry, destination, mode) => {
            installedRoutes.push({ geometry, destination, mode });
            engineMode = mode;
            effects.push('moteur');
        },
        stopNavigationProcessing: () => { engineMode = null; },
        updateNavigationProgress() {},
        beginRouteReplacement() {}, cancelRouteReplacement() {}, commitRouteReplacement() {},
    };
    const navigationSession = new NavigationSession({
        navigationEngine,
        gps: {
            requestPosition: () => assert.fail('Le démarrage ne doit pas demander un GPS ponctuel'),
            startWatchingPosition: () => { watches.add(++watchId); return watchId; },
            clearWatch: (id) => watches.delete(id),
        },
        mapEffects: {
            drawNavigationRoute: (route) => {
                assert.equal(route.segments[0], lastRoute);
                effects.push('tracé au démarrage');
            },
            clearPlannerRoutePreview: () => effects.push('nettoyage aperçu planificateur'),
            clearNavigation() {}, showUserPosition() {}, setUserFollowing() {},
            startBackgroundTracking() {}, stopBackgroundTracking() { panel.stop(); }, setNavigationActive() {},
            setNavigationMode() {}, showNavigationDestination() {},
        },
        compass: { activate: () => pauseAt('boussole'), stop() {}, reactivateIfEligible() {} },
        wakeLock: { start() {}, stop() {} },
    });
    const isNavigationStarted = () => navigationSession.isActive();
    const panel = runInNewContext(`${functions}\n({ calculateJoinRoute, startJoinNavigation, toggleJoinMode, showRoutePlanner, closeRoutePlanner, updateStationPanel, stopNavigation, start, stop, getValhallaRoute, ${onUserBreakChange} })`, {
        Date, AbortController, DOMException, setTimeout, clearTimeout,
        navigator: { geolocation: {
            getCurrentPosition() { assert.fail('Le parcours Rejoindre utilise le watch partagé'); },
            watchPosition(listener, reject, options) {
                onBackgroundFix = listener;
                const id = activeGpsWatch = ++watchId;
                if (!startingBackground) {
                    calls.push('GPS');
                    gpsRequests.push({ ...options });
                    pauseAt('GPS').then((position = gpsFix) =>
                        listener({ coords: position, timestamp: position.timestamp }), reject);
                }
                return id;
            },
            clearWatch(id) { clearedGpsWatches.push(id); if (activeGpsWatch === id) activeGpsWatch = null; },
        } },
        async fetch(_url, { body }) {
            valhallaPayloads.push(JSON.parse(body));
            await pauseAt('Valhalla');
            return { ok: true, json: async () => ({ trip: {
                legs: [{ shape: '??AA' }], summary: { length: 1.2, time: 300 },
            } }) };
        },
        element, plannerElement, routePreviewElement: { hidden: true },
        routePlannerController: null, routePreviewRequestId: 0, routePreviewData: plannerPreview,
        routePreviewAbortController: null, activeRouteCalculationRequestId: null,
        isPlannerRouteOutdated: false,
        isRoutePlannerOpen: false, isRoutePreviewOpen: false, finishJoinCalculation: null,
        displayedStation: station, stationPanelRenderId: 0, navigationSessionId: 0,
        joinRoutePreview: null, pendingDestinationChange: null, currentMode: 'bikes',
        activeNavigationStation: null, activeNavigationRouteSummary: null, destinationChangeError: null,
        multimodalNavigationMessage: '', multimodalNavigationMessageIsError: false,
        paneElement: { classList: { add() {} } },
        paneController: {
            isAvailable: () => mobile,
            isManuallyAtBottom: () => false,
            present: ({ animate }) => paneCalls.push(['présenter', animate]),
            async updateMiddleHeight(height, movePane = true) {
                paneCalls.push(['middle', height, movePane]);
            },
        },
        isNavigationStarted, isNavigationFlowActive: isNavigationStarted,
        isPlannerNavigationActive: () => false, isMultimodalJourneyInProgress: () => false,
        isValidPlannerRoute: () => Boolean(plannerPreview),
        renderPlannerPreview() {}, renderActiveNavigationControls() {},
        restoreNavigationCamera: () => pauseAt('caméra de navigation'),
        scheduleNavigationPaneCollapse() {},
        getStationPanelNavigationState: () => ({}), getStationWithLatestAvailability: (value) => value,
        renderStationPanel: () => '',
        clearNavigationPaneCollapseTimeout() {}, initModeSelector() {},
        ensure2DView: async () => {
            calls.push('transition 2D');
            await pauseAt('transition 2D');
            camera.view = '2D';
        },
        setUserFollowing: (enabled) => {
            calls.push('suivi');
            camera.following = enabled;
        },
        showUserMarker: (_, position) => {
            calls.push('mémorisation GPS');
            markerPositions.push(position);
        },
        getRoute: async (from, to, requestedMode) => {
            assert.equal(to, selectedStation);
            routingRequests.push({ from, to, mode: requestedMode });
            calls.push('Valhalla');
            lastRoute = await panel.getValhallaRoute(from, to, requestedMode);
            return lastRoute;
        },
        formatDistance: String, formatDuration: String,
        fitWalkingRoute: () => {
            calls.push('cadrage');
            assert.deepEqual(camera, { view: '2D', following: false });
            effects.push('cadrage');
        },
        drawWalkingRoute: (_, coordinates, routeMode) => {
            assert.equal(coordinates, lastRoute.geometry);
            assert.equal(routeMode, lastRoute.mode);
            effects.push('tracé');
        },
        drawRoutePreview: () => effects.push('aperçu planificateur'),
        showDestinationMarker: () => effects.push('marqueur'),
        navigationEngine, navigationSession,
        console: { error() {}, log() {} },
    });

    const choiceFor = (routeMode) => controls['.station-panel-join-option'].find((choice) => choice.dataset.routeMode === routeMode);
    return {
        effects, calls, camera, element, plannerElement, paneCalls, pauseNext, installedRoutes, watches,
        routingRequests, valhallaPayloads, gpsRequests, markerPositions, navigationSession, clearedGpsWatches, ...initialPause,
        backgroundFix(position) {
            if (activeGpsWatch === null) {
                startingBackground = true;
                panel.start();
                startingBackground = false;
            }
            onBackgroundFix({ coords: position, timestamp: position.timestamp });
        },
        closeStationPanel: () => panel.onUserBreakChange('bottom'),
        startOtherNavigation: () => navigationSession.start({
            routeAlreadyDisplayed: true,
            route: { segments: [{ mode: 'bicycle', geometry: [[2, 48], [2.02, 48.02]], destination: otherStation }] },
        }),
        openPlanner: () => panel.showRoutePlanner(false, map),
        closePlanner: () => panel.closeRoutePlanner(false),
        selectAnotherStation: () => {
            selectedStation = otherStation;
            return panel.updateStationPanel(selectedStation, map);
        },
        toggleMode: () => panel.toggleJoinMode(controls['.station-panel-change-mode']),
        startGuidance: (button = controls['.station-panel-join-start']) => panel.startJoinNavigation(map, Promise.resolve(), button),
        stopGuidance: () => panel.stopNavigation(map, selectedStation, Promise.resolve()),
        start: (routeMode = mode) => panel.calculateJoinRoute(map, {
            then: (resolve, reject) => {
                calls.push('style');
                return pauseAt('style').then(resolve, reject);
            },
        }, selectedStation, choiceFor(routeMode)),
        get choice() { return choiceFor(mode); },
        get summary() { return controls['.station-panel-route-summary'].innerHTML; },
        get lastRoute() { return lastRoute; },
        get startButton() { return controls['.station-panel-join-start']; },
        get message() { return controls['.station-panel-message']; },
    };
}

for (const mode of ['pedestrian', 'bicycle']) {
    for (const [label, accuracy, outcome, age = 2] of [
        ['57 m', 57, 3_000], ['57 m puis 10 m', 57, 1_000], ['50 m', 50, 100],
        ['100 m', 100, 3_000], ['101 m', 101, null], ['fix périmé à 3 s', 57, null, 8_000],
    ]) {
        test(`« Rejoindre » ${mode} : ${label}`, async (t) => {
            let now = 100_000;
            t.mock.method(Date, 'now', () => now);
            t.mock.timers.enable({ apis: ['setTimeout'] });
            const app = setup('GPS', mode);
            const pending = app.start();
            await app.waiting;
            const advance = (ms) => { now += ms; t.mock.timers.tick(ms); };
            advance(100);
            const first = { ...gps, accuracy, timestamp: now - age };
            app.release(first);
            await new Promise(setImmediate);
            let expected = first;
            if (outcome !== 100) {
                assert.equal(app.routingRequests.length, 0);
                if (outcome === 1_000) {
                    advance(900);
                    expected = { ...gps, accuracy: 10, latitude: 48.03, timestamp: now };
                    app.backgroundFix(expected);
                } else {
                    advance(2_899);
                    assert.equal(app.routingRequests.length, 0);
                    advance(1);
                    if (outcome === null) {
                        assert.equal(app.routingRequests.length, 0);
                        advance(7_000);
                    }
                }
            }
            await pending;
            if (outcome === null) {
                assert.equal(app.routingRequests.length, 0);
                assert.match(app.message.textContent, /récente ou précise/);
            } else {
                const [payload] = app.valhallaPayloads;
                assert.deepEqual(payload.locations[0], { lat: expected.latitude, lon: expected.longitude });
                assert.equal(app.routingRequests[0].from.timestamp, expected.timestamp);
                assert.equal(payload.costing, mode);
                if (mode === 'pedestrian') assert.equal(payload.costing_options.pedestrian.shortest, true);
            }
            assert.equal(app.gpsRequests.length, 1);
            assert.equal(app.clearedGpsWatches.length, 1);
            assert.equal(app.choice.disabled, false);
        });
    }

    test(`« Rejoindre » ${mode} utilise le fix récent de session pour le routing`, async (t) => {
        const now = 100_000;
        t.mock.method(Date, 'now', () => now);
        const cached = { ...gps, timestamp: now - 500 };
        const staleFix = { ...gps, latitude: 48.03, timestamp: now - 30_000, accuracy: 80 };
        const scenario = setup(undefined, mode, null, false, { gpsFix: staleFix });
        scenario.navigationSession.rememberPosition(cached);

        await scenario.start();
        assert.equal(scenario.navigationSession.getLastKnownPosition(), cached);
        assert.equal(scenario.routingRequests[0].from, cached);
        assert.equal(scenario.routingRequests[0].mode, mode);
        const [payload] = scenario.valhallaPayloads;
        assert.deepEqual(payload.locations[0], { lat: cached.latitude, lon: cached.longitude });
        assert.equal(payload.costing, mode);
        if (mode === 'pedestrian') assert.equal(payload.costing_options.pedestrian.shortest, true);
        assert.equal(scenario.calls.includes('GPS'), false);
    });
}

test('« Rejoindre » prend le fix brut admissible le plus récent parmi le watch et la session', async (t) => {
    t.mock.method(Date, 'now', () => 100_000);
    const watch = { ...gps, timestamp: 90_000, accuracy: 50 };
    const newerSession = { ...gps, timestamp: 99_700, latitude: 48.02, accuracy: 49 };
    const preciseSession = { ...gps, timestamp: 96_000, latitude: 48.03 };
    const poorSession = { ...gps, timestamp: 99_800, accuracy: 51 };
    for (const [cached, lastWatch, expected] of [
        [[], watch, watch],
        [[newerSession], watch, newerSession],
        [[newerSession], { ...watch, timestamp: 99_900 }, { ...watch, timestamp: 99_900 }],
        [[preciseSession, poorSession], watch, preciseSession],
    ]) {
        const scenario = setup();
        cached.forEach((position) => scenario.navigationSession.rememberPosition(position));
        scenario.backgroundFix(lastWatch);
        await scenario.start();

        const { from } = scenario.routingRequests[0];
        assert.equal(from.timestamp, expected.timestamp);
        assert.equal(from.latitude, expected.latitude);
        assert.equal(from.accuracy, expected.accuracy);
        assert.deepEqual(scenario.gpsRequests, []);
        assert.deepEqual(scenario.markerPositions, []);
        // Une position récente mais imprécise reste dans le cache chronologique de la session.
        assert.equal(scenario.navigationSession.getLastKnownPosition(), cached.includes(poorSession) ? poorSession : from);
    }
});

test('changer de mode avant de démarrer attend un nouveau fix admissible à 3 s', async (t) => {
    let now = 100_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const app = setup(undefined, 'pedestrian');
    await app.start();
    app.toggleMode();
    now += 11_000;
    const gpsWait = app.pauseNext('GPS');
    const pending = app.start('bicycle');
    await gpsWait.waiting;
    gpsWait.release({ ...gps, accuracy: 57, timestamp: now - 2 });
    await new Promise(setImmediate);
    assert.equal(app.valhallaPayloads.length, 1);
    now += 3_000;
    t.mock.timers.tick(3_000);
    await pending;
    assert.deepEqual(app.valhallaPayloads.map(({ costing }) => costing), ['pedestrian', 'bicycle']);
    assert.equal(app.clearedGpsWatches.length, 2);
});

test('« Rejoindre » réévalue le watch et la session pendant son unique acquisition', async (t) => {
    let now = 100_000;
    t.mock.method(Date, 'now', () => now);
    const scenario = setup('GPS');
    const calculating = scenario.start();
    await scenario.waiting;
    now += 1_000;
    const watched = { ...gps, timestamp: now - 100, latitude: 48.02 };
    scenario.navigationSession.rememberPosition({ ...gps, timestamp: now - 50, accuracy: 80 });
    const routing = scenario.pauseNext('Valhalla');
    scenario.release({ ...gps, timestamp: now - 10_001 });
    scenario.backgroundFix(watched);
    await routing.waiting;

    assert.equal(scenario.routingRequests[0].from.timestamp, watched.timestamp);
    assert.deepEqual(scenario.valhallaPayloads[0].locations[0], { lat: watched.latitude, lon: watched.longitude });
    assert.deepEqual(scenario.markerPositions, []);
    assert.deepEqual(scenario.gpsRequests, [{ enableHighAccuracy: true, timeout: 10_000, maximumAge: 0 }]);
    scenario.backgroundFix({ ...watched, timestamp: now, latitude: 48.03 });
    routing.release();
    await calculating;
    assert.equal(scenario.valhallaPayloads.length, 1);
    assert.equal(scenario.startButton.hidden, false);
});

test('« Rejoindre » mémorise et affiche la référence ponctuelle transmise au routage', async (t) => {
    t.mock.method(Date, 'now', () => 100_000);
    const scenario = setup();
    await scenario.start();
    const { from } = scenario.routingRequests[0];
    assert.equal(scenario.navigationSession.getLastKnownPosition(), from);
    assert.equal(scenario.markerPositions[0], from);
    assert.deepEqual(scenario.valhallaPayloads[0].locations[0], { lat: gps.latitude, lon: gps.longitude });
    assert.equal(scenario.gpsRequests.length, 1);
});

test('« Rejoindre » refuse les fixes inadmissibles avant Valhalla et libère le bouton', async (t) => {
    const now = 100_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const invalid of [
        { timestamp: now - 10_001 }, { timestamp: now + 1 }, { timestamp: NaN }, { timestamp: 0 },
        { latitude: 91 }, { longitude: -181 }, { accuracy: 101 }, { accuracy: -1 }, { accuracy: Infinity },
    ]) {
        const scenario = setup(undefined, 'bicycle', null, false, { gpsFix: { ...gps, timestamp: now, ...invalid } });
        const calculating = scenario.start();
        await new Promise(setImmediate);
        t.mock.timers.tick(10_000);
        await calculating;
        assert.deepEqual(scenario.valhallaPayloads, []);
        assert.deepEqual(scenario.markerPositions, []);
        assert.deepEqual(scenario.effects, []);
        assert.equal(scenario.navigationSession.getLastKnownPosition(), null);
        assert.equal(scenario.gpsRequests.length, 1);
        assert.equal(scenario.choice.disabled, false);
        assert.equal(scenario.choice['aria-busy'], undefined);
        assert.match(scenario.message.textContent, /pas assez récente ou précise/);
    }
});

for (const [code, expectedError] of [[1, /refusée/], [2, null], [3, /expiré/], [3, null]]) {
    test(`« Rejoindre » après erreur GPS ${code} avec ${expectedError ? 'échec' : 'repli'}`, async (t) => {
        let now = 100_000;
        t.mock.method(Date, 'now', () => now);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const scenario = setup('GPS');
        const calculating = scenario.start();
        await scenario.waiting;
        const lateFix = { ...gps, timestamp: 99_500 };
        if (code !== 3 || !expectedError) scenario.navigationSession.rememberPosition(lateFix);
        scenario.reject({ code });
        await new Promise(setImmediate);
        now += expectedError ? 10_000 : 3_000;
        t.mock.timers.tick(expectedError ? 10_000 : 3_000);
        await calculating;
        assert.equal(scenario.choice.disabled, false);
        assert.equal(scenario.gpsRequests.length, 1);
        if (expectedError) {
            assert.match(scenario.message.textContent, expectedError);
            assert.deepEqual(scenario.valhallaPayloads, []);
        } else {
            assert.equal(scenario.routingRequests[0].from, lateFix);
        }
    });
}

for (const cancel of ['selectAnotherStation', 'closeStationPanel', 'startOtherNavigation']) {
    test(`« Rejoindre » ne mémorise ni ne route le GPS reçu après ${cancel}`, async () => {
        const scenario = setup('GPS');
        const calculating = scenario.start();
        await scenario.waiting;
        await scenario[cancel]();
        scenario.release();
        await calculating;
        assert.equal(scenario.clearedGpsWatches.length, 1);
        assert.equal(scenario.navigationSession.getLastKnownPosition(), null);
        assert.deepEqual(scenario.markerPositions, []);
        assert.deepEqual(scenario.valhallaPayloads, []);
        assert.equal(scenario.startButton.hidden, true);
        assert.equal(scenario.choice.disabled, false);
        assert.equal(scenario.message.hidden, true);
    });
}

for (const stage of ['GPS', 'Valhalla', 'style', 'transition 2D']) {
    test(`ouvrir le planificateur invalide « Rejoindre » pendant l’attente ${stage}`, async () => {
        const scenario = setup(stage);
        const calculation = scenario.start();
        await scenario.waiting;
        scenario.openPlanner();
        scenario.release();
        await calculation;

        assert.deepEqual(scenario.effects, []);
        assert.deepEqual(
            scenario.calls.filter((call) => call === 'transition 2D' || call === 'suivi'),
            stage === 'transition 2D' ? ['transition 2D'] : [],
        );
        assert.equal(scenario.plannerElement.hidden, false);
        assert.equal(scenario.startButton.hidden, true);
        assert.equal(scenario.message.hidden, true);
    });
}

test('refermer le planificateur ne réactive pas un calcul en attente', async () => {
    const scenario = setup('Valhalla');
    const calculation = scenario.start();
    await scenario.waiting;
    scenario.openPlanner();
    scenario.closePlanner();
    scenario.release();
    await calculation;

    assert.deepEqual(scenario.effects, []);
    assert.equal(scenario.element.hidden, false);
    assert.equal(scenario.startButton.hidden, true);
});

test('le finally annulé ne modifie pas les boutons d’une nouvelle tentative', async () => {
    const scenario = setup('Valhalla');
    const previous = scenario.start();
    await scenario.waiting;
    scenario.openPlanner();
    scenario.closePlanner();

    assert.equal(scenario.element.hidden, false);
    assert.equal(scenario.choice.disabled, false);
    assert.equal(scenario.choice.innerHTML, '<svg></svg> Rejoindre');
    const newRequest = scenario.pauseNext('Valhalla');
    const current = scenario.start();
    await newRequest.waiting;
    scenario.release();
    await previous;

    assert.equal(scenario.choice.disabled, true);
    assert.equal(scenario.choice['aria-busy'], 'true');
    newRequest.release();
    await current;
    assert.deepEqual(scenario.effects, ['cadrage', 'tracé', 'marqueur']);
    assert.equal(scenario.startButton.hidden, false);
});

test('sélectionner une autre station invalide le calcul et préserve le nouveau panneau', async () => {
    const scenario = setup('Valhalla');
    const calculation = scenario.start();
    await scenario.waiting;
    await scenario.selectAnotherStation();
    scenario.message.hidden = false;
    scenario.message.textContent = 'Message de la nouvelle station';
    scenario.release();
    await calculation;

    assert.deepEqual(scenario.effects, []);
    assert.equal(scenario.startButton.hidden, true);
    assert.equal(scenario.message.textContent, 'Message de la nouvelle station');
});

test('depuis la 3D, demande le GPS immédiatement et prépare la caméra après le calcul et le style', async () => {
    const scenario = setup('GPS');
    const calculation = scenario.start();
    assert.deepEqual(scenario.calls, ['GPS']);
    await scenario.waiting;
    assert.deepEqual(scenario.camera, { view: '3D', following: true });

    const routing = scenario.pauseNext('Valhalla');
    scenario.release();
    await routing.waiting;
    assert.deepEqual(scenario.camera, { view: '3D', following: true });

    const style = scenario.pauseNext('style');
    routing.release();
    await style.waiting;
    assert.deepEqual(scenario.camera, { view: '3D', following: true });

    const transition = scenario.pauseNext('transition 2D');
    style.release();
    await transition.waiting;
    assert.deepEqual(scenario.calls, ['GPS', 'mémorisation GPS', 'Valhalla', 'style', 'transition 2D']);
    assert.deepEqual(scenario.effects, []);

    transition.release();
    await calculation;
    assert.deepEqual(scenario.calls.slice(-3), ['transition 2D', 'suivi', 'cadrage']);
    assert.equal(scenario.startButton.hidden, false);
});

for (const [stage, message] of [['GPS', /position/], ['Valhalla', /itinéraire/]]) {
    test(`un échec ${stage} depuis la 3D laisse la vue et le suivi intacts`, async () => {
        const scenario = setup(stage);
        const calculation = scenario.start();
        await scenario.waiting;
        scenario.reject(new Error(`Échec ${stage}`));
        await calculation;

        assert.deepEqual(scenario.camera, { view: '3D', following: true });
        assert.deepEqual(scenario.calls, stage === 'GPS' ? ['GPS'] : ['GPS', 'mémorisation GPS', 'Valhalla']);
        assert.deepEqual(scenario.effects, []);
        assert.equal(scenario.message.hidden, false);
        assert.match(scenario.message.textContent, message);
        assert.equal(scenario.choice.disabled, false);
        assert.equal(scenario.startButton.hidden, true);
    });
}

for (const mode of ['pedestrian', 'bicycle']) {
    test(`« Rejoindre » en mode ${mode} installe le trajet uniquement au démarrage`, async () => {
        const scenario = setup(undefined, mode);
        await scenario.start();
        const segment = scenario.lastRoute;

        assert.deepEqual(scenario.effects, ['cadrage', 'tracé', 'marqueur']);
        assert.deepEqual(scenario.installedRoutes, []);
        assert.equal(scenario.watches.size, 0);
        assert.equal(scenario.startButton.hidden, false);
        assert.equal(scenario.startButton.dataset.routeMode, mode);
        assert.ok(scenario.summary.includes(mode === 'bicycle' ? '🚲 300' : '🚶 300'));
        assert.equal(scenario.choice.innerHTML, '<svg></svg> Rejoindre');

        const start = scenario.startGuidance();
        assert.equal(scenario.startGuidance(), undefined);
        assert.equal(await start, true);
        assert.deepEqual(scenario.effects, ['cadrage', 'tracé', 'marqueur', 'moteur']);
        assert.equal(scenario.installedRoutes[0].geometry, segment.geometry);
        assert.equal(scenario.installedRoutes[0].destination.longitude, segment.destination.longitude);
        assert.equal(scenario.installedRoutes[0].mode, mode);
        assert.equal(scenario.calls.filter((call) => call === 'Valhalla').length, 1);
        assert.equal(scenario.watches.size, 1);
    });
}

test('sur mobile, succès et erreur présentent le panneau et le changement de mode conserve le breakpoint', async () => {
    const scenario = setup(undefined, 'bicycle', null, true);
    const presentation = [['présenter', true], 'mesure', ['middle', 340, true]];
    await scenario.start();
    assert.deepEqual(scenario.paneCalls.splice(0), presentation);

    scenario.toggleMode();
    assert.deepEqual(scenario.paneCalls.splice(0), ['mesure', ['middle', 340, false]]);

    const routing = scenario.pauseNext('Valhalla');
    const replacement = scenario.start('pedestrian');
    await routing.waiting;
    routing.reject(new Error('Valhalla indisponible'));
    await replacement;
    assert.deepEqual(scenario.paneCalls, presentation);
});

test('un changement de mode réussi remplace l’aperçu utilisé au démarrage', async () => {
    const scenario = setup();
    await scenario.start();
    scenario.toggleMode();
    assert.equal(scenario.startGuidance(), undefined);
    await scenario.start('pedestrian');

    assert.equal(scenario.gpsRequests.length, 1);
    assert.equal(scenario.routingRequests[0].from, scenario.routingRequests[1].from);
    assert.deepEqual(scenario.installedRoutes, []);
    assert.equal(scenario.startButton.dataset.routeMode, 'pedestrian');
    assert.ok(scenario.summary.includes('🚶 300'));
    assert.equal(await scenario.startGuidance(), true);
    assert.equal(scenario.installedRoutes[0].mode, 'pedestrian');
    assert.equal(scenario.installedRoutes[0].geometry, scenario.lastRoute.geometry);
});

test('après un changement de mode échoué, revenir à l’aperçu conserve le trajet sans le recalculer', async () => {
    const scenario = setup();
    await scenario.start();
    const initialRoute = scenario.lastRoute;
    scenario.toggleMode();
    const routing = scenario.pauseNext('Valhalla');
    const replacement = scenario.start('pedestrian');
    await routing.waiting;
    assert.equal(scenario.startGuidance(), undefined);
    routing.reject(new Error('Valhalla indisponible'));
    await replacement;

    assert.equal(scenario.startButton.hidden, true);
    assert.ok(scenario.summary.includes('🚲 300'));
    assert.equal(scenario.message.hidden, false);
    scenario.toggleMode();
    assert.equal(await scenario.startGuidance(), true);
    assert.equal(scenario.installedRoutes[0].geometry, initialRoute.geometry);
    assert.equal(scenario.installedRoutes[0].mode, 'bicycle');
    assert.equal(scenario.calls.filter((call) => call === 'Valhalla').length, 2);
});

test('la sélection d’une autre station rend le bouton de l’ancien aperçu inutilisable', async () => {
    const scenario = setup();
    await scenario.start();
    const oldButton = scenario.startButton;
    await scenario.selectAnotherStation();
    assert.equal(scenario.startGuidance(oldButton), undefined);
    await scenario.start();
    assert.equal(scenario.startGuidance(oldButton), undefined);
    assert.deepEqual(scenario.installedRoutes, []);

    assert.equal(await scenario.startGuidance(), true);
    assert.equal(scenario.installedRoutes[0].destination.longitude, otherStation.longitude);
});

test('le planificateur masque l’aperçu station et son tracé peut être remplacé au démarrage suivant', async () => {
    const plannerPreview = { segments: [{ mode: 'pedestrian', geometry: [[2, 48], [2.02, 48.02]] }] };
    const scenario = setup(undefined, 'bicycle', plannerPreview);
    await scenario.start();
    scenario.openPlanner();
    assert.equal(scenario.startGuidance(), undefined);
    scenario.closePlanner();

    assert.equal(await scenario.startGuidance(), true);
    assert.deepEqual(scenario.effects.slice(-4), [
        'aperçu planificateur', 'tracé au démarrage', 'moteur', 'nettoyage aperçu planificateur',
    ]);
    assert.equal(scenario.calls.filter((call) => call === 'Valhalla').length, 1);
});

test('un démarrage échoué efface l’aperçu et permet de recalculer puis redémarrer', async () => {
    const scenario = setup();
    await scenario.start();
    const camera = scenario.pauseNext('caméra de navigation');
    const start = scenario.startGuidance();
    await camera.waiting;
    camera.reject(new Error('Caméra indisponible'));
    await start;

    assert.equal(scenario.watches.size, 0);
    assert.equal(scenario.startButton.hidden, true);
    assert.match(scenario.message.textContent, /navigation n’a pas pu démarrer/);
    assert.equal(scenario.startGuidance(), undefined);
    await scenario.start();
    assert.equal(await scenario.startGuidance(), true);
    assert.equal(scenario.watches.size, 1);
    scenario.stopGuidance();
    assert.equal(scenario.watches.size, 0);
    assert.equal(scenario.startGuidance(), undefined);
    await scenario.start();
    assert.equal(await scenario.startGuidance(), true);
    assert.equal(scenario.watches.size, 1);
});

test('un arrêt pendant la permission de boussole libère le watch déjà démarré', async () => {
    const scenario = setup(undefined, 'pedestrian');
    await scenario.start();
    const compass = scenario.pauseNext('boussole');
    const start = scenario.startGuidance();
    await compass.waiting;
    assert.equal(scenario.watches.size, 1);
    scenario.stopGuidance();
    compass.release();

    await start;
    assert.equal(scenario.installedRoutes.length, 1);
    assert.equal(scenario.watches.size, 0);
});
