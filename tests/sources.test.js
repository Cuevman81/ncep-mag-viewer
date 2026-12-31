// Where the data comes from: IEM's two addresses, and how old a model run is.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./_load');

const iem = fetch => load(['IEM_HOSTS', 'iemFetch'], { fetch }).iemFetch;

test('IEM is asked at its new address, and an HTTP error is an answer', async () => {
    const seen = [];
    const r = await iem(async u => { seen.push(u); return { status: 404 }; })('/api/1/mos.json?station=KJAN');
    assert.equal(r.status, 404);
    assert.deepEqual(seen, ['https://iem.weather.im/api/1/mos.json?station=KJAN']);
});

test('the old IEM address is tried only when the new one cannot be reached', async () => {
    const seen = [];
    const f = iem(async u => { seen.push(new URL(u).host); if (seen.length === 1) throw new TypeError('Failed to fetch'); return { ok: true }; });
    assert.equal((await f('/x')).ok, true);
    assert.deepEqual(seen, ['iem.weather.im', 'mesonet.agron.iastate.edu']);
    await assert.rejects(iem(async () => { throw new TypeError('Failed to fetch'); })('/x'), /not answering \(Failed to fetch\)/);
});

test('a late run is told apart from frozen metadata', () => {
    const { _modelRunState } = load(['_modelRunUsable', '_modelRunState']);
    const at = h => ({ last_run_initialisation_time: Date.now() / 1000 - h * 3600, update_interval_seconds: 21600 });
    assert.equal(_modelRunState(at(11)), 'ok');
    assert.equal(_modelRunState(at(53)), 'late');         // AIGEFS, 2026-12-31
    assert.equal(_modelRunState(at(5273)), 'unknown');    // CMC GEM, frozen since May
    assert.equal(_modelRunState(null), 'unknown');
});
