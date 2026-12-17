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
    bearing = 90;
    center = [position.longitude, position.latitude];
    moves = [];
    jumps = [];
    movement = null;
    canvas = { addEventListener() {}, ownerDocument: { addEventListener() {} } };

    getPitch() { return this.pitch; }
    getBearing() { return this.bearing; }
    getCenter() { return LngLat.convert(this.center); }
    getCanvasContainer() { return this.canvas; }

    easeTo(options, eventData = {}) {
        this.stop();
        this.moves.push(options);
        this.movement = { options, eventData };
        this.emit('movestart', eventData);
    }

    jumpTo(options, eventData) {
        this.stop();
        this.jumps.push(options);
        this.center = options.center;
        this.bearing = options.bearing;
        this.emit('movestart', eventData);
    }

    endMovement(pitch = this.movement.options.pitch) {
        const { options } = this.movement;
        this.pitch = pitch;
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
        onNavigationPositionFrame: (position) => markerPositions.push(position),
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
    const manualRecenter = camera.recenter({ longitude: 3, latitude: 49 });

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
        requestUserPosition: async () => position,
        getCameraController: () => camera, prepareBackgroundCompass: () => undefined,
        showUserMarker() {}, startBackgroundUserTracking() {},
        recenterOnUser: (_, fix) => camera.recenter(fix),
    });
    const control = new RecenterControl();
    control.onAdd(map);
    await control.button.click();

    assert.equal(camera.isFollowing(), true);
    assert.equal(map.moves.length, 1);
    assert.equal(map.moves[0].zoom, 17.5);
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

        const secondsToRun = startIn3D ? 2 : 1;
        for (let second = 1; second <= secondsToRun; second++) {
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
        if (startIn3D) assert.ok(map.getBearing() > 90);
    });
}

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
    test(`suivi de fond en ${view} à ${meters} m avec un ${headingLabel}`, () => {
        const { map, camera, session } = setup({ startIn3D: view === '3D' });
        session.active = false;
        map.center = [0, 0];
        // À l’équateur, cet écart de longitude produit exactement 3 m pour le cas limite.
        const longitude = meters * 180 / (Math.PI * 6_371_000);
        const target = [longitude, 0];
        if (meters === 3) {
            assert.equal(calculateDistanceBetweenCoordinates(map.getCenter().toArray(), target), 3);
        }

        camera.followPosition({ ...fix(), longitude, latitude: 0, heading });

        assert.deepEqual(map.moves.map(({ center }) => center), shouldMove ? [target] : []);
    });
}

test('pendant une bascule, seul le nettoyage GPS retire la position de fond en attente', async () => {
    const backgroundFix = { ...fix(), longitude: 2.001 };

    for (const clear of ['clearNavigationVisualPosition', 'clearPendingPosition']) {
        const { map, camera, session } = setup();
        session.active = false;
        const transition = camera.setView(true);
        camera.followPosition(backgroundFix);
        assert.equal(map.moves.length, 1);

        camera[clear]();
        map.endMovement();
        assert.equal(await transition, true);
        assert.equal(camera.isFollowing(), true);

        if (clear === 'clearNavigationVisualPosition') {
            assert.equal(map.moves.length, 2);
            assert.deepEqual(map.moves[1].center, [backgroundFix.longitude, backgroundFix.latitude]);
        } else {
            assert.equal(map.moves.length, 1);
        }
    }
});
