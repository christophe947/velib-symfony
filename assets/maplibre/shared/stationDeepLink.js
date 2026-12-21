import { getCameraInteractionId, isNavigationActive, isUserFollowing } from '../map.js';
import { subscribeToSelectedStation } from './state.js';

export async function openStationFromUrl(search, stationLayerReady, getStationSnapshot) {
    const ids = new URLSearchParams(search).getAll('station');
    if (ids.length !== 1 || !/^\d+$/.test(ids[0])) return;

    if (isUserFollowing() || isNavigationActive) return;

    const interactionId = getCameraInteractionId();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const unsubscribe = subscribeToSelectedStation(cancel);

    // Les commandes GPS et le planificateur peuvent précéder le premier mouvement.
    for (const type of ['pointerdown', 'keydown', 'click', 'input']) {
        document.addEventListener(type, cancel, { capture: true, signal: controller.signal });
    }

    try {
        if (!(await stationLayerReady) || controller.signal.aborted) return;
    } catch {
        // Les erreurs de chargement des couches sont déjà signalées par la carte.
        return;
    } finally {
        unsubscribe();
        cancel();
    }

    if (interactionId !== getCameraInteractionId() || isUserFollowing() || isNavigationActive) {
        return;
    }

    const station = getStationSnapshot().stations.find((item) => String(item.id) === ids[0]);
    if (
        !Number.isFinite(station?.longitude) || Math.abs(station.longitude) > 180 ||
        !Number.isFinite(station.latitude) || Math.abs(station.latitude) > 90
    ) return;

    document.dispatchEvent(new CustomEvent('station:selected', { detail: station }));
}
