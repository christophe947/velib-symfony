import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const [geolocation, tracking, planner, view, panel, session] = await Promise.all([
    'location/geolocation.js',
    'location/userTracking.js',
    'navigation/routePlanner.js',
    'navigation/ui/routePlannerView.js',
    'navigation/stationPanel.js',
    'navigation/navigationSession.js',
].map((path) => readFile(new URL(`../assets/maplibre/${path}`, import.meta.url), 'utf8')));

function fromPanel(start, end) {
    const first = panel.indexOf(start);
    const last = panel.indexOf(end, first);
    assert.ok(first >= 0 && last > first, start);
    return panel.slice(first, last);
}

const source = [
    geolocation.slice(0, geolocation.indexOf('export function showUserMarker(')),
    geolocation.slice(geolocation.indexOf('export function requestUserPosition(')),
    tracking,
    view,
    planner,
    session,
    fromPanel('function isNavigationStarted(', 'function getMultimodalJourneyState('),
    fromPanel('function getSessionGpsPositions(', 'function isValidRouteCoordinates('),
    fromPanel('function isValidRoutePlace(', 'function isValidPlannerRoute('),
    fromPanel('function cancelPlannerCalculation(', 'async function restoreNavigationCamera('),
    fromPanel('async function calculatePlannerRoute(', 'async function startPlannerNavigation('),
].join('\n').replace(/^import\s+[\s\S]*?;\r?\n/gm, '').replace(/^export /gm, '');

function input() {
    return Object.assign(new EventTarget(), {
        value: '',
        setAttribute() {},
        removeAttribute() {},
    });
}

function click(element, closest) {
    const event = new Event('click');
    Object.defineProperty(event, 'target', { value: { closest } });
    element.dispatchEvent(event);
}

const initialTime = 100_000;

function setup({ pedestrianDuration = 600, multimodalDuration = 300, walk, getAdditionalGpsPositions } = {}) {
    const requests = [];
    const routes = [];
    const presentations = [];
    const markerPositions = [];
    const originInput = input();
    const destinationInput = input();
    const suggestions = { hidden: true };
    const destinationSuggestions = { hidden: true, dataset: { routeSuggestions: 'destination' } };
    const controls = {
        '[data-route-field="origin"]': originInput,
        '[data-route-field="destination"]': destinationInput,
        '[data-route-suggestions="origin"]': suggestions,
        '[data-route-suggestions="destination"]': destinationSuggestions,
        '.route-planner-calculate': input(),
    };
    const element = Object.assign(new EventTarget(), {
        querySelector: (selector) => controls[selector] ?? null,
    });
    const destination = { type: 'address', label: 'Gare', latitude: 48.87, longitude: 2.37 };
    const noop = () => {};
    let now = initialTime;
    let timerId = 0;
    const timers = new Map();
    const clearedWatches = [];
    let startingBackground = false;
    let onBackgroundFix;
    let onNavigationFix;
    const api = runInNewContext(`${source}
        const navigationSession = new NavigationSession({
            navigationEngine: {
                setNavigationRoute: noop, updateNavigationProgress: noop,
                stopNavigationProcessing: noop, getNavigationMode: () => 'bicycle',
                beginRouteReplacement: noop, cancelRouteReplacement: noop, commitRouteReplacement: noop,
            },
            gps,
            mapEffects: {
                drawNavigationRoute: noop, clearPlannerRoutePreview: noop, clearNavigation: noop,
                showUserPosition: noop, setUserFollowing: noop,
                startBackgroundTracking: noop, stopBackgroundTracking: stop,
                setNavigationActive: noop, setNavigationMode: noop, showNavigationDestination: noop,
            },
            compass: { activate: noop, stop: noop, reactivateIfEligible: noop },
            wakeLock: { start: noop, stop: noop },
        });
        const routePlannerController = createRoutePlannerController(plannerElement, {
            isNavigationActive: isNavigationStarted,
            getAdditionalGpsPositions: getAdditionalGpsPositions ?? getSessionGpsPositions,
            onChange: (selections) => handleRoutePlannerStateChange(selections, {}),
        });
        ({ routePlannerController, navigationSession, calculatePlannerRoute, start, getPreview: () => routePreviewData });
    `, {
        AbortController, DOMException,
        setTimeout(callback, delay) {
            const id = ++timerId;
            if (delay === 250) queueMicrotask(callback);
            else timers.set(id, { callback, due: now + delay });
            return id;
        },
        clearTimeout: (id) => timers.delete(id),
        Date: { now: () => now },
        document: new EventTarget(),
        getAdditionalGpsPositions, noop,
        gps: {
            requestPosition: () => assert.fail('Le guidage utilise son watch'),
            startWatchingPosition(listener) { onNavigationFix = listener; return 1; },
            clearWatch: noop,
        },
        console: { warn() {}, error() {} },
        navigator: {
            geolocation: {
                getCurrentPosition(resolve, reject, options) {
                    requests.push({ resolve, reject, options: { ...options } });
                },
                watchPosition(resolve, reject, options) {
                    onBackgroundFix = resolve;
                    if (!startingBackground) requests.push({ resolve, reject, options: { ...options } });
                    return 0;
                },
                clearWatch: (id) => clearedWatches.push(id),
            },
        },
        plannerElement: element,
        routePreviewElement: { hidden: true },
        isRoutePlannerOpen: true,
        isRoutePreviewOpen: false,
        isPlannerNavigationStarting: false,
        isNavigationFlowActive: () => false,
        isMultimodalJourneyInProgress: () => false,
        routePreviewRequestId: 0,
        routePreviewAbortController: null,
        activeRouteCalculationRequestId: null,
        routePreviewData: null,
        multimodalJourneyPlan: null,
        multimodalNavigationMessage: '',
        multimodalNavigationMessageIsError: false,
        isPlannerRouteOutdated: false,
        paneController: null,
        showUserMarker: (_, position) => markerPositions.push(position),
        setPlannerCalculationMessage: noop,
        setPlannerPreviewMessage: noop,
        renderPlannerPreview: noop,
        async getRoute(origin, end, mode, { signal }) {
            routes.push({ origin, end, mode, signal });
            if (walk) await walk;
            return { origin, destination: end, mode, distance: 2, duration: pedestrianDuration };
        },
        async presentRoute(_map, segments, { isCurrent }) {
            assert.equal(isCurrent(), true);
            presentations.push(segments);
            return true;
        },
    });
    const multimodalPlanner = {
        async calculate({ origin, destination: end, signal }) {
            routes.push({ origin, end, mode: 'multimodal', signal });
            return {
                plans: [{
                    distance: 3,
                    duration: multimodalDuration,
                    segments: [{ origin, destination: end, mode: 'bicycle' }],
                }],
            };
        },
    };
    api.routePlannerController.setSearchApi({
        async searchRouteCandidates() { return { candidates: [destination] }; },
    });

    return {
        requests, suggestions, routes, presentations, markerPositions, clearedWatches, timers,
        async startNavigation(position) {
            assert.equal(await api.navigationSession.start({
                route: { segments: [{ mode: 'bicycle', geometry: [[2.35, 48.86], [2.37, 48.87]], destination }] },
            }), true);
            onNavigationFix(position);
        },
        navigationSession: api.navigationSession,
        calculateButton: controls['.route-planner-calculate'],
        getOrigin: () => api.routePlannerController.getSelections().origin,
        getDestination: () => api.routePlannerController.getSelections().destination,
        getPreview: api.getPreview,
        advanceClock(milliseconds) {
            now += milliseconds;
            for (const [id, { callback, due }] of timers) {
                if (due > now) continue;
                timers.delete(id);
                callback();
            }
        },
        calculate: () => api.calculatePlannerRoute({}, Promise.resolve(), multimodalPlanner),
        destroy: () => api.routePlannerController.destroy(),
        backgroundFix(fix) {
            startingBackground = true;
            api.start();
            startingBackground = false;
            onBackgroundFix(fix);
        },
        selectGps() {
            click(element, (selector) => selector === '[data-route-current-location]');
        },
        async selectDestination() {
            destinationInput.value = destination.label;
            destinationInput.dispatchEvent(new Event('input'));
            await flush();
            const candidate = {
                dataset: { routeCandidateIndex: '0' },
                closest: () => destinationSuggestions,
            };
            click(element, (selector) =>
                selector === '[data-route-current-location]' ? null : candidate,
            );
        },
        changeOrigin(value) {
            originInput.value = value;
            originInput.dispatchEvent(new Event('input'));
        },
        hideSuggestions: () => api.routePlannerController.hideSuggestions(),
    };
}

const cachedFix = () => ({
    coords: { latitude: 48.86, longitude: 2.35, accuracy: 50 },
    timestamp: initialTime - 500,
});
const flush = () => new Promise(setImmediate);

for (const [label, accuracy, outcome, age = 2] of [
    ['57 m', 57, 3_000], ['57 m puis 10 m', 57, 1_000], ['50 m', 50, 100],
    ['100 m', 100, 3_000], ['101 m', 101, null], ['fix périmé à 3 s', 57, null, 8_000],
]) {
    test(`Ma position actuelle : ${label}`, async () => {
        const app = setup();
        await app.selectDestination();
        app.selectGps();
        app.advanceClock(100);
        const first = { coords: { ...cachedFix().coords, accuracy }, timestamp: initialTime + 100 - age };
        app.requests[0].resolve(first);
        await flush();
        let expected = first;
        if (outcome !== 100) {
            assert.equal(app.getOrigin(), null);
            if (outcome === 1_000) {
                app.advanceClock(900);
                expected = { coords: { ...cachedFix().coords, accuracy: 10, longitude: 2.45 }, timestamp: initialTime + 1_000 };
                app.requests[0].resolve(expected);
            } else {
                app.advanceClock(2_899);
                assert.equal(app.getOrigin(), null);
                app.advanceClock(1);
                await flush();
                if (outcome === null) {
                    assert.equal(app.getOrigin(), null);
                    app.advanceClock(7_000);
                }
            }
        }
        await flush();
        if (outcome === null) {
            assert.equal(app.getOrigin(), null);
            assert.match(app.suggestions.innerHTML, /récente ou précise/);
        } else {
            assert.equal(app.getOrigin().longitude, expected.coords.longitude);
            assert.equal(app.getOrigin().timestamp, expected.timestamp);
            await app.calculate();
            assert.ok(app.routes.length);
            assert.ok(app.routes.every(({ origin }) => origin === app.getOrigin()));
        }
        assert.equal(app.requests.length, 1);
        assert.deepEqual(app.clearedWatches, [0]);
        assert.equal(app.timers.size, 0);
    });
}

for (const [type, initialAge] of [['pedestrian', 10_000], ['multimodal', 0]]) {
    test(`l’aperçu ${type} réutilise la position sélectionnée après 11 s sans deuxième acquisition`, async () => {
        const app = setup({ pedestrianDuration: type === 'pedestrian' ? 200 : 600 });
        await app.selectDestination();
        app.selectGps();
        const [request] = app.requests;
        assert.deepEqual(request.options, {
            enableHighAccuracy: true, timeout: 10_000, maximumAge: 0,
        });
        const fix = cachedFix();
        fix.timestamp = initialTime - initialAge;
        request.resolve(fix);
        await flush();
        const origin = app.getOrigin();
        assert.equal(origin.type, 'current-location');
        assert.equal(origin.label, 'Ma position actuelle');
        assert.equal(origin.timestamp, fix.timestamp);
        assert.equal(origin.accuracy, fix.coords.accuracy);
        assert.equal(app.navigationSession.getLastKnownPosition(), origin);
        assert.deepEqual(app.markerPositions, [origin]);

        app.advanceClock(11_000);
        app.backgroundFix({ ...cachedFix(), timestamp: initialTime + 11_000 });
        await app.calculate();
        assert.equal(app.requests.length, 1);
        assert.deepEqual(app.routes.map(({ mode }) => mode), ['pedestrian', 'multimodal']);
        for (const route of app.routes) {
            assert.equal(route.origin, origin);
            assert.equal(route.end, app.getDestination());
        }
        assert.equal(app.getPreview().type, type);
        assert.equal(app.presentations.length, 1);
    });
}

for (const startDuringRequest of [false, true]) {
    test(`Ma position actuelle préserve le guidage quand il démarre ${startDuringRequest ? 'pendant' : 'avant'} la demande GPS`, async () => {
        const app = setup();
        const rawFix = { latitude: 48.86, longitude: 2.36, timestamp: initialTime - 750, accuracy: startDuringRequest ? 5 : 80 };
        if (!startDuringRequest) await app.startNavigation(rawFix);
        app.selectGps();
        assert.equal(app.requests.length, 1);
        if (startDuringRequest) await app.startNavigation(rawFix);
        const selectedFix = cachedFix();
        app.requests[0].resolve(selectedFix);
        await flush();

        const origin = app.getOrigin();
        if (startDuringRequest) {
            assert.equal(origin, null);
            assert.deepEqual(app.clearedWatches, [0]);
            assert.equal(app.timers.size, 0);
        } else {
            assert.equal(origin.type, 'current-location');
            assert.equal(origin.longitude, selectedFix.coords.longitude);
            assert.equal(origin.timestamp, selectedFix.timestamp);
        }
        assert.equal(app.navigationSession.getLastKnownPosition(), rawFix);
        assert.equal(app.navigationSession.getLastReliablePosition(), startDuringRequest ? rawFix : null);
        assert.deepEqual(app.markerPositions, []);
    });
}

test('des coordonnées GPS invalides restent refusées', async () => {
    const app = setup();
    app.selectGps();
    const fix = cachedFix();
    fix.coords.latitude = 91;
    app.requests[0].resolve(fix);
    app.advanceClock(10_000);
    await flush();

    assert.equal(app.getOrigin(), null);
    assert.match(app.suggestions.innerHTML, /pas assez récente ou précise/);
});

test('Ma position actuelle choisit le fix brut du watch ou de la session le plus récent sans acquisition', async () => {
    const watch = cachedFix();
    const sessionFix = { ...watch.coords, longitude: 2.45, timestamp: watch.timestamp + 1 };
    const app = setup({ getAdditionalGpsPositions: () => [sessionFix] });
    app.backgroundFix(watch);
    app.selectGps();
    await flush();
    assert.equal(app.requests.length, 0);
    assert.equal(app.getOrigin().longitude, sessionFix.longitude);

    const newerWatch = { ...watch, timestamp: watch.timestamp + 2 };
    app.backgroundFix(newerWatch);
    app.selectGps();
    await flush();
    assert.equal(app.requests.length, 0);
    assert.equal(app.getOrigin().longitude, newerWatch.coords.longitude);
    assert.equal(app.getOrigin().timestamp, newerWatch.timestamp);
});

test('une sélection GPS refuse un fix de 30 secondes et 80 m au lieu de créer un départ', async () => {
    const app = setup();
    await app.selectDestination();
    app.selectGps();
    const fix = cachedFix();
    fix.timestamp = initialTime - 30_000;
    fix.coords.accuracy = 80;
    app.requests[0].resolve(fix);
    app.advanceClock(10_000);
    await flush();

    assert.equal(app.getOrigin(), null);
    assert.equal(app.getDestination().type, 'address');
    assert.equal(app.calculateButton.disabled, true);
    assert.match(app.suggestions.innerHTML, /pas assez récente ou précise/);
    await app.calculate();
    assert.equal(app.routes.length, 0);
});

for (const action of ['effacé', 'détruit']) {
    test(`un retour GPS tardif est ignoré lorsque le champ est ${action}`, async () => {
        const app = setup();
        app.selectGps();
        if (action === 'effacé') app.changeOrigin('');
        else app.destroy();
        const before = app.suggestions.innerHTML;
        app.requests[0].resolve(cachedFix());
        await flush();
        assert.equal(app.getOrigin(), null);
        assert.equal(app.suggestions.innerHTML, before);
        assert.deepEqual(app.clearedWatches, [0]);
        assert.equal(app.timers.size, 0);
    });
}

for (const [code, message] of [
    [1, /Autorisation de localisation refusée/],
    [2, /recherche GPS a expiré/],
    [3, /recherche GPS a expiré/],
]) {
    test(`l’erreur GPS navigateur ${code} s’affiche et permet de réessayer`, async () => {
        const app = setup();
        app.selectGps();
        app.requests[0].reject({ code });
        if (code !== 1) app.advanceClock(10_000);
        await flush();
        assert.equal(app.getOrigin(), null);
        assert.match(app.suggestions.innerHTML, message);

        app.selectGps();
        app.requests[1].resolve({ ...cachedFix(), timestamp: initialTime + (code === 1 ? 0 : 10_000) });
        await flush();
        assert.equal(app.getOrigin().type, 'current-location');
    });
}

test('une sélection GPS remplacée ne peut pas écraser le nouveau départ', async () => {
    const app = setup();
    app.selectGps();
    app.changeOrigin('A');
    app.selectGps();
    const currentFix = cachedFix();
    const oldFix = cachedFix();
    oldFix.coords.longitude = 2.45;

    app.requests[1].resolve(currentFix);
    await flush();
    const selection = app.getOrigin();
    assert.equal(selection.longitude, currentFix.coords.longitude);

    app.requests[0].resolve(oldFix);
    await flush();
    assert.equal(app.getOrigin(), selection);
});

for (const cancel of ['hideSuggestions', 'selectDestination']) {
    test(`un candidat à 57 m est annulé lorsque le planificateur appelle ${cancel}`, async () => {
        const app = setup();
        app.selectGps();
        app.requests[0].resolve({ ...cachedFix(), coords: { ...cachedFix().coords, accuracy: 57 } });
        await app[cancel]();
        app.advanceClock(10_000);
        assert.equal(app.getOrigin(), null);
        assert.deepEqual(app.markerPositions, []);
        assert.deepEqual(app.routes, []);
        assert.deepEqual(app.clearedWatches, [0]);
        assert.equal(app.timers.size, 0);
    });
}

test('une modification du départ annule les calculs routés encore en cours', async () => {
    let finishWalk;
    const walk = new Promise((resolve) => { finishWalk = resolve; });
    const app = setup({ walk });
    await app.selectDestination();
    app.selectGps();
    app.requests[0].resolve(cachedFix());
    await flush();
    const pending = app.calculate();
    assert.equal(app.routes.length, 1);
    app.changeOrigin('A');
    assert.equal(app.routes[0].signal.aborted, true);
    finishWalk();
    await pending;

    assert.equal(app.routes.length, 1);
    assert.equal(app.presentations.length, 0);
    assert.equal(app.getPreview(), null);
});
