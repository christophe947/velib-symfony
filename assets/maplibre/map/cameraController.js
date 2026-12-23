import { calculateDistanceBetweenCoordinates } from '../geography/geometry.js';

export function createCameraController(
    map,
    {
        onViewModeChange = () => {},
        onCompassControlSuspended = () => {},
        onInteractionInvalidated = () => {},
        onVisualPositionFrame = () => {},
        shouldUseGpsHeading = () => true,
        bicycleDiagnostics,
    } = {},
) {
    let is3D = false;
    let isFollowingUser = false;
    let activeCameraTransition = null;
    let isCameraInteractionActive = false;
    let cameraInteractionId = 0;
    let cameraResumeTimeout = null;
    let lastStableHeading = null;
    let isChangingView = false;
    let viewTransitionPromise = null;
    let pendingUserPosition = null;
    let followBackgroundTarget = false;
    let lastGpsPosition = null;
    let navigationOrientationHeading = null;
    let navigationMode = null;
    let pendingNavigationRecenter = null;
    let visualFrameId = null;
    let visualFrameGeneration = 0;
    let lastVisualFrameTime = null;
    let isMouseCameraGestureActive = false;
    let visualPosition = null;
    let visualStartPosition = null;
    let visualTargetPosition = null;
    let visualStartTime = null;
    let visualDuration = 0;
    let lastVisualGpsTimestamp = null;

    const MIN_HEADING_SPEED = 0.8;
    const HEADING_SMOOTHING_FACTOR = 0.6;
    const NAVIGATION_BEARING_SMOOTHING_MS = 90;
    const BICYCLE_BEARING_SMOOTHING_MS = 250;
    const NAVIGATION_CENTER_TOLERANCE_METERS = 0.5;
    const NAVIGATION_BEARING_TOLERANCE_DEGREES = 0.5;
    const MAX_NAVIGATION_FRAME_DELTA_MS = 64;
    const MIN_NAVIGATION_POSITION_DURATION_MS = 80;
    const MAX_NAVIGATION_POSITION_DURATION_MS = 350;
    const MAX_BICYCLE_POSITION_DURATION_MS = 1200;
    const BACKGROUND_POSITION_DURATION_MS = 450;
    const MAX_NAVIGATION_POSITION_AGE_MS = 10_000;
    const NAVIGATION_RECENTER_TIMEOUT_MS = 10_000;
    const THREE_D_PITCH_THRESHOLD = 30;

    bicycleDiagnostics?.setCameraAsset(import.meta.url);

    function syncViewModeWithCamera() {
        const pitchIndicates3D = map.getPitch() >= THREE_D_PITCH_THRESHOLD;

        if (pitchIndicates3D !== is3D) {
            is3D = pitchIndicates3D;
            bicycleDiagnostics?.setCameraState(is3D, isFollowingUser);
            onViewModeChange(is3D);
        }
    }

    function smoothHeading(currentHeading, targetHeading) {
        // Normalise les angles entre 0 et 360 degrés.
        const normalize = (angle) => ((angle % 360) + 360) % 360;

        const current = normalize(currentHeading);
        const target = normalize(targetHeading);

        // Calcule le plus court chemin entre les deux angles.
        const difference = ((target - current + 540) % 360) - 180;

        // Applique un lissage progressif.
        return normalize(current + difference * HEADING_SMOOTHING_FACTOR);
    }

    function updateGpsNavigationHeading(position) {
        if (navigationMode !== 'bicycle' || !position) {
            return false;
        }

        const age = Date.now() - position.timestamp;
        const hasReliableGpsHeading =
            Number.isFinite(position.timestamp) &&
            age >= 0 &&
            age <= MAX_NAVIGATION_POSITION_AGE_MS &&
            Number.isFinite(position.heading) &&
            position.heading >= 0 &&
            position.heading <= 360 &&
            Number.isFinite(position.speed) &&
            position.speed >= MIN_HEADING_SPEED &&
            Number.isFinite(position.accuracy) &&
            position.accuracy >= 0 &&
            position.accuracy <= 25;

        if (!hasReliableGpsHeading) {
            return false;
        }

        const currentHeading =
            navigationOrientationHeading ?? map.getBearing();
        navigationOrientationHeading = smoothHeading(
            currentHeading,
            position.heading,
        );

        return true;
    }

    function hasReachedRecenter(options, distance = calculateDistanceBetweenCoordinates(
        map.getCenter().toArray(), options.center,
    )) {
        // Tolérances d’arrivée, distinctes du seuil de suivi GPS de 3 m.
        return distance < 1 &&
            Math.abs(map.getZoom() - options.zoom) < 0.01 &&
            Math.abs(map.getPitch() - options.pitch) < 1e-6;
    }

    function animateCamera(options, { fly = false, voluntary = false } = {}) {
        const cameraTransition = { fly };
        const interactionId = cameraInteractionId;
        activeCameraTransition = cameraTransition;
        let resolveTransition;
        const transition = new Promise((resolve) => {
            resolveTransition = resolve;
        });
        function releaseCamera(interrupted = false) {
            map.off('moveend', onMoveEnd);
            if (activeCameraTransition !== cameraTransition) return;

            activeCameraTransition = null;
            if (interrupted && isFollowingUser) setFollowing(false);
            else requestVisualFrame();
        }
        function onMoveEnd(event) {
            if (event.cameraTransition === cameraTransition) {
                const arrived = voluntary
                    ? hasReachedRecenter(options)
                    : Math.abs(map.getPitch() - options.pitch) < 1e-6;
                const isCurrent = !voluntary || interactionId === cameraInteractionId;
                releaseCamera(fly && !arrived);
                resolveTransition(arrived && isCurrent);
            }
        }

        try {
            // Le nouveau mouvement possède déjà la caméra si stop émet un moveend.
            map.stop();
            map.on('moveend', onMoveEnd);
            if (fly) map.flyTo(options, { cameraTransition });
            else map.easeTo(options, { cameraTransition });
        } catch (error) {
            releaseCamera();
            throw error;
        }

        return transition;
    }

    async function setView(nextIs3D) {
        if (nextIs3D === undefined) {
            cancelPendingNavigationRecenter();
            nextIs3D = !is3D;
        }

        if (!isChangingView && is3D !== nextIs3D && activeCameraTransition?.fly) {
            // Conserve le cadrage atteint par le vol quand la vue change.
            setFollowing(false);
        }

        const wasFollowing = isFollowingUser;
        const wasInteracting = isCameraInteractionActive;
        let reachedTarget = true;

        if (isChangingView) {
            // Respecte la transition déjà demandée, même si sa vue est différente.
            reachedTarget = await viewTransitionPromise;
        } else if (is3D !== nextIs3D) {
            isChangingView = true;
            cancelVisualFrames();
            is3D = nextIs3D;
            if (!is3D && shouldUseGpsHeading()) lastStableHeading = null;
            onCompassControlSuspended(!nextIs3D);
            bicycleDiagnostics?.setCameraState(is3D, isFollowingUser);
            onViewModeChange(is3D);

            try {
                viewTransitionPromise = animateCamera({
                    pitch: is3D ? 55 : 0,
                    bearing: is3D ? map.getBearing() : 0,
                    duration: 700,
                    essential: true,
                });
                requestVisualFrame();
                reachedTarget = await viewTransitionPromise;
            } finally {
                isChangingView = false;
                viewTransitionPromise = null;
                syncViewModeWithCamera();

                // En revenant en 2D, le seuil de 3 m ne retient plus le centre.
                if (!is3D && shouldUseGpsHeading() && isFollowingUser) {
                    followBackgroundTarget = true;
                }
                requestVisualFrame();
            }
        }

        return (
            reachedTarget &&
            (!wasFollowing || isFollowingUser) &&
            (wasInteracting || !isCameraInteractionActive) &&
            !isMouseCameraGestureActive
        );
    }

    async function ensure2DView() {
        while (true) {
            if (!isChangingView) {
                syncViewModeWithCamera();
                if (!is3D) {
                    return;
                }
            }

            await setView(false);
        }
    }

    function setFollowing(enabled) {
        const wasFollowing = isFollowingUser;
        isFollowingUser = enabled;
        bicycleDiagnostics?.setCameraState(is3D, isFollowingUser);

        if (!enabled) {
            invalidateInteraction();
            pendingUserPosition = null;
            followBackgroundTarget = false;
            if (shouldUseGpsHeading()) lastStableHeading = null;
            onCompassControlSuspended(true);
            // Annule le recentrage sans réinitialiser les gestionnaires du geste.
            if (activeCameraTransition && !isChangingView) map.stop(true);
        } else if (!wasFollowing && shouldUseGpsHeading()) {
            pendingUserPosition = visualTargetPosition ?? visualPosition;
        }

        requestVisualFrame();
    }

    function isFollowing() {
        return isFollowingUser;
    }

    function isIn3D() {
        return is3D;
    }

    function getInteractionId() {
        return cameraInteractionId;
    }

    function invalidateInteraction() {
        cancelPendingNavigationRecenter();
        const interactionId = ++cameraInteractionId;
        onInteractionInvalidated();
        return interactionId;
    }

    function canUseCompass() {
        return is3D && isFollowingUser && navigationMode !== 'bicycle';
    }

    function getNavigationOrientationHeading() {
        return navigationOrientationHeading;
    }

    function canFollowVisualPosition() {
        return (
            isFollowingUser &&
            !isChangingView &&
            !isCameraInteractionActive &&
            !isMouseCameraGestureActive &&
            !activeCameraTransition
        );
    }

    function cancelVisualFrames() {
        visualFrameGeneration++;

        if (visualFrameId !== null) {
            cancelAnimationFrame(visualFrameId);
            visualFrameId = null;
        }

        lastVisualFrameTime = null;
    }

    function isVisualPositionAnimating() {
        return visualStartTime !== null;
    }

    function getCameraUpdate(interpolatingBicycle = false) {
        if (!canFollowVisualPosition()) return null;

        const background = shouldUseGpsHeading();
        const heading = background ? lastStableHeading : navigationOrientationHeading;
        const currentBearing = map.getBearing();
        const targetBearing = is3D && heading !== null ? heading : currentBearing;
        const bearingDifference =
            ((targetBearing - currentBearing + 540) % 360) - 180;
        const rotate = Math.abs(bearingDifference) > NAVIGATION_BEARING_TOLERANCE_DEGREES;

        const position = visualPosition ?? (background ? null : lastGpsPosition);
        let center;
        if (position && (!background || followBackgroundTarget)) {
            const target = [position.longitude, position.latitude];
            const current = map.getCenter().toArray();
            const translate = background
                ? current[0] !== target[0] || current[1] !== target[1]
                : rotate || calculateDistanceBetweenCoordinates(current, target) >
                    (interpolatingBicycle ? 0 : NAVIGATION_CENTER_TOLERANCE_METERS);
            if (translate) {
                center = target;
            }
        }

        return center || rotate ? { center, currentBearing, bearingDifference } : null;
    }

    function hasValidCoordinates(position) {
        return (
            Number.isFinite(position?.longitude) &&
            Math.abs(position.longitude) <= 180 &&
            Number.isFinite(position.latitude) &&
            Math.abs(position.latitude) <= 90
        );
    }

    function isFreshNavigationPosition(position) {
        if (!hasValidCoordinates(position)) return false;

        const { timestamp } = position;
        const age = Date.now() - timestamp;
        return Number.isFinite(timestamp) && timestamp > 0 &&
            age >= 0 && age <= MAX_NAVIGATION_POSITION_AGE_MS;
    }

    function resetVisualPosition(position = null) {
        visualPosition = position ? { ...position } : null;
        visualStartPosition = null;
        visualTargetPosition = null;
        visualStartTime = null;
        visualDuration = 0;
    }

    function sameCoordinates(current, position) {
        return current !== null && current.longitude === position.longitude &&
            current.latitude === position.latitude;
    }

    function setVisualTarget(position, duration) {
        if (!visualPosition || sameCoordinates(visualPosition, position)) {
            resetVisualPosition(position);
            onVisualPositionFrame(visualPosition);
        } else {
            visualStartPosition = visualPosition;
            visualTargetPosition = { ...position };
            visualStartTime = performance.now();
            visualDuration = duration;
        }
    }

    function canSyncBackgroundPosition(position) {
        return (
            hasValidCoordinates(position) &&
            Number.isFinite(position.timestamp) &&
            position.timestamp > 0 &&
            position.timestamp <= Date.now() &&
            (lastVisualGpsTimestamp === null || position.timestamp >= lastVisualGpsTimestamp)
        );
    }

    function syncBackgroundPosition(position) {
        if (!canSyncBackgroundPosition(position)) return false;

        pendingUserPosition = isFollowingUser ? position : null;
        followBackgroundTarget = false;
        cancelVisualFrames();
        resetVisualPosition(position);
        lastGpsPosition = position;
        lastVisualGpsTimestamp = position.timestamp;
        requestVisualFrame();
        return true;
    }

    function updateBackgroundPosition(position) {
        if (
            !shouldUseGpsHeading() ||
            !canSyncBackgroundPosition(position) ||
            position.timestamp === lastVisualGpsTimestamp
        ) {
            return;
        }

        lastGpsPosition = position;
        lastVisualGpsTimestamp = position.timestamp;
        if (isFollowingUser) {
            pendingUserPosition = position;
            if (!sameCoordinates(visualTargetPosition, position)) followBackgroundTarget = false;
        }
        if (sameCoordinates(visualPosition, position)) {
            if (isVisualPositionAnimating()) {
                cancelVisualFrames();
                resetVisualPosition(position);
            }
        } else if (!sameCoordinates(visualTargetPosition, position)) {
            setVisualTarget(position, BACKGROUND_POSITION_DURATION_MS);
        }
        requestVisualFrame();
    }

    function updateNavigationVisualPosition(gpsPosition, displayedPosition) {
        if (!gpsPosition || !displayedPosition || shouldUseGpsHeading()) {
            return false;
        }

        const timestamp = gpsPosition.timestamp;
        if (
            !isFreshNavigationPosition(gpsPosition) ||
            !hasValidCoordinates(displayedPosition) ||
            (lastVisualGpsTimestamp !== null &&
                timestamp <= lastVisualGpsTimestamp)
        ) {
            return false;
        }

        const previousTimestamp = lastVisualGpsTimestamp;
        lastVisualGpsTimestamp = timestamp;
        lastGpsPosition = gpsPosition;
        updateGpsNavigationHeading(gpsPosition);
        if (bicycleDiagnostics?.collecting) {
            bicycleDiagnostics.recordVisualFix(gpsPosition, displayedPosition);
        }

        if (pendingNavigationRecenter && !pendingNavigationRecenter.voluntary && canFollowVisualPosition()) {
            recenter(gpsPosition, displayedPosition);
            return true;
        }

        const gpsInterval =
            previousTimestamp === null
                ? MIN_NAVIGATION_POSITION_DURATION_MS * 2
                : timestamp - previousTimestamp;
        const duration =
            navigationMode === 'bicycle'
                ? Math.max(
                      MIN_NAVIGATION_POSITION_DURATION_MS,
                      Math.min(
                          MAX_BICYCLE_POSITION_DURATION_MS,
                          gpsInterval,
                      ),
                  )
                : Math.max(
                      MIN_NAVIGATION_POSITION_DURATION_MS,
                      Math.min(
                          MAX_NAVIGATION_POSITION_DURATION_MS,
                          gpsInterval * 0.4,
                      ),
                  );

        setVisualTarget(displayedPosition, duration);
        requestVisualFrame();
        if (isVisualPositionAnimating() && bicycleDiagnostics?.collecting) {
            bicycleDiagnostics.recordInterpolation(
                visualStartTime,
                visualDuration,
                gpsPosition.speed,
            );
        }
        if (pendingNavigationRecenter?.voluntary) {
            if (pendingNavigationRecenter.isCurrent()) {
                recenter(gpsPosition, undefined, { voluntary: true });
            } else {
                cancelPendingNavigationRecenter();
            }
        }

        return true;
    }

    function updateVisualPositionForFrame(timestamp) {
        if (!isVisualPositionAnimating()) {
            return;
        }

        const progress = Math.min(1, Math.max(0, (timestamp - visualStartTime) / visualDuration));

        visualPosition = {
            ...visualTargetPosition,
            longitude:
                visualStartPosition.longitude +
                (visualTargetPosition.longitude - visualStartPosition.longitude) * progress,
            latitude:
                visualStartPosition.latitude +
                (visualTargetPosition.latitude - visualStartPosition.latitude) * progress,
        };

        onVisualPositionFrame(visualPosition);

        if (progress >= 1) {
            if (bicycleDiagnostics?.collecting) bicycleDiagnostics.endInterpolation(timestamp);
            visualStartPosition = null;
            visualTargetPosition = null;
            visualStartTime = null;
        }
    }

    function requestVisualFrame() {
        // Pendant une transition, seul le dernier fix attend la libération de la caméra.
        if (pendingUserPosition && canFollowVisualPosition()) {
            updateBackgroundCameraTarget(pendingUserPosition);
            pendingUserPosition = null;
        }

        if (visualFrameId !== null) return;
        if (!isVisualPositionAnimating() && !getCameraUpdate()) {
            if (canFollowVisualPosition()) followBackgroundTarget = false;
            return;
        }

        const frameGeneration = visualFrameGeneration;

        visualFrameId = requestAnimationFrame((timestamp) => {
            if (frameGeneration !== visualFrameGeneration) {
                return;
            }

            visualFrameId = null;

            const isInterpolatingBicyclePosition =
                navigationMode === 'bicycle' &&
                isVisualPositionAnimating();
            if (isInterpolatingBicyclePosition && bicycleDiagnostics?.collecting) {
                bicycleDiagnostics.recordRaf(timestamp, lastVisualFrameTime);
            }
            updateVisualPositionForFrame(timestamp);

            const elapsed =
                lastVisualFrameTime === null
                    ? 1000 / 60
                    : timestamp - lastVisualFrameTime;
            const frameDelta = Math.min(
                Math.max(elapsed, 0),
                MAX_NAVIGATION_FRAME_DELTA_MS,
            );

            lastVisualFrameTime = timestamp;

            const update = getCameraUpdate(isInterpolatingBicyclePosition);
            if (update) {
                const { center, currentBearing, bearingDifference } = update;
                const smoothingDuration = navigationMode === 'bicycle'
                    ? BICYCLE_BEARING_SMOOTHING_MS
                    : NAVIGATION_BEARING_SMOOTHING_MS;
                const bearingAlpha = 1 - Math.exp(-frameDelta / smoothingDuration);
                const bearing = Math.abs(bearingDifference) <= NAVIGATION_BEARING_TOLERANCE_DEGREES
                    ? currentBearing
                    : ((currentBearing + bearingDifference * bearingAlpha) % 360 + 360) % 360;

                bicycleDiagnostics?.countCameraMove();
                map.jumpTo(center ? { center, bearing } : { bearing }, { navigationCamera: true });
            }
            if (is3D && bicycleDiagnostics?.collecting && canFollowVisualPosition()) {
                bicycleDiagnostics.recordAngle(map.getBearing());
            }

            if (frameGeneration !== visualFrameGeneration) return;
            if (followBackgroundTarget && !isVisualPositionAnimating() && canFollowVisualPosition()) {
                followBackgroundTarget = false;
            }
            requestVisualFrame();
            if (visualFrameId === null) lastVisualFrameTime = null;
        });
    }

    function beginNavigationPositionTracking(
        initialPosition = null,
        mode = 'pedestrian',
    ) {
        invalidateInteraction();
        if (activeCameraTransition && !isChangingView) map.stop();
        cancelVisualFrames();
        pendingUserPosition = null;
        followBackgroundTarget = false;
        resetVisualPosition();
        lastVisualGpsTimestamp = null;
        navigationOrientationHeading = null;
        navigationMode = mode === 'bicycle' ? 'bicycle' : 'pedestrian';

        lastGpsPosition = null;

        if (isFreshNavigationPosition(initialPosition)) {
            visualPosition = { ...initialPosition };
            lastGpsPosition = initialPosition;
            lastVisualGpsTimestamp = initialPosition.timestamp;
            updateGpsNavigationHeading(initialPosition);
        }
    }

    function setNavigationMode(mode, position = lastGpsPosition) {
        if (mode !== 'pedestrian' && mode !== 'bicycle') {
            throw new RangeError(`Unsupported navigation mode: ${mode}`);
        }

        if (navigationMode === null || navigationMode === mode) {
            return navigationOrientationHeading;
        }

        navigationMode = mode;
        navigationOrientationHeading = null;
        lastStableHeading = null;

        if (mode === 'bicycle') {
            updateGpsNavigationHeading(position);
        }

        // Keep the active RAF/interpolation state; only the orientation policy changes.
        requestVisualFrame();

        return navigationOrientationHeading;
    }

    function clearNavigationVisualPosition() {
        if (navigationMode !== null) resetNavigationVisualPosition();
    }

    function resetNavigationVisualPosition() {
        cancelPendingNavigationRecenter();
        lastStableHeading = null;

        resetVisualPosition();
        lastGpsPosition = null;
        lastVisualGpsTimestamp = null;
        navigationOrientationHeading = null;
        navigationMode = null;
        cancelVisualFrames();
    }

    function updateFromCompass(reading) {
        // En 3D, la boussole est disponible hors navigation et à pied.
        if (!reading || !is3D || navigationMode === 'bicycle' || !canFollowVisualPosition()) {
            return false;
        }

        // Vérifie que la mesure est récente.
        const readingAge = Date.now() - reading.timestamp;
        const isReadingFresh =
            Number.isFinite(reading.timestamp) &&
            readingAge >= 0 &&
            readingAge < 1500;

        if (!isReadingFresh) {
            return false;
        }

        const compassHeading = reading.compassHeading;

        if (!Number.isFinite(compassHeading)) {
            return false;
        }

        // Conserve le lissage du cap.
        const currentBearing = lastStableHeading ?? map.getBearing();

        lastStableHeading = smoothHeading(currentBearing, compassHeading);

        if (!shouldUseGpsHeading()) {
            navigationOrientationHeading = lastStableHeading;
        }
        requestVisualFrame();
        return true;
    }

    function cancelPendingNavigationRecenter() {
        if (!pendingNavigationRecenter) return;
        clearTimeout(pendingNavigationRecenter.timeoutId);
        pendingNavigationRecenter = null;
    }

    function recenterOnNextNavigationFix({ voluntary = false, isCurrent = () => true, onTimeout } = {}) {
        cancelPendingNavigationRecenter();
        if (shouldUseGpsHeading() || (!voluntary && !canFollowVisualPosition())) return;

        const request = { voluntary, isCurrent, timeoutId: null };
        pendingNavigationRecenter = request;
        if (voluntary) {
            request.timeoutId = setTimeout(() => {
                if (pendingNavigationRecenter !== request) return;
                pendingNavigationRecenter = null;
                if (isCurrent()) onTimeout?.();
            }, NAVIGATION_RECENTER_TIMEOUT_MS);
        }
    }

    function recenter(
        position,
        displayedPosition,
        { preserveInterpolation = false, voluntary = false } = {},
    ) {
        const background = shouldUseGpsHeading();
        if (background && !canSyncBackgroundPosition(position)) return;
        const useCurrentNavigationPosition = !background && (
            !isFreshNavigationPosition(position) ||
            (lastVisualGpsTimestamp !== null && (
                position.timestamp < lastVisualGpsTimestamp ||
                // À timestamp égal, seul le moteur fournit une projection à afficher.
                (position.timestamp === lastVisualGpsTimestamp && displayedPosition === undefined)
            ))
        );

        let target = displayedPosition ?? position;
        if (useCurrentNavigationPosition) {
            if (!isFreshNavigationPosition(lastGpsPosition)) return;
            // Recentrer sur le marqueur affiché, puis laisser l’interpolation se poursuivre.
            target = visualPosition ?? lastGpsPosition;
        } else if (preserveInterpolation && !background) {
            // Le marqueur peut déjà interpoler un fix reçu pendant la bascule 3D.
            target = visualPosition ?? target;
        }
        if (!target) return;

        const keepInterpolation = preserveInterpolation || useCurrentNavigationPosition;
        cancelPendingNavigationRecenter();
        if (!keepInterpolation) {
            bicycleDiagnostics?.resetInterpolation();
            if (!background) {
                lastGpsPosition = position;
                resetVisualPosition(target);
                lastVisualGpsTimestamp = position.timestamp;
                onVisualPositionFrame(visualPosition);
            }
        }
        onCompassControlSuspended();
        clearTimeout(cameraResumeTimeout);
        cameraResumeTimeout = null;
        isCameraInteractionActive = false;

        setFollowing(true);
        if (!keepInterpolation) cancelVisualFrames();

        const options = {
            center: [target.longitude, target.latitude],
            zoom: is3D ? 17.5 : 17,
            pitch: is3D ? 55 : 0,
            duration: 500,
            essential: !voluntary,
        };
        let fly = false;
        if (voluntary && background) {
            const distance = calculateDistanceBetweenCoordinates(map.getCenter().toArray(), options.center);
            if (!map.isMoving() && hasReachedRecenter(options, distance)) {
                requestVisualFrame();
                return Promise.resolve(true);
            }

            fly = distance > 100;
            if (!fly) {
                const { x, y } = map.project(options.center);
                const { clientWidth, clientHeight } = map.getContainer();
                fly = !(x >= 0 && x <= clientWidth && y >= 0 && y <= clientHeight);
            }
            options.duration = Math.min(2_000, 320 + 330 * Math.log1p(distance / 100) +
                90 * Math.abs(options.zoom - map.getZoom()));
            if (fly && isFreshNavigationPosition(position) &&
                Number.isFinite(position.accuracy) && position.accuracy >= 0 && position.accuracy <= 25 &&
                Number.isFinite(position.speed) && position.speed >= MIN_HEADING_SPEED) {
                // Limite à environ 5 m le déplacement pendant le vol, avec un minimum de 500 ms.
                options.duration = Math.min(options.duration, Math.max(500, 5_000 / position.speed));
            }
        }

        const transition = animateCamera(options, { fly, voluntary });
        if (keepInterpolation || fly) {
            requestVisualFrame();
        }
        return transition;
    }

    function updateBackgroundCameraTarget(position) {
        const isGpsHeadingReliable =
            Number.isFinite(position.heading) &&
            Number.isFinite(position.speed) &&
            position.speed >= MIN_HEADING_SPEED;

        // Décider sur le fix réel, une seule fois pour toute la translation.
        followBackgroundTarget ||= !is3D || isGpsHeadingReliable ||
            calculateDistanceBetweenCoordinates(
                map.getCenter().toArray(),
                [position.longitude, position.latitude],
            ) >= 3;

        // En 3D hors navigation, le cap GPS fiable et la boussole partagent la cible.
        if (is3D && isGpsHeadingReliable) {
            lastStableHeading = smoothHeading(lastStableHeading ?? map.getBearing(), position.heading);
        }
    }

    function initManualCameraControl() {
        function suspendCameraControl() {
            clearTimeout(cameraResumeTimeout);
            cancelVisualFrames();

            console.log('Suspension caméra déclenchée', {
                following: isFollowingUser,
                time: new Date().toLocaleTimeString(),
            });

            isCameraInteractionActive = true;
            setFollowing(false);
        }

        function scheduleCameraResume() {
            clearTimeout(cameraResumeTimeout);

            cameraResumeTimeout = setTimeout(() => {
                isCameraInteractionActive = false;
                requestVisualFrame();
            }, 500);
        }

        function pauseNavigationCameraForMouseDown() {
            invalidateInteraction();
            isMouseCameraGestureActive = true;
            cancelVisualFrames();
            onCompassControlSuspended();
            requestVisualFrame();
        }

        function resumeNavigationCameraAfterMouseUp() {
            if (!isMouseCameraGestureActive) {
                return;
            }

            isMouseCameraGestureActive = false;
            scheduleCameraResume();
            requestVisualFrame();
        }

        const canvasContainer = map.getCanvasContainer();
        const ownerDocument = canvasContainer.ownerDocument;

        // Début des interactions tactiles
        map.on('touchstart', suspendCameraControl);

        // Fin des interactions tactiles
        map.on('touchend', scheduleCameraResume);
        map.on('touchcancel', scheduleCameraResume);

        // Déplacement manuel
        map.on('dragstart', suspendCameraControl);
        map.on('dragend', scheduleCameraResume);

        // Zoom manuel à la molette. zoomstart se déclenche aussi pour les animations programmatiques.
        map.on('wheel', () => {
            suspendCameraControl();
            scheduleCameraResume();
        });

        // Suspend le suivi si une autre action démarre un mouvement caméra.
        // Les mouvements du coordinateur portent un marqueur dans eventData.
        map.on('movestart', (event) => {
            if (
                !event.navigationCamera &&
                ((!shouldUseGpsHeading() && is3D && canFollowVisualPosition()) ||
                    (isMouseCameraGestureActive &&
                        is3D &&
                        !shouldUseGpsHeading() &&
                        isFollowingUser &&
                        !isChangingView &&
                        !isCameraInteractionActive &&
                        !activeCameraTransition))
            ) {
                suspendCameraControl();
            }
        });

        // jumpTo() réinitialise les gestionnaires d'entrée MapLibre. Suspend
        // le rendu avant que ceux-ci commencent à traiter un geste souris.
        canvasContainer.addEventListener(
            'mousedown',
            pauseNavigationCameraForMouseDown,
            true,
        );
        ownerDocument.addEventListener(
            'mouseup',
            resumeNavigationCameraAfterMouseUp,
            true,
        );
    }

    function clearPendingPosition() {
        pendingUserPosition = null;
        followBackgroundTarget = false;
        resetNavigationVisualPosition();
    }

    map.on('pitch', () => {
        if (isChangingView) {
            return;
        }

        syncViewModeWithCamera();
    });

    return {
        setView,
        ensure2DView,
        setFollowing,
        isFollowing,
        isIn3D,
        getInteractionId,
        invalidateInteraction,
        canUseCompass,
        getNavigationOrientationHeading,
        getLastGpsPosition: () => lastGpsPosition,
        updateFromCompass,
        beginNavigationPositionTracking,
        setNavigationMode,
        updateNavigationVisualPosition,
        updateBackgroundPosition,
        syncBackgroundPosition,
        clearNavigationVisualPosition,
        recenterOnNextNavigationFix,
        recenter,
        initManualCameraControl,
        clearPendingPosition,
    };
}
