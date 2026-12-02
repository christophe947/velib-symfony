import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const source = await readFile(new URL('../assets/maplibre/search/geocoding.js', import.meta.url), 'utf8');
const moduleUrl = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
let moduleId = 0;

const feature = (label, score = 1) => ({
    geometry: { coordinates: [2.4, 48.8] },
    properties: { label, score },
});
const response = (...features) => ({
    ok: true,
    json: async () => ({ features }),
});
const unavailable = { ok: false, status: 503 };
const strict = { throwOnError: true };
const address = '10 rue des Fleurs';

async function createHarness(t, fetchResponse) {
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url) => {
        calls.push(url);
        return fetchResponse(url, calls.length);
    });
    t.mock.method(console, 'warn', () => {});

    return {
        ...await import(`${moduleUrl}#${++moduleId}`),
        calls,
    };
}

test('shares concurrent and cached successes between both error policies', async (t) => {
    let respond;
    const delayed = new Promise((resolve) => { respond = resolve; });
    const { geocodeCandidates, calls } = await createHarness(t, () => delayed);

    const global = geocodeCandidates(address, 'address');
    const planner = geocodeCandidates('  10   RUE DES FLEURS  ', 'address', strict);
    assert.equal(calls.length, 1);
    respond(response(feature(address)));

    const [results, strictResults] = await Promise.all([global, planner]);
    assert.strictEqual(results, strictResults);
    assert.equal(results[0].label, address);
    assert.strictEqual(await geocodeCandidates(address, 'address'), results);
    assert.equal(calls.length, 1);
});

test('caches a valid empty result for both consumers', async (t) => {
    const { geocodeCandidates, calls } = await createHarness(t, () => response());
    assert.deepEqual(await geocodeCandidates(address, 'address', strict), []);
    assert.deepEqual(await geocodeCandidates(address, 'address'), []);
    assert.equal(calls.length, 1);
});

test('a shared HTTP 503 is empty for global search, rejected for the planner, and retryable', async (t) => {
    const { geocodeCandidates, calls } = await createHarness(t, (_, attempt) =>
        attempt === 1 ? unavailable : response(feature(address)));
    const global = geocodeCandidates(address, 'address');
    const planner = geocodeCandidates(address, 'address', strict);

    await Promise.all([
        assert.rejects(planner, { message: 'Geocoding is temporarily unavailable.' }),
        global.then((candidates) => assert.deepEqual(candidates, [])),
    ]);
    assert.equal(calls.length, 1);

    const results = await geocodeCandidates(address, 'address');
    assert.equal(results[0].label, address);
    assert.strictEqual(await geocodeCandidates(address, 'address', strict), results);
    assert.equal(calls.length, 2);
});

test('a network error is evicted and the same query can subsequently succeed', async (t) => {
    const { geocodeCandidates, calls } = await createHarness(t, (_, attempt) => {
        if (attempt === 1) {
            throw new TypeError('Network unavailable');
        }
        return response(feature(address));
    });
    assert.deepEqual(await geocodeCandidates(address, 'address'), []);
    assert.equal((await geocodeCandidates(address, 'address'))[0].label, address);
    assert.equal(calls.length, 2);
});

test('an invalid payload is not cached as a valid empty result', async (t) => {
    const { geocodeCandidates, calls } = await createHarness(t, (_, attempt) =>
        attempt === 1 ? { ok: true, json: async () => ({}) } : response(feature(address)));
    assert.deepEqual(await geocodeCandidates(address, 'address'), []);
    assert.equal((await geocodeCandidates(address, 'address'))[0].label, address);
    assert.equal(calls.length, 2);
});

test('returns partial POI results without caching them and preserves ranking and deduplication', async (t) => {
    const query = 'Place de la République';
    let recovered = false;
    const { geocodeCandidates, calls } = await createHarness(t, (url) => {
        switch (url.searchParams.get('q')) {
            case query:
                return response(feature('République', 0.5));
            case `${query}, Paris`:
                return response(feature('République', 0.9));
            case 'République, Paris':
                return recovered ? response(feature('Place centrale', 1)) : unavailable;
            default:
                return response(feature('Station République', 0.7));
        }
    });
    const [global, planner] = await Promise.all([
        geocodeCandidates(query, 'place'),
        geocodeCandidates(query, 'place', strict),
    ]);
    assert.strictEqual(global, planner);
    assert.deepEqual(planner.map(({ label, score }) => [label, score]), [
        ['République', 0.9], ['Station République', 0.7],
    ]);
    assert.equal(calls.length, 4);

    recovered = true;
    const results = await geocodeCandidates(query, 'place', strict);
    assert.deepEqual(results.map(({ label }) => label), [
        'Place centrale', 'République', 'Station République',
    ]);
    assert.strictEqual(await geocodeCandidates(query, 'place'), results);
    assert.equal(calls.length, 8);
});

test('a partially empty batch remains retryable without rejecting the planner', async (t) => {
    const query = 'Mairie des Lilas';
    const { geocodeCandidates, calls } = await createHarness(t, (_, attempt) => {
        if (attempt === 1) {
            return unavailable;
        }
        return attempt <= 3 ? response() : response(feature(query));
    });
    assert.deepEqual(await geocodeCandidates(query, 'place', strict), []);
    assert.equal(calls.length, 3);
    assert.equal((await geocodeCandidates(query, 'place', strict))[0].label, query);
    assert.equal(calls.length, 6);
});
