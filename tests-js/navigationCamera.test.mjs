import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { LngLat } from '../public/maplibre-assets/maplibre-gl.mjs';

const cameraSource = await readFile(
    new URL('../assets/maplibre/map/cameraController.js', import.meta.url),
    'utf8',
);
const geometrySource = await readFile(
    new URL('../assets/maplibre/geography/geometry.js', import.meta.url),
    'utf8',
);
const geometryUrl = `data:text/javascript;base64,${Buffer.from(geometrySource).toString('base64')}`;
const { calculateDistanceBetweenCoordinates } = await import(geometryUrl);
const { createCameraController } = await import(
    `data:text/javascript;base64,${Buffer.from(cameraSource.replace('../geography/geometry.js', geometryUrl)).toString('base64')}`
);
const sessionSource = await readFile(
    new URL('../assets/maplibre/navigation/navigationSession.js', import.meta.url),
    'utf8',
);
const { NavigationSession } = await import(
    `data:text/javascript;base64,${Buffer.from(sessionSource).toString('base64')}`
);

const panelSource = await readFile(
    new URL('../assets/maplibre/navigation/stationPanel.js', import.meta.url),
    'utf8',
);
const restoreCameraSource = panelSource.match(
    /async function restoreNavigationCamera\([^]*?\r?\n\}/,
)[0];
const mapSource = await readFile(new URL('../assets/maplibre/map.js', import.meta.url), 'utf8');
const searchSource = await readFile(new URL('../assets/maplibre/search/search.js', import.meta.url), 'utf8');
const geolocationSource = await readFile(new URL('../assets/maplibre/location/geolocation.js', import.meta.url), 'utf8');
const recenterControlSource = mapSource.match(/class RecenterControl \{[^]*?\r?\n\}/)[0];

const position = { longitude: 2, latitude: 48 };

function fix(timestamp = Date.now()) {
    return { ...position, timestamp, accuracy: 5, heading: 120, speed: 4 };
}

function mockAnimationFrames(t) {
    let frameId = 0;
    let timestamp = 0;
    const callbacks = new Map();
    for (const [name, value] of [
        ['requestAnimationFrame', (callback) => {
            callbacks.set(++frameId, callback);
            return frameId;
        }],
        ['cancelAnimationFrame', (id) => callbacks.delete(id)],
        ['performance', { now: () => timestamp }],
    ]) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { configurable: true, value });
        t.after(() => previous
            ? Object.defineProperty(globalThis, name, previous)
            : delete globalThis[name]);
    }
    return {
        get pending() { return callbacks.size; },
        step(time) {
            timestamp = time;
            for (const [id, callback] of [...callbacks]) {
                if (callbacks.delete(id)) callback(time);
            }
        },
    };
}

class MapDouble extends EventEmitter {
    pitch = 0;
    zoom = 13;
    bearing = 90;
    center = [position.longitude, position.latitude];
    moves = [];
    jumps = [];
    movement = null;
    container = { clientWidth: 390, clientHeight: 844 };
    canvas = { clientWidth: 390, clientHeight: 0, addEventListener() {}, ownerDocument: { addEventListener() {} } };

    getPitch() { return this.pitch; }
    getZoom() { return this.zoom; }
    getBearing() { return this.bearing; }
    getCenter() { return LngLat.convert(this.center); }
    getContainer() { return this.container; }
    getCanvasContainer() { return this.canvas; }
    isMoving() { return this.movement !== null; }
    project() { return { x: 195, y: 422 }; }

    easeTo(options, eventData = {}) {
        this.startMovement('easeTo', options, eventData);
    }

    flyTo(options, eventData = {}) {
        this.startMovement('flyTo', options, eventData);
    }

    startMovement(method, options, eventData) {
        this.stop();
        this.moves.push(options);
        this.movement = { method, options, eventData };
        this.emit('movestart', eventData);
        if (this.reducedMotion && !options.essential) this.endMovement();
    }

    jumpTo(options, eventData) {
        this.stop();
        this.jumps.push(options);
        if (options.center) this.center = options.center;
        this.bearing = options.bearing;
        this.emit('movestart', eventData);
    }

    endMovement(pitch = this.movement.options.pitch) {
        const { options } = this.movement;
        this.pitch = pitch;
        if (options.zoom !== undefined) this.zoom = options.zoom;
        if (options.center) this.center = options.center;
        if (options.bearing !== undefined) this.bearing = options.bearing;
        this.emit('pitch');
        this.stop();
    }

    stop() {
        if (this.movement) {
            const { eventData } = this.movement;
            this.movement = null;
            this.emit('moveend', eventData);
        }
    }
}

function setup({
    startIn3D = false,
    initialPosition = fix(),
} = {}) {
    const map = new MapDouble();
    const views = [];
    const station = { id: 1 };
    const session = { active: true, id: 1, station, initialPosition };
    const markerPositions = [];
    const camera = createCameraController(map, {
        onViewModeChange: (is3D) => views.push(is3D),
        onVisualPositionFrame: (position) => markerPositions.push(position),
        shouldUseGpsHeading: () => !session.active,
    });
    camera.initManualCameraControl();
    if (startIn3D) {
        map.pitch = 55;
        map.emit('pitch');
    }
    camera.setFollowing(true);

    const dependencies = {
        requestNavigation3DView: () => camera.setView(true),
        isUserFollowing: camera.isFollowing,
        getCameraInteractionId: camera.getInteractionId,
        get activeNavigationStation() { return station; },
        get displayedStation() { return session.station; },
        get navigationSessionId() { return session.id; },
        navigationSession: {
            getLastKnownPosition: () => session.initialPosition,
            isFreshPosition: NavigationSession.prototype.isFreshPosition,
        },
        isNavigationStarted: () => session.active,
        stationsMatch: (a, b) => a.id === b.id,
        recenterOnUser: (_, fix, options) => camera.recenter(fix, undefined, options),
        recenterOnNextNavigationFix: camera.recenterOnNextNavigationFix,
        setUserFollowing: camera.setFollowing,
    };
    const restore = runInNewContext(`(${restoreCameraSource})`, dependencies);
    return {
        map, camera, views, session, markerPositions,
        restore: (options) => restore(map, station, session.id, options),
    };
}

test('la bascule manuelle garde les vues, le pitch et le bearing attendus', async () => {
    const { map, camera, views, session } = setup();
    session.active = false;

    const to3D = camera.setView();
    assert.deepEqual(map.moves[0], { pitch: 55, bearing: 90, duration: 700, essential: true });
    map.endMovement();
    assert.equal(await to3D, true);

    const to2D = camera.setView();
    assert.deepEqual(map.moves[1], { pitch: 0, bearing: 0, duration: 700, essential: true });
    map.endMovement();
    assert.equal(await to2D, true);
    assert.deepEqual(views, [true, false]);
    assert.equal(map.listenerCount('moveend'), 0);
});

for (const mode of ['pedestrian', 'bicycle']) {
    test(`démarrage ${mode} en 2D et recentrage attendent leurs propres événements`, async () => {
        const { map, camera, restore } = setup();
        camera.beginNavigationPositionTracking(null, mode);
        const preparation = restore();
        let prepared = false;
        preparation.then(() => { prepared = true; });

        map.emit('moveend', {});
        await new Promise(setImmediate);
        assert.equal(map.moves.length, 1);
        assert.equal(prepared, false);

        map.endMovement(55 - Number.EPSILON * 32);
        await new Promise(setImmediate);
        assert.deepEqual(map.moves[1], { center: [2, 48], zoom: 17.5, pitch: 55, duration: 500, essential: true });

        map.emit('moveend', {});
        await new Promise(setImmediate);
        assert.equal(prepared, false);
        map.endMovement();
        assert.equal(await preparation, true);
        assert.equal(map.listenerCount('moveend'), 0);
    });
}

test('démarrage en 3D sans position initiale ni transition à attendre', async () => {
    const { map, camera, restore } = setup({ startIn3D: true, initialPosition: null });
    assert.equal(await restore(), true);
    assert.deepEqual(map.moves, []);
    assert.equal(camera.isFollowing(), true);
});

test('une bascule manuelle vers la 2D déjà engagée garde la priorité au démarrage', async () => {
    const { map, camera, restore } = setup({ startIn3D: true });
    const manualView = camera.setView();
    const preparation = restore();
    assert.equal(map.moves.length, 1);

    map.endMovement();
    await manualView;
    await new Promise(setImmediate);
    assert.equal(map.moves[1].zoom, 17);
    assert.equal(map.moves[1].pitch, 0);
    map.endMovement();
    assert.equal(await preparation, true);
});

test('un geste manuel pendant la bascule empêche la reprise automatique du suivi', async () => {
    const { map, camera, restore } = setup();
    const preparation = restore(initialCameraOptions);
    map.emit('touchstart');
    map.stop();
    assert.equal(await preparation, false);
    assert.equal(camera.isFollowing(), false);
    assert.equal(map.moves.length, 1);
    assert.equal(map.listenerCount('moveend'), 0);
});

test('un geste pendant une reprise de navigation reste prioritaire après la fin de la bascule', async (t) => {
    mockAnimationFrames(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { map, camera, restore } = setup();
    camera.setFollowing(false);
    const resuming = restore();
    map.emit('touchstart');
    map.emit('touchend');
    t.mock.timers.tick(500);
    map.endMovement();
    await new Promise(setImmediate);
    if (map.movement) map.endMovement();
    assert.equal(await resuming, false);
    assert.equal(camera.isFollowing(), false);
    assert.equal(map.moves.length, 1);
});

test('un retour caméra demandé avant un calcul GPS respecte le geste intervenu pendant l’attente', async (t) => {
    mockAnimationFrames(t);
    const { map, camera, restore } = setup({ startIn3D: true });
    const interactionId = camera.getInteractionId();
    map.emit('touchstart');
    const restoring = restore({ interactionId });
    await new Promise(setImmediate);
    if (map.movement) map.endMovement();
    assert.equal(await restoring, false);
    assert.equal(camera.isFollowing(), false);
    assert.deepEqual(map.moves, []);
});

test('un arrêt ou une nouvelle station pendant la bascule invalident le recentrage', async () => {
    for (const invalidate of [
        (session) => { session.active = false; session.id++; },
        (session) => { session.station = { id: 2 }; },
    ]) {
        const { map, session, restore } = setup();
        const preparation = restore();
        invalidate(session);
        map.endMovement();
        assert.equal(await preparation, false);
        assert.equal(map.moves.length, 1);
    }
});

test('deux demandes de 2D partagent la transition après une bascule 3D', async () => {
    const { map, camera, session } = setup();
    session.active = false;
    const to3D = camera.setView();
    const first = camera.ensure2DView();
    const second = camera.ensure2DView();
    assert.equal(map.moves.length, 1);
    map.endMovement();
    assert.equal(await to3D, true);
    await new Promise(setImmediate);
    assert.equal(map.moves.length, 2);
    map.endMovement();
    await Promise.all([first, second]);
    await camera.ensure2DView();
    assert.equal(map.getPitch(), 0);
    assert.equal(map.moves.length, 2);
});

test('un recentrage manuel remplace la bascule interrompue sans second recentrage automatique', async () => {
    const { map, camera, restore } = setup();
    const preparation = restore();
    const manualRecenter = camera.recenter({ ...fix(), longitude: 3, latitude: 49 });

    assert.equal(await preparation, false);
    assert.equal(map.moves.length, 2);
    assert.deepEqual(map.moves[1].center, [3, 49]);
    map.endMovement();
    await manualRecenter;
    assert.equal(map.listenerCount('moveend'), 0);
});

const initialCameraOptions = { isStartup: true };

for (const permission of ['accordée', 'refusée']) {
    test(`un geste pendant la permission de la station ${permission} préserve la caméra et lance le watch`, async (t) => {
        mockAnimationFrames(t);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        t.mock.method(console, 'error', () => {});
        const { map, camera, restore, session } = setup();
        let settlePermission;
        const pendingPermission = new Promise((resolve) => { settlePermission = resolve; });
        let watchCount = 0;
        const noop = () => {};
        const navigationSession = new NavigationSession({
            navigationEngine: {
                getNavigationMode: () => 'pedestrian', setNavigationRoute: noop,
                updateNavigationProgress: noop, stopNavigationProcessing: noop,
                beginRouteReplacement: noop, cancelRouteReplacement: noop, commitRouteReplacement: noop,
            },
            gps: { requestPosition: noop, startWatchingPosition: () => ++watchCount, clearWatch: noop },
            mapEffects: {
                stopBackgroundTracking: noop, startBackgroundTracking: noop,
                setNavigationActive: camera.beginNavigationPositionTracking,
                setUserFollowing: camera.setFollowing,
                drawNavigationRoute: noop, clearPlannerRoutePreview: noop, clearNavigation: noop,
                showUserPosition: noop, setNavigationMode: noop, showNavigationDestination: noop,
            },
            compass: {
                async activate(_, onError) {
                    await pendingPermission;
                    if (permission === 'refusée') onError(new Error('Permission refusée'));
                },
                stop: noop, reactivateIfEligible: noop,
            },
            wakeLock: { start: noop, stop: noop },
        });
        navigationSession.rememberPosition(session.initialPosition);
        const route = { segments: [{ mode: 'pedestrian', geometry: [[2, 48], [2.01, 48]], destination: { longitude: 2.01, latitude: 48 } }] };
        const start = navigationSession.start({ route, prepareCamera: () => restore(initialCameraOptions) });

        const initialInteraction = camera.getInteractionId();
        map.emit('dragstart');
        map.stop();
        map.emit('dragend');
        t.mock.timers.tick(500);
        assert.equal(watchCount, 1);
        settlePermission();
        await new Promise(setImmediate);
        while (map.movement) {
            map.endMovement();
            await new Promise(setImmediate);
        }

        assert.equal(await start, true);
        assert.equal(watchCount, 1);
        assert.equal(map.moves.length, 1);
        assert.equal(map.moves[0].zoom, undefined);
        assert.equal(camera.isFollowing(), false);
        assert.equal(camera.getInteractionId(), initialInteraction + 1);
    });
}

test('un geste pendant le recentrage vélo conserve le suivi suspendu après un nouveau fix', async (t) => {
    mockAnimationFrames(t);
    const { map, camera, restore, session } = setup({
        startIn3D: true,
        initialPosition: fix(Date.now() - 100),
    });
    camera.beginNavigationPositionTracking(session.initialPosition, 'bicycle');
    const preparation = restore(initialCameraOptions);
    await new Promise(setImmediate);
    assert.equal(map.moves[0].zoom, 17.5);

    map.emit('dragstart');
    map.stop();
    await preparation;
    assert.equal(camera.isFollowing(), false);
    const nextFix = { ...fix(session.initialPosition.timestamp + 1), longitude: 2.001 };
    assert.equal(camera.updateNavigationVisualPosition(nextFix, nextFix), true);
    assert.equal(map.moves.length, 1);
});

test('les fixes reçus pendant la 3D et le recentrage déplacent le marqueur sans piloter la caméra', async (t) => {
    const frames = mockAnimationFrames(t);
    const { map, camera, markerPositions, restore, session } = setup({ initialPosition: null });
    camera.beginNavigationPositionTracking(null, 'bicycle');
    const preparation = restore(initialCameraOptions);
    const time = Date.now() - 200;
    const first = { ...fix(time), longitude: 2.001 };
    const second = { ...fix(time + 100), longitude: 2.002 };

    assert.equal(camera.updateNavigationVisualPosition(first, first), true);
    assert.equal(camera.updateNavigationVisualPosition(second, { ...second, longitude: 2.003 }), true);
    session.initialPosition = second;
    frames.step(50);
    const atTransitionEnd = markerPositions.at(-1);
    assert.ok(atTransitionEnd.longitude > first.longitude);
    assert.equal(map.moves.length, 1);
    assert.deepEqual(map.jumps, []);

    map.endMovement();
    await new Promise(setImmediate);
    assert.deepEqual(map.moves[1].center, [atTransitionEnd.longitude, atTransitionEnd.latitude]);
    assert.equal(map.moves[1].zoom, 17.5);
    assert.equal(markerPositions.at(-1), atTransitionEnd);
    frames.step(75);
    assert.ok(markerPositions.at(-1).longitude > atTransitionEnd.longitude);

    const third = { ...fix(time + 150), longitude: 2.004 };
    assert.equal(camera.updateNavigationVisualPosition(third, third), true);
    const beforeFrame = markerPositions.at(-1).longitude;
    frames.step(100);
    assert.ok(markerPositions.at(-1).longitude > beforeFrame);
    assert.deepEqual(map.jumps, []);
    assert.equal(map.moves.length, 2);
    map.endMovement();
    assert.equal(await preparation, true);
});

test('un cache qui expire pendant la 3D laisse le prochain fix déclencher le zoom', async (t) => {
    mockAnimationFrames(t);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const initialPosition = fix(Date.now() - 9600);
    const { map, camera, restore } = setup({ initialPosition });
    camera.beginNavigationPositionTracking(initialPosition, 'pedestrian');
    const preparation = restore(initialCameraOptions);
    t.mock.timers.tick(700);
    map.endMovement();
    assert.equal(await preparation, true);
    assert.equal(map.moves.length, 1);

    const first = fix();
    assert.equal(camera.updateNavigationVisualPosition(first, first), true);
    assert.equal(map.moves[1].zoom, 17.5);
    map.endMovement();
});

for (const [label, startIn3D, expired, mode] of [
    ['en 2D sans fix', false, false, 'bicycle'],
    ['en 3D sans fix', true, false, 'pedestrian'],
    ['avec un fix expiré', false, true, 'pedestrian'],
]) {
    test(`démarrage ${label} et zoom unique au premier fix utilisable`, async (t) => {
        mockAnimationFrames(t);
        const { map, camera, markerPositions, restore } = setup({
            startIn3D,
            initialPosition: expired ? fix(Date.now() - 11_000) : null,
        });
        camera.beginNavigationPositionTracking(null, mode);
        const preparation = restore(initialCameraOptions);
        if (!startIn3D) map.endMovement();

        assert.equal(await preparation, true);
        assert.equal(map.moves.filter(({ zoom }) => zoom !== undefined).length, 0);

        const stale = fix(Date.now() - 11_000);
        assert.equal(camera.updateNavigationVisualPosition(stale, stale), false);
        assert.equal(markerPositions.length, 0);
        const firstFix = fix(Date.now() - 100);
        const projectedFix = { ...firstFix, longitude: 2.001 };
        assert.equal(camera.updateNavigationVisualPosition(firstFix, projectedFix), true);
        assert.deepEqual(markerPositions, [projectedFix]);
        assert.deepEqual(map.moves.at(-1), {
            center: [2.001, 48], zoom: 17.5, pitch: 55, duration: 500, essential: true,
        });

        const secondFix = fix(firstFix.timestamp + 1);
        assert.equal(camera.updateNavigationVisualPosition(secondFix, secondFix), true);
        map.endMovement();
        const thirdFix = fix(firstFix.timestamp + 2);
        assert.equal(camera.updateNavigationVisualPosition(thirdFix, thirdFix), true);
        assert.equal(map.moves.filter(({ zoom }) => zoom !== undefined).length, 1);
        assert.equal(map.listenerCount('moveend'), 0);
    });
}

test('un fix récent garde le zoom immédiat sans recentrage au fix du watch', async (t) => {
    mockAnimationFrames(t);
    const initialPosition = fix(Date.now() - 100);
    const { map, camera, restore } = setup({ startIn3D: true, initialPosition });
    camera.beginNavigationPositionTracking(initialPosition, 'bicycle');
    const preparation = restore(initialCameraOptions);
    await new Promise(setImmediate);
    assert.equal(map.moves[0].zoom, 17.5);
    map.endMovement();
    assert.equal(await preparation, true);

    const firstFix = fix(initialPosition.timestamp + 1);
    assert.equal(camera.updateNavigationVisualPosition(firstFix, firstFix), true);
    assert.equal(map.moves.length, 1);
});

test('un geste manuel annule le zoom différé, même si le suivi reprend avant le fix', async (t) => {
    mockAnimationFrames(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { map, camera, restore } = setup({ startIn3D: true, initialPosition: null });
    camera.beginNavigationPositionTracking(null, 'bicycle');
    assert.equal(await restore(initialCameraOptions), true);
    map.emit('touchstart');
    assert.equal(camera.isFollowing(), false);
    map.emit('touchend');
    t.mock.timers.tick(500);
    camera.setFollowing(true);

    const firstFix = fix();
    assert.equal(camera.updateNavigationVisualPosition(firstFix, firstFix), true);
    assert.deepEqual(map.moves, []);
});

test('la préparation sans fix ne réactive pas un suivi déjà suspendu', async (t) => {
    mockAnimationFrames(t);
    const { map, camera, restore } = setup({ startIn3D: true, initialPosition: null });
    camera.beginNavigationPositionTracking(null, 'bicycle');
    camera.setFollowing(false);
    assert.equal(await restore(initialCameraOptions), false);

    const firstFix = fix();
    assert.equal(camera.updateNavigationVisualPosition(firstFix, firstFix), true);
    assert.equal(camera.isFollowing(), false);
    assert.deepEqual(map.moves, []);
});

test('le bouton de recentrage reprend volontairement le suivi après un geste', async (t) => {
    mockAnimationFrames(t);
    const { map, camera, restore } = setup({ startIn3D: true, initialPosition: null });
    camera.beginNavigationPositionTracking(null, 'bicycle');
    assert.equal(await restore(initialCameraOptions), true);
    map.emit('touchstart');
    assert.equal(camera.isFollowing(), false);

    const position = fix();
    const RecenterControl = runInNewContext(`(${recenterControlSource})`, {
        document: {
            createElement: () => ({
                setAttribute() {}, appendChild() {},
                addEventListener(_, handler) { this.click = handler; },
            }),
        },
        getCameraController: () => camera, prepareBackgroundCompass: () => undefined,
        isNavigationActive: true, startBackgroundUserTracking() {},
        recenterOnUser: (_, fix, options) => camera.recenter(fix, undefined, options),
    });
    const control = new RecenterControl();
    control.onAdd(map);
    await control.button.click();

    assert.equal(camera.isFollowing(), false);
    assert.equal(map.moves.length, 0);
    assert.equal(camera.updateNavigationVisualPosition(position, position), true);
    assert.equal(camera.isFollowing(), true);
    assert.equal(map.moves.length, 1);
    assert.equal(map.moves[0].zoom, 17.5);
    assert.equal(map.moves[0].duration, 500);
    assert.equal(map.movement.method, 'easeTo');
    map.endMovement();
});

test('une bascule de vue demandée par l’utilisateur annule le zoom différé', async (t) => {
    mockAnimationFrames(t);
    const { map, camera, restore } = setup({ startIn3D: true, initialPosition: null });
    camera.beginNavigationPositionTracking(null, 'bicycle');
    assert.equal(await restore(initialCameraOptions), true);
    const manualView = camera.setView();
    map.endMovement();
    await manualView;

    const firstFix = fix();
    assert.equal(camera.updateNavigationVisualPosition(firstFix, firstFix), true);
    assert.equal(map.getPitch(), 0);
    assert.equal(map.moves.length, 1);
    assert.equal(map.moves[0].zoom, undefined);
});

test('un arrêt avant le premier fix annule le zoom, puis une nouvelle session peut le demander', async (t) => {
    mockAnimationFrames(t);
    const { map, camera, session, restore } = setup({ startIn3D: true, initialPosition: null });
    camera.beginNavigationPositionTracking(null, 'bicycle');
    assert.equal(await restore(initialCameraOptions), true);
    session.active = false;
    camera.setFollowing(false);
    camera.clearPendingPosition();
    const lateFix = fix(Date.now() - 10);
    assert.equal(camera.updateNavigationVisualPosition(lateFix, lateFix), false);

    session.active = true;
    session.id++;
    camera.beginNavigationPositionTracking(null, 'pedestrian');
    camera.setFollowing(true);
    assert.equal(await restore(initialCameraOptions), true);
    const firstFix = fix(lateFix.timestamp + 1);
    assert.equal(camera.updateNavigationVisualPosition(firstFix, firstFix), true);
    assert.equal(map.moves.length, 1);
    assert.equal(map.moves[0].zoom, 17.5);
    map.endMovement();
});

test('un nouveau suivi efface une demande de zoom issue d’une session précédente', async (t) => {
    mockAnimationFrames(t);
    const { map, camera, session, restore } = setup({ startIn3D: true, initialPosition: null });
    camera.beginNavigationPositionTracking(null, 'bicycle');
    assert.equal(await restore(initialCameraOptions), true);

    session.id++;
    camera.beginNavigationPositionTracking(null, 'bicycle');
    const firstFix = fix();
    assert.equal(camera.updateNavigationVisualPosition(firstFix, firstFix), true);
    assert.deepEqual(map.moves, []);
});

function startInterpolation(t, { startIn3D, mode }) {
    const frames = mockAnimationFrames(t);
    const fixture = setup({ startIn3D });
    const { camera } = fixture;
    const initialFix = { ...fix(Date.now() - 3_000), heading: 90 };
    const nextFix = {
        ...initialFix,
        timestamp: initialFix.timestamp + 1_000,
        longitude: initialFix.longitude + 0.0001,
    };
    camera.beginNavigationPositionTracking(initialFix, mode);
    frames.step(1_000);
    assert.equal(camera.updateNavigationVisualPosition(nextFix, nextFix), true);
    frames.step(1_100);
    return { ...fixture, frames, nextFix };
}

for (const startIn3D of [false, true]) {
    test(`la caméra vélo suit 60 déplacements inférieurs à 10 cm en ${startIn3D ? '3D' : '2D'}`, (t) => {
        const frames = mockAnimationFrames(t);
        const { map, camera, markerPositions } = setup({ startIn3D });
        const initialFix = { ...fix(Date.now() - 3_000), heading: 90, speed: 20 / 3.6 };
        const fixAt = (seconds, heading = 90) => ({
            ...initialFix,
            timestamp: initialFix.timestamp + seconds * 1_000,
            latitude: initialFix.latitude + initialFix.speed * seconds / 111_195,
            heading,
        });
        camera.beginNavigationPositionTracking(initialFix, 'bicycle');

        for (let second = 1; second <= 2; second++) {
            frames.step(second * 1_000);
            const nextFix = fixAt(second, second === 2 ? 180 : 90);
            assert.equal(camera.updateNavigationVisualPosition(nextFix, nextFix), true);
            for (let frame = 1; frame <= 60; frame++) {
                const previousLatitude = map.getCenter().lat;
                frames.step(second * 1_000 + frame * 1_000 / 60);
                assert.equal(map.jumps.length, (second - 1) * 60 + frame);
                const marker = markerPositions.at(-1);
                assert.deepEqual(map.jumps.at(-1).center, [marker.longitude, marker.latitude]);
                const stepMeters = (marker.latitude - previousLatitude) * 111_195;
                assert.ok(stepMeters > 0 && stepMeters < 0.1);
            }
        }
        assert.ok(camera.getNavigationOrientationHeading() > 90);
        if (startIn3D) {
            assert.ok(map.getBearing() > 90);
        } else {
            assert.ok(map.jumps.every(({ bearing }) => bearing === 90));
            assert.equal(frames.pending, 0);
        }
    });
}

function measureBicycleTurn(t, headings, framesPerFix) {
    const frames = mockAnimationFrames(t);
    const { map, camera } = setup({ startIn3D: true });
    const initialFix = { ...fix(Date.now() - 6_000), heading: headings[0] };
    map.bearing = initialFix.heading;
    camera.beginNavigationPositionTracking(initialFix, 'bicycle');

    const samples = [map.getBearing()];
    let keepsTurningAtNextFix = false;
    for (let frame = 0; frame <= (headings.length - 1) * framesPerFix + 120; frame++) {
        const time = frame * 1_000 / 60;
        frames.step(time);
        samples.push(map.getBearing());
        const fixIndex = frame / framesPerFix;
        if (Number.isInteger(fixIndex) && fixIndex > 0 && fixIndex < headings.length) {
            keepsTurningAtNextFix ||= frames.pending === 1;
            const nextFix = { ...initialFix, timestamp: initialFix.timestamp + time, heading: headings[fixIndex] };
            assert.equal(camera.updateNavigationVisualPosition(nextFix, nextFix), true);
        }
        assert.ok(frames.pending <= 1);
    }

    assert.equal(frames.pending, 0);
    return { samples, target: camera.getNavigationOrientationHeading(), keepsTurningAtNextFix };
}

for (const [label, headings, framesPerFix, stepLimit] of [
    ['progressif de 30° à 45°', [30, 35, 40, 45], 60, 0.5],
    ['serré de 90°', [90, 120, 150, 180], 30, 2.5],
]) {
    test(`vélo 3D : le virage ${label} avance par petits pas et converge sans dépassement`, (t) => {
        const { samples, target, keepsTurningAtNextFix } = measureBicycleTurn(t, headings, framesPerFix);
        for (const [index, bearing] of samples.entries()) {
            assert.ok(bearing <= target);
            if (index === 0) continue;
            const step = bearing - samples[index - 1];
            assert.ok(step >= 0 && step < stepLimit, `Pas de rotation : ${step}°`);
        }
        assert.ok(target - samples.at(-1) <= 0.5);
        if (framesPerFix === 30) assert.ok(keepsTurningAtNextFix);
    });
}

for (const [from, to, direction] of [[359, 1, 1], [1, 359, -1]]) {
    test(`vélo 3D : la rotation de ${from}° à ${to}° suit le chemin court`, (t) => {
        const { samples } = measureBicycleTurn(t, [from, to, to, to, to], 15);
        let traveled = 0;
        for (let i = 1; i < samples.length; i++) {
            let step = samples[i] - samples[i - 1];
            if (step < -180) step += 360;
            if (step > 180) step -= 360;
            assert.ok(step * direction >= 0 && Math.abs(step) < 0.15);
            traveled += step * direction;
        }
        assert.ok(traveled > 1 && traveled <= 2);
    });
}

test('piéton 3D : la caméra répond toujours rapidement à la boussole', (t) => {
    const frames = mockAnimationFrames(t);
    const { map, camera } = setup({ startIn3D: true });
    camera.beginNavigationPositionTracking(fix(), 'pedestrian');

    assert.equal(camera.updateFromCompass({ timestamp: Date.now(), compassHeading: 180 }), true);
    for (let i = 1; i <= 18; i++) frames.step(i * 1_000 / 60);
    assert.ok(map.getBearing() > 141);
});

test('la translation piétonne attend un déplacement supérieur à 0,5 m', (t) => {
    const frames = mockAnimationFrames(t);
    const { map, camera } = setup();
    const initialFix = fix(Date.now() - 3_000);
    camera.beginNavigationPositionTracking(initialFix, 'pedestrian');

    for (const [seconds, meters, expectedJumps] of [[1, 0.49, 0], [2, 0.51, 1]]) {
        frames.step(seconds * 1_000);
        const nextFix = {
            ...initialFix,
            timestamp: initialFix.timestamp + seconds * 1_000,
            latitude: initialFix.latitude + meters / 111_195,
        };
        assert.equal(camera.updateNavigationVisualPosition(nextFix, nextFix), true);
        frames.step(seconds * 1_000 + 350);
        assert.equal(map.jumps.length, expectedJumps);
        assert.equal(frames.pending, 0);
    }
});

test('les fixes vélo irréguliers restent synchronisés, y compris après une pause', (t) => {
    const frames = mockAnimationFrames(t);
    const { map, camera, markerPositions } = setup();
    const initialFix = { ...fix(Date.now() - 6_000), heading: 90 };
    camera.beginNavigationPositionTracking(initialFix, 'bicycle');

    for (const [arrival, duration] of [[1_000, 1_000], [1_500, 500], [3_000, 1_200]]) {
        frames.step(arrival);
        const nextFix = {
            ...initialFix,
            timestamp: initialFix.timestamp + arrival,
            latitude: initialFix.latitude + arrival * initialFix.speed / 111_195_000,
        };
        assert.equal(camera.updateNavigationVisualPosition(nextFix, nextFix), true);
        const jumpsBefore = map.jumps.length;
        frames.step(arrival + duration / 2);
        assert.equal(map.jumps.length, jumpsBefore + 1);
        const marker = markerPositions.at(-1);
        assert.deepEqual(map.getCenter().toArray(), [marker.longitude, marker.latitude]);
    }
    frames.step(4_200);
    assert.equal(frames.pending, 0);

    const samePosition = { ...markerPositions.at(-1), timestamp: initialFix.timestamp + 4_500 };
    const jumpsBefore = map.jumps.length;
    assert.equal(camera.updateNavigationVisualPosition(samePosition, samePosition), true);
    frames.step(4_500);
    assert.equal(map.jumps.length, jumpsBefore);
    assert.equal(frames.pending, 0);
});

test('le suivi vélo reprend sur la dernière position visuelle après un geste', (t) => {
    const { map, camera, markerPositions, frames } = startInterpolation(t, { startIn3D: true, mode: 'bicycle' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    map.emit('touchstart');
    const jumpsBefore = map.jumps.length;
    frames.step(2_000);
    assert.equal(map.jumps.length, jumpsBefore);
    assert.equal(frames.pending, 0);

    map.emit('touchend');
    t.mock.timers.tick(500);
    assert.equal(camera.isFollowing(), false);
    assert.equal(frames.pending, 0);
    camera.setFollowing(true);
    frames.step(2_017);
    assert.equal(map.jumps.length, jumpsBefore + 1);
    const marker = markerPositions.at(-1);
    assert.deepEqual(map.getCenter().toArray(), [marker.longitude, marker.latitude]);
});

for (const mode of ['pedestrian', 'bicycle']) {
    for (const startIn3D of [false, true]) {
        const change = startIn3D ? '3D vers 2D' : '2D vers 3D';
        test(`la bascule ${change} conserve l’interpolation du marqueur en mode ${mode}`, async (t) => {
            const { map, camera, markerPositions, frames, nextFix } =
                startInterpolation(t, { startIn3D, mode });
            const previousLongitude = markerPositions.at(-1).longitude;
            const jumpsBeforeTransition = map.jumps.length;
            const transition = camera.setView();

            assert.equal(frames.pending, 1);
            frames.step(1_200);
            const longitudeDuringTransition = markerPositions.at(-1).longitude;
            assert.ok(longitudeDuringTransition > previousLongitude);
            assert.equal(map.moves.length, 1);

            const incomingFix = {
                ...nextFix,
                timestamp: nextFix.timestamp + 200,
                longitude: nextFix.longitude + 0.0001,
            };
            assert.equal(camera.updateNavigationVisualPosition(incomingFix, incomingFix), true);
            assert.equal(frames.pending, 1);
            frames.step(1_250);
            assert.ok(markerPositions.at(-1).longitude > longitudeDuringTransition);
            frames.step(1_800);
            assert.equal(map.jumps.length, jumpsBeforeTransition);
            assert.ok(map.movement);

            map.endMovement();
            assert.equal(await transition, true);
            assert.equal(frames.pending, 1);
            frames.step(1_817);
            assert.equal(map.jumps.length, jumpsBeforeTransition + 1);
            assert.deepEqual(map.jumps.at(-1).center, [
                markerPositions.at(-1).longitude,
                markerPositions.at(-1).latitude,
            ]);
            assert.equal(frames.pending, 0);
        });
    }
}

test('un geste qui interrompt la bascule laisse avancer le marqueur sans reprendre la caméra', async (t) => {
    const { map, camera, markerPositions, frames } =
        startInterpolation(t, { startIn3D: true, mode: 'bicycle' });
    const transition = camera.setView();
    frames.step(1_200);
    const previousLongitude = markerPositions.at(-1).longitude;
    const jumpsBeforeGesture = map.jumps.length;
    map.emit('touchstart');
    map.stop();

    assert.equal(await transition, false);
    assert.equal(frames.pending, 1);
    frames.step(1_300);
    assert.ok(markerPositions.at(-1).longitude > previousLongitude);
    assert.equal(map.jumps.length, jumpsBeforeGesture);
    assert.equal(camera.isFollowing(), false);
});

test('l’arrêt de navigation pendant une bascule ne relance pas le RAF du marqueur', async (t) => {
    const { map, camera, session, markerPositions, frames } =
        startInterpolation(t, { startIn3D: false, mode: 'bicycle' });
    const transition = camera.setView();
    frames.step(1_200);
    assert.equal(frames.pending, 1);
    const markerFrameCount = markerPositions.length;
    const jumpsBeforeStop = map.jumps.length;
    session.active = false;
    camera.setFollowing(false);
    camera.clearPendingPosition();
    assert.equal(frames.pending, 0);

    map.endMovement();
    await transition;
    frames.step(1_800);
    assert.equal(markerPositions.length, markerFrameCount);
    assert.equal(map.jumps.length, jumpsBeforeStop);
    assert.equal(frames.pending, 0);
});

for (const [view, heading, meters, shouldMove] of [
    ['3D', null, 2.9, false],
    ['3D', null, 3, true],
    ['3D', null, 3.1, true],
    ['3D', 90, 2.9, true],
    ['2D', null, 2.9, true],
]) {
    const headingLabel = heading === null ? 'cap non fiable' : 'cap fiable';
    test(`suivi de fond en ${view} à ${meters} m avec un ${headingLabel}`, (t) => {
        const { map, camera, frames, markerPositions } = backgroundSetup(t, view === '3D');
        map.center = [0, 0];
        // À l’équateur, cet écart de longitude produit exactement 3 m pour le cas limite.
        const longitude = meters * 180 / (Math.PI * 6_371_000);
        const target = [longitude, 0];
        if (meters === 3) {
            assert.equal(calculateDistanceBetweenCoordinates(map.getCenter().toArray(), target), 3);
        }

        const time = Date.now() - 1_000;
        camera.updateBackgroundPosition({ ...fix(time), longitude: 0, latitude: 0, heading });
        const next = { ...fix(time + 100), longitude, latitude: 0, heading };
        camera.updateBackgroundPosition(next);
        frames.step(225);
        assert.deepEqual(map.center, shouldMove ? [longitude / 2, 0] : [0, 0]);
        camera.updateBackgroundPosition({ ...next, timestamp: time + 200 });
        frames.step(450);
        assert.equal(markerPositions.at(-1).longitude, longitude);
        assert.deepEqual(map.center, shouldMove ? target : [0, 0]);
        assert.equal(map.jumps.length, shouldMove ? 2 : 0);
        assert.equal(frames.pending, 0);
    });
}

test('pendant une bascule, seul le nettoyage GPS retire la position de fond en attente', async (t) => {
    const frames = mockAnimationFrames(t);
    const backgroundFix = { ...fix(), longitude: 2.001 };

    for (const clear of ['clearNavigationVisualPosition', 'clearPendingPosition']) {
        const { map, camera, session } = setup();
        session.active = false;
        const transition = camera.setView(true);
        camera.updateBackgroundPosition(backgroundFix);
        assert.equal(map.moves.length, 1);

        camera[clear]();
        map.endMovement();
        assert.equal(await transition, true);
        assert.equal(camera.isFollowing(), true);

        frames.step(750);
        assert.equal(map.moves.length, 1);
        if (clear === 'clearNavigationVisualPosition') {
            assert.deepEqual(map.jumps.map(move => move.center), [[backgroundFix.longitude, backgroundFix.latitude]]);
        } else {
            assert.equal(map.jumps.length, 0);
        }
    }
});

function backgroundSetup(t, startIn3D = false) {
    const frames = mockAnimationFrames(t);
    const fixture = setup({ startIn3D });
    fixture.session.active = false;
    return { ...fixture, frames };
}

for (const count of [1, 3]) {
    test(`fond : reprise sans autre relevé après ${count} fix pendant le recentrage`, async (t) => {
        const { camera, map, frames, markerPositions } = backgroundSetup(t);
        const time = Date.now() - 2_000;
        const first = fix(time);
        camera.syncBackgroundPosition(first);
        const movement = camera.recenter(first);
        for (let i = 1; i <= count; i++) {
            frames.step(100 + i * 100);
            camera.updateBackgroundPosition({ ...fix(time + i * 100), longitude: 2 + i * 0.001 });
        }
        frames.step(500);
        assert.equal(map.moves.length, 1);
        assert.equal(map.jumps.length, 0);
        map.endMovement();
        assert.equal(await movement, true);
        frames.step(517);
        assert.deepEqual(map.center, [markerPositions.at(-1).longitude, 48]);
        frames.step(850);
        assert.deepEqual(map.center, [2 + count * 0.001, 48]);
        assert.equal(camera.isFollowing(), true);
        assert.equal(frames.pending, 0);
    });
}

for (const startIn3D of [false, true]) {
    test(`fond : une bascule vers la ${startIn3D ? '2D' : '3D'} reprend la translation interrompue`, async (t) => {
        const { camera, map, frames, markerPositions } = backgroundSetup(t, startIn3D);
        const time = Date.now() - 1_000;
        camera.updateBackgroundPosition(fix(time));
        camera.updateBackgroundPosition({ ...fix(time + 100), heading: 90, longitude: 2.001 });
        frames.step(150);
        const transition = camera.setView();
        const before = map.jumps.length;
        frames.step(850);
        assert.equal(markerPositions.at(-1).longitude, 2.001);
        assert.equal(map.jumps.length, before);
        map.endMovement();
        await transition;
        frames.step(867);
        assert.deepEqual(map.center, [2.001, 48]);
        assert.equal(frames.pending, 0);
    });
}

for (const speed of [1.4, 20 / 3.6]) {
    for (const interval of [500, 1_000, 2_000]) {
        test(`fond 3D : 60 s à ${speed.toFixed(2)} m/s, GPS ${interval} ms, boussole 100 ms`, (t) => {
            const { camera, map, frames, markerPositions } = backgroundSetup(t, true);
            const start = Date.now() - 61_000;
            const at = (ms) => ({
                ...fix(start + ms), speed, heading: 0,
                latitude: 48 + speed * ms / 1_000 / 111_195,
            });
            map.bearing = 0;
            camera.updateBackgroundPosition(at(0));
            for (let i = 1; i <= 61 * 60; i++) {
                const before = map.jumps.length;
                frames.step(i * 1_000 / 60);
                assert.ok(map.jumps.length - before <= 1);
                assert.deepEqual(map.center, [2, markerPositions.at(-1).latitude]);
                if (i <= 60 * 60 && i % (interval * 60 / 1_000) === 0) {
                    camera.updateBackgroundPosition(at(i * 1_000 / 60));
                }
                if (i % 6 === 1) {
                    camera.updateFromCompass({ timestamp: Date.now(), compassHeading: 0 });
                }
                assert.ok(frames.pending <= 1);
            }
            assert.deepEqual(map.center, [2, at(60_000).latitude]);
            assert.equal(map.jumps.length, 27 * 60_000 / interval);
            assert.equal(map.moves.length, 0);
            assert.equal(frames.pending, 0);
        });
    }
}

test('fond 3D : translation et rotation partagent une commande, un geste suspend les deux', (t) => {
    const { camera, map, frames, markerPositions } = backgroundSetup(t, true);
    const time = Date.now() - 1_000;
    camera.updateBackgroundPosition({ ...fix(time), heading: 90 });
    camera.updateBackgroundPosition({ ...fix(time + 100), heading: 90, latitude: 48.0001 });
    for (let i = 1; i <= 3; i++) {
        const bearing = map.bearing;
        camera.updateFromCompass({ timestamp: Date.now(), compassHeading: 180 });
        assert.equal(frames.pending, 1);
        frames.step(i * 100);
        assert.equal(map.jumps.length, i);
        assert.deepEqual(map.center, [2, markerPositions.at(-1).latitude]);
        assert.ok(map.bearing > bearing);
    }
    map.emit('touchstart');
    frames.step(450);
    assert.equal(markerPositions.at(-1).latitude, 48.0001);
    assert.equal(map.jumps.length, 3);
    assert.equal(map.moves.length, 0);
    assert.equal(frames.pending, 0);
});

test('fond : le retour en 2D reprend la position retenue par le seuil 3D sans autre fix', async (t) => {
    const { camera, map, frames } = backgroundSetup(t, true);
    const time = Date.now() - 1_000;
    camera.updateBackgroundPosition({ ...fix(time), heading: null });
    camera.updateBackgroundPosition({ ...fix(time + 100), heading: null, latitude: 48.00002 });
    frames.step(450);
    assert.deepEqual(map.center, [2, 48]);
    const transition = camera.setView(false);
    frames.step(1_150);
    assert.equal(map.jumps.length, 0);
    map.endMovement();
    assert.equal(await transition, true);
    frames.step(1_167);
    assert.deepEqual(map.center, [2, 48.00002]);
    assert.equal(frames.pending, 0);
});

test('fond 3D : la rotation seule ne déplace pas le centre sous le seuil de 3 m', (t) => {
    const { camera, map, frames, markerPositions } = backgroundSetup(t, true);
    const time = Date.now() - 1_000;
    camera.updateBackgroundPosition({ ...fix(time), heading: null });
    camera.updateBackgroundPosition({ ...fix(time + 100), heading: null, latitude: 48.00002 });
    camera.updateFromCompass({ timestamp: Date.now(), compassHeading: 180 });
    for (let i = 1; i <= 60; i++) {
        frames.step(i * 1_000 / 60);
        assert.deepEqual(map.center, [2, 48]);
    }
    assert.equal(markerPositions.at(-1).latitude, 48.00002);
    assert.ok(Math.abs(map.bearing - 144) <= 0.5);
    assert.equal(map.moves.length, 0);
    assert.equal(frames.pending, 0);
});

test('fond : premier fix immédiat, point bleu et caméra synchronisés sur 450 ms', (t) => {
    const { camera, map, frames, markerPositions } = backgroundSetup(t);
    const first = Object.freeze(fix(Date.now() - 2_000));
    const next = Object.freeze({ ...first, timestamp: first.timestamp + 1_000, longitude: 4, latitude: 50 });
    camera.updateBackgroundPosition(first);
    assert.deepEqual(markerPositions, [first]);
    assert.equal(frames.pending, 0);

    camera.updateBackgroundPosition(next);
    assert.equal(frames.pending, 1);
    assert.equal(markerPositions.length, 1);
    assert.equal(map.moves.length, 0);
    assert.equal(map.jumps.length, 0);
    frames.step(225);
    assert.deepEqual(markerPositions.at(-1), { ...next, longitude: 3, latitude: 49 });
    assert.deepEqual(map.center, [3, 49]);
    frames.step(450);
    assert.deepEqual(markerPositions.at(-1), next);
    frames.step(900);
    assert.equal(markerPositions.length, 3);
    assert.equal(frames.pending, 0);
    assert.deepEqual(map.jumps.map(move => move.center), [[3, 49], [4, 50]]);
    assert.equal(map.bearing, 90);
});

test('fond : la nouvelle cible repart du dernier point affiché et une cible identique ne relance rien', (t) => {
    const { camera, frames, markerPositions, map } = backgroundSetup(t);
    const time = Date.now() - 2_000;
    camera.updateBackgroundPosition(fix(time));
    camera.updateBackgroundPosition({ ...fix(time + 100), longitude: 6 });
    frames.step(225);
    assert.equal(markerPositions.at(-1).longitude, 4);
    camera.updateBackgroundPosition({ ...fix(time + 200), longitude: 8 });
    assert.equal(markerPositions.length, 2);
    assert.equal(frames.pending, 1);
    frames.step(450);
    assert.equal(markerPositions.at(-1).longitude, 6);
    camera.updateBackgroundPosition({ ...fix(time + 300), longitude: 8 });
    frames.step(675);
    assert.equal(markerPositions.at(-1).longitude, 8);
    camera.updateBackgroundPosition({ ...fix(time + 400), longitude: 8 });
    assert.equal(frames.pending, 0);
    assert.equal(markerPositions.length, 4);
    assert.deepEqual(map.jumps.map(move => move.center), [[4, 48], [6, 48], [8, 48]]);
});

test('fond : un fix au point déjà affiché annule la cible précédente sans frame supplémentaire', (t) => {
    const { camera, frames, markerPositions, map } = backgroundSetup(t);
    const time = Date.now() - 2_000;
    camera.updateBackgroundPosition(fix(time));
    camera.updateBackgroundPosition({ ...fix(time + 100), longitude: 4 });
    frames.step(225);
    camera.updateBackgroundPosition({ ...fix(time + 200), longitude: 3 });
    assert.equal(frames.pending, 0);
    frames.step(450);
    assert.deepEqual(markerPositions.map(({ longitude }) => longitude), [2, 3]);
    assert.deepEqual(map.jumps.map(move => move.center), [[3, 48]]);
});

test('fond : un fix invalide, dupliqué ou antérieur ne déplace ni le marqueur ni la caméra', (t) => {
    const { camera, frames, markerPositions, map } = backgroundSetup(t);
    const time = Date.now() - 2_000;
    camera.updateBackgroundPosition(fix(time));
    const next = { ...fix(time + 100), longitude: 4 };
    camera.updateBackgroundPosition(next);
    for (const invalid of [
        null, { longitude: 181 }, { latitude: -91 }, { latitude: NaN }, { longitude: Infinity },
        { timestamp: time }, { timestamp: next.timestamp }, { timestamp: 0 },
        { timestamp: null }, { timestamp: NaN }, { timestamp: Date.now() + 60_000 },
    ]) {
        camera.updateBackgroundPosition(invalid && { ...fix(time + 500), longitude: 9, ...invalid });
    }
    frames.step(450);
    assert.deepEqual(markerPositions.at(-1), next);
    assert.deepEqual(map.jumps.map(move => move.center), [[4, 48]]);
    camera.updateBackgroundPosition({ ...fix(time + 200), longitude: 6 });
    frames.step(900);
    assert.equal(markerPositions.at(-1).longitude, 6);
    assert.deepEqual(map.jumps.map(move => move.center), [[4, 48], [6, 48]]);
});

test('fond : un geste suspend la caméra sans figer le marqueur ni les fixes suivants', (t) => {
    const { camera, frames, markerPositions, map } = backgroundSetup(t);
    const time = Date.now() - 2_000;
    camera.updateBackgroundPosition(fix(time));
    camera.updateBackgroundPosition({ ...fix(time + 100), longitude: 4 });
    map.emit('touchstart');
    frames.step(225);
    assert.equal(markerPositions.at(-1).longitude, 3);
    camera.updateBackgroundPosition({ ...fix(time + 200), longitude: 5 });
    frames.step(675);
    assert.equal(markerPositions.at(-1).longitude, 5);
    assert.equal(camera.isFollowing(), false);
    assert.equal(map.moves.length, 0);
    assert.equal(map.jumps.length, 0);
    assert.equal(frames.pending, 0);
});

test('fond : la bascule 2D/3D laisse le marqueur avancer et diffère la caméra jusqu’au dernier fix', async (t) => {
    const { camera, frames, markerPositions, map } = backgroundSetup(t);
    const time = Date.now() - 2_000;
    camera.updateBackgroundPosition(fix(time));
    camera.updateBackgroundPosition({ ...fix(time + 100), longitude: 4 });
    const transition = camera.setView(true);
    frames.step(225);
    assert.equal(markerPositions.at(-1).longitude, 3);
    camera.updateBackgroundPosition({ ...fix(time + 200), longitude: 5 });
    camera.updateBackgroundPosition({ ...fix(time + 300), longitude: 7 });
    frames.step(450);
    assert.equal(markerPositions.at(-1).longitude, 5);
    assert.equal(map.moves.length, 1);
    assert.equal(map.jumps.length, 0);
    map.endMovement();
    assert.equal(await transition, true);
    assert.equal(map.moves.length, 1);
    assert.equal(frames.pending, 1);
    frames.step(675);
    assert.equal(markerPositions.at(-1).longitude, 7);
    assert.deepEqual(map.center, [7, 48]);
    assert.ok(map.getBearing() > 90);
    for (let i = 1; i <= 60; i++) frames.step(675 + i * 1_000 / 60);
    assert.ok(Math.abs(map.getBearing() - 108) <= 0.5);
    assert.equal(frames.pending, 0);
});

async function setupBackgroundWatch(t, { deferRecenter = false, captureAlerts = false, cold = false } = {}) {
    const frames = mockAnimationFrames(t);
    const watches = [];
    const cleared = [];
    const markers = [];
    const controls = [];
    const gps = [];
    const alerts = [];
    const stationListeners = new Set();
    const document = new EventTarget();
    const noop = () => {};
    const time = Date.now() - 3_000;
    const recenterFix = { ...fix(time + 500), longitude: 6 };
    const { requestUserPosition, isValidGpsPosition, getUserPositionErrorMessage } = runInNewContext(
        geolocationSource.replace(/^import .*$/m, '').replace(/^export /gm, '') +
        '\n({ requestUserPosition, isValidGpsPosition, getUserPositionErrorMessage })',
        { navigator: { geolocation: {
            getCurrentPosition(resolve, reject, options) {
                const request = {
                    options, reject,
                    resolve: (position = recenterFix) => resolve({ coords: position, timestamp: position.timestamp }),
                };
                gps.push(request);
                if (!deferRecenter) request.resolve();
            },
        } } },
    );
    const trackingSource = await readFile(new URL('../assets/maplibre/location/userTracking.js', import.meta.url), 'utf8');
    const userTracking = runInNewContext(
        trackingSource.replace(/^import .*$/m, '').replace(/^export /gm, '') +
        '\n({ start, stop, getRecentUserPosition, waitForRecentUserPosition, isUsableGpsPosition, STANDARD_GPS_POSITION_POLICY })',
        {
            Date, DOMException, isValidGpsPosition, requestUserPosition,
            setTimeout: (...args) => setTimeout(...args), clearTimeout: (...args) => clearTimeout(...args),
            startWatchingPosition(position, error, options) {
                watches.push({ position, error, options });
                return 0; // Même identifiant après chaque redémarrage.
            },
            navigator: { geolocation: { clearWatch: (id) => cleared.push(id) } },
        },
    );
    const api = runInNewContext(
        mapSource.slice(mapSource.indexOf('let isNavigationActive')).replace(/^export /gm, '') +
        '\n({ createMap, startBackgroundUserTracking, stopBackgroundUserTracking, showUserMarker,' +
        ' get isNavigationActive() { return isNavigationActive; },' +
        ' setNavigationActive, clearNavigationMap, updateNavigationPosition, setUserFollowing, requestNavigation3DView,' +
        ' getCameraInteractionId, invalidateCameraInteraction: typeof invalidateCameraInteraction === "function" ? invalidateCameraInteraction : undefined })',
        {
            Date, console, setTimeout, clearTimeout, queueMicrotask, AbortController, window: {}, STYLE_URL: '', userTracking, createCameraController,
            maplibregl: { Map: class extends MapDouble {
                addControl(control) { controls.push(control); control.onAdd(this); }
                addSource() {}
                moveLayer() {}
            } },
            document: Object.assign(document, { createElement: () => ({
                setAttribute(name, value) { this[name] = value; }, appendChild: noop,
                addEventListener(type, handler) { this[type] = handler; },
            }) }),
            subscribeToSelectedStation(listener) {
                stationListeners.add(listener);
                return () => stationListeners.delete(listener);
            },
            stationsToGeoJSON: noop, addStationLayer: noop, addCommuneLayer: noop, addZoneLayer: noop,
            loadGeographicData: async () => ({}), clearRouteLayer: noop,
            updateUserMarker: (_, point) => markers.push(point.longitude),
            showUserMarkerDirection: noop, hideUserMarkerCompass: noop, setUserMarkerNavigationMode: noop,
            stopCompass: noop, getCompassRequestId: noop, canReactivateCompass: () => false,
            requestCompassPermission: async () => {},
            getUserPositionErrorMessage,
            alert(message) {
                if (!captureAlerts) assert.fail(message);
                alerts.push(message);
            },
        },
    );
    const { map, styleReady } = api.createMap();
    map.emit('style.load');
    await styleReady;
    t.after(() => userTracking.stop());
    if (!cold) {
        api.startBackgroundUserTracking(map);
        watches[0].position(fix(time));
        watches[0].position({ ...fix(time + 100), longitude: 4, accuracy: 51 });
        frames.step(225);
        assert.deepEqual(markers, [2, 3]);
    }
    return {
        api, map, frames, time, watches, cleared, markers, gps, alerts, document, userTracking, requestUserPosition,
        camera: controls[0].cameraController,
        button: controls[1].button,
        recenter() {
            const camera = controls[0].cameraController;
            const wasIdle = !controls[1].button.disabled;
            const needsFix = !userTracking.isUsableGpsPosition(camera.getLastGpsPosition(), userTracking.STANDARD_GPS_POSITION_POLICY);
            const action = controls[1].button.click();
            if (wasIdle && needsFix && !deferRecenter && !api.isNavigationActive) watches.at(-1).position(recenterFix);
            return action;
        },
        selectStation: (station) => stationListeners.forEach((listener) => listener(station)),
    };
}

test('localisation à froid : attend un fix à 15 m après un premier fix à 120 m', async (t) => {
    const { recenter, map, watches, cleared, gps, alerts, button, time } =
        await setupBackgroundWatch(t, { cold: true, deferRecenter: true, captureAlerts: true });
    let now = time + 3_000;
    t.mock.method(Date, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const action = recenter();
    assert.equal(watches.length, 1);
    assert.equal(gps.length, 0);
    now += 100;
    t.mock.timers.tick(100);
    watches[0].position({ ...fix(now), accuracy: 120 });
    await Promise.resolve();
    assert.equal(button.disabled, true);
    assert.deepEqual(alerts, []);
    assert.deepEqual(map.moves, []);

    now += 800;
    t.mock.timers.tick(800);
    watches[0].position({ ...fix(now), longitude: 6, accuracy: 15 });
    await action;
    assert.deepEqual(map.moves.at(-1).center, [6, 48]);
    assert.deepEqual(cleared, [0]);
    assert.equal(watches.length, 2);
    assert.equal(button.disabled, false);
    assert.deepEqual(alerts, []);
});

test('localisation à froid : l’expiration libère le watch et restaure le bouton', async (t) => {
    const { recenter, map, watches, cleared, gps, alerts, button } =
        await setupBackgroundWatch(t, { cold: true, deferRecenter: true, captureAlerts: true });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(console, 'error', () => {});
    const action = recenter();
    t.mock.timers.tick(9_999);
    assert.equal(button['aria-busy'], 'true');
    assert.deepEqual(alerts, []);
    t.mock.timers.tick(1);
    await action;
    assert.match(alerts[0], /expiré/);
    assert.equal(gps.length, 0);
    assert.deepEqual(cleared, [0]);
    assert.deepEqual(map.moves, []);
    assert.equal(button.disabled, false);
    assert.equal(button['aria-busy'], 'false');
    assert.equal(button.textContent, '◎');
});

for (const newerUnusableFix of [false, true]) {
    test(`recentrage à 3 s : ${newerUnusableFix ? 'écarte le fix dépassé par la caméra' : 'accepte le fix à 57 m'}`, async (t) => {
        const { recenter, map, watches, time, button, markers, gps, cleared } =
            await setupBackgroundWatch(t, { deferRecenter: true });
        let now = time + 3_000;
        t.mock.method(Date, 'now', () => now);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const action = recenter();
        watches[0].position({ ...fix(now), longitude: 6, accuracy: 57 });
        if (newerUnusableFix) {
            now += 1;
            watches[0].position({ ...fix(now), longitude: 7, accuracy: 101 });
        }
        now = time + 6_000;
        t.mock.timers.tick(3_000);
        if (newerUnusableFix) {
            await Promise.resolve();
            assert.equal(button.disabled, true);
            assert.deepEqual(map.moves, []);
            watches[0].position({ ...fix(now), longitude: 8, accuracy: 57 });
        }
        await action;
        assert.deepEqual(map.moves.at(-1).center, [newerUnusableFix ? 8 : 6, 48]);
        assert.deepEqual(markers, [2, 3]);
        assert.equal(button.disabled, false);
        assert.equal(gps.length, 0);
        assert.equal(watches.length, 1);
        assert.deepEqual(cleared, []);
    });
}

test('recentrage de fond : réutilise un fix de 500 ms et conserve l’interpolation', async (t) => {
    const { recenter, map, frames, gps, markers, watches } = await setupBackgroundWatch(t);
    const point = { ...fix(Date.now() - 500), longitude: 7 };
    watches[0].position(point);

    await recenter();
    assert.deepEqual(map.moves.at(-1).center, [7, 48]);
    assert.equal(gps.length, 0);
    assert.deepEqual(markers, [2, 3]);
    frames.step(450);
    assert.equal(markers.at(-1), 5);
    map.endMovement();
    frames.step(675);
    assert.deepEqual(map.center, [7, 48]);
    assert.equal(markers.at(-1), 7);
    assert.equal(frames.pending, 0);
});

test('recentrage de fond : une ancienne cible visuelle et un GPS plus ancien ne déplacent pas la carte', async (t) => {
    const { recenter, map, frames, time, watches, markers, camera, button, alerts } =
        await setupBackgroundWatch(t, { deferRecenter: true, captureAlerts: true });
    frames.step(450);
    t.mock.method(Date, 'now', () => time + 183_100);
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const action = recenter();
    watches[0].position({ ...fix(time - 500), longitude: 8 });
    t.mock.timers.tick(10_000);
    await action;
    assert.deepEqual(map.moves, []);
    assert.deepEqual(markers, [2, 3, 4]);
    assert.equal(camera.isFollowing(), false);
    assert.equal(button.disabled, false);
    assert.match(alerts[0], /récente ou précise/);
});

for (const [speed, accuracy, expectedMs, label] of [
    [25 / 3.6, 5, 720, '25 km/h'],
    [40 / 3.6, 5, 500, '40 km/h'],
    [25 / 3.6, 26, 2_000, '25 km/h, imprécise'],
    [0, 5, 2_000, 'nulle'],
    [null, 5, 2_000, 'inconnue'],
    [undefined, 5, 2_000, 'absente'],
    [NaN, 5, 2_000, 'invalide'],
]) {
    test(`recentrage de fond : vitesse ponctuelle ${label}`, async (t) => {
        const { recenter, map, watches, time, camera } = await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
        const action = recenter();
        watches[0].position({ ...fix(time + 500), longitude: 2.3, speed, accuracy });
        await action;
        assert.equal(camera.getLastGpsPosition().speed, speed);
        assert.equal(map.movement.method, 'flyTo');
        assert.equal(map.movement.options.duration, expectedMs);
    });
}

for (const [age, accuracy, reuse] of [[10_000, 50, true], [10_001, 50, false], [500, 50.01, false]]) {
    test(`recentrage de fond : fix du watch âgé de ${age} ms, précision ${accuracy} m`, async (t) => {
        const { api, recenter, map, gps, watches, time, button } = await setupBackgroundWatch(t, { deferRecenter: true });
        const now = time + 3_000;
        t.mock.method(Date, 'now', () => now);
        api.stopBackgroundUserTracking();
        api.startBackgroundUserTracking(map);
        watches.at(-1).position({ ...fix(now - age), longitude: 7, accuracy });

        const action = recenter();
        if (!reuse) {
            assert.equal(button.disabled, true);
            watches.at(-1).position({ ...fix(now), longitude: 8 });
        }
        await action;
        assert.equal(gps.length, 0);
        assert.equal(watches.length, 2);
        assert.deepEqual(map.moves.at(-1).center, [reuse ? 7 : 8, 48]);
        assert.equal(button.disabled, false);
    });
}

for (const offset of [-1, 0, 1]) {
    test(`recentrage de fond : second fix du watch à ${offset} ms du premier avant la reprise`, async (t) => {
        const { recenter, map, gps, time, watches, markers, frames } =
            await setupBackgroundWatch(t, { deferRecenter: true });
        const action = recenter();
        const watched = { ...fix(time + 500), longitude: 7 };
        watches[0].position(watched);
        watches[0].position({ ...watched, timestamp: watched.timestamp + offset, longitude: 8 });
        await action;
        assert.equal(gps.length, 0);
        assert.deepEqual(map.moves.at(-1).center, [offset <= 0 ? 7 : 8, 48]);
        assert.deepEqual(markers, [2, 3]);
        assert.equal(frames.pending, 1);
    });
}

test('recentrage de fond : conserve un fix ponctuel déjà affiché qui dépasse le watch', async (t) => {
    const { api, recenter, map, gps, time, watches, markers, frames } = await setupBackgroundWatch(t);
    api.showUserMarker(map, { ...fix(time + 600), longitude: 8 });
    watches[0].position({ ...fix(time + 500), longitude: 7 });

    await recenter();
    assert.equal(gps.length, 0);
    assert.deepEqual(map.moves.at(-1).center, [8, 48]);
    assert.deepEqual(markers, [2, 3, 8]);
    map.endMovement();
    frames.step(675);
    assert.equal(frames.pending, 0);
});

test('recentrage de fond : un fix affiché plus récent mais inadmissible ne sert pas au cadrage', async (t) => {
    const { recenter, map, gps, time, alerts, watches, camera, markers } =
        await setupBackgroundWatch(t, { captureAlerts: true, deferRecenter: true });
    const action = recenter();
    watches[0].position({ ...fix(time + 500), longitude: 7, accuracy: 15 });
    watches[0].position({ ...fix(time + 600), longitude: 8, accuracy: 85 });
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(map.moves, []);
    assert.deepEqual(markers, [2, 3]);
    assert.equal(camera.isFollowing(), false);
    assert.deepEqual(alerts, []);
    watches[0].position({ ...fix(time + 900), longitude: 9, accuracy: 15 });
    await action;
    assert.equal(gps.length, 0);
    assert.deepEqual(map.moves.at(-1).center, [9, 48]);
    assert.deepEqual(markers, [2, 3]);
});

for (const [code, watchFix, expectedError] of [
    [3, true, null], [2, true, null], [3, false, /expiré/], [1, false, /refusée/],
]) {
    test(`recentrage de fond : erreur GPS ${code} avec ${watchFix ? 'un' : 'aucun'} nouveau fix du watch`, async (t) => {
        const { recenter, map, gps, time, watches, alerts, camera, markers, button } =
            await setupBackgroundWatch(t, { deferRecenter: true, captureAlerts: true });
        t.mock.timers.enable({ apis: ['setTimeout'] });
        t.mock.method(console, 'error', () => {});
        const action = recenter();
        watches[0].error({ code });
        if (watchFix) watches[0].position({ ...fix(time + 500), longitude: 7 });
        else if (code !== 1) t.mock.timers.tick(10_000);
        await action;
        assert.equal(gps.length, 0);
        assert.equal(button.disabled, false);
        assert.equal(camera.isFollowing(), !expectedError);
        assert.deepEqual(markers, [2, 3]);
        if (expectedError) {
            assert.match(alerts[0], expectedError);
            assert.deepEqual(map.moves, []);
        } else {
            assert.deepEqual(alerts, []);
            assert.deepEqual(map.moves.at(-1).center, [7, 48]);
        }
    });
}

test('le bouton recentre sans mouvement au bon zoom, puis corrige le zoom seul', async (t) => {
    const { recenter, map, frames, watches, time, camera, markers } =
        await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
    const atCenter = { ...fix(time + 500), heading: null };
    map.zoom = 17;
    const first = recenter();
    watches[0].position(atCenter);
    await first;
    assert.equal(camera.isFollowing(), true);
    assert.equal(markers.at(-1), atCenter.longitude);
    assert.deepEqual(map.moves, []);
    assert.equal(map.listenerCount('moveend'), 0);
    assert.equal(frames.pending, 0);

    map.zoom = 15;
    const second = recenter();
    await second;
    assert.equal(map.movement.method, 'easeTo');
    assert.equal(map.movement.options.duration, 500);
    map.endMovement();
    assert.equal(map.getZoom(), 17);
    assert.deepEqual(map.center, [atCenter.longitude, atCenter.latitude]);
    assert.equal(map.listenerCount('moveend'), 0);
});

for (const [label, longitude, screenPoint, expected] of [
    ['proche et visible', 2.00005, { x: 150, y: 200 }, 'easeTo'],
    ['proche derrière le bord gauche', 2.00005, { x: -1, y: 200 }, 'flyTo'],
    ['proche sous le bord inférieur', 2.00005, { x: 150, y: 845 }, 'flyTo'],
    ['lointaine', 2.3, { x: 150, y: 200 }, 'flyTo'],
]) {
    test(`recentrage volontaire vers une cible ${label}`, async (t) => {
        const { recenter, watches, time, map, frames } = await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
        map.project = () => screenPoint;
        const far = longitude > 2.1;
        if (far) {
            map.pitch = 55;
            map.emit('pitch');
        }
        const point = { ...fix(time + 500), longitude, heading: null, speed: 0 };
        const action = recenter();
        watches[0].position(point);
        await action;
        const { method, options } = map.movement;
        assert.equal(method, expected);
        assert.equal(options.essential, false);
        assert.equal(options.zoom, far ? 17.5 : 17);
        assert.equal(options.pitch, far ? 55 : 0);
        assert.equal(options.bearing, undefined);
        assert.equal(options.padding, undefined);
        assert.equal(options.maxDuration, undefined);
        assert.ok(far ? options.duration === 2_000 : options.duration > 320 && options.duration < 1_000);
        map.endMovement();
        frames.step(2_250);
        assert.deepEqual(map.center, [longitude, 48]);
        assert.equal(map.getBearing(), 90);
        assert.equal(map.listenerCount('moveend'), 0);
        assert.equal(frames.pending, 0);
    });
}

for (const longitude of [2.00005, 2.3]) {
    test(`le recentrage volontaire à ${longitude} respecte la réduction des animations`, async (t) => {
        const { recenter, watches, time, map, camera, frames } =
            await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
        map.reducedMotion = true;
        const action = recenter();
        watches[0].position({ ...fix(time + 500), longitude, speed: 0, heading: null });
        await action;
        assert.equal(map.moves.length, 1);
        assert.equal(map.movement, null);
        assert.equal(camera.isFollowing(), true);
        assert.deepEqual(map.center, [longitude, 48]);
        assert.equal(map.listenerCount('moveend'), 0);
        frames.step(250);
        assert.equal(frames.pending, 0);
    });
}

test('changer de vue pendant un vol conserve le cadrage atteint et suspend le suivi', async (t) => {
    const { recenter, map, frames, time, watches, markers, camera } = await setupBackgroundWatch(t);
    await recenter();
    assert.equal(map.movement.method, 'flyTo');
    const flightCenter = [4, 48];
    map.center = flightCenter;
    watches[0].position({ ...fix(time + 600), longitude: 7 });

    const view = camera.setView();
    assert.equal(map.movement.method, 'easeTo');
    assert.equal(map.movement.options.duration, 700);
    assert.equal(camera.isFollowing(), false);
    map.endMovement();
    assert.equal(await view, true);
    frames.step(675);
    assert.deepEqual(map.center, flightCenter);
    assert.equal(markers.at(-1), 7);
    assert.equal(map.jumps.length, 0);
    assert.equal(map.listenerCount('moveend'), 0);
    assert.equal(frames.pending, 0);
});

test('un arrêt natif du vol au même pitch ne relance pas le suivi', async (t) => {
    const { recenter, map, frames, time, watches, markers, camera } = await setupBackgroundWatch(t);
    await recenter();
    assert.equal(map.movement.method, 'flyTo');
    watches[0].position({ ...fix(time + 600), longitude: 7 });

    map.stop();
    frames.step(675);
    assert.equal(camera.isFollowing(), false);
    assert.equal(markers.at(-1), 7);
    assert.equal(map.jumps.length, 0);
    assert.equal(map.listenerCount('moveend'), 0);
    assert.equal(frames.pending, 0);
});

test('un second clic remplace le vol, la saisie seule le laisse avancer, la station prend la main', async (t) => {
    const app = await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
    const { recenter, watches, time, map, camera, frames } = app;
    const { input } = await setupSearch(app);
    const first = recenter();
    watches[0].position({ ...fix(time + 500), longitude: 2.2 });
    await first;
    const oldTransition = map.movement.eventData;
    watches[1].position({ ...fix(time + 600), longitude: 2.3 });
    const second = recenter();
    await second;
    map.emit('moveend', oldTransition);
    assert.equal(map.listenerCount('moveend'), 1);
    assert.equal(camera.isFollowing(), true);
    assert.deepEqual(map.movement.options.center, [2.3, 48]);

    input.value = '';
    input.dispatchEvent(new Event('input'));
    assert.equal(map.movement.method, 'flyTo');
    app.selectStation({ id: 8 });
    assert.equal(map.movement, null);
    assert.equal(camera.isFollowing(), false);
    assert.equal(map.listenerCount('moveend'), 0);
    frames.step(250);
    assert.equal(map.jumps.length, 0);
    frames.step(450);
    assert.equal(frames.pending, 0);
});

test('la vitesse GPS fiable raccourcit le vol sans le relancer sur les nouveaux fixes', async (t) => {
    const { recenter, map, time, watches, markers, frames } =
        await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
    const speed = 25 / 3.6;
    const inaccurate = { ...fix(time + 500), longitude: 2.3, speed, accuracy: 26 };
    const first = recenter();
    watches[0].position(inaccurate);
    await first;
    assert.equal(map.movement.options.duration, 2_000);
    const moving = { ...inaccurate, timestamp: time + 600, accuracy: 5 };
    watches[1].position(moving);
    const second = recenter();
    await second;
    assert.equal(map.movement.options.duration, 720);
    watches[1].position({ ...moving, longitude: 2.30002, timestamp: time + 700 });
    frames.step(450);
    watches[1].position({ ...moving, longitude: 2.30004, timestamp: time + 800 });
    frames.step(675);
    assert.ok(markers.at(-1) > 2.30002);
    assert.equal(map.moves.length, 2);
    assert.equal(map.jumps.length, 0);
    map.endMovement();
    frames.step(925);
    assert.deepEqual(map.center, [markers.at(-1), 48]);
    assert.equal(map.listenerCount('moveend'), 0);
    assert.equal(frames.pending, 0);
});

test('recentrage actif sans acquisition avec une projection récente', async (t) => {
    const { api, map, gps, time, markers, camera, recenter } =
        await setupBackgroundWatch(t, { deferRecenter: true });
    api.setNavigationActive(true, null, 'bicycle', map);
    const raw = { ...fix(time + 500), longitude: 2.001 };
    assert.equal(api.updateNavigationPosition(map, raw, { ...raw, longitude: 2.002 }), true);
    map.emit('touchstart');

    await recenter();

    assert.deepEqual(map.moves.at(-1)?.center, [2.002, 48]);
    assert.equal(gps.length, 0);
    assert.equal(camera.isFollowing(), true);
    assert.equal(markers.at(-1), 2.002);
    assert.equal(map.movement.options.essential, false);
    map.endMovement();
});

test('recentrage actif en attente du premier fix malgré un suivi suspendu', async (t) => {
    const { api, map, frames, gps, time, markers, camera, recenter, button } =
        await setupBackgroundWatch(t, { deferRecenter: true });
    api.setNavigationActive(true, null, 'pedestrian', map);
    map.emit('touchstart');

    await recenter();
    assert.deepEqual(map.moves, []);
    assert.equal(camera.isFollowing(), false);
    assert.equal(button.disabled, false);
    assert.equal(api.updateNavigationPosition(map, fix(time - 27_000), fix(time - 27_000)), false);

    const raw = { ...fix(time + 500), longitude: 2.001 };
    assert.equal(api.updateNavigationPosition(map, raw, { ...raw, longitude: 2.002 }), true);
    assert.deepEqual(map.moves.at(-1)?.center, [2.002, 48]);
    assert.equal(gps.length, 0);
    assert.equal(camera.isFollowing(), true);
    assert.equal(markers.at(-1), 2.002);
    map.endMovement();
    frames.step(800);
    assert.equal(frames.pending, 0);
    assert.equal(map.listenerCount('moveend'), 0);
});

for (const mode of ['bicycle', 'pedestrian']) {
    test(`recentrage GPS en navigation ${mode} : le fix courant conserve la projection et son interpolation`, async (t) => {
        const { api, map, frames, time, gps, camera, markers, recenter } =
            await setupBackgroundWatch(t, { deferRecenter: true });
        map.pitch = 55;
        map.emit('pitch');
        const initial = { ...fix(time + 500), heading: 90 };
        api.setNavigationActive(true, initial, mode, map);
        const current = { ...initial, longitude: 2.001, timestamp: time + 1_500 };
        const projected = { ...current, longitude: 2.0015 };
        assert.equal(api.updateNavigationPosition(map, current, projected), true);
        frames.step(325);
        const lastShown = markers.at(-1);
        const count = markers.length;
        const cameraUpdates = map.jumps.length;
        await recenter();

        assert.equal(gps.length, 0);
        assert.deepEqual(map.moves.at(-1).center, [lastShown, 48]);
        assert.equal(map.movement.options.zoom, 17.5);
        assert.equal(map.movement.options.pitch, 55);
        assert.equal(map.movement.options.duration, 500);
        assert.equal(markers.length, count);
        assert.equal(frames.pending, 1);
        frames.step(575);
        assert.ok(markers.at(-1) > lastShown);
        assert.equal(map.jumps.length, cameraUpdates);
        frames.step(1_225);
        assert.equal(markers.at(-1), projected.longitude);
        map.endMovement();
        frames.step(1_250);
        assert.deepEqual(map.center, [projected.longitude, 48]);
        assert.equal(frames.pending, 0);

        // Le prochain passage au vélo doit retrouver le dernier GPS brut et son cap.
        camera.setNavigationMode('pedestrian');
        assert.equal(camera.setNavigationMode('bicycle'), 90);
    });
}

for (const [label, offset] of [['dépassé', -1_000], ['à timestamp identique', 0], ['plus récent', 100]]) {
    test(`commande caméra en navigation : fix ${label} après convergence`, async (t) => {
        const { api, map, frames, time, camera, markers } = await setupBackgroundWatch(t);
        const current = { ...fix(time + 1_000), longitude: 2.001 };
        const projected = { ...current, longitude: 2.002 };
        api.setNavigationActive(true, null, 'bicycle', map);
        assert.equal(api.updateNavigationPosition(map, current, projected), true);
        const previousCount = markers.length;
        const acquired = { ...current, longitude: 2.003, timestamp: current.timestamp + offset };
        const movement = camera.recenter(acquired, undefined, { voluntary: true });
        const expected = offset > 0 ? acquired.longitude : projected.longitude;
        assert.deepEqual(map.moves.at(-1).center, [expected, 48]);
        assert.equal(markers.at(-1), expected);
        assert.equal(markers.length, previousCount + (offset > 0 ? 1 : 0));
        map.endMovement();
        assert.equal(await movement, true);
        frames.step(725);
        assert.equal(frames.pending, 0);
    });
}

test('recentrage actif : des fixes invalides laissent expirer l’attente sans reprendre le suivi', async (t) => {
    const { api, map, gps, markers, recenter, button, camera, frames, alerts } =
        await setupBackgroundWatch(t, { deferRecenter: true, captureAlerts: true });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    api.setNavigationActive(true, null, 'bicycle', map);
    const before = markers.slice();
    await recenter();
    for (const point of [fix(Date.now() - 11_000), { ...fix(), longitude: 181 }]) {
        assert.equal(api.updateNavigationPosition(map, point, point), false);
        assert.deepEqual(map.moves, []);
        assert.deepEqual(markers, before);
    }
    assert.equal(button.disabled, false);
    t.mock.timers.tick(9_999);
    assert.deepEqual(alerts, []);
    t.mock.timers.tick(1);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /Aucun relevé GPS récent/);
    const lateFix = fix();
    assert.equal(api.updateNavigationPosition(map, lateFix, lateFix), true);
    assert.equal(camera.isFollowing(), false);
    assert.equal(gps.length, 0);
    assert.equal(frames.pending, 0);
    assert.deepEqual(map.moves, []);
    assert.equal(map.listenerCount('moveend'), 0);
});

test('recentrage actif : un fix périmé attend le watch et préserve le déplacement du marqueur', async (t) => {
    const { api, map, frames, gps, time, markers, camera, recenter } =
        await setupBackgroundWatch(t, { deferRecenter: true });
    const raw = { ...fix(time + 500), longitude: 2.001 };
    const projected = { ...raw, longitude: 2.0015 };
    api.setNavigationActive(true, null, 'bicycle', map);
    assert.equal(api.updateNavigationPosition(map, raw, projected), true);
    t.mock.method(Date, 'now', () => raw.timestamp + 10_001);

    await recenter();
    assert.deepEqual(map.moves, []);
    assert.equal(camera.isFollowing(), false);

    const next = { ...raw, longitude: 2.002, timestamp: Date.now() };
    const target = { ...next, longitude: 2.0025 };
    const count = markers.length;
    assert.equal(api.updateNavigationPosition(map, next, target), true);
    assert.equal(markers.length, count);
    assert.deepEqual(map.moves.at(-1).center, [projected.longitude, 48]);
    assert.equal(frames.pending, 1);
    frames.step(825);
    assert.ok(markers.at(-1) > projected.longitude && markers.at(-1) < target.longitude);
    map.endMovement();
    frames.step(1_425);
    assert.deepEqual(map.center, [target.longitude, 48]);
    assert.equal(markers.at(-1), target.longitude);
    assert.equal(frames.pending, 0);
    assert.equal(map.listenerCount('moveend'), 0);
    assert.equal(gps.length, 0);
});

for (const action of ['geste', 'recherche', 'station', 'arrêt', 'nouvelle session', 'bascule 2D/3D']) {
    test(`recentrage actif : ${action} annule la demande en attente d’un fix`, async (t) => {
        const app = await setupBackgroundWatch(t, { deferRecenter: true, captureAlerts: true });
        const { api, map, frames, time, camera, alerts, recenter } = app;
        t.mock.timers.enable({ apis: ['setTimeout'] });
        api.setNavigationActive(true, null, 'bicycle', map);
        api.stopBackgroundUserTracking();
        await recenter();

        if (action === 'geste') {
            map.emit('touchstart');
        } else if (action === 'recherche') {
            const { input } = await setupSearch(app);
            input.value = '';
            input.dispatchEvent(new Event('input'));
        } else if (action === 'station') {
            app.selectStation({ id: 8 });
        } else if (action === 'bascule 2D/3D') {
            const switching = camera.setView();
            map.endMovement();
            await switching;
        } else if (action === 'arrêt') {
            api.clearNavigationMap(map);
        } else {
            api.setNavigationActive(true, null, 'pedestrian', map);
        }

        const moves = map.moves.length;
        const raw = { ...fix(time + 500), longitude: 2.001 };
        assert.equal(api.updateNavigationPosition(map, raw, { ...raw, longitude: 2.002 }), action !== 'arrêt');
        t.mock.timers.tick(10_000);
        assert.equal(map.moves.length, moves);
        assert.equal(camera.isFollowing(), false);
        assert.deepEqual(alerts, []);
        assert.equal(frames.pending, 0);
        assert.equal(map.listenerCount('moveend'), 0);
    });
}

test('recentrage actif : un second clic renouvelle l’attente sans doubler le mouvement', async (t) => {
    const { api, map, frames, time, alerts, gps, button, recenter } =
        await setupBackgroundWatch(t, { deferRecenter: true, captureAlerts: true });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    api.setNavigationActive(true, null, 'bicycle', map);
    map.reducedMotion = true;
    await recenter();
    assert.equal(button.disabled, false);
    t.mock.timers.tick(5_000);
    await recenter();
    t.mock.timers.tick(5_000);
    assert.deepEqual(alerts, []);

    const raw = { ...fix(time + 500), longitude: 2.001 };
    const displayed = { ...raw, longitude: 2.002 };
    assert.equal(api.updateNavigationPosition(map, raw, displayed), true);
    assert.equal(map.moves.length, 1);
    assert.equal(map.moves[0].essential, false);
    assert.equal(map.movement, null);
    assert.deepEqual(map.center, [displayed.longitude, 48]);
    frames.step(250);
    assert.equal(frames.pending, 0);
    assert.equal(map.listenerCount('moveend'), 0);
    t.mock.timers.tick(10_000);
    assert.deepEqual(alerts, []);
    assert.equal(gps.length, 0);
});

for (const context of ['geste', 'station', 'navigation', 'navigation arrêtée']) {
    test(`un recentrage GPS différé ne reprend pas la main après ${context}`, async (t) => {
        const app = await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
        const { api, map, camera, watches, cleared, markers, frames, button, time } = app;
        const recentering = app.recenter();
        if (context === 'geste') {
            map.emit('touchstart');
        } else if (context === 'station') {
            app.selectStation({ id: 8 });
        } else {
            api.setNavigationActive(true, null, 'bicycle', map);
            api.stopBackgroundUserTracking();
            if (context === 'navigation arrêtée') api.clearNavigationMap(map);
        }
        await recentering;
        watches[0].position(fix(time));
        assert.deepEqual(map.moves, []);
        assert.deepEqual(markers, []);
        assert.equal(camera.isFollowing(), false);
        assert.equal(watches.length, 1);
        assert.deepEqual(cleared, [0]);
        assert.equal(button.disabled, false);
        assert.equal(button['aria-busy'], 'false');
        frames.step(450);
        assert.equal(frames.pending, 0);
    });
}

async function setupSearch(app) {
    const { api, map, document, userTracking } = app;
    const input = new EventTarget();
    const locationButton = new EventTarget();
    const results = Object.assign(new EventTarget(), { style: {} });
    document.getElementById = (id) => ({
        'map-search-input': input,
        'map-search-results': results,
        'map-search-location': locationButton,
    })[id];
    const flyTo = map.flyTo.bind(map);
    map.flyTo = (options, eventData) => {
        if (eventData?.cameraTransition) flyTo(options, eventData);
        else map.flight = options;
    };
    const searchBody = searchSource.slice(searchSource.indexOf('const NEARBY_POSITION_POLICY'));
    const initSearch = runInNewContext(`${searchBody.replace('export async function', 'async function')}\ninitSearch`, {
        ...api, document, window: {}, Event, AbortController, clearTimeout, setTimeout,
        get isNavigationActive() { return api.isNavigationActive; },
        getRecentUserPosition: userTracking.getRecentUserPosition,
        waitForRecentUserPosition: userTracking.waitForRecentUserPosition,
        Fuse: class {},
        subscribeToDisplayMode() {},
        subscribeToSelectedStation() {},
        loadGeographicData: async () => ({ communes: {}, arrondissementsWithStationCount: { features: [] } }),
        findNearbyStations: () => [],
        renderSearchResults() { results.innerHTML = 'Votre position'; return []; },
    });
    await initSearch(map);
    return { input, locationButton, results };
}

for (const [mode, interpolate] of [['pedestrian', false], ['bicycle', true]]) {
    test(`« Autour de moi » garde la projection en navigation ${mode} et conserve son cadrage`, async (t) => {
        const app = await setupBackgroundWatch(t, { deferRecenter: true });
        const { api, map, frames, gps, time, markers, camera } = app;
        const { locationButton, results } = await setupSearch(app);
        api.setNavigationActive(true, null, mode, map);
        api.stopBackgroundUserTracking();
        let raw = { ...fix(time + 1_000), longitude: 2.001 };
        const projected = { ...raw, longitude: 2.0015 };
        assert.equal(api.updateNavigationPosition(map, raw, projected), true);
        assert.equal(markers.at(-1), projected.longitude);

        if (interpolate) {
            raw = { ...raw, timestamp: time + 1_500, longitude: 2.002 };
            assert.equal(api.updateNavigationPosition(map, raw, { ...raw, longitude: 2.0025 }), true);
            frames.step(475);
            assert.equal(markers.at(-1), 2.002);
        }

        const beforeSearch = markers.slice();
        const heading = camera.getNavigationOrientationHeading();
        locationButton.dispatchEvent(new Event('click'));
        const point = { ...raw, longitude: 2.003, timestamp: raw.timestamp + (interpolate ? 100 : -100) };
        gps[0].resolve(point);
        await new Promise(setImmediate);

        assert.equal(results.innerHTML, 'Votre position');
        assert.deepEqual(Array.from(map.flight.center), [point.longitude, point.latitude]);
        assert.equal(map.flight.zoom, 15);
        assert.deepEqual(markers, beforeSearch);
        assert.equal(camera.getLastGpsPosition(), raw);
        assert.equal(camera.getNavigationOrientationHeading(), heading);
        assert.equal(frames.pending, interpolate ? 1 : 0);
        if (interpolate) {
            frames.step(725);
            assert.equal(markers.at(-1), 2.0025);
            assert.equal(frames.pending, 0);
        }
    });
}

test('« Autour de moi » nettoie son watch temporaire si la navigation démarre avant le fix', async (t) => {
    const app = await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
    const { api, map, watches, cleared, gps, time, markers } = app;
    const { locationButton, results } = await setupSearch(app);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    locationButton.dispatchEvent(new Event('click'));
    watches[0].position({ ...fix(time), accuracy: 57 });

    api.setNavigationActive(true, null, 'bicycle', map);
    api.stopBackgroundUserTracking();
    const raw = { ...fix(time + 1_000), longitude: 2.001 };
    assert.equal(api.updateNavigationPosition(map, raw, { ...raw, longitude: 2.0015 }), true);
    assert.deepEqual(cleared, [0]);
    watches[0].position({ ...raw, longitude: 2.003, timestamp: time + 1_100 });
    t.mock.timers.tick(10_000);
    await new Promise(setImmediate);

    assert.equal(results.innerHTML, '');
    assert.equal(locationButton.disabled, false);
    assert.equal(map.flight, undefined);
    assert.deepEqual(markers, [2.0015]);
    assert.equal(gps.length, 0);
});

test('« Autour de moi » garde un résultat GPS déjà choisi si la navigation démarre avant le rendu', async (t) => {
    const app = await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
    const { api, map, watches, cleared, time, markers } = app;
    const { locationButton, results } = await setupSearch(app);
    locationButton.dispatchEvent(new Event('click'));
    watches[0].position({ ...fix(time + 100), longitude: 2.003 });
    api.setNavigationActive(true, null, 'bicycle', map);
    api.stopBackgroundUserTracking();
    const raw = { ...fix(time + 1_000), longitude: 2.001 };
    assert.equal(api.updateNavigationPosition(map, raw, { ...raw, longitude: 2.0015 }), true);
    await new Promise(setImmediate);
    assert.equal(results.innerHTML, 'Votre position');
    assert.equal(locationButton.disabled, false);
    assert.equal(map.flight, undefined);
    assert.deepEqual(markers, [2.0015]);
    assert.deepEqual(cleared, [0]);
});

test('la recherche textuelle rend obsolète le recentrage encore en attente du GPS', async (t) => {
    const app = await setupBackgroundWatch(t, { deferRecenter: true });
    const { input } = await setupSearch(app);
    const { map, recenter, button } = app;
    const recentering = recenter();
    input.value = '';
    input.dispatchEvent(new Event('input'));
    await recentering;
    assert.deepEqual(map.moves, []);
    assert.equal(button.disabled, false);
});

for (const recenterFirst of [true, false]) {
    test(`GPS simultanés : priorité caméra ${recenterFirst ? 'à la recherche de proximité' : 'au recentrage'}`, async (t) => {
        const app = await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
        const { locationButton, results } = await setupSearch(app);
        const search = () => locationButton.dispatchEvent(new Event('click'));
        const { watches, cleared, gps, map, time, recenter } = app;
        if (!recenterFirst) search();
        const recentering = recenter();
        if (recenterFirst) search();
        const latest = { ...fix(time + 600), longitude: 7 };
        await new Promise(setImmediate);
        assert.equal(watches.length, 1);
        watches[0].position(latest);
        await recentering;
        await new Promise(setImmediate);
        assert.equal(results.innerHTML, 'Votre position');
        assert.equal(gps.length, 0);
        assert.deepEqual(cleared, [0]);
        if (recenterFirst) {
            assert.deepEqual(map.moves, []);
            assert.deepEqual(Array.from(map.flight.center), [7, 48]);
        } else {
            assert.equal(map.moves.length, 1);
            assert.deepEqual(map.moves[0].center, [7, 48]);
            assert.equal(map.flight, undefined);
        }
    });
}

test('les deux intentions partagent la source et gardent leurs seuils lors du passage au watch permanent', async (t) => {
    const app = await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
    const { locationButton, results } = await setupSearch(app);
    const { watches, cleared, gps, map, recenter, time } = app;
    const now = time + 3_000;
    t.mock.method(Date, 'now', () => now);
    locationButton.dispatchEvent(new Event('click'));
    const recentering = recenter();
    assert.equal(watches.length, 1);
    watches[0].position({ ...fix(now - 7_500), longitude: 7 });
    await recentering;
    assert.equal(locationButton.disabled, true);
    assert.match(results.innerHTML, /Recherche de votre position/);
    assert.deepEqual(map.moves[0].center, [7, 48]);
    assert.equal(watches.length, 2);
    assert.deepEqual(cleared, [0]);

    watches[0].position({ ...fix(now - 500), longitude: 8 });
    await new Promise(setImmediate);
    assert.equal(locationButton.disabled, true);
    watches[1].position({ ...fix(now - 400), longitude: 9 });
    await new Promise(setImmediate);
    assert.equal(results.innerHTML, 'Votre position');
    assert.equal(locationButton.disabled, false);
    assert.equal(map.flight, undefined);
    assert.equal(gps.length, 0);
    assert.deepEqual(cleared, [0]);
});

test('le bouton ignore un second clic pendant le GPS et peut être réutilisé après un rejet obsolète', async (t) => {
    const { button, gps, watches, cleared, recenter, map, camera, time } =
        await setupBackgroundWatch(t, { deferRecenter: true, cold: true });
    const pending = recenter();
    assert.equal(button.disabled, true);
    const duplicate = recenter();
    await duplicate;
    assert.equal(watches.length, 1);
    assert.equal(button['aria-busy'], 'true');
    assert.equal(button.textContent, '…');
    map.emit('touchstart');
    await pending;
    assert.equal(button.disabled, false);
    assert.equal(camera.isFollowing(), false);
    const retry = recenter();
    watches[0].error({ code: 1 });
    watches[0].position(fix(time));
    await Promise.resolve();
    assert.equal(button.disabled, true);
    watches[1].position({ ...fix(time + 500), longitude: 6 });
    await retry;
    assert.equal(camera.isFollowing(), true);
    assert.equal(map.moves.length, 1);
    assert.deepEqual(cleared, [0, 0]);
    assert.equal(gps.length, 0);
    assert.equal(button['aria-busy'], 'false');
    assert.equal(button.textContent, '◎');
});

test('fond : un geste arrête le recentrage engagé, puis un nouveau clic reprend le suivi', async (t) => {
    const { recenter, map, camera, frames, time, watches, markers } = await setupBackgroundWatch(t);
    await recenter();
    map.emit('wheel');
    assert.equal(map.movement, null);
    assert.equal(camera.isFollowing(), false);
    watches[0].position({ ...fix(time + 600), longitude: 7 });
    frames.step(675);
    assert.equal(markers.at(-1), 7);
    assert.equal(map.jumps.length, 0);
    await recenter();
    map.endMovement();
    frames.step(700);
    assert.equal(camera.isFollowing(), true);
    assert.deepEqual(map.center, [7, 48]);
    assert.equal(frames.pending, 0);
});

for (const [label, following, in3D] of [
    ['suivi actif en 2D', true, false],
    ['suivi suspendu', false, false],
    ['suivi actif en 3D, sous le seuil', true, true],
]) {
    test(`arrêt de navigation : passage au GPS brut, ${label}`, async (t) => {
        const { api, map, camera, frames, time, watches, markers } = await setupBackgroundWatch(t);
        const noop = () => {};
        const raw = { ...fix(time + 200), longitude: in3D ? 2.00202 : 2.003, heading: null };
        const projected = { ...raw, longitude: 2.002 };
        if (in3D) {
            map.pitch = 55;
            map.emit('pitch');
            assert.ok(calculateDistanceBetweenCoordinates([projected.longitude, 48], [raw.longitude, 48]) < 3);
        }
        let navFix;
        const session = new NavigationSession({
            navigationEngine: {
                getNavigationMode: () => 'pedestrian',
                setNavigationRoute: noop, stopNavigationProcessing: noop,
                beginRouteReplacement: noop, cancelRouteReplacement: noop, commitRouteReplacement: noop,
                updateNavigationProgress: (position) => api.updateNavigationPosition(map, position, projected),
            },
            gps: {
                requestPosition: noop, clearWatch: noop,
                startWatchingPosition(callback) { navFix = callback; return 1; },
            },
            mapEffects: {
                setNavigationActive: (...args) => api.setNavigationActive(true, ...args, map),
                stopBackgroundTracking: api.stopBackgroundUserTracking,
                startBackgroundTracking: () => api.startBackgroundUserTracking(map),
                clearNavigation: () => api.clearNavigationMap(map),
                showUserPosition: (position) => api.showUserMarker(map, position),
                setUserFollowing: api.setUserFollowing,
                drawNavigationRoute: noop, clearPlannerRoutePreview: noop,
                setNavigationMode: noop, showNavigationDestination: noop,
            },
            compass: { activate: noop, stop: noop, reactivateIfEligible: noop },
            wakeLock: { start: noop, stop: noop },
        });
        const route = { segments: [{ mode: 'pedestrian', geometry: [[2, 48], [2.01, 48]], destination: { longitude: 2.01, latitude: 48 } }] };
        assert.equal(await session.start({ route }), true);
        navFix(raw);
        frames.step(575);
        assert.equal(markers.at(-1), projected.longitude);
        assert.deepEqual(map.center, [projected.longitude, 48]);
        if (!following) map.emit('touchstart');
        assert.equal(session.stop(), true);
        assert.equal(watches.length, 2);
        assert.equal(markers.at(-1), raw.longitude);
        assert.equal(camera.isFollowing(), following);
        frames.step(600);
        assert.deepEqual(map.center, [following && !in3D ? raw.longitude : projected.longitude, 48]);
        watches[1].position(raw);
        assert.equal(frames.pending, 0);
    });
}

test('fond : une écriture ponctuelle récente pendant le suivi laisse la caméra rejoindre le marqueur', async (t) => {
    const { api, map, camera, frames, time, markers, watches } = await setupBackgroundWatch(t);
    camera.setFollowing(true);
    watches[0].position({ ...fix(time + 200), longitude: 5 });
    frames.step(450);
    const newer = { ...fix(time + 300), longitude: 6 };
    api.showUserMarker(map, newer);
    frames.step(900);
    assert.equal(markers.at(-1), 6);
    assert.deepEqual(map.center, [6, 48]);
    assert.equal(frames.pending, 0);
});

test('fond : arrêt et reprise ignorent les callbacks tardifs, même avec le même identifiant GPS', async (t) => {
    const { api, map, frames, time, watches, cleared, markers } = await setupBackgroundWatch(t);
    const errors = t.mock.method(console, 'error', () => {});
    api.startBackgroundUserTracking(map);
    assert.equal(watches.length, 1);
    api.stopBackgroundUserTracking();
    api.stopBackgroundUserTracking();
    assert.deepEqual(cleared, [0]);
    assert.equal(frames.pending, 0);
    watches[0].position(fix(time + 200));
    api.startBackgroundUserTracking(map);
    watches[0].position(fix(time + 400));
    watches[0].error(new Error('ancien watch'));
    watches[1].position({ ...fix(time + 300), longitude: 8 });
    frames.step(900);
    assert.deepEqual(markers, [2, 3, 8]);
    assert.equal(errors.mock.callCount(), 0);
    assert.equal(frames.pending, 0);
});

test('fond : un arrêt pendant la bascule supprime la cible caméra en attente et le RAF', async (t) => {
    const { api, map, frames, time, watches, markers } = await setupBackgroundWatch(t);
    api.setUserFollowing(true);
    const transition = api.requestNavigation3DView();
    watches[0].position({ ...fix(time + 200), longitude: 9 });
    api.stopBackgroundUserTracking();
    map.endMovement();
    await transition;
    frames.step(900);
    assert.deepEqual(markers, [2, 3]);
    assert.equal(map.moves.length, 1);
    assert.equal(frames.pending, 0);
});

test('fond : une écriture ponctuelle ancienne préserve le marqueur, le RAF et la cible caméra en attente', async (t) => {
    const { api, map, frames, time, watches, markers } = await setupBackgroundWatch(t);
    api.setUserFollowing(true);
    const transition = api.requestNavigation3DView();
    watches[0].position({ ...fix(time + 300), longitude: 7 });
    api.showUserMarker(map, fix(time + 200));
    assert.deepEqual(markers, [2, 3]);
    assert.equal(frames.pending, 1);
    frames.step(450);
    assert.equal(markers.at(-1), 5);
    map.endMovement();
    await transition;
    assert.equal(map.jumps.length, 0);
    frames.step(675);
    assert.equal(markers.at(-1), 7);
    assert.deepEqual(map.center, [7, 48]);
    api.showUserMarker(map, fix(time + 200));
    assert.deepEqual(markers, [2, 3, 5, 7]);
});

test('fond : un GPS ponctuel dépassé pendant le recentrage laisse le marqueur rejoindre la dernière cible', async (t) => {
    const { map, frames, time, watches, markers, recenter } = await setupBackgroundWatch(t);
    const movement = recenter(); // Réponse ponctuelle à time + 500.
    watches[0].position({ ...fix(time + 600), longitude: 9 });
    await movement;
    assert.deepEqual(map.moves.at(-1).center, [9, 48]);
    assert.equal(map.moves.at(-1).zoom, 17);
    assert.deepEqual(markers, [2, 3]);
    frames.step(450);
    assert.equal(markers.at(-1), 6);
    frames.step(675);
    assert.equal(markers.at(-1), 9);
    assert.equal(frames.pending, 0);
    map.endMovement();
    await recenter();
    assert.deepEqual(map.moves.at(-1).center, [9, 48]);
    assert.equal(map.moves.length, 1);
    assert.equal(map.movement, null);
    watches[0].position({ ...fix(time + 700), longitude: 11 });
    frames.step(1_125);
    assert.deepEqual(map.center, [11, 48]);
});

test('fond : un timestamp absent ou invalide ne remplace pas un fix daté, une écriture à timestamp égal reste possible', async (t) => {
    const { api, map, frames, time, markers } = await setupBackgroundWatch(t);
    api.showUserMarker(map, position);
    for (const timestamp of [null, NaN, Infinity, 0, -1, Date.now() + 60_000]) {
        api.showUserMarker(map, fix(timestamp));
    }
    assert.deepEqual(markers, [2, 3]);
    assert.equal(frames.pending, 1);
    api.showUserMarker(map, { ...fix(time + 100), longitude: 4 });
    assert.deepEqual(markers, [2, 3, 4]);
    assert.equal(frames.pending, 0);
});

test('fond : le recentrage puis une écriture ponctuelle remplacent la cible sans retour en arrière', async (t) => {
    const { api, map, frames, time, watches, markers, recenter } = await setupBackgroundWatch(t, { cold: true });
    await recenter();
    assert.equal(watches.length, 2);
    assert.deepEqual(markers, [6]);
    assert.equal(frames.pending, 0);
    watches[1].position(fix(time + 400));
    assert.equal(frames.pending, 0);
    watches[1].position({ ...fix(time + 600), longitude: 8 });
    frames.step(225);
    assert.equal(markers.at(-1), 7);
    assert.equal(map.moves.length, 1);
    assert.equal(map.moves[0].zoom, 17);
    map.endMovement();
    api.showUserMarker(map, { ...fix(time + 700), longitude: 9 });
    frames.step(900);
    assert.equal(markers.at(-1), 9);
    watches[1].position({ ...fix(time + 800), longitude: 11 });
    frames.step(1_125);
    frames.step(1_350);
    assert.deepEqual(markers, [6, 7, 9, 10, 11]);
    assert.equal(frames.pending, 0);
});

test('fond → navigation → fond : l’arrêt tardif du watch préserve la projection en cours', async (t) => {
    const { api, map, frames, time, watches, markers } = await setupBackgroundWatch(t);
    api.setNavigationActive(true, fix(time), 'pedestrian', map);
    assert.equal(frames.pending, 0);
    watches[0].position(fix(time + 2_000));
    const raw = { ...fix(time + 1_000), longitude: 7 };
    assert.equal(api.updateNavigationPosition(map, raw, { ...raw, longitude: 6 }), true);
    api.stopBackgroundUserTracking();
    frames.step(400);
    assert.equal(markers.at(-1), 4);
    frames.step(575);
    assert.equal(markers.at(-1), 6);
    api.clearNavigationMap(map);
    api.showUserMarker(map, raw);
    api.startBackgroundUserTracking(map);
    watches[0].position(fix(time + 2_000));
    watches[1].position({ ...fix(time + 1_500), longitude: 9 });
    frames.step(800);
    frames.step(1_025);
    assert.deepEqual(markers, [2, 3, 4, 6, 7, 8, 9]);
    assert.equal(frames.pending, 0);
});
