import { isValidGpsPosition, requestUserPosition, startWatchingPosition } from './geolocation.js';

let backgroundWatch = null;

export const STANDARD_GPS_POSITION_POLICY = { maximumAge: 10_000, maximumAccuracy: 50 };

export function getLastBackgroundPosition() {
    return backgroundWatch?.position ?? null;
}

export function isUsableGpsPosition(position, { maximumAge, maximumAccuracy }, now = Date.now()) {
    return isValidGpsPosition(position, now) && now - position.timestamp <= maximumAge &&
        Number.isFinite(position.accuracy) && position.accuracy >= 0 && position.accuracy <= maximumAccuracy;
}

export async function getRecentUserPosition(policy, getAdditionalPositions) {
    function selectPosition(requestedPosition) {
        const now = Date.now();
        const watchedPosition = getLastBackgroundPosition();
        const candidates = [watchedPosition, ...(getAdditionalPositions?.() ?? []), requestedPosition];
        let position = null;
        for (const candidate of candidates) {
            if (isUsableGpsPosition(candidate, policy, now) &&
                (!position || candidate.timestamp > position.timestamp)) {
                position = candidate;
            }
        }
        return { position, fromWatch: position !== null && position === watchedPosition };
    }

    const cached = selectPosition();
    if (cached.position) return cached;

    let requestedPosition;
    let acquisitionError;
    try {
        requestedPosition = await requestUserPosition({ maximumAge: policy.maximumAge });
    } catch (error) {
        if (error?.code !== 2 && error?.code !== 3) throw error;
        acquisitionError = error;
    }

    const resolved = selectPosition(requestedPosition);
    if (!resolved.position && acquisitionError) throw acquisitionError;
    return resolved;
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
