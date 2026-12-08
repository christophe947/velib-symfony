import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const panelSource = await readFile(new URL('../assets/maplibre/navigation/stationPanel.js', import.meta.url), 'utf8');
const mapSource = await readFile(new URL('../assets/maplibre/map.js', import.meta.url), 'utf8');

// Exercise the real panel and presentation functions without loading browser-only imports.
function fromSource(source, start, end) {
    const first = source.indexOf(start);
    const last = end ? source.indexOf(end, first) : source.length;
    assert.ok(first >= 0 && last > first, start);
    return source.slice(first, last);
}

const functions = [
    fromSource(panelSource, 'async function calculateJoinRoute(', 'function startJoinNavigation('),
    fromSource(panelSource, 'function showRoutePlanner(', 'async function calculatePlannerRoute('),
    fromSource(panelSource, 'async function updateStationPanel('),
    fromSource(mapSource, 'async function presentRoute(', 'class RecenterControl'),
].join('\n');

const station = { id: 'B', latitude: 48, longitude: 2 };
const gps = { latitude: 48.01, longitude: 2.01 };
const geometry = [[gps.longitude, gps.latitude], [station.longitude, station.latitude]];

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((complete, fail) => {
        resolve = complete;
        reject = fail;
    });
    return { promise, resolve, reject };
}

function setup(waitAt, mode = 'bicycle') {
    const effects = [];
    const calls = [];
    const camera = { view: '3D', following: true };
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
        const choice = {
            dataset: { routeMode: mode }, innerHTML: '<svg></svg> Rejoindre', disabled: false,
            setAttribute(name, value) { this[name] = value; },
            removeAttribute(name) { delete this[name]; },
        };
        return {
            '.station-panel-join-option': choice,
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
        querySelectorAll: (selector) => [controls[selector]],
        querySelector: (selector) => selector.endsWith('[aria-busy="true"]')
            ? controls['.station-panel-join-option']['aria-busy'] === 'true'
            : controls[selector] ?? null,
        set innerHTML(_) { controls = createControls(); },
    };
    const plannerElement = { hidden: true, querySelector: () => null };
    const map = { stop: () => effects.push('stop') };
    const panel = runInNewContext(`${functions}\n({ calculateJoinRoute, showRoutePlanner, closeRoutePlanner, updateStationPanel })`, {
        element, plannerElement, routePreviewElement: { hidden: true },
        routePlannerController: null, routePreviewRequestId: 0, routePreviewData: null,
        isRoutePlannerOpen: false, isRoutePreviewOpen: false, finishJoinCalculation: null,
        displayedStation: station, stationPanelRenderId: 0, navigationSessionId: 0,
        pendingDestinationChange: null, currentMode: 'bikes',
        paneController: { isAvailable: () => false },
        isNavigationStarted: () => false, isPlannerNavigationActive: () => false,
        isNavigationFlowActive: () => false, cancelPlannerCalculation() {},
        getStationPanelNavigationState: () => ({}), getStationWithLatestAvailability: (value) => value,
        renderStationPanel: () => '', updateStationPanelDestinationStatus() {},
        clearNavigationPaneCollapseTimeout() {}, initModeSelector() {}, presentStationPanel() {},
        ensure2DView: async () => {
            calls.push('transition 2D');
            await pauseAt('transition 2D');
            camera.view = '2D';
        },
        setUserFollowing: (enabled) => {
            calls.push('suivi');
            camera.following = enabled;
        },
        requestUserPosition: async () => {
            calls.push('GPS');
            await pauseAt('GPS');
            return gps;
        },
        rememberUserGpsPosition: () => calls.push('mémorisation GPS'),
        getRoute: async (from, to, requestedMode) => {
            assert.equal(from, gps);
            assert.equal(to, station);
            assert.equal(requestedMode, mode);
            calls.push('Valhalla');
            await pauseAt('Valhalla');
            return { mode, geometry, destination: station, distance: 1.2, duration: 300 };
        },
        formatDistance: String, formatDuration: String,
        fitWalkingRoute: () => {
            calls.push('cadrage');
            assert.deepEqual(camera, { view: '2D', following: false });
            effects.push('cadrage');
        },
        drawWalkingRoute: (_, coordinates, routeMode) => {
            assert.equal(coordinates, geometry);
            assert.equal(routeMode, mode);
            effects.push('tracé');
        },
        drawRoutePreview() {}, showDestinationMarker: () => effects.push('marqueur'),
        navigationEngine: { setNavigationRoute: () => effects.push('moteur') },
        updateRouteSummary: (distance, duration) => effects.push(`résumé ${distance} ${duration}`),
        console: { error() {} },
    });

    return {
        effects, calls, camera, element, plannerElement, pauseNext, ...initialPause,
        openPlanner: () => panel.showRoutePlanner(false, map),
        closePlanner: () => panel.closeRoutePlanner(false),
        selectAnotherStation: () => panel.updateStationPanel({ ...station, id: 'C' }, map),
        start: () => panel.calculateJoinRoute(map, {
            then: (resolve, reject) => {
                calls.push('style');
                return pauseAt('style').then(resolve, reject);
            },
        }, station, controls['.station-panel-join-option']),
        get choice() { return controls['.station-panel-join-option']; },
        get startButton() { return controls['.station-panel-join-start']; },
        get message() { return controls['.station-panel-message']; },
    };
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
    assert.deepEqual(scenario.effects, ['cadrage', 'tracé', 'marqueur', 'moteur', 'résumé 1.2 300']);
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
    test(`« Rejoindre » en mode ${mode} présente le trajet et propose de démarrer`, async () => {
        const scenario = setup(undefined, mode);
        await scenario.start();

        assert.deepEqual(scenario.effects, ['cadrage', 'tracé', 'marqueur', 'moteur', 'résumé 1.2 300']);
        assert.equal(scenario.startButton.hidden, false);
        assert.equal(scenario.startButton.dataset.routeMode, mode);
        assert.equal(scenario.choice.innerHTML, '<svg></svg> Rejoindre');
    });
}
