// Severe tab: BUFKIT hour -> profile -> ingredients, the hourly window, the
// summary sentence, and what the page says about SPC outlooks and NWS alerts.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const S = require('./_load').load(['esc', 'MM_IN', 'WINTER_MODELS', 'winterUtc', 'winterAmt', '_Rd', '_esat', '_mixr', '_lclTempK', '_moistLapse', '_uv', '_KT2MS',
    '_thetaE', '_dewpFromW', '_coarsen', '_liftParcel', '_mlParcel', '_muParcel', '_effInflow', '_bunkers', '_srh', '_bulkShear', '_scpStp',
    'SEVERE_MODELS', 'SEVERE_DZ', 'SEVERE_TOP', 'SEVERE_MAX_H', 'SPC_MAP', 'SPC_LAYERS', 'SPC_CATS', 'severeProfile', 'severeIndices', 'SEVERE_KEYS', 'severeFromBufkit',
    'severeBins', 'severeMax', 'severeHslc', 'severeView', 'severeMs', 'severeHeadline', 'severeTableHtml', 'spcMs', 'spcFromIdentify', 'fetchSpc',
    'severeAlerts', 'severeClock', 'severeOfficialHtml'], { fetch: (...a) => net(...a) });
let net = async () => { throw new Error('no network in tests'); };
const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);
const H = 3600000, T0 = Date.UTC(2026, 11, 31, 18);

// A BUFKIT-like hour: levels packed near the ground, warm and moist, wind veering
// and strengthening with height. `k` scales the wind.
const Z = [10, 35, 75, 130, 210, 320, 470, 670, 930, 1260, 1660, 2150, 2750, 3500, 4400, 5450, 6700, 8200, 9900, 11800, 13900, 16200, 18600];
function hour(k = 1, warm = 30, dew = 22) {
    const T = z => z < 12000 ? warm - 7.2 * z / 1000 : warm - 86.4, wind = z => [(160 + Math.min(80, z / 40)) % 360, k * (12 + Math.min(48, z / 100))];
    const p = z => 1000 * Math.exp(-z / 8100), [d0, s0] = wind(0), a = d0 * Math.PI / 180, ms = s0 * S._KT2MS;
    return { parameters: { PRES: 1000, SELV: 100, T2MS: warm, TD2M: dew, UWND: -ms * Math.sin(a), VWND: -ms * Math.cos(a), P01M: 2.54 },
        levels: Z.map(z => ({ PRES: p(z), HGHT: 100 + z, TMPC: T(z), DWPC: z > 15000 ? null : Math.min(T(z) - 0.2, dew - 4.5 * z / 1000), DRCT: wind(z)[0], SKNT: wind(z)[1] })) };
}
const prof = (...a) => { const q = hour(...a); return S.severeProfile(q.parameters, q.levels); };

test('the profile is on even steps from the 2 m state, with wind interpolated by component', () => {
    const lv = prof();
    assert.deepEqual([lv[0].pres, lv[0].tmpc, lv[0].dwpc, lv[0].hght], [1000, 30, 22, 0]);
    near(lv[0].sknt, 12, 0.01); near(lv[0].drct, 160, 0.01);
    assert.ok(lv.every((l, i) => l.hght === i * 100 && l.dwpc <= l.tmpc && (!i || l.pres < lv[i - 1].pres)));
    // Across north: 350 to 010 must pass through 000, not 180.
    const q = hour(); q.levels.forEach((l, i) => { l.DRCT = i % 2 ? 350 : 10; l.SKNT = 20; });
    assert.ok(S.severeProfile(q.parameters, q.levels).slice(1).every(l => l.drct > 340 || l.drct < 20 || l.hght < 100));
    assert.equal(S.severeProfile(q.parameters, []), null);
    assert.equal(S.severeProfile(q.parameters, q.levels.slice(0, 10)), null, 'too shallow for 0-6 km shear');
});

test('storm motion does not depend on how the levels are packed', () => {
    const q = hour(), extra = [];
    q.levels.forEach((l, i) => { extra.push(l); const n = q.levels[i + 1];
        if (n && l.HGHT < 1500) extra.push({ ...l, PRES: Math.sqrt(l.PRES * n.PRES), HGHT: (l.HGHT + n.HGHT) / 2, TMPC: (l.TMPC + n.TMPC) / 2 }); });
    const a = S._bunkers(S.severeProfile(q.parameters, q.levels)).rm, b = S._bunkers(S.severeProfile(q.parameters, extra)).rm;
    near(a[0], b[0], 0.1); near(a[1], b[1], 0.1);
});

test('unstable and sheared gives composites; no shear or no CAPE gives zero, never negative', () => {
    const s = S.severeIndices(prof());
    assert.ok(s.mlcape > 1000 && s.mucape >= s.mlcape && s.sh06 > 30 && s.srh01 > 50 && s.scp > 1 && s.stp > 0.5, JSON.stringify(s));
    const calm = S.severeIndices(prof(0.05));
    assert.equal(calm.stp, 0); assert.equal(calm.scp, 0);
    const cold = S.severeIndices(prof(1, 5, -15));
    assert.ok(cold.mucape < 50 && cold.stp === 0 && cold.scp === 0 && cold.sh06 > 30);
});

test('helicity stops at the layer edge', () => {
    const lv = prof(), C = S._bunkers(lv).rm, sum = [0, 1000, 2000].reduce((t, z) => t + S._srh(lv, z + 1, z + 999, C), 0);
    near(sum, S._srh(lv, 1, 2999, C), 1e-6);
});

const bufkit = (n, f = hour, run = T0 - 6 * H) => ({ lat: 32.32, lon: -90.08, source: { station: 'KJAN', run_time: new Date(run).toISOString() },
    profiles: Array.from({ length: n }, (_, i) => ({ time: new Date(run + i * H).toISOString(), forecast_hour: i, ...f(i) })) });

test('past hours are skipped and a short run ends instead of flatlining', () => {
    const w = S.severeFromBufkit(bufkit(20, () => hour()), T0);
    assert.ok(w.steps[0].ms >= T0 - 3 * H);
    const b = S.severeBins(w.steps, T0, 24);
    assert.ok(b.stp[0] > 0 && b.stp[12] > 0);
    assert.equal(b.stp[13], null);
    near(b.rain[0], 2.54, 1e-9);
});

const flat = v => ({ ms: 0, hrs: 1, rain: 0, sbcape: 0, mlcape: 0, mucape: 0, mlcin: 0, lcl: 500, sh06: 20, srh01: 50, scp: 0, stp: 0, ...v });
const model = (over = {}, n = 48) => ({ run: T0 - 6 * H, station: 'KJAN', lat: 32, lon: -90, steps: Array.from({ length: n }, (_, i) => flat({ ...over[i], ms: T0 + (i + 1) * H })) });
const view = (models, hidden = []) => S.severeView({ models }, T0, 48, new Set(hidden));

test('3-hourly steps are interpolated and their rain is spread', () => {
    const b = S.severeBins([flat({ ms: T0, stp: 0 }), flat({ ms: T0 + 3 * H, hrs: 3, stp: 3, rain: 6 })], T0, 4);
    assert.deepEqual(b.stp, [1, 2, 3, null]);
    assert.deepEqual(b.rain, [2, 2, 2, null]);
});

test('the peak hour is highest STP, then SCP, then CAPE; the row is read at that hour', () => {
    const v = view({ HRRR: model({ 5: { stp: 1.4, mlcape: 900, mucape: 1000 }, 20: { mucape: 3000 } }), RAP: model({ 7: { mucape: 400 }, 9: { scp: 2 } }), GFS: model({ 3: { mucape: 200 } }), RRFS: model() });
    const at = Object.fromEntries(v.rows.map(r => [r.m.id, r.at]));
    assert.deepEqual(at, { HRRR: 5, RAP: 9, GFS: 3, RRFS: -1 });
    assert.match(S.severeTableHtml(v), /900/);
});

test('the summary counts models at STP 1 and gives the period', () => {
    const v = view({ HRRR: model({ 5: { stp: 1.4, mucape: 1000 } }), RAP: model({ 8: { stp: 2.2, mucape: 900 } }), GFS: model({ 8: { stp: 0.4, mucape: 700 } }) });
    assert.equal(S.severeHeadline(v), '2 of 3 models reach STP 1 or higher, between Fri 00Z and Fri 03Z. Highest: 2.2 (RAP, Fri 03Z).');
    assert.match(S.severeHeadline(view({ GFS: model({ 8: { stp: 0.4, mucape: 700 } }) })), /^None of 1 model reaches STP 1 .* Highest CAPE: 700 J\/kg \(GFS, Fri 03Z\)\. Highest STP: 0\.4/);
    assert.match(S.severeHeadline(view({ GFS: model() })), /^Little or no instability/);
    assert.match(S.severeHeadline(view({ GFS: model() }, ['GFS'])), /hidden/);
    assert.match(S.severeHeadline(view({})), /^No model data/);
});

test('high-shear, low-CAPE hours are flagged', () => {
    const v = view({ HRRR: model({ 1: { mucape: 400, sbcape: 200, sh06: 55 }, 2: { mucape: 400, sbcape: 200, sh06: 20 }, 3: { mucape: 2500, sbcape: 2000, sh06: 55 }, 4: { sh06: 80 } }) });
    assert.equal(v.rows[0].hslc, 1);
});

const hit = (layerId, dn, label, expire = '202701011200') => ({ layerId, attributes: { 'dn value': String(dn), label, expire } });
test('SPC: highest category wins, placeholders and expired areas are dropped', () => {
    const d = S.spcFromIdentify({ results: [hit(1, 2, 'TSTM'), hit(1, 4, 'SLGT'), hit(3, 5, '0.05'), hit(21, 0, null, null), hit(22, 15, '0.15', '202701051200'), hit(9, 3, 'MRGL', '202612301200')] }, T0);
    assert.deepEqual([d[1].cat, d[1].risks, d[1].start], ['SLGT', { tornado: 5 }, Date.UTC(2026, 11, 31, 12)]);
    assert.deepEqual(Object.keys(d), ['1', '5']);
});

test('SPC: a service error is an error, not "no risk"; outside the lower 48 is said so', async () => {
    net = async () => ({ ok: true, json: async () => ({ error: { code: 500, message: 'boom' } }) });
    await assert.rejects(S.fetchSpc(32.3, -90.18), /boom/);
    assert.deepEqual(await S.fetchSpc(61.2, -149.9), { outside: true });
});

test('alerts: storm warnings first, and a failed source never reads as "none"', () => {
    const f = (event, ends) => ({ properties: { event, ends } });
    const a = S.severeAlerts({ features: [f('Wind Advisory', '2027-01-01T00:00Z'), f('Tornado Watch', '2027-01-01T03:00Z'), f('Tornado Warning', '2026-12-31T18:45Z')] });
    assert.deepEqual(a.map(x => x.event), ['Tornado Warning', 'Tornado Watch', 'Wind Advisory']);
    const base = { fetched: T0, errs: {} };
    const ok = S.severeOfficialHtml({ ...base, alerts: a, spc: { days: {}, info: [{ issue: T0, ends: T0 + H }] } }, T0);
    assert.match(ok, /Tornado Warning<\/b> until Thu 18:45Z/);
    assert.match(ok, /no thunder area/);
    const down = S.severeOfficialHtml({ ...base, errs: { 'NWS alerts': 'NWS HTTP 503' } }, T0);
    assert.match(down, /Could not be loaded \(NWS HTTP 503\)/);
    assert.match(down, /Check spc\.noaa\.gov/);
    assert.doesNotMatch(down, /None in effect|no thunder area/);
    assert.match(S.severeOfficialHtml({ ...base, alerts: [], spc: { days: {}, info: [{ issue: T0 - 48 * H, ends: T0 - H }] } }, T0), /out of date at source/);
    assert.doesNotMatch(S.severeOfficialHtml({ ...base, alerts: [{ event: '<img src=x>', ends: null }], spc: { outside: true } }, T0), /<img/);
});
