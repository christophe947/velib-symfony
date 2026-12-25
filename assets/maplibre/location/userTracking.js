import { isValidGpsPosition, requestUserPosition, startWatchingPosition } from './geolocation.js';

let activeWatch = null;
const pendingPositions = new Set();
const POSITION_WAIT_MS = 10_000;
const ACCURACY_RELAXATION_MS = 3_000;
const RELAXED_MAXIMUM_ACCURACY = 100;

export const STANDARD_GPS_POSITION_POLICY = { maximumAge: 10_000, maximumAccuracy: 50 };

export function getLastBackgroundPosition() {
    return activeWatch?.background ? activeWatch.position : null;
}

export function isUsableGpsPosition(position, { maximumAge, maximumAccuracy }, now = Date.now()) {
    return isValidGpsPosition(position, now) && now - position.timestamp <= maximumAge &&
        Number.isFinite(position.accuracy) && position.accuracy >= 0 && position.accuracy <= maximumAccuracy;
}

function selectPosition(policy, watchedPosition, candidates, acceptPosition = () => true) {
    const now = Date.now();
    let position = null;
    for (const candidate of [watchedPosition, ...candidates]) {
        if (isUsableGpsPosition(candidate, policy, now) && acceptPosition(candidate) &&
            (!position || candidate.timestamp > position.timestamp)) {
            position = candidate;
        }
    }
    return { position, fromWatch: position !== null && position === watchedPosition };
}

export async function getRecentUserPosition(policy, getAdditionalPositions) {
    const select = (requestedPosition) => selectPosition(policy, getLastBackgroundPosition(), [
        ...(getAdditionalPositions?.() ?? []), requestedPosition,
    ]);
    const cached = select();
    if (cached.position) return cached;

    let requestedPosition;
    let acquisitionError;
    try {
        requestedPosition = await requestUserPosition({ maximumAge: policy.maximumAge });
    } catch (error) {
        if (error?.code !== 2 && error?.code !== 3) throw error;
        acquisitionError = error;
    }

    const resolved = select(requestedPosition);
    if (!resolved.position && acquisitionError) throw acquisitionError;
    return resolved;
}

export async function waitForRecentUserPosition(policy, {
    signal, getAdditionalPositions, acceptPosition, startedAt = Date.now(),
} = {}) {
    const abortError = () => new DOMException('Acquisition GPS annulée', 'AbortError');
    const deadline = startedAt + POSITION_WAIT_MS;
    const relaxAt = startedAt + ACCURACY_RELAXATION_MS;
    const relaxedPolicy = { ...policy, maximumAccuracy: RELAXED_MAXIMUM_ACCURACY };
    const select = (currentPolicy, position, retained) => {
        const selected = selectPosition(currentPolicy, getLastBackgroundPosition(), [
            ...(getAdditionalPositions?.() ?? []), activeWatch?.position, position, retained?.position,
        ], acceptPosition);
        return {
            position: selected.position,
            fromWatch: selected.fromWatch || (retained?.fromWatch === true && selected.position === retained.position),
            maximumAccuracy: currentPolicy.maximumAccuracy,
        };
    };
    const timeoutError = { code: 3 };

    if (signal?.aborted) throw abortError();
    const now = Date.now();
    if (now >= deadline) throw timeoutError;
    const cached = select(now >= relaxAt ? relaxedPolicy : policy);
    if (cached.position) return cached;

    return new Promise((resolve, reject) => {
        let retained = now < relaxAt ? select(relaxedPolicy) : null;
        let receivedFix = false;
        const finish = (result, error) => {
            if (!pendingPositions.delete(request)) return;
            clearTimeout(timer);
            clearTimeout(relaxTimer);
            signal?.removeEventListener('abort', abort);
            if (pendingPositions.size === 0 && activeWatch && !activeWatch.background) closeWatch();
            if (error) reject(error);
            else resolve(result);
        };
        const expire = () => {
            finish({ position: null, fromWatch: false }, receivedFix ? null : timeoutError);
        };
        const abort = () => finish(null, abortError());
        const evaluate = (position) => {
            const now = Date.now();
            if (now >= deadline) {
                expire();
                return;
            }
            if (position) receivedFix = true;
            const relaxed = now >= relaxAt;
            const candidate = select(relaxed ? relaxedPolicy : policy, position, retained);
            if (candidate.position) finish(candidate);
            else if (!relaxed) retained = select(relaxedPolicy, position, retained);
        };
        const request = {
            position: evaluate,
            error(error) {
                if (Date.now() >= deadline) expire();
                else if (error?.code !== 2 && error?.code !== 3) finish(null, error);
            },
            abort,
        };
        const timer = setTimeout(expire, Math.max(0, deadline - Date.now()));
        const relaxTimer = now < relaxAt ? setTimeout(evaluate, Math.max(0, relaxAt - Date.now())) : null;
        pendingPositions.add(request);
        signal?.addEventListener('abort', abort, { once: true });
        if (!activeWatch) openWatch(null);
    });
}

function openWatch(background) {
    // L'identité de l'objet protège aussi contre la réutilisation d'un identifiant natif.
    const watch = { id: null, position: null, background };
    activeWatch = watch;
    const notifyError = (error) => {
        if (activeWatch !== watch) return;
        background?.onError?.(error);
        for (const request of pendingPositions) request.error(error);
        // Un watch refusé ne fournira plus de fix aux prochaines demandes.
        if (activeWatch === watch && error?.code === 1) closeWatch();
    };
    try {
        watch.id = startWatchingPosition(
            (position) => {
                if (activeWatch !== watch) return;
                if (isValidGpsPosition(position, Date.now()) && position.timestamp > (watch.position?.timestamp ?? 0)) {
                    watch.position = position;
                }
                background?.onPosition?.(position);
                for (const request of pendingPositions) request.position(position);
            },
            notifyError,
            background ? undefined : { maximumAge: 0 },
        );
    } catch (error) {
        notifyError(error);
        if (background) throw error;
    } finally {
        if (activeWatch === watch && watch.id === null) activeWatch = null;
        else if (activeWatch !== watch && watch.id !== null) navigator.geolocation.clearWatch(watch.id);
    }
}

function closeWatch() {
    if (!activeWatch) return;
    const { id } = activeWatch;
    activeWatch = null;
    if (id !== null) navigator.geolocation.clearWatch(id);
}

export function start(onPosition, onError) {
    if (activeWatch?.background) return;
    closeWatch();
    openWatch({ onPosition, onError });
}

export function stop() {
    closeWatch();
    for (const request of pendingPositions) request.abort();
}
