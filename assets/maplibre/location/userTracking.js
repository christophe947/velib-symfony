import { isValidGpsPosition, startWatchingPosition } from './geolocation.js';

let backgroundWatch = null;

export function getLastBackgroundPosition() {
    return backgroundWatch?.position ?? null;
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
