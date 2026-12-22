import { isValidGpsPosition, requestUserPosition, startWatchingPosition } from './geolocation.js';

let backgroundWatch = null;

export function getLastBackgroundPosition() {
    return backgroundWatch?.position ?? null;
}

export function isUsableGpsPosition(position, { maximumAge, maximumAccuracy }, now = Date.now()) {
    return isValidGpsPosition(position, now) && now - position.timestamp <= maximumAge &&
        Number.isFinite(position.accuracy) && position.accuracy >= 0 && position.accuracy <= maximumAccuracy;
}

export async function getRecentUserPosition(policy) {
    let watchedPosition = getLastBackgroundPosition();
    if (isUsableGpsPosition(watchedPosition, policy)) {
        return { position: watchedPosition, fromWatch: true };
    }

    let requestedPosition;
    let acquisitionError;
    try {
        requestedPosition = await requestUserPosition({ maximumAge: policy.maximumAge });
    } catch (error) {
        if (error?.code !== 2 && error?.code !== 3) throw error;
        acquisitionError = error;
    }

    const now = Date.now();
    watchedPosition = getLastBackgroundPosition();
    const position = isUsableGpsPosition(requestedPosition, policy, now) ? requestedPosition : null;
    if (isUsableGpsPosition(watchedPosition, policy, now) &&
        (!position || watchedPosition.timestamp >= position.timestamp)) {
        return { position: watchedPosition, fromWatch: true };
    }
    if (!position && acquisitionError) throw acquisitionError;
    return { position, fromWatch: false };
}

export function start(onPosition, onError) {
    if (backgroundWatch) {
        return;
    }

    // Un ancien callback peut arriver après clearWatch, même si l'identifiant est réutilisé.
    const watch = { id: null, position: null };
    backgroundWatch = watch;
    try {
        watch.id = startWatchingPosition(
            (position) => {
                if (backgroundWatch !== watch) return;
                if (isValidGpsPosition(position, Date.now()) && position.timestamp > (watch.position?.timestamp ?? 0)) {
                    watch.position = position;
                }
                onPosition?.(position);
            },
            (error) => {
                if (backgroundWatch === watch) onError?.(error);
            },
        );
    } finally {
        if (backgroundWatch === watch && watch.id === null) backgroundWatch = null;
    }
}

export function stop() {
    if (!backgroundWatch) {
        return;
    }

    const { id } = backgroundWatch;
    backgroundWatch = null;
    navigator.geolocation.clearWatch(id);
}
