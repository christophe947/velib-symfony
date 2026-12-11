import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const moduleUrl = (source) =>
    `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const asset = (file) =>
    readFile(new URL(`../assets/maplibre/${file}`, import.meta.url), 'utf8');
const source = await asset('navigation/bicycleDiagnostics.js');
const { createBicycleDiagnostics, initBicycleDiagnostics } = await import(
    moduleUrl(source.replace('../geography/geometry.js', moduleUrl(await asset('geography/geometry.js'))))
);

function setup() {
    let time = 0;
    const reports = [];
    const diagnostics = createBicycleDiagnostics({
        now: () => time,
        onReport: (report) => reports.push(report),
    });
    return {
        diagnostics,
        reports,
        start: diagnostics.setMode,
        at(timeMs) { time = timeMs; },
        progress: diagnostics.recordProgress,
    };
}

test('seul diagVelo=1 initialise une interface et une collecte', () => {
    for (const search of ['', '?diagVelo', '?diagVelo=0', '?diagVelo=true', '?other=1']) {
        assert.equal(initBicycleDiagnostics(search), undefined);
    }
});

test('distingue la cadence GPS, la progression, les fixes affichés et les bascules de projection', () => {
    const { diagnostics, reports, at, progress, start } = setup();
    diagnostics.setCameraAsset('https://example.test/assets/cameraController-Abcdefg.js');
    start('bicycle');
    const raw = { longitude: 2.123456, latitude: 48.987654, speed: 4 };
    const projected = { ...raw, latitude: raw.latitude + 0.00005 };
    at(100);
    diagnostics.recordGps(15_000);
    progress();
    diagnostics.recordVisualFix(raw, raw);
    at(400);
    diagnostics.recordGps(15_500);
    diagnostics.recordVisualFix(raw, projected);
    at(900);
    diagnostics.recordGps(15_500);
    at(1_100);
    diagnostics.recordGps(15_490);
    progress();
    diagnostics.recordVisualFix(raw, raw);
    diagnostics.finish();
    assert.match(reports[0], /Code caméra : cameraController-Abcdefg\.js/);
    assert.match(reports[0], /affichage accepté : 4 \/ 2 \/ 3/);
    assert.match(reports[0], /callbacks GPS : 3 · moy\. 333\.3 ms .* max 500\.0 ms/);
    assert.match(reports[0], /timestamps GPS : 2 · moy\. 250\.0 ms .* inversé : 1/);
    assert.match(reports[0], /Intervalles de progression : 1 · moy\. 1000\.0 ms/);
    assert.match(reports[0], /Bascules brut ↔ projeté : 2 · écart projeté : 1 · moy\. 5\.6 m/);
    assert.doesNotMatch(reports[0], /2\.123456|48\.987654|15000|example\.test/);
});

test('les pauses à vélo restent séparées des intervalles RAF et les angles passent par zéro', () => {
    const { diagnostics, reports, start } = setup();
    start('bicycle');
    diagnostics.recordInterpolation(1_000, 140, 4);
    diagnostics.recordRaf(1_000, null);
    diagnostics.recordRaf(1_017, 1_000);
    diagnostics.recordRaf(1_051, 1_017);
    diagnostics.recordRaf(1_086, 1_051);
    diagnostics.recordRaf(1_140, 1_086);
    diagnostics.endInterpolation(1_140);
    diagnostics.recordInterpolation(1_300, 500, 4);
    diagnostics.recordRaf(1_316, 1_140);
    diagnostics.endInterpolation(1_800);
    const stopped = { speed: 0 };
    diagnostics.recordVisualFix(stopped, stopped);
    diagnostics.recordInterpolation(2_000, 200, 4);
    diagnostics.countMarkerRotation(359);
    diagnostics.recordAngle(1);
    diagnostics.countMarkerRotation();
    diagnostics.recordAngle(100);
    diagnostics.finish();
    assert.match(reports[0], /Durées d’interpolation demandées : 3/);
    assert.match(reports[0], /Pauses en mouvement : 1 · cumul 160\.0 ms · max 160\.0 ms/);
    assert.match(reports[0], /Intervalles RAF en interpolation : 4 · moy\. 35\.0 ms/);
    assert.match(reports[0], /Intervalles RAF > 34 ms : 2\/4 \(50\.0 %\)/);
    assert.match(reports[0], /Écart flèche\/caméra .* : 1 · moy\. 2\.0 °/);
});

test('mesure un angle déjà appliqué sans le compter comme une rotation', () => {
    const { diagnostics, reports, start } = setup();
    start('bicycle');
    diagnostics.recordMarkerHeading(0);
    diagnostics.recordAngle(359);
    diagnostics.recordMarkerHeading(undefined);
    diagnostics.recordAngle(10);
    diagnostics.finish();
    assert.match(reports[0], /Écart flèche\/caméra .* : 1 · moy\. 1\.0 °/);
    assert.match(reports[0], /setRotation 0/);
});

test('cumule uniquement les phases vélo visibles, sans combler les trous entre phases', () => {
    const { diagnostics, reports, at, progress, start } = setup();
    start('pedestrian');
    diagnostics.recordGps(10_000);
    diagnostics.countMarkerMove();
    assert.equal(diagnostics.collecting, false);
    at(1_000);
    diagnostics.setMode('bicycle');
    diagnostics.setCameraState(true, true);
    diagnostics.recordGps(11_000);
    progress();
    assert.equal(diagnostics.collecting, true);
    at(2_000);
    diagnostics.setCameraState(true, false);
    diagnostics.recordInterpolation(2_000, 500, 4);
    diagnostics.recordRaf(2_020, null);
    diagnostics.endInterpolation(2_500);
    at(3_000);
    diagnostics.setVisible(false);
    assert.equal(diagnostics.collecting, false);
    diagnostics.recordGps(13_000);
    diagnostics.countRouteUpdate();
    at(6_000);
    diagnostics.setVisible(true);
    diagnostics.setCameraState(false, true);
    diagnostics.recordGps(16_000);
    progress();
    diagnostics.recordInterpolation(6_000, 500, 4);
    diagnostics.recordRaf(6_020, 2_020);
    assert.equal(diagnostics.collecting, true);
    at(7_000);
    diagnostics.setMode('pedestrian');
    assert.equal(diagnostics.collecting, false);
    at(8_000);
    diagnostics.finish();
    assert.match(reports[0], /Collecte vélo au premier plan : 3\.0 s/);
    assert.match(reports[0], /activé : 2\.0 s · désactivé : 1\.0 s/);
    assert.match(reports[0], /2D : 1\.0 s · 3D : 2\.0 s/);
    assert.match(reports[0], /affichage accepté : 2 \/ 2 \/ 0/);
    assert.match(reports[0], /Intervalles des callbacks GPS : aucun/);
    assert.match(reports[0], /Pauses en mouvement : 0/);
    assert.match(reports[0], /Intervalles RAF > 34 ms : 0\/0/);
    assert.match(reports[0], /setLngLat 0 .* setData 0/);
});

test('le dernier bilan survit à un parcours piéton et seule la session vélo suivante le remplace', () => {
    const { diagnostics, reports, start } = setup();
    start('bicycle');
    diagnostics.countMarkerMove();
    diagnostics.finish();
    assert.equal(reports.length, 1);
    start('pedestrian');
    diagnostics.recordGps(10_000);
    diagnostics.finish();
    assert.equal(reports.length, 1);
    start('bicycle');
    diagnostics.countCameraMove();
    diagnostics.finish();
    diagnostics.finish();
    assert.match(reports[0], /setLngLat 1 .* jumpTo 0/);
    assert.match(reports[1], /setLngLat 0 .* jumpTo 1/);
    assert.equal(reports.length, 2);
});

test('le bilan apparaît après l’arrêt et reste sélectionnable si la copie échoue', async () => {
    const events = new Map();
    const textarea = { focus() {}, select() { this.selected = true; } };
    const status = {};
    const button = {
        addEventListener(type, listener) { events.set(type, listener); },
    };
    const dialog = {
        setAttribute() {},
        querySelector(selector) {
            if (selector === 'textarea') return textarea;
            if (selector === '[role="status"]') return status;
            return { addEventListener(_type, listener) { events.set('copy', listener); } };
        },
        showModal() { this.open = true; },
    };
    const document = {
        createElement(tag) { return tag === 'button' ? button : dialog; },
        body: { append() {} },
        getElementById() { return null; },
        addEventListener(type, listener) { events.set(type, listener); },
        hidden: false,
    };
    const clipboard = {
        copied: null,
        async writeText(text) {
            if (this.denied) throw new Error('Permission denied');
            this.copied = text;
        },
    };
    const diagnostics = initBicycleDiagnostics('?diagVelo=1', document, clipboard);
    assert.equal(button.hidden, true);
    diagnostics.setMode('bicycle');
    assert.equal(button.hidden, true);
    diagnostics.finish();
    assert.equal(button.hidden, false);
    events.get('click')();
    assert.equal(dialog.open, true);
    await events.get('copy')();
    assert.match(clipboard.copied, /Vélib Tracker — Bilan vélo/);
    clipboard.denied = true;
    await events.get('copy')();
    assert.equal(textarea.selected, true);
    assert.match(status.textContent, /menu iPhone/);
});
