import * as maplibregl from '/maplibre-assets/maplibre-gl.mjs';

const userMarkers = new WeakMap();

export function isValidGpsPosition(position, now) {
    return !!position &&
        Number.isFinite(position.latitude) && Math.abs(position.latitude) <= 90 &&
        Number.isFinite(position.longitude) && Math.abs(position.longitude) <= 180 &&
        Number.isFinite(position.timestamp) && position.timestamp > 0 && position.timestamp <= now;
}

export function showUserMarker(map, position, bicycleDiagnostics) {
    let userMarkerState = userMarkers.get(map);

    if (!userMarkerState) {
        userMarkerState = {
            marker: null,
            element: null,
            compassExpiryTimeout: null,
            navigationMode: null,
        };
        userMarkers.set(map, userMarkerState);
    }

    if (!userMarkerState.marker) {
        const element = document.createElement('div');
        element.className = 'user-location-marker';
        element.setAttribute('aria-label', 'Votre position');

        const beam = document.createElement('span');
        beam.className = 'user-location-beam';
        beam.setAttribute('aria-hidden', 'true');

        const dot = document.createElement('span');
        dot.className = 'user-location-dot';
        dot.setAttribute('aria-hidden', 'true');

        element.append(beam, dot);
        element.classList.toggle(
            'is-bicycle-navigation',
            userMarkerState.navigationMode === 'bicycle',
        );

        userMarkerState.element = element;
        const marker = new maplibregl.Marker({
            element,
            anchor: 'center',
            rotationAlignment: 'map',
            pitchAlignment: 'viewport',
        });
        bicycleDiagnostics?.countMarkerMove();
        userMarkerState.marker = marker
            .setLngLat([position.longitude, position.latitude])
            .setPopup(
                new maplibregl.Popup({ offset: 25 }).setText('Votre position'),
            )
            .addTo(map);
        return;
    }

    const marker = userMarkerState.marker;
    const coordinates = marker.getLngLat();
    if (coordinates.lng !== position.longitude || coordinates.lat !== position.latitude) {
        bicycleDiagnostics?.countMarkerMove();
        marker.setLngLat([position.longitude, position.latitude]);
    }
}

function updateUserMarkerRotation(marker, heading, bicycleDiagnostics) {
    const rotation = heading ?? 0;
    if (marker.getRotation() === rotation) {
        bicycleDiagnostics?.recordMarkerHeading(heading);
        return;
    }

    bicycleDiagnostics?.countMarkerRotation(heading);
    marker.setRotation(rotation);
}

export function setUserMarkerNavigationMode(map, mode, bicycleDiagnostics) {
    if (!map) {
        return;
    }

    let userMarkerState = userMarkers.get(map);

    if (!userMarkerState) {
        userMarkerState = {
            marker: null,
            element: null,
            compassExpiryTimeout: null,
            navigationMode: null,
        };
        userMarkers.set(map, userMarkerState);
    }

    const previousMode = userMarkerState.navigationMode;
    const nextMode = mode === 'bicycle' ? 'bicycle' : null;
    userMarkerState.navigationMode = nextMode;

    if (userMarkerState.element) {
        userMarkerState.element.classList.toggle(
            'is-bicycle-navigation',
            nextMode === 'bicycle',
        );
    }

    if (nextMode === 'bicycle' || previousMode === 'bicycle') {
        clearTimeout(userMarkerState.compassExpiryTimeout);
        userMarkerState.compassExpiryTimeout = null;

        if (userMarkerState.element) {
            userMarkerState.element.classList.remove('has-compass-heading');
        }

        if (userMarkerState.marker) {
            updateUserMarkerRotation(userMarkerState.marker, undefined, bicycleDiagnostics);
        }
    }
}

export function showUserMarkerDirection(map, heading, bicycleDiagnostics) {
    const userMarkerState = userMarkers.get(map);

    if (
        !userMarkerState?.marker ||
        userMarkerState.navigationMode !== 'bicycle' ||
        !Number.isFinite(heading) ||
        heading < 0 ||
        heading > 360
    ) {
        return;
    }

    // rotationAlignment: 'map' already accounts for map bearing.
    const rotation = ((heading % 360) + 360) % 360;
    updateUserMarkerRotation(userMarkerState.marker, rotation, bicycleDiagnostics);
}

export function showUserMarkerCompass(map, heading, timestamp) {
    const userMarkerState = userMarkers.get(map);

    if (!userMarkerState?.marker) {
        return;
    }

    if (userMarkerState.navigationMode === 'bicycle') {
        hideUserMarkerCompass(map);
        return;
    }

    const readingAge = Date.now() - timestamp;

    if (
        !Number.isFinite(heading) ||
        !Number.isFinite(timestamp) ||
        readingAge < 0 ||
        readingAge >= 1500
    ) {
        hideUserMarkerCompass(map);
        return;
    }

    clearTimeout(userMarkerState.compassExpiryTimeout);
    userMarkerState.marker.setRotation(((heading % 360) + 360) % 360);
    userMarkerState.element.classList.add('has-compass-heading');
    userMarkerState.compassExpiryTimeout = setTimeout(() => {
        userMarkerState.element.classList.remove('has-compass-heading');
        userMarkerState.compassExpiryTimeout = null;
    }, 1500 - readingAge);
}

export function hideUserMarkerCompass(map) {
    const userMarkerState = userMarkers.get(map);

    if (!userMarkerState?.element) {
        return;
    }

    clearTimeout(userMarkerState.compassExpiryTimeout);
    userMarkerState.compassExpiryTimeout = null;
    userMarkerState.element.classList.remove('has-compass-heading');
}

export function requestUserPosition({ maximumAge = 60000 } = {}) {
    return new Promise((resolve, reject) => {
        if (!navigator.geolocation) {
            reject(new Error('Geolocation unavailable'));
            return;
        }

        navigator.geolocation.getCurrentPosition(
            (position) => {
                const userPosition = {
                    latitude: position.coords.latitude,
                    longitude: position.coords.longitude,
                    accuracy: position.coords.accuracy,
                    speed: position.coords.speed,
                    timestamp: position.timestamp,
                };

                resolve(userPosition);
            },
            (error) => {
                reject(error);
            },
            {
                enableHighAccuracy: true,
                timeout: 10000,
                maximumAge,
            },
        );
    });
}

export function getUserPositionErrorMessage(error) {
    if (error?.code === 1) {
        return 'Autorisation de localisation refusée. Autorise le GPS puis réessaie.';
    }

    if (error?.code === 2) {
        return 'Position GPS temporairement indisponible. Vérifie le signal puis réessaie.';
    }

    if (error?.code === 3) {
        return 'La recherche GPS a expiré. Réessaie lorsque le signal sera disponible.';
    }

    if (error?.code === 'POSITION_STALE') {
        return 'La position GPS reçue est trop ancienne. Réessaie.';
    }

    if (error?.code === 'POSITION_INVALID') {
        return 'La position GPS reçue est invalide. Réessaie.';
    }

    if (error?.code === 'POSITION_UNUSABLE') {
        return 'La position GPS n’est pas assez récente ou précise. Réessaie.';
    }

    if (error?.message === 'Geolocation unavailable') {
        return 'La géolocalisation n’est pas disponible sur cet appareil.';
    }

    return 'La position GPS n’a pas pu être obtenue. Vérifie les autorisations et réessaie.';
}

export function startWatchingPosition(onPosition, onError, { maximumAge = 1000 } = {}) {
    if (!navigator.geolocation) {
        onError?.(new Error('Geolocation unavailable'));
        return null;
    }

    return navigator.geolocation.watchPosition(
        (position) => {
            const userPosition = {
                latitude: position.coords.latitude,
                longitude: position.coords.longitude,
                heading: position.coords.heading,
                speed: position.coords.speed,
                accuracy: position.coords.accuracy,
                timestamp: position.timestamp,
            };

            onPosition?.(userPosition);
        },
        (error) => {
            onError?.(error);
        },
        {
            enableHighAccuracy: true,
            maximumAge,
            timeout: 10000,
        },
    );
}
