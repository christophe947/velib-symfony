import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const panelSource = await readFile(new URL('../assets/maplibre/navigation/stationPanel.js', import.meta.url), 'utf8');
const mapSource = await readFile(new URL('../assets/maplibre/map.js', import.meta.url), 'utf8');
const sessionSource = await readFile(new URL('../assets/maplibre/navigation/navigationSession.js', import.meta.url), 'utf8');
const { NavigationSession } = await import(`data:text/javascript;base64,${Buffer.from(sessionSource).toString('base64')}`);

// Exercise the real panel and presentation functions without loading browser-only imports.
function fromSource(source, start, end) {
    const first = source.indexOf(start);
    const last = end ? source.indexOf(end, first) : source.length;
    assert.ok(first >= 0 && last > first, start);
    return source.slice(first, last);
}

const functions = [
    fromSource(panelSource, 'function cancelPlannerCalculation(', 'function handleRoutePlannerStateChange('),
    fromSource(panelSource, 'function updateRouteSummary(', 'function renderActiveNavigationControls('),
    fromSource(panelSource, 'async function calculateJoinRoute(', 'function resumeNavigation('),
    fromSource(panelSource, 'async function startNavigationSession(', 'export function initStationPanel('),
    fromSource(panelSource, 'function showRoutePlanner(', 'async function calculatePlannerRoute('),
    fromSource(panelSource, 'function stopNavigation(', 'function isCurrentDestinationChange('),
    fromSource(panelSource, 'async function updateStationPanelBottomHeight('),
    fromSource(mapSource, 'async function presentRoute(', 'class RecenterControl'),
].join('\n');

const station = { id: 'B', latitude: 48, longitude: 2 };
const gps = { latitude: 48.01, longitude: 2.01 };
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

function setup(waitAt, mode = 'bicycle', plannerPreview = null, mobile = false) {
    const effects = [];
    const calls = [];
    const paneCalls = [];
    const installedRoutes = [];
    const watches = new Set();
    const camera = { view: '3D', following: true };
    let selectedStation = station;
    let lastRoute;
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
            startBackgroundTracking() {}, stopBackgroundTracking() {}, setNavigationActive() {},
            setNavigationMode() {}, showNavigationDestination() {},
        },
        compass: { activate: () => pauseAt('boussole'), stop() {}, reactivateIfEligible() {} },
        wakeLock: { start() {}, stop() {} },
    });
    const isNavigationStarted = () => navigationSession.isActive();
    const panel = runInNewContext(`${functions}\n({ calculateJoinRoute, startJoinNavigation, toggleJoinMode, showRoutePlanner, closeRoutePlanner, updateStationPanel, stopNavigation })`, {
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
        requestUserPosition: async () => {
            calls.push('GPS');
            await pauseAt('GPS');
            return gps;
        },
        rememberUserGpsPosition: () => calls.push('mémorisation GPS'),
        getRoute: async (from, to, requestedMode) => {
            assert.equal(from, gps);
            assert.equal(to, selectedStation);
            calls.push('Valhalla');
            await pauseAt('Valhalla');
            lastRoute = {
                mode: requestedMode,
                geometry: [[gps.longitude, gps.latitude], [to.longitude, to.latitude]],
                destination: { ...to }, distance: 1.2, duration: 300,
            };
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
        effects, calls, camera, element, plannerElement, paneCalls, pauseNext, installedRoutes, watches, ...initialPause,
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
