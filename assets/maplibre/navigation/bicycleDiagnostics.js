import { calculateDistanceBetweenCoordinates } from '../geography/geometry.js';

const GPS_INTERVALS_MS = [250, 500, 750, 1000, 1250, 1500, 2000, 3000, 5000];
const FRAME_INTERVALS_MS = [8, 12, 17, 25, 34, 50, 75, 100, 250];
const DISTANCES_METERS = [1, 2, 4, 8, 12, 16, 20];
const ANGLES_DEGREES = [1, 2, 5, 10, 20, 45, 90, 180];
const MOVING_SPEED_METERS_PER_SECOND = 0.8;
const LATE_FRAME_MS = 34;

function isMoving(speed) {
    return Number.isFinite(speed) && speed >= MOVING_SPEED_METERS_PER_SECOND;
}

function createSeries(bounds) {
    const histogram = new Uint32Array(bounds.length + 1);
    let count = 0;
    let sum = 0;
    let maximum = 0;

    return {
        add(value) {
            if (!Number.isFinite(value) || value < 0) return;
            count++;
            sum += value;
            maximum = Math.max(maximum, value);
            let index = 0;
            while (index < bounds.length && value > bounds[index]) index++;
            histogram[index]++;
        },
        get count() { return count; },
        get sum() { return sum; },
        get maximum() { return maximum; },
        describe(unit) {
            if (count === 0) return 'aucun intervalle ou échantillon';
            const rank = Math.ceil(count * 0.95);
            let cumulative = 0;
            let index = 0;
            while ((cumulative += histogram[index]) < rank) index++;
            const percentile = index === bounds.length
                ? `> ${bounds.at(-1)} ${unit}`
                : `≤ ${bounds[index]} ${unit}`;
            return `${count} · moy. ${(sum / count).toFixed(1)} ${unit} · p95 ${percentile} · max ${maximum.toFixed(1)} ${unit}`;
        },
    };
}

export function createBicycleDiagnostics({
    now = () => performance.now(),
    visible = true,
    onReport = () => {},
} = {}) {
    let result = null;
    let mode = null;
    let collecting = false;
    let startedAt = 0;
    let is3D = false;
    let following = false;
    let cameraAsset;

    // Horloges d'un bloc de collecte continu. Elles ne survivent pas à un
    // changement de visibilité ou de mode de déplacement.
    let previousCallbackAt;
    let previousGpsTimestamp;
    let previousProgressAt;
    let previousVisualFixAt;
    let previousProjection;
    let previousRafTime;
    let interpolationMoving = false;
    let movingInterpolationEndedAt;
    let markerHeading;

    function resetInterpolation() {
        interpolationMoving = false;
        movingInterpolationEndedAt = undefined;
        previousRafTime = undefined;
    }

    function accountCameraTime(time) {
        const duration = time - startedAt;
        result.duration += duration;
        if (following) result.following += duration;
        if (is3D) result.threeD += duration;
        startedAt = time;
    }

    function recordProgress() {
        if (!collecting) return;
        const time = now();
        result.progressCount++;
        if (previousProgressAt !== undefined) result.progress.add(time - previousProgressAt);
        previousProgressAt = time;
    }

    function syncCollection() {
        const next = visible && mode === 'bicycle';
        if (collecting === next) return;
        if (collecting) accountCameraTime(now());
        collecting = next;
        previousCallbackAt = undefined;
        previousGpsTimestamp = undefined;
        previousProgressAt = undefined;
        previousVisualFixAt = undefined;
        previousProjection = undefined;
        markerHeading = undefined;
        resetInterpolation();
        if (collecting) {
            result ??= {
                duration: 0,
                following: 0,
                threeD: 0,
                gpsCount: 0,
                progressCount: 0,
                visualCount: 0,
                reversedTimestamps: 0,
                projectionChanges: 0,
                lateFrames: 0,
                markerMoves: 0,
                markerRotations: 0,
                cameraMoves: 0,
                routeUpdates: 0,
                gps: createSeries(GPS_INTERVALS_MS),
                timestamps: createSeries(GPS_INTERVALS_MS),
                progress: createSeries(GPS_INTERVALS_MS),
                visual: createSeries(GPS_INTERVALS_MS),
                interpolations: createSeries(GPS_INTERVALS_MS),
                pauses: createSeries(GPS_INTERVALS_MS),
                projectionDistances: createSeries(DISTANCES_METERS),
                raf: createSeries(FRAME_INTERVALS_MS),
                angle: createSeries(ANGLES_DEGREES),
            };
            startedAt = now();
        }
    }

    function setMode(next) {
        mode = next;
        syncCollection();
    }

    function finish() {
        setMode(null);
        if (!result) return;

        const seconds = ms => (ms / 1000).toFixed(1) + ' s';
        const ms = value => value.toFixed(1) + ' ms';
        const lateRatio = result.raf.count === 0
            ? '—'
            : (100 * result.lateFrames / result.raf.count).toFixed(1) + ' %';
        const report = [
            'Vélib Tracker — Bilan vélo',
            ...(cameraAsset ? [`Code caméra : ${cameraAsset}`] : []),
            `Collecte vélo au premier plan : ${seconds(result.duration)}`,
            `Suivi caméra activé : ${seconds(result.following)} · désactivé : ${seconds(result.duration - result.following)}`,
            `Vue du contrôleur 2D : ${seconds(result.duration - result.threeD)} · 3D : ${seconds(result.threeD)}`,
            '',
            `Fixes reçus / progression acceptée / affichage accepté : ${result.gpsCount} / ${result.progressCount} / ${result.visualCount}`,
            `Intervalles des callbacks GPS : ${result.gps.describe('ms')}`,
            `Intervalles des timestamps GPS : ${result.timestamps.describe('ms')} · ordre inversé : ${result.reversedTimestamps}`,
            `Intervalles de progression : ${result.progress.describe('ms')}`,
            `Intervalles d’affichage : ${result.visual.describe('ms')}`,
            `Durées d’interpolation demandées : ${result.interpolations.describe('ms')}`,
            `Pauses en mouvement : ${result.pauses.count} · cumul ${ms(result.pauses.sum)} · max ${ms(result.pauses.maximum)}`,
            `Bascules brut ↔ projeté : ${result.projectionChanges} · écart projeté : ${result.projectionDistances.describe('m')}`,
            `Intervalles RAF en interpolation : ${result.raf.describe('ms')}`,
            `Intervalles RAF > ${LATE_FRAME_MS} ms : ${result.lateFrames}/${result.raf.count} (${lateRatio})`,
            `Écart flèche/caméra après mise à jour, en 3D suivie : ${result.angle.describe('°')}`,
            '',
            `Appels de l’application : setLngLat ${result.markerMoves} · setRotation ${result.markerRotations} · jumpTo ${result.cameraMoves} · setData ${result.routeUpdates}`,
        ].join('\n');
        result = null;
        onReport(report);
    }

    return {
        get collecting() { return collecting; },
        setCameraAsset(url) {
            cameraAsset = /^https?:/.test(url)
                ? new URL(url).pathname.match(/\/(cameraController-[\w-]{7,}\.js)$/)?.[1]
                : undefined;
        },
        setMode,
        finish,
        setVisible(next) {
            visible = next;
            syncCollection();
        },
        setCameraState(nextIs3D, nextFollowing) {
            if (nextIs3D === is3D && nextFollowing === following) return;
            if (collecting) accountCameraTime(now());
            is3D = nextIs3D;
            following = nextFollowing;
        },
        recordProgress,
        recordGps(timestamp) {
            if (!collecting) return;
            const time = now();
            result.gpsCount++;
            if (previousCallbackAt !== undefined) result.gps.add(time - previousCallbackAt);
            previousCallbackAt = time;
            if (Number.isFinite(timestamp) && timestamp > 0) {
                if (previousGpsTimestamp !== undefined) {
                    if (timestamp < previousGpsTimestamp) result.reversedTimestamps++;
                    else result.timestamps.add(timestamp - previousGpsTimestamp);
                }
                previousGpsTimestamp = timestamp;
            } else {
                previousGpsTimestamp = undefined;
            }
        },
        recordVisualFix(raw, displayed) {
            const time = now();
            result.visualCount++;
            if (previousVisualFixAt !== undefined) result.visual.add(time - previousVisualFixAt);
            previousVisualFixAt = time;
            if (!isMoving(raw.speed)) movingInterpolationEndedAt = undefined;
            const projected = raw !== displayed;
            if (previousProjection !== undefined && projected !== previousProjection) {
                result.projectionChanges++;
            }
            previousProjection = projected;
            if (projected) {
                result.projectionDistances.add(calculateDistanceBetweenCoordinates(
                    [raw.longitude, raw.latitude],
                    [displayed.longitude, displayed.latitude],
                ));
            }
        },
        recordInterpolation(startTime, duration, speed) {
            interpolationMoving = isMoving(speed);
            result.interpolations.add(duration);
            if (interpolationMoving && movingInterpolationEndedAt !== undefined &&
                startTime > movingInterpolationEndedAt) {
                result.pauses.add(startTime - movingInterpolationEndedAt);
            }
            movingInterpolationEndedAt = undefined;
        },
        endInterpolation(time) {
            movingInterpolationEndedAt = interpolationMoving ? time : undefined;
            interpolationMoving = false;
            previousRafTime = undefined;
        },
        resetInterpolation,
        recordRaf(timestamp, previousFrameTime) {
            if (previousRafTime !== undefined && previousRafTime === previousFrameTime) {
                const interval = timestamp - previousRafTime;
                result.raf.add(interval);
                if (interval > LATE_FRAME_MS) result.lateFrames++;
            }
            previousRafTime = timestamp;
        },
        recordAngle(bearing) {
            if (Number.isFinite(markerHeading)) {
                const difference = (markerHeading - bearing + 540) % 360 - 180;
                result.angle.add(Math.abs(difference));
            }
        },
        countMarkerMove() {
            if (collecting) result.markerMoves++;
        },
        recordMarkerHeading(heading) {
            if (collecting) markerHeading = heading;
        },
        countMarkerRotation(heading) {
            if (!collecting) return;
            result.markerRotations++;
            markerHeading = heading;
        },
        countCameraMove() {
            if (collecting) result.cameraMoves++;
        },
        countRouteUpdate() {
            if (collecting) result.routeUpdates++;
        },
    };
}

export function initBicycleDiagnostics(search, document, clipboard) {
    if (new URLSearchParams(search).get('diagVelo') !== '1') return undefined;

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-sm btn-light border mt-2';
    button.textContent = 'Bilan vélo';
    button.hidden = true;

    const dialog = document.createElement('dialog');
    dialog.className = 'rounded border p-3';
    dialog.setAttribute('aria-labelledby', 'bicycle-diagnostics-title');
    dialog.innerHTML = `
        <h2 id="bicycle-diagnostics-title" class="h5">Bilan vélo</h2>
        <textarea class="form-control mb-2" rows="12" cols="44" readonly
                  aria-label="Rapport de diagnostic vélo"></textarea>
        <div class="d-flex gap-2">
            <button type="button" class="btn btn-primary" data-copy>Copier</button>
            <form method="dialog"><button class="btn btn-secondary">Fermer</button></form>
        </div>
        <p class="mb-0 mt-2" role="status"></p>
    `;
    const report = dialog.querySelector('textarea');
    const status = dialog.querySelector('[role="status"]');
    button.addEventListener('click', () => {
        status.textContent = '';
        dialog.showModal();
    });
    dialog.querySelector('[data-copy]').addEventListener('click', async () => {
        try {
            const target = clipboard ?? document.defaultView?.navigator.clipboard;
            if (target?.writeText) {
                await target.writeText(report.value);
                status.textContent = 'Bilan copié.';
                return;
            }
        } catch {
            // La sélection manuelle reste disponible sur un site HTTP.
        }
        report.focus();
        report.select();
        status.textContent = 'Utilisez Copier dans le menu iPhone.';
    });
    (document.getElementById('map-search') ?? document.body).append(button);
    document.body.append(dialog);

    const diagnostics = createBicycleDiagnostics({
        visible: !document.hidden,
        onReport: (text) => {
            report.value = text;
            button.hidden = false;
        },
    });
    document.addEventListener('visibilitychange', () => {
        diagnostics.setVisible(!document.hidden);
    });
    return diagnostics;
}
