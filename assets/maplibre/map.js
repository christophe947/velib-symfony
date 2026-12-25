import * as maplibregl from '/maplibre-assets/maplibre-gl.mjs';

import { stationsToGeoJSON } from './map/stations.js';
import { subscribeToSelectedStation } from './shared/state.js';
import { addStationLayer } from './map/layers/stationLayer.js';
import { loadGeographicData } from './geography/zones.js';
import { addZoneLayer } from './map/layers/zoneLayer.js';
import { addCommuneLayer } from './map/layers/communeLayer.js';
import {
    showUserMarker as updateUserMarker,
    showUserMarkerCompass,
    hideUserMarkerCompass,
    setUserMarkerNavigationMode,
    showUserMarkerDirection,
    getUserPositionErrorMessage,
} from './location/geolocation.js';
import * as userTracking from './location/userTracking.js';
import {
    canReactivateCompass,
    getCompassRequestId,
    requestCompassPermission,
    startCompass,
    stopCompass,
} from './navigation/compass.js';
import { createCameraController } from './map/cameraController.js';
import {
    clearRouteLayer,
    clearRoutePreview,
    clearDestinationMarker,
    drawWalkingRoute,
    drawNavigationRouteSegments,
    drawRoutePreview,
    drawRoutePreviewSegments,
    fitWalkingRoute,
    showDestinationMarker,
    setActiveNavigationRouteSegment as setActiveNavigationRouteSegmentLayer,
    updateWalkingRoute,
} from './map/layers/routeLayer.js';

const STYLE_URL =
    'https://openmaptiles.data.gouv.fr/styles/osm-bright/style.json';

export {
    isNavigationActive,
    clearRoutePreview,
    clearDestinationMarker,
    drawWalkingRoute,
    drawNavigationRouteSegments,
    drawRoutePreview,
    drawRoutePreviewSegments,
    showDestinationMarker,
    setActiveNavigationRouteSegmentLayer as setActiveNavigationRouteSegment,
    updateWalkingRoute,
};

let isNavigationActive = false;
let bicycleDiagnostics;

let viewModeControl = null;

/**
 * Contrôle permettant de basculer entre les vues 2D et 3D.
 */
class ViewModeControl {
    constructor(cameraController, isRecentering) {
        this.cameraController = cameraController;
        this.isRecentering = isRecentering;
    }

    onAdd(map) {
        viewModeControl = this;

        this.map = map;

        this.container = document.createElement('div');
        this.container.className = 'maplibregl-ctrl map-view-control';

        this.button = document.createElement('button');
        this.button.type = 'button';
        this.button.className = 'map-view-button';
        this.updateMode(false);

        this.button.addEventListener('click', () => {
            const camera = this.cameraController;
            const shouldRequestCompass =
                !camera.isIn3D() && (camera.isFollowing() || this.isRecentering());
            const activateCompassAfterMove = shouldRequestCompass
                ? prepareBackgroundCompass(this.map, true)
                : undefined;
            const movement = camera.setView();
            activateCompassAfterMove?.(movement);
            movement.catch((error) => {
                console.error('La transition de vue a échoué :', error);
            });
        });

        this.container.appendChild(this.button);

        return this.container;
    }

    updateMode(is3D) {
        this.button.textContent = is3D ? '2D' : '3D';

        this.button.setAttribute(
            'aria-label',
            is3D ? 'Revenir en vue 2D' : 'Passer en vue 3D',
        );

        this.button.title = is3D ? 'Revenir en vue 2D' : 'Passer en vue 3D';
    }

    onRemove() {
        this.container.remove();
        this.map = undefined;
    }
}

function getCameraController() {
    return viewModeControl?.cameraController ?? null;
}

export function showUserMarker(map, position) {
    if (!isNavigationActive && getCameraController()?.syncBackgroundPosition(position) === false) {
        return;
    }
    renderUserMarker(map, position);
}

function renderUserMarker(map, position) {
    updateUserMarker(map, position, bicycleDiagnostics);
    showUserMarkerDirection(
        map,
        getCameraController()?.getNavigationOrientationHeading(),
        bicycleDiagnostics,
    );
}

/**
 * Garantit que la carte est en vue 2D.
 * Attend la fin de la transition si un changement est nécessaire.
 */
async function ensure2DView() {
    await getCameraController()?.ensure2DView();
}

export function requestNavigation3DView() {
    return getCameraController()?.setView(true) ?? false;
}

export async function presentRoute(map, route, { layer, isCurrent }) {
    const segments = Array.isArray(route) ? route : [route];
    const drawRoute =
        layer === 'preview'
            ? drawRoutePreview
            : layer === 'walking'
              ? drawWalkingRoute
              : null;
    const isValidSegment = (segment) =>
        Array.isArray(segment?.geometry) &&
        segment.geometry.length >= 2 &&
        ['pedestrian', 'bicycle'].includes(segment.mode ?? 'pedestrian') &&
        Number.isFinite(segment.destination?.latitude) &&
        segment.destination.latitude >= -90 &&
        segment.destination.latitude <= 90 &&
        Number.isFinite(segment.destination?.longitude) &&
        segment.destination.longitude >= -180 &&
        segment.destination.longitude <= 180;

    if (
        !map ||
        segments.length === 0 ||
        !segments.every(isValidSegment) ||
        (layer === 'walking' && segments.length > 1) ||
        (layer !== 'preview' && layer !== 'walking') ||
        typeof isCurrent !== 'function' ||
        !isCurrent()
    ) {
        return false;
    }

    await ensure2DView();

    if (!isCurrent()) {
        return false;
    }

    // Suspend le suivi avant le cadrage afin qu'un relevé GPS de fond ne
    // relance pas une caméra centrée sur l'utilisateur pendant fitBounds().
    setUserFollowing(false);
    fitWalkingRoute(map, segments.flatMap((segment) => segment.geometry));

    if (segments.length > 1) {
        drawRoutePreviewSegments(map, segments);
    } else {
        const [segment] = segments;
        drawRoute(map, segment.geometry, segment.mode ?? 'pedestrian');
    }

    showDestinationMarker(map, segments.at(-1).destination);

    return true;
}

class RecenterControl {
    onAdd(map) {
        this.map = map;

        this.container = document.createElement('div');
        this.container.className = 'maplibregl-ctrl map-recenter-control';

        this.button = document.createElement('button');
        this.button.type = 'button';
        this.button.className = 'map-recenter-button';
        this.button.textContent = '◎';
        this.button.title = 'Recentrer sur ma position';
        this.button.setAttribute('aria-label', 'Recentrer sur ma position');

        this.button.addEventListener('click', async () => {
            const map = this.map;
            const camera = getCameraController();
            if (this.button.disabled || !map || !camera) return;
            this.button.disabled = true;

            const interactionId = camera.invalidateInteraction();
            const isCurrent = () =>
                this.map === map && getCameraController() === camera &&
                camera.getInteractionId() === interactionId;

            try {
                if (isNavigationActive) {
                    if (!camera.recenter(camera.getLastGpsPosition(), undefined, { voluntary: true })) {
                        camera.recenterOnNextNavigationFix({
                            voluntary: true,
                            isCurrent,
                            onTimeout: () => alert(
                                'Aucun relevé GPS récent. Réessaie lorsque le signal sera disponible.',
                            ),
                        });
                    }
                    return;
                }

                const activateCompassAfterMove = prepareBackgroundCompass(map, camera.isIn3D());
                const policy = userTracking.STANDARD_GPS_POSITION_POLICY;
                const acquisition = new AbortController();
                this.acquisition = acquisition;
                this.button.textContent = '…';
                this.button.setAttribute('aria-busy', 'true');

                const startedAt = Date.now();
                let position, latest, applicablePolicy;
                do {
                    const result = await userTracking.waitForRecentUserPosition(policy, {
                        signal: acquisition.signal,
                        startedAt,
                        getAdditionalPositions: () => [camera.getLastGpsPosition()],
                        acceptPosition: (fix) => fix.timestamp >= (camera.getLastGpsPosition()?.timestamp ?? 0),
                    });
                    if (!isCurrent() || isNavigationActive) return;
                    position = result.position;
                    applicablePolicy = { ...policy, maximumAccuracy: result.maximumAccuracy ?? policy.maximumAccuracy };
                    latest = camera.getLastGpsPosition();
                    // Un callback a pu avancer la caméra entre la sélection et la reprise du await.
                } while (position && latest?.timestamp > position.timestamp &&
                    !userTracking.isUsableGpsPosition(latest, applicablePolicy));

                // Un fix déjà accepté peut être en cours d’interpolation ou provenir d’une écriture ponctuelle.
                const preserveInterpolation = position !== null && userTracking.isUsableGpsPosition(latest, applicablePolicy) &&
                    latest.timestamp >= position.timestamp;
                if (preserveInterpolation) position = latest;
                if (!userTracking.isUsableGpsPosition(position, applicablePolicy)) {
                    alert('La position GPS n’est pas assez récente ou précise. Réessaie.');
                    return;
                }
                if (!preserveInterpolation) showUserMarker(map, position);
                const movement = recenterOnUser(map, position, { voluntary: true, preserveInterpolation });
                activateCompassAfterMove?.(movement);
                startBackgroundUserTracking(map);
            } catch (error) {
                if (!isCurrent() || error?.name === 'AbortError') return;
                console.error(
                    'Impossible de récupérer la position GPS :',
                    error,
                );

                alert(isNavigationActive
                    ? 'Impossible de te localiser. Vérifie que la géolocalisation est autorisée.'
                    : getUserPositionErrorMessage(error));
            } finally {
                this.acquisition = null;
                this.button.textContent = '◎';
                this.button.setAttribute('aria-busy', 'false');
                this.button.disabled = false;
            }
        });

        this.container.appendChild(this.button);

        return this.container;
    }

    onRemove() {
        this.acquisition?.abort();
        this.container.remove();
        this.map = undefined;
    }
}

export function createMap({ bicycleDiagnostics: diagnostics } = {}) {
    bicycleDiagnostics = diagnostics;
    const map = new maplibregl.Map({
        container: 'maplibre-map',
        style: STYLE_URL,
        center: [2.3522, 48.8566],
        zoom: 11,
        maxZoom: 18,
        minZoom: 10.5,
    });

    const styleReady = new Promise((resolve, reject) => {
        let timeoutId;
        let settled = false;

        const cleanup = () => {
            clearTimeout(timeoutId);
            map.off('style.load', onStyleLoad);
            map.off('error', onMapError);
        };

        const onStyleLoad = () => {
            if (settled) {
                return;
            }

            settled = true;
            cleanup();
            resolve();
        };

        const onMapError = (event) => {
            if (settled || event.error?.url !== STYLE_URL) {
                return;
            }

            settled = true;
            cleanup();
            reject(
                new Error(
                    'Le chargement du style cartographique initial a échoué.',
                    { cause: event.error },
                ),
            );
        };

        timeoutId = setTimeout(() => {
            if (settled) {
                return;
            }

            settled = true;
            cleanup();
            reject(
                new Error(
                    'Le chargement du style MapLibre a dépassé le délai autorisé de 30 secondes.',
                ),
            );
        }, 30_000);

        map.on('style.load', onStyleLoad);
        map.on('error', onMapError);
    });

    // Prevent an unhandled rejection if the style fails before navigation is requested.
    styleReady.catch(() => {});

    const recenterControl = new RecenterControl();
    const cameraController = createCameraController(map, {
        bicycleDiagnostics,
        onViewModeChange: (is3D) => {
            viewModeControl?.updateMode(is3D);
        },
        onVisualPositionFrame: (position) => {
            renderUserMarker(map, position);
        },
        onInteractionInvalidated: () => {
            const acquisition = recenterControl.acquisition;
            // Une recherche lancée par le même geste peut reprendre le watch temporaire.
            if (acquisition) queueMicrotask(() => acquisition.abort());
        },
        onCompassControlSuspended: (stopListening) => {
            hideUserMarkerCompass(map);
            if (stopListening && !isNavigationActive) {
                stopCompass();
            }
        },
        shouldUseGpsHeading: () => !isNavigationActive,
    });

    map.addControl(
        new ViewModeControl(cameraController, () => recenterControl.button?.disabled),
        'top-right',
    );
    map.addControl(recenterControl, 'top-right');

    cameraController.initManualCameraControl();
    const unsubscribeSelection = subscribeToSelectedStation((station) => {
        if (station) cameraController.setFollowing(false);
    });
    map.once('remove', unsubscribeSelection);

    const stations = window.stations ?? [];

    const initialStationsGeoJSON = stationsToGeoJSON(stations);
    let pendingStationsGeoJSON = null;

    const updateStationData = (updatedStations) => {
        const geoJSON = stationsToGeoJSON(updatedStations);
        const stationsSource = map.getSource('stations');

        if (stationsSource) {
            stationsSource.setData(geoJSON).catch((error) => {
                console.error(
                    'Impossible de mettre à jour les stations sur la carte :',
                    error,
                );
            });
            pendingStationsGeoJSON = null;
            return;
        }

        pendingStationsGeoJSON = geoJSON;
    };

    const stationLayerReady = styleReady.then(() => {
        map.addSource('stations', {
            type: 'geojson',
            data: pendingStationsGeoJSON ?? initialStationsGeoJSON,
        });
        pendingStationsGeoJSON = null;
        addStationLayer(map, 'bikes');
        return true;
    }, () => false); // L’échec du style est déjà signalé par l’appelant.

    void stationLayerReady.then(async (ready) => {
        if (!ready) return;

        const { communes, arrondissementsWithStationCount } =
            await loadGeographicData(stations);

        addCommuneLayer(map, communes, 'station-selected-halo');
        addZoneLayer(map, arrondissementsWithStationCount, 'station-selected-halo');
        map.moveLayer('station-overview-points', 'commune-count-shadow');
    }).catch((error) => {
        console.error('Impossible d’initialiser les couches de la carte :', error);
    });

    return { map, styleReady, stationLayerReady, updateStationData };
}

/**
* Active ou désactive le suivi automatique de la caméra.
*/
export function setUserFollowing(enabled) {
    getCameraController()?.setFollowing(enabled);
}

export function isUserFollowing() {
    return getCameraController()?.isFollowing() ?? false;
}

export function getCameraInteractionId() {
    return getCameraController()?.getInteractionId();
}

export function invalidateCameraInteraction() {
    return getCameraController()?.invalidateInteraction();
}

export function setNavigationActive(
    enabled,
    initialPosition = null,
    mode = 'pedestrian',
    map,
) {
    isNavigationActive = enabled;

    const cameraController = getCameraController();

    if (enabled) {
        setUserMarkerNavigationMode(map, mode, bicycleDiagnostics);
        cameraController?.beginNavigationPositionTracking(initialPosition, mode);

        if (mode === 'bicycle') {
            showUserMarkerDirection(
                map,
                cameraController?.getNavigationOrientationHeading(),
                bicycleDiagnostics,
            );
        }
    } else {
        setUserMarkerNavigationMode(map, null, bicycleDiagnostics);
        cameraController?.clearNavigationVisualPosition();
    }
}

export function setNavigationTravelMode(map, mode, position = null) {
    if (!map || !isNavigationActive) {
        return false;
    }

    const heading = getCameraController()?.setNavigationMode(mode, position);
    setUserMarkerNavigationMode(map, mode, bicycleDiagnostics);

    if (mode === 'bicycle') {
        showUserMarkerDirection(map, heading, bicycleDiagnostics);
    } else {
        hideUserMarkerCompass(map);
    }

    return true;
}

function updateCameraFromCompass(map, reading) {
    if (!map || !reading) {
        return false;
    }

    return getCameraController()?.updateFromCompass(reading) === true;
}

export function recenterOnUser(map, position, options) {
    if (!map || !position) {
        return;
    }

    return getCameraController()?.recenter(position, undefined, options);
}

export function recenterOnNextNavigationFix() {
    getCameraController()?.recenterOnNextNavigationFix();
}

export function updateNavigationPosition(map, gpsPosition, displayedPosition) {
    if (!map || !gpsPosition || !displayedPosition) {
        return false;
    }

    return (
        getCameraController()?.updateNavigationVisualPosition(
            gpsPosition,
            displayedPosition,
        ) === true
    );
}

export function startBackgroundUserTracking(map) {
    if (!map || isNavigationActive) {
        return;
    }

    userTracking.start(
        (position) => getCameraController()?.updateBackgroundPosition(position),
        (error) => {
            console.error('Erreur du suivi GPS :', error);
        },
    );
}

export function stopBackgroundUserTracking() {
    userTracking.stop();
    // La session peut avoir déjà installé sa propre position visuelle.
    if (!isNavigationActive) {
        getCameraController()?.clearPendingPosition();
    }
}

/**
 * Nettoie les éléments de navigation sur la carte.
 */
export function clearNavigationMap(map) {
    const cameraController = getCameraController();
    const wasFollowingUser = cameraController?.isFollowing() ?? false;

    cameraController?.setFollowing(false);
    isNavigationActive = false;
    cameraController?.clearPendingPosition();
    setUserMarkerNavigationMode(map, null, bicycleDiagnostics);

    // Supprime le tracé et le marqueur de destination.
    clearRouteLayer(map);

    return wasFollowingUser;
}

// Prépare la permission pendant le clic et vérifie le contexte après le mouvement.
function prepareBackgroundCompass(map, mayRequestPermission) {
    const camera = getCameraController();
    if (!map || isNavigationActive || !camera) return;

    const requestId = getCompassRequestId();
    const interactionId = camera.getInteractionId();
    const permission = mayRequestPermission
        ? requestCompassPermission().then(() => true, (error) => {
            console.error('Impossible d’autoriser la boussole :', error);
            return false;
        })
        : true;

    return async (movement) => {
        try {
            const [reachedTarget, granted] = await Promise.all([movement, permission]);
            if (
                reachedTarget && granted && getCameraController() === camera &&
                camera.getInteractionId() === interactionId &&
                getCompassRequestId() === requestId
            ) {
                await reactivateCompassIfEligible(map);
            }
        } catch (error) {
            console.error('Impossible d’activer la boussole :', error);
        }
    };
}

export async function activateCompass(
    map,
    onError,
    canControlCamera = () => true,
    canActivate,
) {
    await startCompass((reading) => {
        const isReadingAccepted =
            canControlCamera() && updateCameraFromCompass(map, reading);

        if (isReadingAccepted) {
            showUserMarkerCompass(
                map,
                reading.compassHeading,
                reading.timestamp,
            );
        } else {
            hideUserMarkerCompass(map);
        }
    }, (error) => {
        hideUserMarkerCompass(map);
        onError?.(error);
    }, canActivate);
}

export async function reactivateCompassIfEligible(map) {
    const cameraController = getCameraController();

    if (
        !map ||
        isNavigationActive ||
        !canReactivateCompass() ||
        !cameraController?.canUseCompass()
    ) {
        return;
    }

    await activateCompass(map);
}
