// Severe tab. New here, not copied from FX-Net. Shares the BUFKIT loader and the
// chart helpers with winter.js and the parcel and wind math with sounding.js.

// ═══ Severe: storm ingredients at one point, hour by hour, by model ═══
//
// Every hour of each model's BUFKIT profile goes through the Soundings math, so
// the page answers what one skew-T cannot: when do the ingredients peak, and do
// the models agree? The official side is SPC's outlooks and the NWS alerts in
// effect, as of when the page loaded. Loads only when its tab is opened.

// The BUFKIT models; ECMWF has no profiles there. Heights are in m above ground.
const SEVERE_MODELS = WINTER_MODELS.filter(m => m.every);
const SEVERE_DZ = 100;
const SEVERE_TOP = 18000;
const SEVERE_MAX_H = 120;
const SPC_MAP = 'https://mapservices.weather.noaa.gov/vector/rest/services/outlooks/SPC_wx_outlks/MapServer';
// MapServer layer -> outlook day and hazard.
const SPC_LAYERS = { 1: [1, 'cat'], 3: [1, 'tornado'], 5: [1, 'hail'], 7: [1, 'wind'], 9: [2, 'cat'], 11: [2, 'tornado'], 13: [2, 'hail'],
    15: [2, 'wind'], 17: [3, 'cat'], 19: [3, 'any severe'], 21: [4, 'any severe'], 22: [5, 'any severe'], 23: [6, 'any severe'], 24: [7, 'any severe'], 25: [8, 'any severe'] };
const SPC_CATS = { TSTM: ['General thunderstorms', '#c1e9c1'], MRGL: ['Marginal (1 of 5)', '#66a366'], SLGT: ['Slight (2 of 5)', '#ffe066'],
    ENH: ['Enhanced (3 of 5)', '#ffa366'], MDT: ['Moderate (4 of 5)', '#e06666'], HIGH: ['High (5 of 5)', '#ee99ee'] };

let severeData = null, severePoint = null, severeSeq = 0;
const severeHidden = new Set((() => {
    try { return [...JSON.parse(localStorage.getItem('ncep_severe_hidden') || '[]')]; } catch (_) { return []; }
})());

// BUFKIT hour -> the level array the Soundings math takes, on even 100 m steps
// above ground (hght is AGL). The even steps matter: that math averages level by
// level, and BUFKIT packs its levels near the ground, which would drag the mean
// wind, the storm motion and so the helicity toward the surface.
function severeProfile(q, levels) {
    const L = (levels || []).filter(l => l.PRES != null && l.TMPC != null && l.HGHT != null && l.DRCT != null && l.SKNT != null)
        .map(l => ({ p: l.PRES, z: l.HGHT, t: l.TMPC, td: l.DWPC == null ? l.TMPC - 30 : Math.min(l.TMPC, l.DWPC), uv: _uv(l.DRCT, l.SKNT) }));
    if (L.length < 5) return null;
    const raw = [];
    if (q.PRES != null && q.T2MS != null && q.TD2M != null && q.UWND != null && q.VWND != null && q.SELV != null) {
        raw.push({ p: q.PRES, z: q.SELV, t: q.T2MS, td: Math.min(q.T2MS, q.TD2M), uv: [q.UWND / _KT2MS, q.VWND / _KT2MS] });
    }
    L.forEach(l => { const b = raw[raw.length - 1]; if (!b || (l.p < b.p && l.z > b.z)) raw.push(l); });
    const z0 = raw[0].z, out = [];
    for (let z = 0, i = 0; z <= SEVERE_TOP; z += SEVERE_DZ) {
        while (i < raw.length - 2 && raw[i + 1].z - z0 < z) i++;
        const a = raw[i], b = raw[i + 1], f = (z - (a.z - z0)) / (b.z - a.z);
        if (f > 1) break;
        const mix = (x, y) => x + (y - x) * f, u = mix(a.uv[0], b.uv[0]), v = mix(a.uv[1], b.uv[1]);
        out.push({ pres: a.p * Math.pow(b.p / a.p, f), hght: z, tmpc: mix(a.t, b.t), dwpc: mix(a.td, b.td),
            drct: (Math.atan2(-u, -v) * 180 / Math.PI + 360) % 360, sknt: Math.hypot(u, v) });
    }
    return out.length > 70 ? out : null;   // must reach past 7 km for the 0-6 km layer
}

// The ingredients at one hour. Helicity bounds are pulled in 1 m because _srh
// counts any segment that touches them.
function severeIndices(lv) {
    const s = lv[0], ml = _mlParcel(lv), mu = _muParcel(lv);
    const SB = _liftParcel(lv, 0, s.pres, s.tmpc, s.dwpc);
    const ML = _liftParcel(lv, ml.k, ml.p, ml.T, ml.Td), MU = _liftParcel(lv, mu.k, mu.p, mu.T, mu.Td);
    const bunk = _bunkers(lv), C = bunk && bunk.rm;
    const srh = (lo, hi) => _srh(lv, lo + 1, hi - 1, C);
    const eff = Math.max(SB.cape, ML.cape, MU.cape) >= 50 ? _effInflow(_coarsen(lv, 10)) : null;
    let esrh = null, ebwd = null;
    if (eff && C && MU.elZ != null) {
        esrh = srh(eff.botZ, eff.topZ);
        const half = eff.botZ + 0.5 * (MU.elZ - eff.botZ);
        if (half > eff.botZ) ebwd = _bulkShear(lv, eff.botZ, half);
    }
    const { scp, stp } = _scpStp(ML, MU, eff, esrh, ebwd);
    return { sbcape: SB.cape, mlcape: ML.cape, mucape: MU.cape, mlcin: ML.cin, lcl: ML.lclZ, sh06: _bulkShear(lv, 0, 6000),
        srh01: srh(0, 1000), scp: Math.max(0, scp || 0), stp: Math.max(0, stp || 0) };
}

// IEM BUFKIT JSON -> steps, like winterFromBufkit.
const SEVERE_KEYS = ['sbcape', 'mlcape', 'mucape', 'mlcin', 'lcl', 'sh06', 'srh01', 'scp', 'stp'];
function severeFromBufkit(j, nowMs = Date.now()) {
    const P = (j && j.profiles) || [], steps = [], src = (j && j.source) || {};
    for (let i = 1; i < P.length; i++) {
        const q = P[i].parameters || {}, ms = Date.parse(P[i].time), hrs = P[i].forecast_hour - P[i - 1].forecast_hour;
        // Hours outside any window would only cost time.
        if (!(hrs > 0) || ms < nowMs - 3 * 3600000 || ms > nowMs + (SEVERE_MAX_H + 3) * 3600000) continue;
        const lv = severeProfile(q, P[i].levels);
        if (lv) steps.push({ ms, hrs, rain: q.P01M == null ? 0 : Math.max(0, q.P01M), ...severeIndices(lv) });
    }
    return { run: Date.parse(src.run_time), station: src.station, lat: j.lat, lon: j.lon, steps };
}

// Hourly series over [t0, t0 + n h). Index i is valid at the end of hour i, as in
// Winter, with rain for the hour ending then. 3-hourly steps are interpolated.
function severeBins(steps, t0, n) {
    const out = { rain: new Array(n).fill(null) };
    SEVERE_KEYS.forEach(k => { out[k] = new Array(n).fill(null); });
    steps.forEach((s, j) => {
        const a = j > 0 ? steps[j - 1] : s;
        for (let h = 0; h < s.hrs; h++) {
            const i = Math.round((s.ms - (s.hrs - h) * 3600000 - t0) / 3600000), f = (h + 1) / s.hrs;
            if (i < 0 || i >= n) continue;
            out.rain[i] = s.rain / s.hrs;
            SEVERE_KEYS.forEach(k => { out[k][i] = a[k] + (s[k] - a[k]) * f; });
        }
    });
    return out;
}

// Highest value and its hour index; -1 when nothing reaches `min`.
function severeMax(a, min) {
    let i = -1, v = min;
    a.forEach((x, k) => { if (x != null && x >= v && (i < 0 || x > v)) { v = x; i = k; } });
    return { i, v: i < 0 ? 0 : v };
}

// High-shear, low-CAPE hours (Sherburn and Parker 2014 limits): the cool-season
// Southeast setup in which STP and SCP run low even on days with tornadoes.
function severeHslc(b, i) {
    return b.mucape[i] != null && b.mucape[i] >= 100 && b.mucape[i] <= 1000 && b.sbcape[i] <= 500 && b.sh06[i] >= 35;
}

function severeView(data, nowMs, hours, hidden) {
    const t0 = Math.floor(nowMs / 3600000) * 3600000;
    const rows = SEVERE_MODELS.filter(m => data.models[m.id]).map(m => {
        const w = data.models[m.id], b = severeBins(w.steps, t0, hours);
        const n = b.sh06.reduce((k, v, i) => v != null ? i + 1 : k, 0);
        const stp = severeMax(b.stp, 0.05), scp = severeMax(b.scp, 0.05), cape = severeMax(b.mucape, 50);
        // One hour stands for the model: its STP peak, else SCP, else CAPE.
        const at = stp.i >= 0 ? stp.i : scp.i >= 0 ? scp.i : cape.i;
        const near = at < 0 ? [] : b.rain.slice(Math.max(0, at - 3), at + 4).filter(v => v != null);
        const over = b.stp.map((v, i) => v != null && v >= 1 ? i : -1).filter(i => i >= 0);
        return { m, w, b, off: hidden.has(m.id), stp, scp, cape, at, rainNear: near.length ? near.reduce((p, c) => p + c, 0) * MM_IN : null,
            over, hslc: b.mucape.filter((_, i) => severeHslc(b, i)).length, endMs: t0 + n * 3600000, covers: n >= hours, has: n > 0 };
    });
    return { t0, hours, rows, main: rows.filter(r => !r.off && r.has) };
}
const severeMs = (v, i) => v.t0 + (i + 1) * 3600000;

// One plain sentence on what the models show. It describes ingredients and never
// says that storms will or will not happen.
function severeHeadline(v) {
    const n = v.main.length, end = winterUtc(v.t0 + v.hours * 3600000), models = `${n} model${n === 1 ? '' : 's'}`;
    if (!n) return v.rows.length ? 'All models are hidden or have no data in this window.' : 'No model data for this point.';
    const top = k => v.main.reduce((a, r) => r[k].v > a[k].v ? r : a);
    const hit = v.main.filter(r => r.over.length);
    if (hit.length) {
        const a = Math.min(...hit.map(r => r.over[0])), b = Math.max(...hit.map(r => r.over[r.over.length - 1])), r = top('stp');
        return `${hit.length} of ${models} ${hit.length === 1 ? 'reaches' : 'reach'} STP 1 or higher, ${a === b ? `at ${winterUtc(severeMs(v, a))}` : `between ${winterUtc(severeMs(v, a))} and ${winterUtc(severeMs(v, b))}`}. Highest: ${r.stp.v.toFixed(1)} (${r.m.label}, ${winterUtc(severeMs(v, r.stp.i))}).`;
    }
    const c = top('cape');
    if (c.cape.v < 100) return `Little or no instability in any of ${models} through ${end} (or the end of each run).`;
    const s = top('stp'), tail = s.stp.v >= 0.05 ? ` Highest STP: ${s.stp.v.toFixed(1)} (${s.m.label}, ${winterUtc(severeMs(v, s.stp.i))}).` : '';
    return `None of ${models} reaches STP 1 through ${end} (or the end of each run). Highest CAPE: ${Math.round(c.cape.v)} J/kg (${c.m.label}, ${winterUtc(severeMs(v, c.cape.i))}).${tail}`;
}

function severeTableHtml(v) {
    const th = (t, tip) => `<th title="${esc(tip)}">${t}</th>`;
    const peak = (p, i, d, lim) => i < 0 ? '<span class="wx-dim">0</span>'
        : `<b${lim && p >= lim[1] ? ' data-fg="#ff7a7a"' : lim && p >= lim[0] ? ' data-fg="#ffd166"' : ''}>${p.toFixed(d)}</b> <span class="wx-dim">${winterUtc(severeMs(v, i))}</span>`;
    let h = '<table class="wx-table"><thead><tr><th>Model</th>'
        + th('Max STP', 'Significant tornado parameter, effective layer; 1 or more favors significant tornadoes if supercells form')
        + th('Max SCP', 'Supercell composite; 1 or more favors supercells if storms form') + th('Max MUCAPE', 'Most-unstable CAPE, J/kg')
        + th('Peak hour', 'The hour of highest STP, or of SCP or CAPE when STP is zero. The columns to the right are for this hour')
        + th('MLCAPE', 'Mixed-layer CAPE, J/kg') + th('MLCIN', 'Mixed-layer CIN, J/kg; below about -50 storms need a stronger trigger')
        + th('0–6 km shear', 'Knots; about 40 or more favors supercells') + th('0–1 km SRH', 'Storm-relative helicity, m²/s²; over about 100 favors tornadoes in supercells')
        + th('LCL', 'Mixed-layer cloud base, meters above ground; lower favors tornadoes') + th('Rain ±3 h', 'Model rain within 3 hours of the peak, inches. None means the model has the ingredients but no storm here')
        + th('Data through', 'End of the run, or of the window') + '</tr></thead><tbody>';
    v.rows.forEach(r => {
        const at = (k, u) => r.at < 0 ? '<span class="wx-dim">—</span>' : Math.round(r.b[k][r.at]) + (u || '');
        h += `<tr class="${r.off ? 'wx-off' : ''}"><th><button type="button" class="wx-row${r.off ? ' off' : ''}" data-wx="${esc(r.m.id)}" aria-pressed="${!r.off}" title="${r.off ? 'Show' : 'Hide'} ${esc(r.m.label)}">`
            + `<span class="swatch" data-bg="${r.m.color}"></span><span class="name">${esc(r.m.label)}</span><span class="wx-dim">${winterUtc(r.w.run)}</span></button></th>`
            + `<td>${peak(r.stp.v, r.stp.i, 1, [1, 3])}</td><td>${peak(r.scp.v, r.scp.i, 1, [1, 6])}</td><td>${peak(r.cape.v, r.cape.i, 0)}</td>`
            + `<td>${r.at < 0 ? '<span class="wx-dim">none</span>' : winterUtc(severeMs(v, r.at))}</td><td>${at('mlcape')}</td><td>${at('mlcin')}</td><td>${at('sh06', ' kt')}</td><td>${at('srh01')}</td><td>${at('lcl', ' m')}</td>`
            + `<td>${winterAmt(r.rainNear, 2)}</td><td class="${r.covers ? '' : 'wx-short'}">${winterUtc(r.endMs)}</td></tr>`;
    });
    return h + '</tbody></table>';
}

// ─── Official: SPC outlooks and NWS alerts ───
// "202612311630" (UTC) -> ms.
function spcMs(s) {
    const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(s || '');
    return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]) : null;
}
// Identify results -> { day: { cat, risks: {hazard: percent}, start } }, highest value where areas
// overlap. An outlook past its end time is dropped, so an old area never shows as current.
function spcFromIdentify(j, nowMs) {
    const days = {};
    ((j && j.results) || []).forEach(r => {
        const L = SPC_LAYERS[r.layerId], a = r.attributes || {}, dn = Number(a['dn value'] != null ? a['dn value'] : a.dn);
        const ends = spcMs(a.expire);
        if (!L || !(dn > 0) || (ends && ends <= nowMs)) return;
        const d = days[L[0]] || (days[L[0]] = { cat: null, risks: {}, dn: 0, start: null });
        if (ends) d.start = ends - 864e5;   // an outlook day runs 12Z to 12Z
        if (L[1] === 'cat') { if (dn > d.dn && SPC_CATS[a.label]) { d.dn = dn; d.cat = a.label; } }
        else d.risks[L[1]] = Math.max(d.risks[L[1]] || 0, dn);
    });
    return days;
}
async function fetchSpc(lat, lon) {
    if (lat < 24 || lat > 50 || lon < -125 || lon > -66) return { outside: true };
    const get = async u => {
        const r = await fetch(SPC_MAP + u);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        if (j.error) throw new Error(j.error.message || 'service error');   // ArcGIS reports errors with HTTP 200
        return j;
    };
    // The point lookup is empty both when there is no risk here and when the feed
    // is dead, so each day's own issue time is read alongside it.
    const [hit, ...meta] = await Promise.all([
        get(`/identify?geometry=${lon},${lat}&geometryType=esriGeometryPoint&sr=4326&layers=all:${Object.keys(SPC_LAYERS).join(',')}&tolerance=0&mapExtent=-125,24,-66,50&imageDisplay=600,400,96&returnGeometry=false&f=json`),
        ...[1, 9, 17].map(l => get(`/${l}/query?where=1%3D1&outFields=issue,expire&returnGeometry=false&f=json`))
    ]);
    const info = meta.map(j => ((j.features || [])[0] || {}).attributes || {}).map(a => ({ issue: spcMs(a.issue), ends: spcMs(a.expire) }));
    return { days: spcFromIdentify(hit, Date.now()), info };
}
// Alerts in effect at the point, warnings first.
function severeAlerts(j) {
    const rank = e => /Warning$/.test(e) ? 0 : /Watch$/.test(e) ? 1 : 2;
    return ((j && j.features) || []).map(f => f.properties || {}).filter(p => p.event && p.messageType !== 'Cancel')
        .map(p => ({ event: p.event, ends: Date.parse(p.ends || p.expires) || null, storm: /Tornado|Severe Thunderstorm|Flash Flood|Special Marine/.test(p.event) }))
        .sort((a, b) => b.storm - a.storm || rank(a.event) - rank(b.event) || a.ends - b.ends);
}
async function fetchSevereAlerts(lat, lon) {
    const r = await fetch(`https://api.weather.gov/alerts/active?point=${lat},${lon}`, { headers: { 'Accept': 'application/geo+json' } });
    if (!r.ok) throw new Error(`NWS HTTP ${r.status}`);
    return severeAlerts(await r.json());
}

const severeClock = ms => `${winterUtc(ms).slice(0, 6)}:${String(new Date(ms).getUTCMinutes()).padStart(2, '0')}Z`;
function severeOfficialHtml(d, nowMs) {
    let h = `<div class="wx-h">NWS alerts here <span class="wx-dim">— as of ${severeClock(d.fetched)}; press Go to refresh</span></div><div class="sv-row">`;
    if (!d.alerts) h += `<span class="c-warn">Could not be loaded (${esc(d.errs['NWS alerts'] || 'no answer')}). Check weather.gov.</span>`;
    else if (!d.alerts.length) h += '<span class="wx-dim">None in effect</span>';
    else h += d.alerts.map(a => `<span class="sv-alert${a.storm ? ' storm' : ''}"><b>${esc(a.event)}</b>${a.ends ? ` until ${severeClock(a.ends)}` : ''}</span>`).join('');
    h += '</div><div class="wx-h">SPC outlook here</div><div class="sv-row">';
    const S = d.spc;
    if (!S) return h + `<span class="c-warn">Could not be loaded (${esc(d.errs['SPC outlook'] || 'no answer')}). Check spc.noaa.gov.</span></div>`;
    if (S.outside) return h + '<span class="wx-dim">SPC outlooks cover the lower 48 states only</span></div>';
    const wd = ms => ms ? ` ${winterUtc(ms).slice(0, 3)}` : '';
    [1, 2, 3].forEach((n, k) => {
        const x = S.days[n], i = S.info[k] || {};
        h += `<span class="sv-day"><span class="wx-dim">Day ${n}${wd((x && x.start) || (i.ends && i.ends - 864e5))}</span> `;
        if (!x && i.ends && i.ends <= nowMs) h += '<span class="c-warn">out of date at source</span>';
        else if (!x) h += 'no thunder area';
        else {
            const c = SPC_CATS[x.cat], p = Object.entries(x.risks).map(([z, q]) => `${z} ${q}%`).join(' · ');
            h += (c ? `<b class="sv-cat" data-bg="${c[1]}">${c[0]}</b>` : '') + (p ? ` <span class="c-mut">${p}</span>` : '');
        }
        h += `${i.issue ? ` <span class="wx-dim">issued ${severeClock(i.issue)}</span>` : ''}</span>`;
    });
    const far = [4, 5, 6, 7, 8].filter(n => S.days[n]).map(n => `Day ${n}${wd(S.days[n].start)} ${Math.max(...Object.values(S.days[n].risks))}%`);
    return h + `<span class="sv-day"><span class="wx-dim">Days 4–8</span> ${far.length ? `<b>${far.join(' · ')}</b>` : 'no severe area'}</span></div>`;
}

// ─── Charts ───
function severeChartsSvg(v) {
    const pw = WX_W - WX_L - WX_R, n = v.hours, X = i => WX_L + i / n * pw, cw = pw / n, out = [], charts = [];
    let y = 18;
    out.push(`<text x="${WX_L}" y="${y - 5}" class="wx-t">MODEL RAIN HERE</text><text x="${WX_L + 125}" y="${y - 5}" class="wx-a">brighter = heavier (over 0.01, 0.1, 0.3 in/h); hatched = past the end of the run</text>`);
    v.rows.filter(r => !r.off).forEach(r => {
        out.push(`<text x="${WX_L - 6}" y="${y + 11.5}" text-anchor="end" class="wx-a" data-fill="${r.m.color}">${esc(r.m.label)}</text><rect x="${WX_L}" y="${y}" width="${pw}" height="15" fill="#0b1118"/>`);
        r.b.rain.forEach((mm, i) => {
            const inch = mm == null ? null : mm * MM_IN;
            if (inch != null && inch < 0.01) return;
            const fill = inch == null ? 'fill="url(#sv-hatch)"' : `fill="#2fae5b" opacity="${inch < 0.1 ? 0.4 : inch < 0.3 ? 0.7 : 1}"`;
            out.push(`<rect x="${X(i).toFixed(2)}" y="${y}" width="${(cw + 0.4).toFixed(2)}" height="15" ${fill}/>`);
        });
        y += 18;
    });
    const strips = [18, y - 3];
    const chart = (key, title, floor, ref, neg) => {
        const vals = v.main.flatMap(r => r.b[key]).filter(x => x != null).map(x => neg ? -x : x), hi = vals.length ? Math.max(...vals) : 0;
        const top = winterNiceMax(Math.max(floor, hi * 1.02)), H = 92;
        y += 30;
        const yt = y, Y = q => yt + H - Math.max(0, neg ? -q : q) / top * H, at = q => yt + H - q / top * H;
        out.push(`<text x="${WX_L}" y="${yt - 8}" class="wx-t">${title}</text>`);
        for (let k = 0; k <= 4; k += 2) out.push(`<line x1="${WX_L}" x2="${WX_W - WX_R}" y1="${at(top * k / 4)}" y2="${at(top * k / 4)}" class="wx-g"/><text x="${WX_L - 6}" y="${at(top * k / 4) + 4}" text-anchor="end" class="wx-a">${neg && k ? '-' : ''}${+(top * k / 4).toFixed(2)}</text>`);
        if (ref && ref[0] <= top) out.push(`<line x1="${WX_L}" x2="${WX_W - WX_R}" y1="${at(ref[0])}" y2="${at(ref[0])}" stroke="#ff4fa3" stroke-dasharray="3 4" opacity=".8"/><text x="${WX_W - WX_R - 4}" y="${at(ref[0]) - 4}" text-anchor="end" class="wx-a" data-fill="#ff8cc4">${ref[1]}</text>`);
        v.main.forEach(r => out.push(wxLine(r.b[key], X, Y, r.m.color, 2)));
        charts.push([yt, yt + H]);
        y = yt + H;
    };
    chart('stp', 'SIGNIFICANT TORNADO PARAMETER (effective layer)', 2, [1, '1']);
    chart('scp', 'SUPERCELL COMPOSITE', 2, [1, '1']);
    chart('mlcape', 'MIXED-LAYER CAPE (J/kg)', 500, [1000, '1000']);
    chart('mlcin', 'MIXED-LAYER CIN (J/kg), 0 = no cap', 100, [50, '-50'], true);
    chart('sh06', '0–6 KM BULK SHEAR (kt)', 50, [40, '40 kt']);
    chart('srh01', '0–1 KM STORM-RELATIVE HELICITY (m²/s²)', 200, [100, '100']);
    const grid = wxTimeAxis(v, X, [strips].concat(charts), y);
    return `<svg id="severe-svg" class="wx-svg" viewBox="0 0 ${WX_W} ${y + 38}" role="img" aria-label="Severe weather ingredient charts">`
        + '<defs><pattern id="sv-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="#2a343e" stroke-width="2"/></pattern></defs>'
        + grid + out.join('') + `<line id="severe-cross" y1="18" y2="${y}" stroke="#fff" stroke-opacity=".5" stroke-dasharray="3 3" visibility="hidden"/></svg>`;
}

async function loadSevereAt(latNum, lonNum, label) {
    const body = document.getElementById('severe-body'), locEl = document.getElementById('severe-loc');
    const lat = (+latNum).toFixed(2), lon = (+lonNum).toFixed(2), seq = ++severeSeq;
    severeData = null;
    severePoint = { lat: +lat, lon: +lon, label: label || `${lat}, ${lon}` };
    locEl.textContent = `Loading ${severePoint.label}…`;
    body.innerHTML = `<div class="pt-msg">Pulling model profiles, the SPC outlook and NWS alerts for ${esc(severePoint.label)}…</div>`;
    const res = { models: {}, errs: {} };
    const job = (key, p, put) => p.then(put).catch(e => { res.errs[key] = e.message; });
    await Promise.all([
        ...SEVERE_MODELS.map(m => job(m.label, fetchWinterBufkit(m, lat, lon, 0, severeFromBufkit), w => { res.models[m.id] = w; })),
        job('SPC outlook', fetchSpc(+lat, +lon), s => { res.spc = s; }),
        job('NWS alerts', fetchSevereAlerts(lat, lon), a => { res.alerts = a; })
    ]);
    if (seq !== severeSeq) return;   // a newer place was requested meanwhile
    severeData = { ...res, fetched: Date.now() };
    renderSevere();
    if (!Object.keys(res.models).length) return false;   // retry on the next open
}

function renderSevere() {
    const body = document.getElementById('severe-body'), locEl = document.getElementById('severe-loc');
    if (!severeData) return;
    const hours = parseInt(document.getElementById('severe-hours').value, 10) || 84;
    const v = severeView(severeData, severeData.fetched, hours, severeHidden);
    const site = Object.values(severeData.models).find(w => w.station);
    const mi = site ? Math.round(fcstMiles({ lat: site.lat, lon: site.lon }, severePoint)) : null;
    locEl.innerHTML = `${esc(severePoint.label)}${site ? ` · <span class="${mi > 40 ? 'c-warn' : ''}">model profiles from ${esc(site.station)}, ${mi} mi away${mi > 40 ? ' — may not represent this point' : ''}</span>` : ''} · fetched ${severeClock(severeData.fetched).slice(4)}`;
    const errs = Object.entries(severeData.errs).filter(([k]) => SEVERE_MODELS.some(m => m.label === k));
    const hslc = v.main.filter(r => r.hslc >= 3);
    const keepScroll = body.scrollTop;
    body.innerHTML = severeOfficialHtml(severeData, severeData.fetched)
        + `<div class="wx-h">Model ingredients</div><div class="wx-headline">${esc(severeHeadline(v))}</div>`
        + (hslc.length ? `<div class="sv-note">High shear with low CAPE for 3 or more hours in ${esc(hslc.map(r => r.m.label).join(', '))}. STP and SCP often run low in this setup, which is typical of the Southeast in the cool season. Do not read low values as no threat.</div>` : '')
        + (v.rows.length ? `<div class="pt-scroll">${severeTableHtml(v)}</div>` : '')
        + (errs.length ? `<div class="pt-foot c-warn">Unavailable: ${esc(errs.map(([k, e]) => `${k} (${e})`).join(', '))}</div>` : '')
        + (v.main.length ? `<div id="severe-readout" class="wx-readout">Hover or tap the charts for values</div><div class="pt-scroll">${severeChartsSvg(v)}</div>` : '')
        + '<div class="wx-foot"><b>These are ingredients, not a forecast.</b> High values matter only if storms form, so check the rain strip, the outlook and your NWS office. This page does not update by itself: do not rely on it for warnings. '
        + 'MLCAPE through Rain are for each model\'s peak hour: highest STP, or SCP or CAPE when STP is zero. STP and SCP are the effective-layer versions (Thompson et al. 2012, 2004) with right-moving storm motion (Bunkers 2000). '
        + 'The full BUFKIT profile is used, so values differ somewhat from the Soundings tab, which has 16 levels. '
        + '<br>BUFKIT via Iowa Environmental Mesonet · outlooks by NOAA/NWS Storm Prediction Center · alerts by the National Weather Service.</div>';
    paint(body);
    body.scrollTop = keepScroll;
    body.querySelectorAll('.wx-row').forEach(b => b.addEventListener('click', () => {
        const id = b.dataset.wx;
        severeHidden.has(id) ? severeHidden.delete(id) : severeHidden.add(id);
        try { localStorage.setItem('ncep_severe_hidden', JSON.stringify([...severeHidden])); } catch (_) {}
        renderSevere();
    }));
    attachWxHover('severe', v, i => v.main.map(r => `<span class="wx-cell"><b data-fg="${r.m.color}">${esc(r.m.label)}</b> `
        + (r.b.sh06[i] == null ? '<span class="wx-dim">no data</span>'
            : `STP ${r.b.stp[i].toFixed(1)} · SCP ${r.b.scp[i].toFixed(1)} · CAPE ${Math.round(r.b.mlcape[i])} · CIN ${Math.round(r.b.mlcin[i])} · ${Math.round(r.b.sh06[i])} kt · SRH ${Math.round(r.b.srh01[i])} · rain ${winterAmt(r.b.rain[i] * MM_IN, 2)}"`)
        + '</span>').join(''));
}

function initSevereTab() {
    document.getElementById('severe-hours').addEventListener('change', renderSevere);
}
