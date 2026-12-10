import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const [geolocation, planner, view, panel] = await Promise.all([
    'location/geolocation.js',
    'navigation/routePlanner.js',
    'navigation/ui/routePlannerView.js',
    'navigation/stationPanel.js',
].map((path) => readFile(new URL(`../assets/maplibre/${path}`, import.meta.url), 'utf8')));

function fromPanel(start, end) {
    const first = panel.indexOf(start);
    const last = panel.indexOf(end, first);
    assert.ok(first >= 0 && last > first, start);
    return panel.slice(first, last);
}

const source = [
    geolocation,
    view,
    planner,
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

function setup({ pedestrianDuration = 600, multimodalDuration = 300, walk } = {}) {
    const requests = [];
    const routes = [];
    const presentations = [];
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
    let now = Date.now();
    const api = runInNewContext(`${source}
        const routePlannerController = createRoutePlannerController(plannerElement, {
            onChange: (selections) => handleRoutePlannerStateChange(selections, {}),
        });
        ({ routePlannerController, calculatePlannerRoute, getPreview: () => routePreviewData });
    `, {
        AbortController, setTimeout: queueMicrotask, clearTimeout,
        Date: { now: () => now },
        document: new EventTarget(),
        console: { warn() {}, error() {} },
        navigator: {
            geolocation: {
                getCurrentPosition(resolve, reject, options) {
                    requests.push({ resolve, reject, options: { ...options } });
                },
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
        rememberUserGpsPosition: noop,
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
        requests, suggestions, routes, presentations,
        getOrigin: () => api.routePlannerController.getSelections().origin,
        getDestination: () => api.routePlannerController.getSelections().destination,
        getPreview: api.getPreview,
        advanceClock: (milliseconds) => { now += milliseconds; },
        calculate: () => api.calculatePlannerRoute({}, Promise.resolve(), multimodalPlanner),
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
    };
}

const cachedFix = () => ({
    coords: {latitude: 48.86, longitude: 2.35, accuracy: 80},
    timestamp: Date.now() - 30_000,
});
const flush = () => new Promise(setImmediate);

for (const [type, initialAge] of [['pedestrian', 30_000], ['multimodal', 0]]) {
    test(`l’aperçu ${type} réutilise la position sélectionnée après 11 s sans deuxième acquisition`, async () => {
        const app = setup({ pedestrianDuration: type === 'pedestrian' ? 200 : 600 });
        await app.selectDestination();
        app.selectGps();
        const [request] = app.requests;
        assert.deepEqual(request.options, {
            enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000,
        });
        const fix = cachedFix();
        fix.timestamp = Date.now() - initialAge;
        request.resolve(fix);
        await flush();
        const origin = app.getOrigin();
        assert.equal(origin.type, 'current-location');
        assert.equal(origin.timestamp, fix.timestamp);
        assert.equal(origin.accuracy, fix.coords.accuracy);

        app.advanceClock(11_000);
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

test('des coordonnées GPS invalides restent refusées', async () => {
    const app = setup();
    app.selectGps();
    const fix = cachedFix();
    fix.coords.latitude = 91;
    app.requests[0].resolve(fix);
    await flush();

    assert.equal(app.getOrigin(), null);
    assert.match(app.suggestions.innerHTML, /position GPS reçue est invalide/);
});

for (const [code, message] of [
    [1, /Autorisation de localisation refusée/],
    [2, /Position GPS temporairement indisponible/],
    [3, /recherche GPS a expiré/],
]) {
    test(`l’erreur GPS navigateur ${code} s’affiche et permet de réessayer`, async () => {
        const app = setup();
        app.selectGps();
        app.requests[0].reject({ code });
        await flush();
        assert.equal(app.getOrigin(), null);
        assert.match(app.suggestions.innerHTML, message);

        app.selectGps();
        app.requests[1].resolve(cachedFix());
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
