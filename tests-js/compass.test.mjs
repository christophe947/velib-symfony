import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const source = await readFile(new URL('../assets/maplibre/navigation/compass.js', import.meta.url), 'utf8');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
let moduleId = 0;

async function createHarness(t) {
    const permissions = [];
    const listeners = new Map([
        ['deviceorientation', new Set()],
        ['deviceorientationabsolute', new Set()],
    ]);
    const DeviceOrientationEvent = {
        requestPermission() {
            return new Promise((resolve) => permissions.push(resolve));
        },
    };
    const globals = {
        DeviceOrientationEvent,
        screen: { orientation: { angle: 0 } },
        window: {
            DeviceOrientationEvent,
            addEventListener(type, handler) { listeners.get(type).add(handler); },
            removeEventListener(type, handler) { listeners.get(type).delete(handler); },
        },
    };
    for (const [key, value] of Object.entries(globals)) {
        const previous = Object.getOwnPropertyDescriptor(globalThis, key);
        Object.defineProperty(globalThis, key, { configurable: true, value });
        t.after(() => previous
            ? Object.defineProperty(globalThis, key, previous)
            : delete globalThis[key]);
    }

    return {
        ...await import(`${moduleUrl}#${++moduleId}`),
        permissions,
        assertListeners(count) {
            assert.deepEqual([...listeners.values()].map((handlers) => handlers.size), [count, count]);
        },
        emitReading(heading) {
            for (const handler of listeners.get('deviceorientation')) {
                handler({ webkitCompassHeading: heading });
            }
        },
    };
}

test('requests permission during start and receives readings after grant', async (t) => {
    const compass = await createHarness(t);
    const readings = [];
    const starting = compass.startCompass((reading) => readings.push(reading.compassHeading));
    assert.equal(compass.permissions.length, 1);
    compass.assertListeners(0);

    compass.permissions[0]('granted');
    await starting;
    compass.assertListeners(1);
    compass.emitReading(42);
    assert.deepEqual(readings, [42]);
    assert.equal(compass.canReactivateCompass(), true);
});

test('concurrent starts share permission and only the latest callback receives readings', async (t) => {
    const compass = await createHarness(t);
    const first = compass.startCompass(() => assert.fail('Outdated reading callback'));
    const readings = [];
    const second = compass.startCompass((reading) => readings.push(reading.compassHeading));
    assert.equal(compass.permissions.length, 1);

    compass.permissions[0]('granted');
    await Promise.all([first, second]);
    compass.assertListeners(1);
    compass.emitReading(90);
    assert.deepEqual(readings, [90]);

    compass.stopCompass();
    compass.assertListeners(0);
});

test('stop before grant prevents listening but remembers the granted permission', async (t) => {
    const compass = await createHarness(t);
    const starting = compass.startCompass();
    compass.stopCompass();
    compass.permissions[0]('granted');
    await starting;

    compass.assertListeners(0);
    assert.equal(compass.canReactivateCompass(), true);
    await compass.startCompass();
    compass.assertListeners(1);
    assert.equal(compass.permissions.length, 1);
    compass.stopCompass();
    compass.assertListeners(0);
});

test('restart during the prompt uses the original request and the newest callback', async (t) => {
    const compass = await createHarness(t);
    const first = compass.startCompass(() => assert.fail('Stopped reading callback'));
    compass.stopCompass();
    const readings = [];
    const second = compass.startCompass((reading) => readings.push(reading.compassHeading));
    assert.equal(compass.permissions.length, 1);

    compass.permissions[0]('granted');
    await Promise.all([first, second]);
    compass.assertListeners(1);
    compass.emitReading(180);
    assert.deepEqual(readings, [180]);
    compass.stopCompass();
    compass.assertListeners(0);
});

test('permission refusal reports once and allows a later retry', async (t) => {
    const compass = await createHarness(t);
    t.mock.method(console, 'error', () => {});
    const errors = [];
    const first = compass.startCompass(undefined, () => assert.fail('Outdated error callback'));
    const second = compass.startCompass(undefined, (error) => errors.push(error));
    assert.equal(compass.permissions.length, 1);
    compass.permissions[0]('denied');
    await Promise.all([first, second]);

    compass.assertListeners(0);
    assert.equal(compass.canReactivateCompass(), false);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /refusée/);

    const retry = compass.startCompass();
    assert.equal(compass.permissions.length, 2);
    compass.permissions[1]('granted');
    await retry;
    compass.assertListeners(1);
    compass.stopCompass();
    compass.assertListeners(0);
});

test('stop removes both listeners and a later start reuses permission', async (t) => {
    const compass = await createHarness(t);
    const starting = compass.startCompass(() => assert.fail('Reading after stop'));
    compass.permissions[0]('granted');
    await starting;
    compass.stopCompass();
    compass.assertListeners(0);
    compass.emitReading(90);
    compass.stopCompass();

    await compass.startCompass();
    compass.assertListeners(1);
    assert.equal(compass.permissions.length, 1);
    compass.stopCompass();
    compass.assertListeners(0);
});
