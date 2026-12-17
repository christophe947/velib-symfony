import { calculateDistanceBetweenCoordinates } from '../geography/geometry.js';

export function createCameraController(
    map,
    {
        onViewModeChange = () => {},
        onCompassControlSuspended = () => {},
        onVisualPositionFrame = () => {},
        shouldUseGpsHeading = () => true,
        bicycleDiagnostics,
    } = {},
) {
    let is3D = false;
    let isFollowingUser = false;
    let isCompassCameraPaused = false;
    let isCameraInteractionActive = false;
    let cameraInteractionId = 0;
    let cameraResumeTimeout = null;
    let lastStableHeading = null;
    let isChangingView = false;
    let viewTransitionPromise = null;
    let pendingUserPosition = null;
    let lastGpsPosition = null;
    let navigationOrientationHeading = null;
    let navigationMode = null;
    let isInitialRecenterPending = false;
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
    const NAVIGATION_CENTER_TOLERANCE_METERS = 0.5;
    const NAVIGATION_BEARING_TOLERANCE_DEGREES = 0.5;
    const MAX_NAVIGATION_FRAME_DELTA_MS = 64;
    const MIN_NAVIGATION_POSITION_DURATION_MS = 80;
    const MAX_NAVIGATION_POSITION_DURATION_MS = 350;
    const MAX_BICYCLE_POSITION_DURATION_MS = 1200;
    const BACKGROUND_POSITION_DURATION_MS = 450;
    const MAX_NAVIGATION_POSITION_AGE_MS = 10_000;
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

    function animateCamera(options) {
        map.stop();
        isCompassCameraPaused = true;

        const cameraTransition = {};
        let resolveTransition;
        const transition = new Promise((resolve) => {
            resolveTransition = resolve;
        });
        function releaseCamera() {
            map.off('moveend', onMoveEnd);
            isCompassCameraPaused = false;
            requestVisualFrame();
        }
        function onMoveEnd(event) {
            if (event.cameraTransition === cameraTransition) {
                releaseCamera();
                resolveTransition(Math.abs(map.getPitch() - options.pitch) < 1e-6);
            }
        }

        map.on('moveend', onMoveEnd);
        try {
            map.easeTo(options, { cameraTransition });
        } catch (error) {
            releaseCamera();
            throw error;
        }

        return transition;
    }

    async function setView(nextIs3D) {
        if (nextIs3D === undefined) {
            isInitialRecenterPending = false;
            nextIs3D = !is3D;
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

                if (pendingUserPosition) {
                    const position = pendingUserPosition;
                    pendingUserPosition = null;
                    applyFollowPosition(position);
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
        isFollowingUser = enabled;
        bicycleDiagnostics?.setCameraState(is3D, isFollowingUser);

        if (!enabled) {
            isInitialRecenterPending = false;
            onCompassControlSuspended(true);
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

    function canUseCompass() {
        return is3D && isFollowingUser && navigationMode !== 'bicycle';
    }

    function getNavigationOrientationHeading() {
        return navigationOrientationHeading;
    }

    function canFollowNavigationPosition() {
        return (
            !shouldUseGpsHeading() &&
            isFollowingUser &&
            !isChangingView &&
            !isCameraInteractionActive &&
            !isMouseCameraGestureActive &&
            !isCompassCameraPaused
        );
    }

    function canCoordinateNavigationCamera() {
        return is3D && canFollowNavigationPosition();
    }

    function cancelVisualFrames() {
        visualFrameGeneration++;

        if (visualFrameId !== null) {
            cancelAnimationFrame(visualFrameId);
            visualFrameId = null;
        }

        lastVisualFrameTime = null;
    }

    function getNavigationCameraTargets() {
        const position = visualPosition ?? lastGpsPosition;
        const targetCenter = position
            ? [position.longitude, position.latitude]
            : map.getCenter().toArray();
        const targetBearing =
            is3D && navigationOrientationHeading !== null
                ? navigationOrientationHeading
                : map.getBearing();

        return { targetCenter, targetBearing };
    }

    function isVisualPositionAnimating() {
        return visualStartTime !== null;
    }

    function hasNavigationCameraWork() {
        if (!canFollowNavigationPosition()) {
            return false;
        }

        const { targetCenter, targetBearing } = getNavigationCameraTargets();
        const centerDistance = calculateDistanceBetweenCoordinates(
            map.getCenter().toArray(),
            targetCenter,
        );
        const bearingDifference =
            ((targetBearing - map.getBearing() + 540) % 360) - 180;

        return (
            centerDistance > NAVIGATION_CENTER_TOLERANCE_METERS ||
            Math.abs(bearingDifference) > NAVIGATION_BEARING_TOLERANCE_DEGREES
        );
    }

    function hasValidCoordinates(position) {
        return (
            Number.isFinite(position?.longitude) &&
            Math.abs(position.longitude) <= 180 &&
            Number.isFinite(position.latitude) &&
            Math.abs(position.latitude) <= 90
        );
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

        requestVisualFrame();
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

        pendingUserPosition = null;
        cancelVisualFrames();
        resetVisualPosition(position);
        lastVisualGpsTimestamp = position.timestamp;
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

        lastVisualGpsTimestamp = position.timestamp;
        if (sameCoordinates(visualPosition, position)) {
            if (isVisualPositionAnimating()) {
                cancelVisualFrames();
                resetVisualPosition(position);
            }
        } else if (!sameCoordinates(visualTargetPosition, position)) {
            setVisualTarget(position, BACKGROUND_POSITION_DURATION_MS);
        }
        followPosition(position);
    }

    function updateNavigationVisualPosition(gpsPosition, displayedPosition) {
        if (!gpsPosition || !displayedPosition || shouldUseGpsHeading()) {
            return false;
        }

        const timestamp = gpsPosition.timestamp;
        const age = Date.now() - timestamp;
        const hasValidGpsPosition =
            Number.isFinite(timestamp) &&
            timestamp > 0 &&
            age >= 0 &&
            age <= MAX_NAVIGATION_POSITION_AGE_MS &&
            hasValidCoordinates(gpsPosition) &&
            hasValidCoordinates(displayedPosition);

        if (
            !hasValidGpsPosition ||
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

        if (isInitialRecenterPending && canFollowNavigationPosition()) {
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
        if (isVisualPositionAnimating() && bicycleDiagnostics?.collecting) {
            bicycleDiagnostics.recordInterpolation(
                visualStartTime,
                visualDuration,
                gpsPosition.speed,
            );
        }

        return true;
    }

    function updateVisualPositionForFrame(timestamp) {
        if (!isVisualPositionAnimating()) {
            return visualPosition;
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

        return visualPosition;
    }

    function requestVisualFrame() {
        if (
            !isVisualPositionAnimating() &&
            !hasNavigationCameraWork()
        ) {
            return;
        }

        if (visualFrameId !== null) {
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
            const framePosition = updateVisualPositionForFrame(timestamp);

            const elapsed =
                lastVisualFrameTime === null
                    ? 1000 / 60
                    : timestamp - lastVisualFrameTime;
            const frameDelta = Math.min(
                Math.max(elapsed, 0),
                MAX_NAVIGATION_FRAME_DELTA_MS,
            );

            lastVisualFrameTime = timestamp;

            if (canFollowNavigationPosition()) {
                const bearingAlpha =
                    1 - Math.exp(-frameDelta / NAVIGATION_BEARING_SMOOTHING_MS);
                const { targetCenter, targetBearing } =
                    getNavigationCameraTargets();
                const currentCenter = map.getCenter();
                const currentBearing = map.getBearing();
                const centerDistance = calculateDistanceBetweenCoordinates(
                    currentCenter.toArray(),
                    targetCenter,
                );
                const bearingDifference =
                    ((targetBearing - currentBearing + 540) % 360) - 180;

                const centerTolerance = isInterpolatingBicyclePosition
                    ? 0
                    : NAVIGATION_CENTER_TOLERANCE_METERS;

                if (
                    centerDistance > centerTolerance ||
                    Math.abs(bearingDifference) >
                        NAVIGATION_BEARING_TOLERANCE_DEGREES
                ) {
                    const nextBearing =
                        Math.abs(bearingDifference) <=
                        NAVIGATION_BEARING_TOLERANCE_DEGREES
                            ? currentBearing
                            : ((currentBearing +
                                  bearingDifference * bearingAlpha) %
                                  360 +
                                  360) %
                              360;

                    bicycleDiagnostics?.countCameraMove();
                    map.jumpTo(
                        {
                            center: framePosition
                                ? [
                                      framePosition.longitude,
                                      framePosition.latitude,
                                  ]
                                : targetCenter,
                            bearing: nextBearing,
                        },
                        { navigationCamera: true },
                    );
                }
                if (is3D && bicycleDiagnostics?.collecting) {
                    bicycleDiagnostics.recordAngle(map.getBearing());
                }
            }

            if (
                frameGeneration === visualFrameGeneration &&
                (isVisualPositionAnimating() ||
                    hasNavigationCameraWork())
            ) {
                requestVisualFrame();
            } else {
                lastVisualFrameTime = null;
            }
        });
    }

    function beginNavigationPositionTracking(
        initialPosition = null,
        mode = 'pedestrian',
    ) {
        isInitialRecenterPending = false;
        cancelVisualFrames();
        pendingUserPosition = null;
        resetVisualPosition();
        lastVisualGpsTimestamp = null;
        navigationOrientationHeading = null;
        navigationMode = mode === 'bicycle' ? 'bicycle' : 'pedestrian';

        lastGpsPosition = null;

        const age = Date.now() - initialPosition?.timestamp;

        if (
            Number.isFinite(initialPosition?.timestamp) &&
            initialPosition.timestamp > 0 &&
            age >= 0 &&
            age <= MAX_NAVIGATION_POSITION_AGE_MS &&
            hasValidCoordinates(initialPosition)
        ) {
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
        isInitialRecenterPending = false;
        resetNavigationVisualPosition();
    }

    function resetNavigationVisualPosition() {
        if (navigationMode === 'bicycle') {
            lastStableHeading = null;
        }

        resetVisualPosition();
        lastVisualGpsTimestamp = null;
        navigationOrientationHeading = null;
        navigationMode = null;
        cancelVisualFrames();
    }

    function updateFromCompass(reading) {
        if (!reading) {
            return false;
        }

        // La boussole pilote la caméra uniquement en navigation 3D,
        // lorsque le suivi est actif et qu'aucune transition n'est en cours.
        if (
            !is3D ||
            navigationMode === 'bicycle' ||
            !isFollowingUser ||
            isChangingView ||
            isCameraInteractionActive ||
            isCompassCameraPaused ||
            isMouseCameraGestureActive
        ) {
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
            requestVisualFrame();
            return true;
        }

        // Anime progressivement l'orientation de la caméra.
        map.easeTo({
            bearing: lastStableHeading,
            duration: 100,
            essential: true,
        });

        return true;
    }

    function recenterOnNextNavigationFix() {
        isInitialRecenterPending = canFollowNavigationPosition();
    }

    function recenter(
        position,
        displayedPosition = position,
        { preserveInterpolation = false } = {},
    ) {
        const useBackgroundTarget = shouldUseGpsHeading() && !canSyncBackgroundPosition(position);
        if (useBackgroundTarget) {
            // Le watch a pu dépasser la réponse GPS ponctuelle pendant le recentrage.
            position = visualTargetPosition ?? visualPosition;
            displayedPosition = position;
        }
        if (!position) {
            return;
        }

        isInitialRecenterPending = false;
        if (!preserveInterpolation) {
            bicycleDiagnostics?.resetInterpolation();
            lastGpsPosition = position;
        }
        if (preserveInterpolation) {
            // Le marqueur peut déjà interpoler un fix reçu pendant la bascule 3D.
            displayedPosition = visualPosition ?? displayedPosition;
        } else if (!shouldUseGpsHeading()) {
            const age = Date.now() - position.timestamp;
            const isFreshNavigationPosition =
                Number.isFinite(position.timestamp) &&
                position.timestamp > 0 &&
                age >= 0 &&
                age <= MAX_NAVIGATION_POSITION_AGE_MS &&
                (lastVisualGpsTimestamp === null ||
                    position.timestamp >= lastVisualGpsTimestamp);

            if (isFreshNavigationPosition) {
                resetVisualPosition(displayedPosition);
                lastVisualGpsTimestamp = position.timestamp;
                onVisualPositionFrame(visualPosition);
            }
        }
        onCompassControlSuspended();
        clearTimeout(cameraResumeTimeout);
        cameraResumeTimeout = null;
        isCameraInteractionActive = false;

        setFollowing(true);
        if (!useBackgroundTarget) cancelVisualFrames();

        const transition = animateCamera({
            center: [displayedPosition.longitude, displayedPosition.latitude],
            zoom: is3D ? 17.5 : 17,
            pitch: is3D ? 55 : 0,
            duration: 500,
            essential: true,
        });
        if (preserveInterpolation) {
            requestVisualFrame();
        }
        return transition;
    }

    function followPosition(position) {
        if (!position) return;

        if (isChangingView) {
            if (isFollowingUser) pendingUserPosition = position;
            return;
        }

        applyFollowPosition(position);
    }

    function applyFollowPosition(position) {
        if (!isFollowingUser || isCompassCameraPaused) {
            return;
        }

        // Vérifie si le cap GPS est suffisamment fiable.
        const isGpsHeadingReliable =
            Number.isFinite(position.heading) &&
            Number.isFinite(position.speed) &&
            position.speed >= MIN_HEADING_SPEED;

        // Distance entre le centre de la carte et la position GPS.
        const distanceToUser = calculateDistanceBetweenCoordinates(
            map.getCenter().toArray(),
            [position.longitude, position.latitude],
        );

        /*
         * En 3D, lorsque le cap GPS n'est pas fiable
         * (notamment à l'arrêt), on ignore les petits déplacements GPS.
         *
         * Cela évite de relancer constamment l'animation de la caméra
         * à cause des imprécisions du GPS.
         */
        if (is3D && !isGpsHeadingReliable && distanceToUser < 3) {
            return;
        }

        lastGpsPosition = position;

        if (is3D && !shouldUseGpsHeading()) {
            requestVisualFrame();
            return;
        }

        const cameraOptions = {
            center: [position.longitude, position.latitude],
            duration: BACKGROUND_POSITION_DURATION_MS,
            essential: true,
        };

        // En 2D, on conserve le comportement actuel.
        // En 3D, le cap GPS ne pilote plus l'orientation de la caméra.
        // La boussole s'en charge.
        if (
            is3D &&
            isGpsHeadingReliable &&
            shouldUseGpsHeading()
        ) {
            const currentBearing = lastStableHeading ?? map.getBearing();

            lastStableHeading = smoothHeading(currentBearing, position.heading);

            cameraOptions.bearing = lastStableHeading;
        }

        map.easeTo(cameraOptions);
    }

    function initManualCameraControl() {
        function suspendCameraControl() {
            cameraInteractionId++;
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
            isInitialRecenterPending = false;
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
                (canCoordinateNavigationCamera() ||
                    (isMouseCameraGestureActive &&
                        is3D &&
                        !shouldUseGpsHeading() &&
                        isFollowingUser &&
                        !isChangingView &&
                        !isCameraInteractionActive &&
                        !isCompassCameraPaused))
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
        lastGpsPosition = null;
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
        canUseCompass,
        getNavigationOrientationHeading,
        updateFromCompass,
        beginNavigationPositionTracking,
        setNavigationMode,
        updateNavigationVisualPosition,
        updateBackgroundPosition,
        syncBackgroundPosition,
        clearNavigationVisualPosition,
        recenterOnNextNavigationFix,
        recenter,
        followPosition,
        initManualCameraControl,
        clearPendingPosition,
    };
}
