#!/usr/bin/env node
/**
 * Test suite for the NHRC daily conditions email.
 *
 * Run: node scripts/test_daily_email.js
 *
 * The most important property under test is PARITY: the email's boat
 * restrictions must always equal what index.html would display for the same
 * inputs. These are safety decisions, so a silent divergence is the worst
 * possible failure mode. We verify parity by computing the expected result
 * using the site's own functions and comparing against the email pipeline's
 * output across a wide matrix of temperatures and river levels.
 */

'use strict';

const assert = require('assert');
const path = require('path');
const M = require('./daily_email.js');

let passed = 0, failed = 0;
const failures = [];
let currentSection = '';

// Async tests run one at a time, after the synchronous ones, and are genuinely
// awaited. This harness used to call fn() and count it as passed on return - so
// an async test was "passed" the moment it STARTED, and an assertion failing
// inside it could never register. Verified: a deliberately failing assertion in
// the Buttondown key test reported PASS. Serial execution also stops tests that
// stub globals (fetch, env vars) from interleaving with each other.
let asyncChain = Promise.resolve();

function record(name, err, note = '') {
  if (!err) { passed++; console.log(`  PASS  ${name}${note}`); return; }
  failed++;
  failures.push({ name, err });
  console.log(`  FAIL  ${name}${note}`);
  console.log(`        ${err.message}`);
}

// The workflow runs this suite before sending, inside the 1-5 AM window. A test
// that never settles would hold the send until the job timed out - so no
// email. Each async test therefore gets a hard deadline.
const ASYNC_TEST_TIMEOUT_MS = 30000;

function test(name, fn) {
  if (fn.constructor && fn.constructor.name === 'AsyncFunction') {
    const where = currentSection;
    asyncChain = asyncChain.then(async () => {
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ASYNC_TEST_TIMEOUT_MS / 1000}s`)),
          ASYNC_TEST_TIMEOUT_MS);
      });
      try { await Promise.race([fn(), deadline]); record(name, null, `  [async: ${where}]`); }
      catch (err) { record(name, err, `  [async: ${where}]`); }
      finally { clearTimeout(timer); }
    });
    return;
  }
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      throw new Error('test returned a promise but is not declared async; it would be counted before it finished');
    }
    record(name, null);
  } catch (err) {
    record(name, err);
  }
}

function section(title) {
  currentSection = title;
  console.log(`\n${title}`);
  console.log('-'.repeat(title.length));
}

// The extracted site logic runs inside a `vm` context, so arrays/objects it
// creates belong to a different realm and have a different Array.prototype.
// assert.deepStrictEqual compares prototypes, so cross-realm values must be
// normalised through JSON before structural comparison.
function plain(v) { return JSON.parse(JSON.stringify(v)); }

// Build synthetic history that puts the water in a given zone - mornings at
// that temperature for days on end - so we can drive the pipeline into every
// zone deliberately. Readings MUST land inside the 5:00-11:00 AM
// America/New_York window the rules read (rulesMornings) — computed properly
// rather than assuming a fixed UTC offset, so these tests stay correct across DST.
function historyAtTemp(tempF, days = 10) {
  const out = [];
  const now = new Date();
  const nyToday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
  const [y, m, d] = nyToday.split('-').map(Number);

  // Same offset derivation index.html uses, so 7am/9am really are 7am/9am ET.
  function nyBound(yy, mm, dd, hour) {
    const noonUTC = new Date(Date.UTC(yy, mm - 1, dd, 12, 0, 0));
    const nyHourAtNoon = parseInt(new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', hour: 'numeric', hour12: false,
    }).format(noonUTC), 10);
    const offsetHours = nyHourAtNoon - 12;
    return Date.UTC(yy, mm - 1, dd, hour - offsetHours, 0, 0);
  }

  for (let ago = 1; ago <= days; ago++) {
    const target = new Date(Date.UTC(y, m - 1, d - ago, 12, 0, 0));
    for (const hour of [7, 9]) {
      out.push({
        ts: nyBound(target.getUTCFullYear(), target.getUTCMonth() + 1, target.getUTCDate(), hour),
        tempF,
      });
    }
  }
  return out.sort((a, b) => a.ts - b.ts);
}

function makeRaw(tempF, fetchedAt = new Date()) {
  const tempC = (tempF - 32) * 5 / 9;
  return {
    data: { devices: [{
      deviceName: 'NHRC Water Sensor',
      deviceExt: { lastDeviceData: JSON.stringify({ online: true, tem: Math.round(tempC * 100), hum: 0 }) },
    }]},
    fetchedAt: fetchedAt.toISOString(),
  };
}

const logic = M.loadSiteLogic();

// ═══════════════════════════════════════════════════════════════════════════
section('1. Logic extraction from index.html');
// ═══════════════════════════════════════════════════════════════════════════

test('extracts all required functions', () => {
  for (const fn of ['getEffectiveLevel', 'floodStatusForBoat', 'combineStatus',
                    'floodSummaryLabel', 'extractTemp', 'nyTzAbbr', 'getFloodStatus']) {
    assert.strictEqual(typeof logic[fn], 'function', `${fn} missing`);
  }
  assert.strictEqual(typeof logic.state, 'object');
  assert.deepStrictEqual(plain(Object.keys(logic.ZONE_TIERS).sort()),
    ['coldWater', 'fourOar', 'normal', 'winter']);
});

test('every tier lists all four boat classes (no merged rows)', () => {
  // Regression guard for the Tier 3 "2x / 4+/-" merge bug: merged rows took the
  // worse of two boats' flood statuses and over-restricted 4+/4-.
  const expected = ['1x / 2-', '2x', '4+ / 4-', '4x / 8+'];
  for (const [zone, tiers] of Object.entries(logic.ZONE_TIERS)) {
    for (const tier of tiers) {
      assert.deepStrictEqual(
        plain(tier.boats.map(b => b.name)), expected,
        `${zone} / ${tier.name} has non-standard boat rows`);
    }
  }
});

test('extractTemp reads the Govee data.json shape', () => {
  const c = logic.extractTemp(makeRaw(72.0));
  assert.ok(Math.abs((c * 9 / 5 + 32) - 72.0) < 0.2, `got ${c}`);
});

// ═══════════════════════════════════════════════════════════════════════════
section('2. PARITY: email output === website output (safety critical)');
// ═══════════════════════════════════════════════════════════════════════════

// Recompute expected statuses using the site's own functions, exactly as
// index.html's renderRowingStatus does, and compare to the pipeline.
function expectedRowsFromSite(tempF, history, riverLevel, fetchedAt) {
  logic.state.allHistory = history;
  logic.state.lastTempF = tempF;
  logic.state.lastFetchedAt = fetchedAt;
  logic.state.riverLevel = riverLevel;
  const eff = logic.getEffectiveLevel(tempF);
  return {
    zone: eff.zone,
    rows: logic.ZONE_TIERS[eff.zone].map(tier => ({
      name: tier.name,
      boats: tier.boats.map(b => ({
        name: b.name,
        status: logic.combineStatus(b.s, logic.floodStatusForBoat(b.name, riverLevel)),
      })),
    })),
  };
}

const TEMPS = [30, 38, 39.9, 40, 45, 50, 50.1, 55, 60, 60.1, 65, 72, 80];
const LEVELS = [null, 2.5, 7.9, 8, 8.5, 9, 9.5, 10, 10.4, 11, 11.5, 12, 12.1, 15];

test(`boat statuses match the site across ${TEMPS.length}x${LEVELS.length} = ${TEMPS.length * LEVELS.length} scenarios`, () => {
  let checks = 0;
  for (const tempF of TEMPS) {
    for (const level of LEVELS) {
      const hist = historyAtTemp(tempF);
      const fetchedAt = new Date();
      const raw = makeRaw(tempF, fetchedAt);

      const expected = expectedRowsFromSite(tempF, hist, level, fetchedAt);

      const river = { level, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() };
      const digest = M.computeDigest(logic, { raw, history: hist }, river,
        { available: false }, new Date());

      assert.strictEqual(digest.zone, expected.zone,
        `zone mismatch @ ${tempF}F / ${level}ft`);

      for (let i = 0; i < expected.rows.length; i++) {
        for (let j = 0; j < expected.rows[i].boats.length; j++) {
          const e = expected.rows[i].boats[j];
          const a = digest.rows[i].boats[j];
          assert.strictEqual(a.name, e.name);
          assert.strictEqual(a.status, e.status,
            `status mismatch @ ${tempF}F / ${level}ft — ${expected.rows[i].name} / ${e.name}: site=${e.status} email=${a.status}`);
          checks++;
        }
      }
    }
  }
  assert.ok(checks > 2000, `expected many checks, ran ${checks}`);
});

// ═══════════════════════════════════════════════════════════════════════════
section('3. Flood restrictions are honoured (never under-restrict)');
// ═══════════════════════════════════════════════════════════════════════════

test('warm water + high river still restricts small boats', () => {
  // 75F water alone = Normal (everything Go). River at 11.5ft must override.
  const hist = historyAtTemp(75);
  const digest = M.computeDigest(logic, { raw: makeRaw(75), history: hist },
    { level: 11.5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: false }, new Date());

  assert.strictEqual(digest.zone, 'normal');
  for (const tier of digest.rows) {
    const single = tier.boats.find(b => b.name === '1x / 2-');
    const dbl    = tier.boats.find(b => b.name === '2x');
    assert.strictEqual(single.status, 'no',
      `${tier.name}: singles/pairs must be restricted at 11.5ft, got ${single.status}`);
    assert.strictEqual(dbl.status, 'no',
      `${tier.name}: doubles must be restricted at 11.5ft, got ${dbl.status}`);
  }
});

test('river above 12 ft restricts every boat in every tier', () => {
  const hist = historyAtTemp(75);
  const digest = M.computeDigest(logic, { raw: makeRaw(75), history: hist },
    { level: 12.5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: false }, new Date());
  for (const tier of digest.rows) {
    for (const b of tier.boats) {
      assert.strictEqual(b.status, 'no',
        `${tier.name} / ${b.name} should be No above 12ft, got ${b.status}`);
    }
  }
});

test('combined status is always the MORE restrictive of temp and flood', () => {
  const rank = { go: 0, caution: 1, no: 2 };
  for (const tempF of [35, 45, 55, 70]) {
    for (const level of [5, 9, 10, 11, 12, 13]) {
      const hist = historyAtTemp(tempF);
      const digest = M.computeDigest(logic, { raw: makeRaw(tempF), history: hist },
        { level, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
        { available: false }, new Date());
      const tiers = logic.ZONE_TIERS[digest.zone];
      digest.rows.forEach((row, i) => {
        row.boats.forEach((b, j) => {
          const tempS  = tiers[i].boats[j].s;
          const floodS = logic.floodStatusForBoat(b.name, level);
          assert.ok(rank[b.status] >= rank[tempS] && rank[b.status] >= rank[floodS],
            `@${tempF}F/${level}ft ${b.name}: combined=${b.status} temp=${tempS} flood=${floodS}`);
        });
      });
    }
  }
});

test('SAFETY every river label names exactly the boats the flood table restricts or cautions', () => {
  // The label is what people read - on the summary tile, the river card and in
  // the email - so it must agree with getFloodStatus() boat for boat. At
  // 11-12 ft it used to read "Singles & doubles restricted, 4x / 8+ caution",
  // silent on the fours the table restricts; at 10-11 ft it left out that the
  // fours need caution.
  const BOATS = ['1x', '2-', '2x', '4+', '4-', '4x', '8+'];
  for (const ft of [0.5, 3, 7.99, 8, 8.01, 8.5, 9, 9.01, 9.5, 10, 10.01, 10.5, 11, 11.01, 11.5, 12, 12.01, 13, 20]) {
    const { text, cls } = logic.floodSummaryLabel(ft);
    const expectNo = BOATS.filter(b => logic.getFloodStatus(b, ft) === 'no');
    const expectCaution = BOATS.filter(b => logic.getFloodStatus(b, ft) === 'caution');
    let saidNo = [], saidCaution = [];
    if (/^All boats restricted/.test(text)) saidNo = BOATS.slice();
    else if (text !== 'No river-level restrictions') {
      for (const part of text.split(',')) {
        const boats = part.match(/\d[x+-]/g) || [];
        if (/restricted/.test(part)) saidNo.push(...boats);
        else if (/caution/.test(part)) saidCaution.push(...boats);
        else assert.fail(`${ft} ft: cannot read "${part}" in "${text}"`);
      }
    }
    assert.deepStrictEqual(saidNo.sort(), expectNo.sort(), `${ft} ft "${text}": restricted boats`);
    assert.deepStrictEqual(saidCaution.sort(), expectCaution.sort(), `${ft} ft "${text}": caution boats`);
    assert.strictEqual(cls === 'rp-normal', !expectNo.length && !expectCaution.length,
      `${ft} ft: green pill only when nothing is restricted`);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
section('4. Cold-water zones');
// ═══════════════════════════════════════════════════════════════════════════

test('freezing water: Winter Rowing once the mornings have been below 40°F - and a freezing reading alone moves nothing', () => {
  const river = { level: 3, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() };
  // Mornings below 40 for days: Winter Rowing, whatever the reading now.
  for (const live of [35, 45, 75]) {
    const digest = M.computeDigest(logic, { raw: makeRaw(live), history: historyAtTemp(35) }, river, { available: false }, new Date());
    assert.strictEqual(digest.zone, 'winter', `mornings below 40F, reading now ${live}F`);
  }
  // Warm mornings and one freezing reading (a sensor glitch, say): three
  // mornings in a row decide, either way (Safety Committee, November 2026).
  const digest = M.computeDigest(logic, { raw: makeRaw(35), history: historyAtTemp(75) }, river, { available: false }, new Date());
  assert.strictEqual(digest.zone, 'normal', 'one reading is not three mornings');
});

test('every zone the email reports is a zone the site defines', () => {
  for (const tempF of [20, 35, 42, 48, 52, 58, 62, 75, 90]) {
    const digest = M.computeDigest(logic,
      { raw: makeRaw(tempF), history: historyAtTemp(tempF) },
      { level: 3, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
      { available: false }, new Date());
    assert.ok(Object.prototype.hasOwnProperty.call(logic.ZONE_TIERS, digest.zone),
      `unknown zone ${digest.zone} @ ${tempF}F`);
    assert.ok(digest.zoneLabel && digest.zoneLabel !== digest.zone,
      `zone ${digest.zone} has no human-readable label`);
  }
});

test('no history at all falls back to the most restrictive zone', () => {
  const digest = M.computeDigest(logic, { raw: makeRaw(75), history: [] },
    { level: 3, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: false }, new Date());
  assert.strictEqual(digest.zone, 'winter',
    'with no history the site stays in Winter; email must agree');
});

// ═══════════════════════════════════════════════════════════════════════════
section('5. River staleness and fallback');
// ═══════════════════════════════════════════════════════════════════════════

test('river level: the email makes the website\'s decision, with the website\'s function', () => {
  assert.strictEqual(logic.RIVER_STALE_MS, 6 * 3600000, '6 h staleness');
  assert.strictEqual(logic.RIVER_FORECAST_MAX_GAP_MS, 12 * 3600000, 'forecast within 12 h of now');
  assert.strictEqual(M.STALE_MS, logic.RIVER_STALE_MS);
  assert.strictEqual(typeof logic.pickRiverLevel, 'function', 'pickRiverLevel must be exported to the email');
  const src = require('fs').readFileSync(path.join(__dirname, 'daily_email.js'), 'utf8');
  assert.ok(/logic\.pickRiverLevel\(/.test(src), 'loadRiver must delegate to the site\'s pickRiverLevel');
});

test('pickRiverLevel: every branch, at the exact boundaries', () => {
  const now = Date.parse('2026-10-03T09:00:00Z');
  const H = 3600000;
  const obs = (ageH, ft = 3.1) => [{ ts: now - 30 * H, ft: 2 }, { ts: now - ageH * H, ft }];
  const fc = (offH, ft = 4.4) => [{ ts: now + offH * H, ft }];
  const pick = (o, f) => logic.pickRiverLevel(o, f, now);
  let p = pick(obs(0.25), fc(1));
  assert.deepStrictEqual([p.level, p.isEstimate, p.stale], [3.1, false, false], 'fresh reading wins');
  p = pick(obs(6), fc(1));
  assert.deepStrictEqual([p.level, p.isEstimate, p.stale], [3.1, false, false], 'exactly 6 h is not yet stale');
  p = logic.pickRiverLevel(obs(6), fc(1), now + 1);
  assert.deepStrictEqual([p.level, p.isEstimate, p.stale], [4.4, true, true], '6 h + 1 ms: forecast estimate');
  assert.strictEqual(p.estimateTs, now + H);
  p = pick(obs(7), fc(-12));
  assert.deepStrictEqual([p.level, p.isEstimate], [4.4, true], 'a forecast point 12 h away still counts');
  p = pick(obs(7), fc(12.01));
  assert.deepStrictEqual([p.level, p.isEstimate, p.stale], [3.1, false, true],
    'a forecast more than 12 h from now is not an estimate of now: the stale reading, flagged stale');
  p = pick(obs(7), []);
  assert.deepStrictEqual([p.level, p.isEstimate, p.stale], [3.1, false, true], 'no forecast');
  p = pick([], fc(2));
  assert.deepStrictEqual([p.level, p.isEstimate, p.stale, p.lastObsTs, p.ageMs], [4.4, true, true, null, null], 'no readings');
  p = pick([], []);
  assert.deepStrictEqual([p.level, p.isEstimate], [null, false], 'nothing at all');
  p = pick(obs(8), [{ ts: now - 5 * H, ft: 5 }, { ts: now + 2 * H, ft: 6 }, { ts: now + 8 * H, ft: 7 }]);
  assert.strictEqual(p.level, 6, 'the forecast point nearest to now');
});

test('parseGaugeSeries drops null/zero readings and sorts ascending', () => {
  const out = M.parseGaugeSeries({ data: [
    { validTime: '2026-08-03T12:00:00Z', primary: 5 },
    { validTime: '2026-08-03T06:00:00Z', primary: 4 },
    { validTime: '2026-08-03T18:00:00Z', primary: null },
    { validTime: '2026-08-03T20:00:00Z', primary: 0 },
    { validTime: 'garbage', primary: 9 },
  ]});
  assert.strictEqual(out.length, 2);
  assert.ok(out[0].ts < out[1].ts, 'must be sorted ascending');
  assert.deepStrictEqual(out.map(o => o.ft), [4, 5]);
});

test('stale river surfaces a warning in the email body', () => {
  const hist = historyAtTemp(75);
  const digest = M.computeDigest(logic, { raw: makeRaw(75), history: hist },
    { level: 10, isEstimate: true, failed: false, stale: true,
      ageMs: 25 * 86400000, lastObsTs: Date.now() - 25 * 86400000 },
    { available: true, tempF: 78, feelsF: 80, cond: 'Clear sky', windMph: 5,
      gustMph: 9, dir: 'NW', precip: '0.00' }, new Date());
  const html = M.renderEmailHtml(digest);
  assert.ok(/River gauge data is stale/.test(html), 'missing stale warning');
  assert.ok(/25 days/.test(html), 'should state how stale');
});

test('total NOAA failure warns and does not fabricate a level', () => {
  const hist = historyAtTemp(75);
  const digest = M.computeDigest(logic, { raw: makeRaw(75), history: hist },
    { level: null, isEstimate: false, failed: true, stale: true, ageMs: null, lastObsTs: null },
    { available: false }, new Date());
  const html = M.renderEmailHtml(digest);
  assert.ok(/River level unavailable/.test(html));
  assert.ok(/--/.test(html), 'level should render as -- not a made-up number');
});

function staleRiverEmail(river) {
  const digest = M.computeDigest(logic, { raw: makeRaw(75), history: historyAtTemp(75) },
    Object.assign({ failed: false, stale: true }, river), { available: false }, new Date());
  return M.renderEmailHtml(digest);
}

test('stale gauge: a gauge silent for hours says hours - never "0 days"', () => {
  const now = Date.now();
  const html = staleRiverEmail({ level: 3.4, isEstimate: true, ageMs: 7.5 * 3600000, lastObsTs: now - 7.5 * 3600000 });
  assert.ok(/not updated in 7 hours/.test(html), html.match(/River gauge data is stale[^<]*<\/strong>[^<]*/)[0]);
  assert.ok(!/0 days/.test(html));
  assert.ok(/estimated from NOAA&(rsquo|#8217);s forecast/.test(html), 'the level is the forecast estimate');
});

test('stale gauge with no forecast: the level is called the last reading, not an estimate', () => {
  const now = Date.now();
  const html = staleRiverEmail({ level: 3.4, isEstimate: false, ageMs: 3 * 86400000, lastObsTs: now - 3 * 86400000 });
  assert.ok(/not updated in 3 days/.test(html));
  assert.ok(/that last reading, not a current one/.test(html));
  assert.ok(!/estimated from/.test(html), 'there was no forecast, so nothing was estimated');
});

test('stale gauge with no observed readings at all says so, rather than "an extended period"', () => {
  const html = staleRiverEmail({ level: 3.2, isEstimate: true, ageMs: null, lastObsTs: null });
  assert.ok(/observed readings for this gauge are unavailable/.test(html));
  assert.ok(/estimated from NOAA/.test(html));
});

test('stale gauge: the website and the email use the same words', async () => {
  const now = Date.now();
  const obsTs = now - 9 * 3600000;
  const series = (fc) => ({ data: fc
    ? [{ validTime: new Date(now + 3600e3).toISOString(), primary: 3.6 }]
    : [{ validTime: new Date(obsTs).toISOString(), primary: 3.4 }] });
  const { site, els } = loadSite(now, (url) => okJson(series(!/observed$/.test(url))));
  await site.loadRiverData();
  const note = logic.riverStaleNote(now - obsTs, obsTs, true);
  assert.ok(els['river-content'].innerHTML.includes(note), 'site river card: ' + els['river-content'].innerHTML.slice(0, 300));
  const html = staleRiverEmail({ level: 3.6, isEstimate: true, ageMs: now - obsTs, lastObsTs: obsTs });
  assert.ok(html.includes(M.toAsciiEntities(note)), 'email');
  assert.ok(/Forecast estimate/.test(els['sum-river'].innerHTML), 'summary tile marks the estimate');
});

test('stale gauge, no forecast: the summary tile says the reading is not current', async () => {
  const now = Date.now();
  const obsTs = now - 30 * 3600000;
  const { site, els } = loadSite(now, (url) => okJson(/observed$/.test(url)
    ? { data: [{ validTime: new Date(obsTs).toISOString(), primary: 3.4 }] } : { data: [] }));
  await site.loadRiverData();
  assert.ok(/3\.4 ft/.test(els['sum-river'].innerHTML));
  assert.ok(/not current/.test(els['sum-river'].innerHTML), els['sum-river'].innerHTML);
  assert.ok(!/Stevenson Dam gauge</.test(els['sum-river'].innerHTML), 'must not present it as a live gauge reading');
  assert.ok(/that last reading, not a current one/.test(els['river-content'].innerHTML));
});

// ═══════════════════════════════════════════════════════════════════════════
section('6. Sensor staleness');
// ═══════════════════════════════════════════════════════════════════════════

test('offline sensor (>3h) produces a warning', () => {
  const old = new Date(Date.now() - 5 * 3600000);
  const digest = M.computeDigest(logic,
    { raw: makeRaw(72, old), history: historyAtTemp(72) },
    { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: false }, new Date());
  assert.strictEqual(digest.sensorStale, true);
  assert.ok(/Water sensor may be offline/.test(M.renderEmailHtml(digest)));
});

test('a stale water reading is marked in the SUBJECT too - many members read only that', () => {
  const now = new Date();
  const mk = (ageH) => M.computeDigest(logic, { raw: makeRaw(66.3, new Date(now - ageH * 3600000)), history: historyAtTemp(66) },
    { level: 2.5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: now.getTime() }, { available: false }, now);
  const stale = M.renderSubject(mk(5), now), fresh = M.renderSubject(mk(0.5), now);
  assert.ok(/- 66\.3F \(old reading\) - river 2\.5 ft$/.test(stale), stale);
  assert.ok(/- 66\.3F - river 2\.5 ft$/.test(fresh), fresh);
  assert.ok(!/old reading/.test(M.renderSubject(mk(2.9), now)), 'under 3 hours is not stale');
  assert.ok(/^[\x20-\x7e]+$/.test(stale), 'still pure ASCII');
});

test('fresh sensor produces no offline warning', () => {
  const digest = M.computeDigest(logic,
    { raw: makeRaw(72, new Date()), history: historyAtTemp(72) },
    { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: false }, new Date());
  assert.strictEqual(digest.sensorStale, false);
  assert.ok(!/Water sensor may be offline/.test(M.renderEmailHtml(digest)));
});

// ═══════════════════════════════════════════════════════════════════════════
section('7. Timezone / DST correctness');
// ═══════════════════════════════════════════════════════════════════════════

test('nyTzAbbr returns EDT in summer and EST in winter', () => {
  assert.strictEqual(logic.nyTzAbbr(Date.UTC(2026, 6, 15, 12)), 'EDT');
  assert.strictEqual(logic.nyTzAbbr(Date.UTC(2026, 0, 15, 12)), 'EST');
});

test('the 4am ET schedule fires at 4am local in BOTH DST regimes', () => {
  // The workflow runs at 08:00 and 09:00 UTC, and the script self-gates so only
  // the run matching 4am America/New_York proceeds. Verify that gate.
  function localHourFor(utcHour, year, month, day) {
    const d = new Date(Date.UTC(year, month, day, utcHour, 0, 0));
    return parseInt(new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', hour: 'numeric', hour12: false,
    }).format(d), 10);
  }
  // Summer (EDT, UTC-4): 08:00 UTC === 4am ET
  assert.strictEqual(localHourFor(8, 2026, 6, 15), 4, 'Jul: 08 UTC should be 4am EDT');
  assert.notStrictEqual(localHourFor(9, 2026, 6, 15), 4, 'Jul: 09 UTC must NOT be 4am');
  // Winter (EST, UTC-5): 09:00 UTC === 4am ET
  assert.strictEqual(localHourFor(9, 2026, 0, 15), 4, 'Jan: 09 UTC should be 4am EST');
  assert.notStrictEqual(localHourFor(8, 2026, 0, 15), 4, 'Jan: 08 UTC must NOT be 4am');
  // Exactly one of the two cron times is 4am on any given day
  for (const [y, mo, dy] of [[2026,0,15],[2026,2,10],[2026,6,15],[2026,10,5],[2026,11,31]]) {
    const hits = [8, 9].filter(h => localHourFor(h, y, mo, dy) === 4);
    assert.strictEqual(hits.length, 1,
      `${y}-${mo+1}-${dy}: expected exactly one 4am-ET run, got ${hits.length}`);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
section('8. Rendering');
// ═══════════════════════════════════════════════════════════════════════════

function sampleDigest(overrides = {}) {
  return M.computeDigest(logic,
    { raw: makeRaw(72.4), history: historyAtTemp(72.4) },
    Object.assign({ level: 10, isEstimate: false, failed: false, stale: false,
                    ageMs: 0, lastObsTs: Date.now() }, overrides.river || {}),
    { available: true, tempF: 78, feelsF: 80, cond: 'Partly cloudy',
      windMph: 8, gustMph: 14, dir: 'NW', precip: '0.00' },
    new Date());
}

function sampleDigestWithCode(code) {
  return M.computeDigest(logic,
    { raw: makeRaw(72.4), history: historyAtTemp(72.4) },
    { level: 10, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: true, code, tempF: 78, feelsF: 80,
      windMph: 8, gustMph: 14, dir: 'NW', precip: '0.00' },
    new Date());
}





test('includes an unsubscribe link (legally required for bulk email)', () => {
  const html = M.renderEmailHtml(sampleDigest());
  assert.ok(/unsubscribe/i.test(html), 'no unsubscribe link');
  assert.ok(html.includes('{{ unsubscribe_url }}'),
    'must use Buttondown\'s unsubscribe template variable');
});

test('includes the safety disclaimer', () => {
  const html = M.renderEmailHtml(sampleDigest());
  assert.ok(/guidance only/i.test(html), 'missing verify-at-boathouse disclaimer');
});


test('escapes HTML to prevent injection from upstream data', () => {
  const digest = sampleDigest();
  digest.weather.cond = '<script>alert(1)</script>';
  const html = M.renderEmailHtml(digest);
  assert.ok(!html.includes('<script>alert(1)</script>'), 'raw script tag leaked into email');
  assert.ok(html.includes('&lt;script&gt;'), 'should be escaped');
});

test('subject line includes club, temperature and river level', () => {
  const d = sampleDigest();
  const s = M.renderSubject(d);
  assert.ok(s.includes('NHRC'), s);
  assert.ok(s.includes('72.4'), s);
  assert.ok(/river/.test(s), `subject must surface the river level: ${s}`);
});

test('SAFETY: subject never claims "clear" when any boat is restricted', () => {
  // Regression guard. The subject used to be built from the temperature zone
  // alone, so it read "Normal conditions" even at 13 ft when nobody could row.
  let checked = 0;
  for (const tempF of [30, 38, 45, 52, 58, 65, 72, 80]) {
    for (const level of [2.5, 7.9, 8.5, 9, 9.5, 10, 10.4, 11, 11.5, 12, 12.1, 15]) {
      const digest = M.computeDigest(logic,
        { raw: makeRaw(tempF), history: historyAtTemp(tempF) },
        { level, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
        { available: false }, new Date());
      const subject = M.renderSubject(digest);
      const restricted = digest.rows.flatMap(r => r.boats).filter(b => b.status !== 'go');
      if (restricted.length > 0) {
        assert.ok(!/all boats clear/i.test(subject),
          `@${tempF}F/${level}ft — ${restricted.length} boats restricted but subject says clear: "${subject}"`);
      }
      checked++;
    }
  }
  assert.ok(checked >= 90, `expected a broad sweep, ran ${checked}`);
});

test('SAFETY: subject shouts when NO boat may launch', () => {
  const digest = M.computeDigest(logic,
    { raw: makeRaw(72), history: historyAtTemp(72) },
    { level: 13, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: false }, new Date());
  assert.ok(digest.rows.flatMap(r => r.boats).every(b => b.status === 'no'),
    'sanity: every boat should be restricted at 13 ft');
  assert.ok(/ALL BOATS RESTRICTED/.test(M.renderSubject(digest)),
    `subject should state that nobody can row: "${M.renderSubject(digest)}"`);
});

test('SAFETY: subject does not claim clear when the river reading is missing', () => {
  // With no river data the flood rules cannot run, so every boat looks clear.
  // The subject must not present that absence of data as a safe all-clear.
  const digest = M.computeDigest(logic,
    { raw: makeRaw(72), history: historyAtTemp(72) },
    { level: null, isEstimate: false, failed: true, stale: true, ageMs: null, lastObsTs: null },
    { available: false }, new Date());
  const s = M.renderSubject(digest);
  assert.ok(!/all boats clear/i.test(s), `must not assert all-clear without river data: "${s}"`);
  assert.ok(/check river|river n\/a/i.test(s), `should flag the missing reading: "${s}"`);
});

test('subject names the binding constraint (temperature, river, or both)', () => {
  const mk = (tempF, level) => M.renderSubject(M.computeDigest(logic,
    { raw: makeRaw(tempF), history: historyAtTemp(tempF) },
    { level, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: false }, new Date()));

  // No restriction from either rule set is reported as exactly that - never as
  // "clear", which reads as a statement about conditions (Safety Committee,
  // October 2026).
  assert.ok(/No temp\/river restrictions/.test(mk(72, 5)), mk(72, 5));
  assert.ok(/high river/.test(mk(72, 10.4)), mk(72, 10.4));
  assert.ok(/Four Oar Rule/.test(mk(48, 5)), mk(48, 5));
  const both = mk(48, 11.5);
  assert.ok(/Four Oar Rule/.test(both) && /high river/.test(both),
    `both causes should appear: "${both}"`);
});

test('subject marks an estimated river level as an estimate', () => {
  const digest = M.computeDigest(logic,
    { raw: makeRaw(72), history: historyAtTemp(72) },
    { level: 10, isEstimate: true, failed: false, stale: true,
      ageMs: 25 * 86400000, lastObsTs: Date.now() - 25 * 86400000 },
    { available: false }, new Date());
  assert.ok(/est\./.test(M.renderSubject(digest)),
    `estimated levels should be labelled: "${M.renderSubject(digest)}"`);
});

test('subject stays a reasonable length for mobile inboxes', () => {
  for (const [tempF, level] of [[72, 5], [48, 11.5], [72, 13], [35, 5]]) {
    const s = M.renderSubject(M.computeDigest(logic,
      { raw: makeRaw(tempF), history: historyAtTemp(tempF) },
      { level, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
      { available: false }, new Date()));
    assert.ok(s.length <= 78, `subject too long (${s.length}): "${s}"`);
  }
});

test('renders without throwing in every zone', () => {
  for (const tempF of [30, 45, 55, 75]) {
    const digest = M.computeDigest(logic,
      { raw: makeRaw(tempF), history: historyAtTemp(tempF) },
      { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
      { available: false }, new Date());
    const html = M.renderEmailHtml(digest);
    assert.ok(html.length > 1000, `suspiciously short email for ${tempF}F`);
    assert.ok(html.trimStart().startsWith('<table'),
      'email must be a fragment beginning with a table');
  }
});

// ═══════════════════════════════════════════════════════════════════════════
section('8a. Club logo');
// ═══════════════════════════════════════════════════════════════════════════

test('the logo PNG exists and was generated from the SVG', () => {
  const fs = require('fs');
  const png = path.join(__dirname, '..', 'nhrc_email_logo.png');
  const svg = path.join(__dirname, '..', 'NHRC_logo.svg');
  assert.ok(fs.existsSync(svg), 'NHRC_logo.svg (the source) is missing');
  assert.ok(fs.existsSync(png), 'nhrc_email_logo.png is missing — regenerate it (see scripts/README.md)');
  const buf = fs.readFileSync(png);
  assert.ok(buf.length > 2000, `logo PNG looks truncated (${buf.length} bytes)`);
  // PNG magic number
  assert.deepStrictEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'not a valid PNG');
});

test('the email references the logo by absolute URL', () => {
  const html = M.renderEmailHtml(sampleDigest());
  const m = html.match(/<img[^>]+src="([^"]+)"[^>]*alt="NHRC"/);
  assert.ok(m, 'no logo <img> found in the email header');
  assert.ok(/^https:\/\//.test(m[1]),
    `logo src must be an absolute https URL (mail clients cannot read repo files), got: ${m[1]}`);
});

test('the email does NOT reference the SVG (unsupported in email)', () => {
  const html = M.renderEmailHtml(sampleDigest());
  assert.ok(!/\.svg/i.test(html),
    'email must not reference an SVG — Gmail, Outlook and Apple Mail will not render it');
});

test('logo has alt text so it degrades when images are blocked', () => {
  // Many clients block images by default; the club name must still be readable.
  const html = M.renderEmailHtml(sampleDigest());
  assert.ok(/<img[^>]+alt="NHRC"/.test(html), 'logo needs alt text');
  assert.ok(html.includes('New Haven Rowing Club'),
    'club name must appear as real text, not only inside the image');
});

test('logo has explicit width and height (prevents layout shift in Outlook)', () => {
  const html = M.renderEmailHtml(sampleDigest());
  const tag = html.match(/<img[^>]+alt="NHRC"[^>]*>/)[0];
  assert.ok(/width="\d+"/.test(tag), 'missing width attribute');
  assert.ok(/height="\d+"/.test(tag), 'missing height attribute');
});

test('logo URL can be overridden for pre-merge previews', () => {
  const saved = process.env.EMAIL_LOGO_URL;
  try {
    delete require.cache[require.resolve('./daily_email.js')];
    process.env.EMAIL_LOGO_URL = 'https://example.com/test-logo.png';
    const Fresh = require('./daily_email.js');
    assert.strictEqual(Fresh.LOGO_URL, 'https://example.com/test-logo.png');
  } finally {
    if (saved === undefined) delete process.env.EMAIL_LOGO_URL;
    else process.env.EMAIL_LOGO_URL = saved;
    delete require.cache[require.resolve('./daily_email.js')];
    require('./daily_email.js');
  }
});

// ═══════════════════════════════════════════════════════════════════════════
section('8a2. EMAIL CLIENT COMPATIBILITY (root-cause guards)');
// ═══════════════════════════════════════════════════════════════════════════
//
// Buttondown's free plan wraps our content in its own template, so anything
// that only works as a standalone document is silently discarded. These rules
// exist because breaking them produced black text, white-on-grey text, and an
// unreadable table on real devices.

function everyDigest() {
  const out = [];
  for (const [tempF, level] of [[72, 5], [72, 10.4], [48, 11.5], [35, 5], [72, 13]]) {
    out.push(M.computeDigest(logic,
      { raw: makeRaw(tempF), history: historyAtTemp(tempF) },
      { level, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
      { available: true, code: 3, tempF: 70, feelsF: 69, windMph: 8,
        gustMph: 14, dir: 'NW', precip: '0.00' },
      new Date()));
  }
  // plus the fully-degraded case
  out.push(M.computeDigest(logic,
    { raw: makeRaw(72), history: [] },
    { level: null, isEstimate: false, failed: true, stale: true, ageMs: null, lastObsTs: null },
    { available: false }, new Date()));
  return out;
}

test('email is a FRAGMENT — no document wrapper', () => {
  for (const d of everyDigest()) {
    const html = M.renderEmailHtml(d);
    for (const forbidden of ['<!DOCTYPE', '<html', '</html>', '<head', '</head>', '<body', '</body>']) {
      assert.ok(!new RegExp(forbidden, 'i').test(html),
        `found ${forbidden} — Buttondown nests this inside its own document, so the client discards our head`);
    }
  }
});

test('no <style> blocks (they live in head and get dropped)', () => {
  for (const d of everyDigest()) {
    assert.ok(!/<style/i.test(M.renderEmailHtml(d)), 'found a <style> block');
  }
});

test('no media queries (they cannot survive without a style block)', () => {
  for (const d of everyDigest()) {
    assert.ok(!/@media/i.test(M.renderEmailHtml(d)), 'found a media query');
  }
});

test('no class attributes (no stylesheet exists to match them)', () => {
  for (const d of everyDigest()) {
    assert.ok(!/\sclass=/i.test(M.renderEmailHtml(d)), 'found a class attribute');
  }
});

test('no rgba() colours (several clients drop alpha entirely)', () => {
  for (const d of everyDigest()) {
    assert.ok(!/rgba\(/i.test(M.renderEmailHtml(d)), 'found an rgba() colour');
  }
});

test('every element carrying text also sets an explicit colour', () => {
  // Inheriting colour is precisely how our text ended up black: Buttondown's
  // template colour won wherever we did not state our own.
  for (const d of everyDigest()) {
    const html = M.renderEmailHtml(d);
    const tags = html.match(/<(td|div|span|a)\b[^>]*>/gi) || [];
    for (const tag of tags) {
      const style = (tag.match(/style="([^"]*)"/) || [])[1] || '';
      // Structural cells with no styling at all hold only nested markup.
      if (!style) continue;
      // font-size:0 marks a decorative spacer/rule that renders no text.
      if (/font-size\s*:\s*0\b/.test(style)) continue;
      if (/font-size|font-weight/.test(style)) {
        assert.ok(/(^|;)\s*color\s*:/.test(style),
          `text-bearing element has no explicit colour: ${tag.slice(0, 140)}`);
      }
    }
  }
});

test('every coloured text block also states its own background', () => {
  for (const d of everyDigest()) {
    const html = M.renderEmailHtml(d);
    const tags = html.match(/<(td|div)\b[^>]*style="[^"]*"[^>]*>/gi) || [];
    let checked = 0;
    for (const tag of tags) {
      const style = (tag.match(/style="([^"]*)"/) || [])[1] || '';
      if (!/(^|;)\s*color\s*:/.test(style)) continue;
      // <a> inherits its parent block; block elements must be opaque.
      assert.ok(/background-color\s*:/.test(style),
        `coloured block does not set a background, so it inherits the client's: ${tag.slice(0, 140)}`);
      checked++;
    }
    assert.ok(checked > 5, `expected many coloured blocks, saw ${checked}`);
  }
});

test('layout is fluid — no fixed width beyond the 600px shell', () => {
  for (const d of everyDigest()) {
    const html = M.renderEmailHtml(d);
    const widths = (html.match(/width="(\d+)"/g) || []).map(w => parseInt(w.match(/\d+/)[0], 10));
    for (const w of widths) {
      assert.ok(w <= 600, `fixed width ${w}px will overflow a 320px phone`);
    }
    assert.ok(/max-width:600px/.test(html), 'shell should cap at 600px');
    assert.ok(/width:100%/.test(html), 'shell should be fluid below that cap');
  }
});

test('no row has more than three real columns', () => {
  // The old five-column grid is what made the table unreadable on a phone.
  // Count only cells that belong to the row itself — a naive regex also counts
  // cells of nested tables, which are laid out independently.
  function maxColumnsPerRow(html) {
    const tokens = html.match(/<table\b|<\/table>|<tr\b|<\/tr>|<td\b/gi) || [];
    let tableDepth = 0;
    const rowStack = [];   // {depth, count}
    let max = 0;
    for (const t of tokens) {
      const tok = t.toLowerCase();
      if (tok.startsWith('<table')) tableDepth++;
      else if (tok === '</table>') tableDepth--;
      else if (tok.startsWith('<tr')) rowStack.push({ depth: tableDepth, count: 0 });
      else if (tok === '</tr>') {
        const r = rowStack.pop();
        if (r) max = Math.max(max, r.count);
      } else if (tok.startsWith('<td')) {
        const r = rowStack[rowStack.length - 1];
        // Only count the cell if it sits directly in the current row's table.
        if (r && r.depth === tableDepth) r.count++;
      }
    }
    return max;
  }
  for (const d of everyDigest()) {
    const cols = maxColumnsPerRow(M.renderEmailHtml(d));
    assert.ok(cols <= 3,
      `widest row has ${cols} columns; more than 3 cannot fit a 320px screen`);
  }
});

test('status colours are legible pairings, and distinct from each other', () => {
  // Rough relative-luminance contrast check on the text/background pairs.
  function lum(hex) {
    const n = parseInt(hex.slice(1), 16);
    const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(v => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }
  function contrast(a, b) {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
  }
  const html = M.renderEmailHtml(everyDigest()[1]);
  const pills = html.match(/background-color:(#[0-9a-f]{6});color:(#[0-9a-f]{6})/gi) || [];
  assert.ok(pills.length > 0, 'no status pills found');
  for (const p of pills) {
    const [, bg, fg] = p.match(/background-color:(#[0-9a-f]{6});color:(#[0-9a-f]{6})/i);
    const ratio = contrast(bg, fg);
    assert.ok(ratio >= 4.5,
      `contrast ${ratio.toFixed(2)}:1 between ${fg} on ${bg} is below the 4.5:1 readability floor`);
  }
});

test('body is sent through the Markdown pipeline, not the WYSIWYG', () => {
  // Fancy mode re-parses HTML into Buttondown's editor schema and normalises
  // away inline styles and nested tables. Markdown passes block HTML through.
  const src = require('fs').readFileSync(path.join(__dirname, 'daily_email.js'), 'utf8');
  assert.ok(/buttondown-editor-mode: plaintext/.test(src),
    'must declare plaintext (Markdown) editor mode');
  assert.ok(!/buttondown-editor-mode: fancy/.test(src),
    'fancy mode strips our inline styles');
});

test('unsubscribe link and disclaimer survive in every variant', () => {
  for (const d of everyDigest()) {
    const html = M.renderEmailHtml(d);
    assert.ok(html.includes('{{ unsubscribe_url }}'), 'missing unsubscribe token');
    assert.ok(/guidance only/i.test(html), 'missing safety disclaimer');
  }
});

test('no unclosed tags in any variant', () => {
  for (const d of everyDigest()) {
    const html = M.renderEmailHtml(d);
    for (const tag of ['table', 'tr', 'td', 'div', 'span', 'a']) {
      const open = (html.match(new RegExp(`<${tag}\\b`, 'gi')) || []).length;
      const close = (html.match(new RegExp(`</${tag}>`, 'gi')) || []).length;
      assert.strictEqual(open, close, `<${tag}> unbalanced: ${open} open vs ${close} close`);
    }
  }
});

// ═══════════════════════════════════════════════════════════════════════════
section('8b. Weather icons');
// ═══════════════════════════════════════════════════════════════════════════

test('icon mapping is extracted from index.html, not duplicated', () => {
  assert.ok(logic.WMO_ICONS, 'WMO_ICONS should be extracted from the site');
  assert.ok(logic.WMO_CODES, 'WMO_CODES should be extracted from the site');
  // The email must use the same icons the website shows.
  for (const code of [0, 3, 61, 71, 95]) {
    assert.strictEqual(M.describeWeatherCode(code, logic).icon, logic.WMO_ICONS[code],
      `code ${code} icon should match the site's`);
    assert.strictEqual(M.describeWeatherCode(code, logic).cond, logic.WMO_CODES[code],
      `code ${code} label should match the site's`);
  }
});

test('every documented WMO code maps to a distinct-looking icon and label', () => {
  for (const code of Object.keys(M.WMO_CODES_FALLBACK)) {
    const { cond, icon } = M.describeWeatherCode(Number(code), logic);
    assert.notStrictEqual(cond, 'Unknown', `code ${code} has no label`);
    assert.ok(/^&#\d+;$/.test(icon), `code ${code} icon is not an HTML entity: ${icon}`);
  }
});

test('unmapped weather codes fall back to a default icon, not a blank', () => {
  const { cond, icon } = M.describeWeatherCode(12345, logic);
  assert.strictEqual(cond, 'Unknown');
  assert.strictEqual(icon, M.DEFAULT_WEATHER_ICON);
  assert.ok(icon && icon.length > 0, 'must never render an empty icon');
});

test('resolution works even if extraction from index.html fails', () => {
  // Passing no logic object simulates extraction failure — a cosmetic lookup
  // must never be able to break a send.
  const { cond, icon } = M.describeWeatherCode(0, null);
  assert.strictEqual(cond, 'Clear sky');
  assert.ok(/^&#\d+;$/.test(icon));
});

test('an existing label is not clobbered when no code is present', () => {
  // Regression: computeDigest previously overwrote a caller-supplied `cond`
  // with "Unknown" whenever weather.code was absent.
  const out = M.withWeatherDescription(
    { available: true, cond: 'Partly cloudy', tempF: 78 }, logic);
  assert.strictEqual(out.cond, 'Partly cloudy', 'existing label must survive');
  assert.strictEqual(out.icon, M.DEFAULT_WEATHER_ICON, 'should still get an icon');
});

test('a real weather code resolves through computeDigest into the email', () => {
  const digest = M.computeDigest(logic,
    { raw: makeRaw(72), history: historyAtTemp(72) },
    { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: true, code: 61, tempF: 60, feelsF: 58, windMph: 10,
      gustMph: 18, dir: 'NE', precip: '0.12' },
    new Date());
  assert.strictEqual(digest.weather.cond, logic.WMO_CODES[61], 'should be the rain label');
  const html = M.renderEmailHtml(digest);
  assert.ok(html.includes(logic.WMO_ICONS[61]), 'rain icon missing from email');
  assert.ok(html.includes('Light rain'), 'rain label missing from email');
});






test('no icon is emitted when weather is unavailable', () => {
  const digest = M.computeDigest(logic,
    { raw: makeRaw(72), history: historyAtTemp(72) },
    { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: false }, new Date());
  const html = M.renderEmailHtml(digest);
  assert.ok(/Weather data unavailable/.test(html));
  // Check specifically for WMO icon codepoints. A blanket "no 4-digit entity"
  // check is wrong now that all non-ASCII is entity-encoded — the em dash in
  // the tier labels is legitimately &#8212;.
  const iconCodes = Object.values(M.WMO_ICONS_FALLBACK)
    .concat([M.DEFAULT_WEATHER_ICON])
    .map(e => e.replace(/[^0-9]/g, ''));
  for (const code of iconCodes) {
    assert.ok(!html.includes('&#' + code + ';'),
      `weather icon &#${code}; rendered despite no weather data`);
  }
});

// The airport's readings as the National Weather Service sends them, newest
// first: one every 5 minutes, the newest `ageMin` minutes before `nowMs`.
// Defaults: 15°C (59°F), 14.8 km/h (9 mph) from 310° (NW), 71% humidity,
// "Mostly Cloudy"; a gust only if `gustKmh` is given (on the third reading).
function stationObs(nowMs, o = {}) {
  const has = (k) => Object.prototype.hasOwnProperty.call(o, k);
  const q = (value, unitCode) => ({ unitCode, value, qualityControl: 'V' });
  const features = [];
  for (let k = 0; k < (o.count || 13); k++) {
    const p = {
      timestamp: new Date(nowMs - (has('ageMin') ? o.ageMin : 5) * 60000 - k * 300000).toISOString(),
      textDescription: has('textDescription') ? o.textDescription : 'Mostly Cloudy',
      icon: has('icon') ? o.icon : 'https://api.weather.gov/icons/land/day/bkn?size=medium',
      temperature: q(has('tempC') ? o.tempC : 15, 'wmoUnit:degC'),
      windSpeed: q(has('windKmh') ? o.windKmh : 14.8, 'wmoUnit:km_h-1'),
      windDirection: q(has('dirDeg') ? o.dirDeg : 310, 'wmoUnit:degree_(angle)'),
      windGust: q(k === 2 && has('gustKmh') ? o.gustKmh : null, 'wmoUnit:km_h-1'),
      relativeHumidity: q(has('rh') ? o.rh : 71.4, 'wmoUnit:percent'),
      windChill: q(has('windChillC') ? o.windChillC : null, 'wmoUnit:degC'),
      heatIndex: q(null, 'wmoUnit:degC'),
    };
    if (o.each) o.each(k, p);
    features.push({ properties: p });
  }
  return { features };
}
// The email's weather from a given station answer (or an Error for an outage),
// with the requests it made kept in emailWeatherCalls.
let emailWeatherCalls = [];
async function emailWeatherWith(obsJson, opts = {}) {
  const realFetch = global.fetch;
  emailWeatherCalls = [];
  global.fetch = async (url, o = {}) => {
    emailWeatherCalls.push({ url: String(url), headers: o.headers || {} });
    if (/api\.weather\.gov/.test(url)) {
      if (obsJson instanceof Error) throw obsJson;
      return { ok: true, json: async () => obsJson };
    }
    if (opts.forecastDown) throw new Error('forecast down');
    return { ok: true, json: async () => ({ daily: { sunrise: ['2026-10-03T06:53'], sunset: ['2026-10-03T18:32'] } }) };
  };
  try { return await M.loadWeather(logic); } finally { global.fetch = realFetch; }
}
const OBS_OK = () => stationObs(Date.now(), { gustKmh: 38.3 });

test('every line of the email has a font set - none falls back to the client default (Times)', async () => {
  const w = await emailWeatherWith(OBS_OK());
  const html = M.renderEmailHtml(M.computeDigest(logic, { raw: makeRaw(66), history: historyAtTemp(66) },
    { level: 9.5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() }, w, new Date()));
  // Walk the markup with a stack: each text node must have an ancestor (or
  // itself) whose inline style sets font-family.
  const stack = [], bare = [];
  const re = /<(\/?)([a-z0-9]+)\b([^>]*?)(\/?)>|([^<]+)/gi;
  let m;
  while ((m = re.exec(html))) {
    if (m[5] !== undefined) {
      const text = m[5].replace(/&nbsp;|&#160;/g, '').trim();
      if (text && !stack.some(e => e.font)) bare.push(text.slice(0, 40));
      continue;
    }
    const [, close, tag, attrs, selfClose] = m;
    if (/^(br|img|hr|meta)$/i.test(tag) || selfClose) continue;
    if (close) { while (stack.length && stack.pop().tag !== tag.toLowerCase()); continue; }
    stack.push({ tag: tag.toLowerCase(), font: /font-family\s*:/.test(attrs) });
  }
  assert.deepStrictEqual(bare, [], 'text with no font-family on itself or any ancestor');
});

test('email weather: the airport\'s own readings - and a missing temperature or wind is "unavailable", never 0°F or 0 mph', async () => {
  const ok = await emailWeatherWith(OBS_OK());
  assert.deepStrictEqual([ok.available, ok.tempF, ok.windMph, ok.gustMph, ok.dir, ok.humidity, ok.cond],
    [true, 59, 9, 24, 'NW', 71, 'Mostly Cloudy']);
  const nws = emailWeatherCalls.find(c => /api\.weather\.gov/.test(c.url));
  assert.strictEqual(nws.url, 'https://api.weather.gov/stations/KOXC/observations?limit=15', 'Waterbury-Oxford Airport');
  assert.ok(/roworno\.com/.test(nws.headers['User-Agent']) && !/@/.test(nws.headers['User-Agent']), 'NWS wants a User-Agent; no personal address');
  assert.ok(emailWeatherCalls.some(c => c.url === logic.weatherForecastUrl()), 'sunrise and sunset from the dock\'s forecast');
  // Math.round(null) is 0: an API gap used to print "Overcast, 0°F".
  for (const k of ['temperature', 'windSpeed']) {
    for (const bad of [null, undefined, 'x', NaN]) {
      const w = await emailWeatherWith(stationObs(Date.now(), { each: (i, p) => { p[k].value = bad; } }));
      assert.strictEqual(w.available, false, `${k} = ${bad}`);
      assert.strictEqual(w.missing, 'No usable reading from Waterbury-Oxford Airport this morning.');
    }
  }
  assert.strictEqual((await emailWeatherWith({ features: [] })).available, false, 'no readings at all');
  const down = await emailWeatherWith(new Error('NWS down'));
  assert.deepStrictEqual([down.available, down.missing, down.sunrise], [false, 'The readings from Waterbury-Oxford Airport could not be loaded this morning.', '6:53 AM']);
  const old = await emailWeatherWith(stationObs(Date.now(), { ageMin: 150 }));
  assert.strictEqual(old.available, false, 'a reading 2½ hours old is not "now"');
  assert.ok(/^No current reading from Waterbury-Oxford Airport: the last was at \d{1,2}:\d{2}\s[AP]M\.$/.test(old.missing), old.missing);
  assert.strictEqual((await emailWeatherWith(OBS_OK(), { forecastDown: true })).available, true, 'no forecast: the reading still comes');
  assert.deepStrictEqual(Object.assign({}, await M.loadWeather({})), { available: false }, 'a broken copy of the site logic never stops the email');
});

test('email weather: says where and when it was measured, and leaves out what was not', async () => {
  const w = await emailWeatherWith(stationObs(Date.now(), { textDescription: '', icon: null, dirDeg: null, rh: null }));
  assert.deepStrictEqual([w.cond, w.code, w.dir, w.gustMph, w.humidity, w.feelsF], [null, null, 'variable', null, null, null]);
  const now = new Date();
  const digest = M.computeDigest(logic, { raw: makeRaw(66, now), history: historyAtTemp(66) },
    { level: 3, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: now.getTime() }, w, now);
  const html = M.renderEmailHtml(digest);
  assert.ok(/<strong>59&#176;F<\/strong>/.test(html), 'no sky words: just the temperature');
  assert.ok(/Wind 9 mph, variable, no gusts in the last hour/.test(html), html.match(/Wind [^<]*/)[0]);
  assert.ok(!/Humidity|Precipitation|Feels like|feels like/.test(html), 'nothing that was not measured');
  assert.ok(/Measured at Waterbury-Oxford Airport, on a hilltop 7\.6 mi north of the dock, at \d{1,2}:\d{2}(&#8239;| )[AP]M E[DS]T &mdash; check again before you leave\./.test(html),
    (html.match(/Measured at[^<]*/) || ['(missing)'])[0]);
  assert.ok(!/null|undefined|NaN/.test(html));
  // All of it, when it is all there.
  const full = await emailWeatherWith(stationObs(Date.now(), { gustKmh: 38.3, tempC: 5, windChillC: 1.7 }));
  const fh = M.renderEmailHtml(M.computeDigest(logic, { raw: makeRaw(66, now), history: historyAtTemp(66) },
    { level: 3, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: now.getTime() }, full, now));
  assert.ok(/<strong>Mostly Cloudy, 41&#176;F<\/strong> <span[^>]*>\(feels like 35&#176;F\)<\/span>/.test(fh), fh.match(/<strong>Mostly[^\n]*/)[0]);
  assert.ok(/Wind 9 mph NW, gusts to 24 mph in the last hour &nbsp;&middot;&nbsp; Humidity 71%/.test(fh));
  assert.ok(/Sunrise 6:53 AM/.test(fh));
});

test('email weather: no current reading says why, and still gives sunrise and sunset', async () => {
  const now = new Date();
  const render = (w) => M.renderEmailHtml(M.computeDigest(logic, { raw: makeRaw(66, now), history: historyAtTemp(66) },
    { level: 3, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: now.getTime() }, w, now));
  const html = render(await emailWeatherWith(stationObs(Date.now(), { ageMin: 300 })));
  assert.ok(/No current reading from Waterbury-Oxford Airport: the last was at/.test(html));
  assert.ok(/Sunrise 6:53 AM/.test(html) && !/Measured at/.test(html), 'no "measured" line for a reading that is not shown');
  assert.ok(/Air<\/div>\s*<div[^>]*>--</.test(html), 'and no air temperature at the top');
  assert.ok(/Weather data unavailable this morning/.test(render({ available: false })), 'the old wording when nothing came back at all');
});

// ═══════════════════════════════════════════════════════════════════════════
section('8c. Send scheduling and idempotency');
// ═══════════════════════════════════════════════════════════════════════════

test('daily slug is stable within a day and changes across days', () => {
  const a = M.dailySlug(new Date(Date.UTC(2026, 7, 6, 5, 30)));   // 1:30am ET
  const b = M.dailySlug(new Date(Date.UTC(2026, 7, 6, 8, 15)));   // 4:15am ET same day
  const c = M.dailySlug(new Date(Date.UTC(2026, 7, 7, 5, 30)));   // next day
  assert.strictEqual(a, b, 'same Eastern day must produce the same slug');
  assert.notStrictEqual(a, c, 'a new day must produce a new slug');
  assert.ok(/^nhrc-\d{4}-\d{2}-\d{2}$/.test(a), `unexpected slug format: ${a}`);
});

test('slug uses the Eastern date, not UTC', () => {
  // 02:00 UTC on Aug 7 is still 10pm on Aug 6 in New York. Keying off UTC would
  // roll the slug a day early and permit a second send within one Eastern day.
  const d = new Date(Date.UTC(2026, 7, 7, 2, 0));
  assert.strictEqual(d.getUTCDate(), 7, 'sanity: UTC date is the 7th');
  assert.strictEqual(M.dailySlug(d), 'nhrc-2026-08-06',
    'slug must follow the boathouse date, not UTC');
});

test('every scheduled cron leads to a 1am send across DST', () => {
  // The job no longer depends on the trigger being punctual: it is scheduled
  // early and waits. So the requirement is not "a cron lands inside the window"
  // but "every cron either sends or waits", for both EDT and EST.
  const { execFileSync } = require('child_process');
  const script = path.join(__dirname, 'send_window.sh');
  const crons = [1, 2, 5, 6]; // UTC hours, must match daily_email.yml
  const dates = [[2026,0,15],[2026,2,7],[2026,2,8],[2026,5,15],[2026,7,6],[2026,10,1],[2026,10,2],[2026,11,25]];
  for (const [y, mo, dy] of dates) {
    for (const h of crons) {
      const epoch = Math.floor(Date.UTC(y, mo, dy, h, 0, 0) / 1000);
      const out = execFileSync('bash', [script], {
        env: { ...process.env, NOW_OVERRIDE: String(epoch) }, encoding: 'utf8',
      }).trim();
      assert.ok(/^(SEND|WAIT )/.test(out),
        `${y}-${mo+1}-${dy} ${h}:00 UTC produced "${out}" - no send would happen`);
    }
  }
});

test('a run delayed by hours still sends, up to the 5am cutoff', () => {
  // The real failure: a 1am trigger that started at 5am Eastern, which the old
  // gate refused outright, so no email went out and the run stayed green.
  const { execFileSync } = require('child_process');
  const script = path.join(__dirname, 'send_window.sh');
  const decide = (epoch) => execFileSync('bash', [script], {
    env: { ...process.env, NOW_OVERRIDE: String(epoch) }, encoding: 'utf8' }).trim();

  const base = Math.floor(Date.UTC(2026, 6, 15, 1, 0, 0) / 1000); // 9pm EDT trigger
  for (const delayHours of [0, 1, 2, 3, 4, 5, 6]) {
    const out = decide(base + delayHours * 3600);
    assert.ok(/^(SEND|WAIT )/.test(out),
      `a ${delayHours}h delay produced "${out}"`);
    if (out.startsWith('WAIT ')) {
      // Waiting must actually land inside the window, not merely defer.
      const after = base + delayHours * 3600 + Number(out.split(' ')[1]);
      assert.strictEqual(decide(after), 'SEND',
        `after waiting from a ${delayHours}h delay, the run still would not send`);
    }
  }
  // Eight hours late is 5am: genuinely too late to help anyone.
  assert.ok(decide(base + 8 * 3600).startsWith('SKIP'),
    'a run starting at 5am should skip rather than send stale advice');
});

test('the send window never extends past 5am', () => {
  // A digest arriving after 5am is too late to be useful before dawn practice.
  const { execFileSync } = require('child_process');
  const script = path.join(__dirname, 'send_window.sh');
  for (const [h, expect] of [[4, 'SEND'], [5, 'SKIP'], [9, 'SKIP']]) {
    const epoch = Math.floor(Date.UTC(2026, 6, 15, h + 4, 0, 0) / 1000); // EDT
    const out = execFileSync('bash', [script], {
      env: { ...process.env, NOW_OVERRIDE: String(epoch) }, encoding: 'utf8' }).trim();
    assert.ok(out.startsWith(expect), `${h}:00 ET gave "${out}", expected ${expect}`);
  }
});

test('the workflow crons match what the tests assume', () => {
  // These tests are only meaningful if they check the schedule that is actually
  // deployed. Pin them together so editing one without the other fails here.
  const fs2 = require('fs');
  const wf = fs2.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'daily_email.yml'), 'utf8');
  const crons = [...wf.matchAll(/cron:\s*'(\d+)\s+(\d+)\s+\*\s+\*\s+\*'/g)].map(m => Number(m[2]));
  assert.deepStrictEqual(crons.sort((a,b)=>a-b), [1, 2, 5, 6],
    'daily_email.yml cron hours changed; update the tests above to match');
  assert.ok(/scripts\/send_window\.sh/.test(wf),
    'the workflow should delegate the timing decision to send_window.sh');
  assert.ok(/cancel-in-progress:\s*false/.test(wf),
    'a sleeping run must not be cancelled mid-send by a later trigger');
});

test('SAFETY the email is built from the latest readings, not the checkout made before the wait', () => {
  // A run triggered at 9 PM checks out the repo, sleeps until 1 AM, and used to
  // build the email from that 9 PM checkout: the 1 Oct digest reported "Water
  // sensor may be offline" 90 minutes after a reading. The refresh must sit
  // after the wait and before both the tests and the build.
  const wf = require('fs').readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'daily_email.yml'), 'utf8');
  const at = (re) => { const m = wf.match(re); return m ? m.index : -1; };
  const gate = at(/id:\s*gate/), refresh = at(/run:\s*bash scripts\/refresh_checkout\.sh/);
  const tests = at(/node scripts\/test_daily_email\.js/), build = at(/daily_email\.js --json/);
  const send = at(/daily_email\.js --send/);
  assert.ok(refresh > 0, 'the workflow must run scripts/refresh_checkout.sh');
  assert.ok(gate < refresh && refresh < tests && refresh < build && refresh < send,
    'refresh must come after the wait and before the tests, the build and the send');
  assert.ok(/bash scripts\/test_refresh_checkout\.sh/.test(wf), 'and its own tests must run before sending');
});

test('the email job runs on a supported Node (20 reached end of life in April 2026)', () => {
  const wf = require('fs').readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'daily_email.yml'), 'utf8');
  const v = (wf.match(/node-version:\s*'(\d+)'/) || [])[1];
  assert.ok(v && Number(v) >= 22, `node-version ${v}`);
});

// ═══════════════════════════════════════════════════════════════════════════
section('8d. Duplicate-send prevention');
// ═══════════════════════════════════════════════════════════════════════════
//
// Members received the digest twice. The cause: the send window deliberately
// spans 1-4am ET so a delayed run still goes out, which means BOTH scheduled
// crons are eligible in summer (05:00 UTC = 1am ET, 06:00 UTC = 2am ET). The
// only thing stopping the second was an assumption that Buttondown rejects a
// duplicate slug — which it does not. These tests pin the real guard.

test('BOTH scheduled crons are eligible in summer — so a guard is required', () => {
  function etHour(utcHour, y, mo, dy) {
    const d = new Date(Date.UTC(y, mo, dy, utcHour, 0, 0));
    return parseInt(new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', hour: 'numeric', hour12: false,
    }).format(d), 10);
  }
  // August: 05:00 UTC -> 1am ET, 06:00 UTC -> 2am ET. Both inside 1-4.
  const hours = [5, 6].map(h => etHour(h, 2026, 7, 7));
  const eligible = hours.filter(h => h >= 1 && h <= 4);
  assert.strictEqual(eligible.length, 2,
    `expected both crons eligible in summer, got ET hours ${hours}`);
});

test('exactly one cron is the primary 1am run', () => {
  const primaries = [5, 6].filter(h =>
    M.isPrimarySendHour(new Date(Date.UTC(2026, 7, 7, h, 0, 0))));
  assert.strictEqual(primaries.length, 1,
    'exactly one scheduled hour should be the primary 1am ET run (summer)');
  const primariesWinter = [5, 6].filter(h =>
    M.isPrimarySendHour(new Date(Date.UTC(2026, 0, 15, h, 0, 0))));
  assert.strictEqual(primariesWinter.length, 1,
    'exactly one scheduled hour should be the primary 1am ET run (winter)');
});

test('the primary hour differs between summer and winter', () => {
  const summer = [5, 6].find(h => M.isPrimarySendHour(new Date(Date.UTC(2026, 7, 7, h))));
  const winter = [5, 6].find(h => M.isPrimarySendHour(new Date(Date.UTC(2026, 0, 15, h))));
  assert.strictEqual(summer, 5, 'summer primary should be 05:00 UTC');
  assert.strictEqual(winter, 6, 'winter primary should be 06:00 UTC');
});

test('alreadySentToday reports unknown rather than false without an API key', async () => {
  // Was a plain function returning a promise, which the old harness counted as
  // passed before the promise settled - so this duplicate-send guard was never
  // actually checked.
  const saved = process.env.BUTTONDOWN_API_KEY;
  delete process.env.BUTTONDOWN_API_KEY;
  try {
    const r = await M.alreadySentToday(new Date());
    assert.strictEqual(r.known, false,
      'must not claim to know the answer when it cannot ask');
    assert.strictEqual(r.found, false);
  } finally {
    if (saved !== undefined) process.env.BUTTONDOWN_API_KEY = saved;
  }
});

test('the slug is a per-day marker the duplicate check can match on', () => {
  const a = M.dailySlug(new Date(Date.UTC(2026, 7, 7, 5, 0)));  // 1am ET
  const b = M.dailySlug(new Date(Date.UTC(2026, 7, 7, 6, 0)));  // 2am ET, same day
  assert.strictEqual(a, b, 'both scheduled runs must compute the same marker');
  // Buttondown may uniquify a repeated slug, so matching is by prefix.
  assert.ok((a + '-2').startsWith(a), 'prefix matching must catch uniquified slugs');
});

test('documentation no longer claims slug is an idempotency key', () => {
  const src = require('fs').readFileSync(path.join(__dirname, 'daily_email.js'), 'utf8');
  assert.ok(!/Buttondown rejects a duplicate slug/.test(src),
    'stale claim: the API does not guarantee slug uniqueness');
  assert.ok(/NOT an idempotency key/.test(src),
    'the corrected reasoning should be recorded next to the code');
});

// ═══════════════════════════════════════════════════════════════════════════
section('8e. Sunrise / sunset');
// ═══════════════════════════════════════════════════════════════════════════

test('naive local times are read literally, not reinterpreted as UTC', () => {
  // Open-Meteo returns daily times already in the requested timezone and with
  // NO offset ("2026-08-07T05:52"). Passing that to new Date() would treat it
  // as UTC and shift it by hours, so sunrise would read 1:52 AM in summer.
  const cases = [
    ['2026-08-07T05:52', '5:52 AM'],
    ['2026-08-07T20:01', '8:01 PM'],
    ['2026-01-15T00:07', '12:07 AM'],
    ['2026-01-15T12:00', '12:00 PM'],
    ['2026-06-01T13:05', '1:05 PM'],
    ['2026-11-15T16:30', '4:30 PM'],
  ];
  for (const [input, expected] of cases) {
    assert.strictEqual(M.formatLocalClock(input), expected, `for ${input}`);
  }
});

test('every API response shape yields the SAME correct clock time', () => {
  // The exact shape is not pinned down by the docs, and an hours-off sunrise
  // looks perfectly plausible — so all three forms must agree.
  const expected = '5:52 AM';
  assert.strictEqual(M.formatLocalClock('2026-08-07T05:52'), expected, 'naive local');
  assert.strictEqual(M.formatLocalClock('2026-08-07T05:52-04:00'), expected, 'with offset');
  assert.strictEqual(M.formatLocalClock('2026-08-07T09:52Z'), expected, 'UTC Z');
  assert.strictEqual(M.formatLocalClock(Math.floor(Date.UTC(2026, 7, 7, 9, 52) / 1000)),
    expected, 'unix seconds');
  // And across DST, where a fixed offset assumption would break.
  assert.strictEqual(M.formatLocalClock('2026-01-15T07:15-05:00'), '7:15 AM', 'winter offset');
});

test('sunrise times are plausible for the boathouse latitude', () => {
  // Guards against a whole-hours timezone error slipping through unnoticed:
  // at 41 N, sunrise never falls outside roughly 4am-8am.
  for (const iso of ['2026-06-21T05:19', '2026-12-21T07:16', '2026-08-07T05:52']) {
    const out = M.formatLocalClock(iso);
    const [, h, , suffix] = out.match(/^(\d{1,2}):(\d{2}) (AM|PM)$/);
    const hour24 = suffix === 'AM' ? (h === '12' ? 0 : Number(h)) : Number(h) + 12;
    assert.ok(hour24 >= 4 && hour24 <= 8,
      `sunrise ${out} is implausible for 41N — suspect a timezone shift`);
  }
});

test('malformed or missing times degrade to null, never NaN', () => {
  for (const bad of [undefined, null, '', 'not-a-time', 42, {}]) {
    assert.strictEqual(M.formatLocalClock(bad), null, `for ${JSON.stringify(bad)}`);
  }
});

test('sunrise and sunset appear in the email when available', () => {
  const digest = M.computeDigest(logic,
    { raw: makeRaw(72), history: historyAtTemp(72) },
    { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: true, code: 0, tempF: 70, feelsF: 69, windMph: 5, gustMph: 9,
      dir: 'NW', precip: '0.00', sunrise: '5:52 AM', sunset: '8:01 PM' },
    new Date());
  const html = M.renderEmailHtml(digest);
  assert.ok(/Sunrise 5:52 AM/.test(html), 'sunrise missing from email');
  assert.ok(/Sunset 8:01 PM/.test(html), 'sunset missing from email');
});

test('the email omits the line entirely when sun times are unavailable', () => {
  const digest = M.computeDigest(logic,
    { raw: makeRaw(72), history: historyAtTemp(72) },
    { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: true, code: 0, tempF: 70, feelsF: 69, windMph: 5, gustMph: 9,
      dir: 'NW', precip: '0.00' },
    new Date());
  const html = M.renderEmailHtml(digest);
  assert.ok(!/Sunrise/.test(html), 'should not render a sunrise line with no data');
  assert.ok(!/undefined|null/.test(html.replace(/\{\{[^}]*\}\}/g, '')),
    'no placeholder leakage');
});

test('one weather station, one dock: the email uses the site\'s own, not a copy', () => {
  assert.deepStrictEqual([logic.WEATHER_STATION.id, logic.WEATHER_STATION.name], ['KOXC', 'Waterbury-Oxford Airport']);
  assert.deepStrictEqual([logic.DOCK_POINT.lat, logic.DOCK_POINT.lon], [41.3685422, -73.1478128], 'the dock the club gave');
  assert.strictEqual(M.BOATHOUSE, undefined, 'no second set of coordinates in the email');
  const u = new URL(logic.weatherForecastUrl());
  assert.deepStrictEqual([u.searchParams.get('latitude'), u.searchParams.get('longitude')], ['41.3685422', '-73.1478128']);
  assert.strictEqual(u.searchParams.get('current'), null, 'a forecast only: nothing from it is shown as "now"');
});

// ===========================================================================
section('8f. Character encoding (mojibake prevention)');
// ===========================================================================
//
// The email is a FRAGMENT, so it cannot carry a <meta charset>. Encoding is
// therefore decided by Buttondown's wrapper and the receiving client, and when
// they disagree UTF-8 is read as Latin-1: a degree sign arrives as "\u00c2\u00b0" and
// an em dash as "\u00e2\u0080\u0094". Members saw both. Emitting pure ASCII removes the
// possibility entirely.

function nonAsciiChars(s) {
  const out = [];
  for (const ch of String(s)) if (ch.codePointAt(0) > 127) out.push(ch);
  return out;
}

test('rendered email body contains NO non-ASCII characters', () => {
  for (const d of everyDigest()) {
    const bad = nonAsciiChars(M.renderEmailHtml(d));
    assert.strictEqual(bad.length, 0,
      `found ${bad.length} raw non-ASCII chars (would mojibake): ${JSON.stringify(bad.slice(0, 8))}`);
  }
});

test('subject line contains NO non-ASCII characters', () => {
  for (const d of everyDigest()) {
    const subject = M.renderSubject(d);
    const bad = nonAsciiChars(subject);
    assert.strictEqual(bad.length, 0,
      `subject has non-ASCII (entities do not work in subjects): ${JSON.stringify(bad)} in "${subject}"`);
  }
});

test('entities decode back to the intended characters', () => {
  const d = everyDigest()[1];
  const html = M.renderEmailHtml(d);
  const decoded = html.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
  assert.ok(/\u00b0F/.test(decoded), 'degree sign should decode correctly');
  assert.ok(/Tier 2 \u2014 Intermediate/.test(decoded),
    'the em dash in tier labels should decode correctly');
});

test('data pulled from index.html is encoded too, not just our own strings', () => {
  // The tier labels come from ZONE_TIERS in index.html and contain an em dash.
  // Escaping only hard-coded strings would have missed them.
  const html = M.renderEmailHtml(everyDigest()[0]);
  assert.ok(/Tier 2 &#8212; Intermediate/.test(html),
    'tier label em dash should be an entity');
  assert.ok(!/Tier 2 \u2014/.test(html), 'raw em dash leaked through');
});

test('toAsciiEntities leaves existing entities and ASCII untouched', () => {
  assert.strictEqual(M.toAsciiEntities('&nbsp;&middot; plain ASCII'), '&nbsp;&middot; plain ASCII');
  assert.strictEqual(M.toAsciiEntities('a\u00b0b'), 'a&#176;b');
  assert.strictEqual(M.toAsciiEntities(''), '');
});

test('toAsciiSubject degrades punctuation readably', () => {
  assert.strictEqual(M.toAsciiSubject('A \u2014 B'), 'A - B');
  assert.strictEqual(M.toAsciiSubject('72.4\u00b0F'), '72.4F');
  assert.strictEqual(M.toAsciiSubject('a \u00b7 b'), 'a - b');
  assert.strictEqual(nonAsciiChars(M.toAsciiSubject('\u2018q\u2019 \u201cd\u201d \u00a0 \u20ac')).length, 0);
});

// ═══════════════════════════════════════════════════════════════════════════
section('9. Failure modes');
// ═══════════════════════════════════════════════════════════════════════════

test('missing temperature data throws rather than sending a blank email', () => {
  assert.throws(() => {
    M.computeDigest(logic, { raw: { data: { devices: [] } }, history: [] },
      { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
      { available: false }, new Date());
  }, /water temperature/i);
});

test('weather outage degrades gracefully', () => {
  const digest = M.computeDigest(logic,
    { raw: makeRaw(72), history: historyAtTemp(72) },
    { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: false }, new Date());
  const html = M.renderEmailHtml(digest);
  assert.ok(/Weather data unavailable/.test(html));
  assert.ok(!/NaN|undefined|null/.test(html.replace(/\{\{[^}]*\}\}/g, '')),
    'no NaN/undefined leaking into the rendered email');
});

test('no NaN or undefined in a fully-degraded email', () => {
  const digest = M.computeDigest(logic,
    { raw: makeRaw(72), history: [] },
    { level: null, isEstimate: false, failed: true, stale: true, ageMs: null, lastObsTs: null },
    { available: false }, new Date());
  const html = M.renderEmailHtml(digest).replace(/\{\{[^}]*\}\}/g, '');
  assert.ok(!/NaN/.test(html), 'NaN leaked');
  assert.ok(!/undefined/.test(html), 'undefined leaked');
});

test('sendViaButtondown refuses to run without an API key', async () => {
  const saved = process.env.BUTTONDOWN_API_KEY;
  delete process.env.BUTTONDOWN_API_KEY;
  let threw = false;
  try { await M.sendViaButtondown('s', '<p>b</p>'); }
  catch (e) { threw = /BUTTONDOWN_API_KEY/.test(e.message); }
  finally { if (saved) process.env.BUTTONDOWN_API_KEY = saved; }
  assert.ok(threw, 'should refuse to send without a key');
});

// ═══════════════════════════════════════════════════════════════════════════
section('10. Wording: nothing may read as a go-ahead');
// ═══════════════════════════════════════════════════════════════════════════
//
// Safety Committee decision, October 2026: the site and email know the water
// temperature, river level and forecast - not fog, wind, current or debris on
// the water. So nothing may tell members it is clear to row. Boats the rules
// permit are "Allowed", and every email and page says that is not a go-ahead.

const fsT = require('fs');
const vmT = require('vm');
const INDEX_PATH = path.join(__dirname, '..', 'index.html');
const GO_AHEAD = /all boats clear|clear to row|safe to row|good to row|normal rowing conditions|ok to row/i;

test('boatStatusLabel is shared from index.html and never says Go, Row or Clear', () => {
  assert.strictEqual(typeof logic.boatStatusLabel, 'function', 'boatStatusLabel not extracted');
  assert.strictEqual(logic.boatStatusLabel('go', null), 'Allowed');
  assert.strictEqual(logic.boatStatusLabel('go', 'Certified only'), 'Cond.');
  assert.strictEqual(logic.boatStatusLabel('caution', null), 'Caution');
  assert.strictEqual(logic.boatStatusLabel('no', 'w/ launch'), 'No');
});

test('email boat labels equal the site label for every boat in every scenario', () => {
  let n = 0;
  for (const tempF of [30, 45, 55, 72]) {
    for (const level of [null, 5, 8.5, 9.5, 10.4, 11.5, 13]) {
      const d = M.computeDigest(logic, { raw: makeRaw(tempF), history: historyAtTemp(tempF) },
        { level, isEstimate: false, failed: level === null, stale: false, ageMs: 0, lastObsTs: Date.now() },
        { available: false }, new Date());
      for (const tier of d.rows) for (const b of tier.boats) {
        assert.strictEqual(b.label, logic.boatStatusLabel(b.status, b.note),
          `@${tempF}F/${level}ft ${tier.name}/${b.name}`);
        assert.ok(!/^(Go|Row|Clear)$/.test(b.label), `go-ahead label "${b.label}"`);
        n++;
      }
    }
  }
  assert.ok(n > 300, `expected a broad sweep, ran ${n}`);
});

test('the normal zone is named for the rule, not the conditions', () => {
  const d = M.computeDigest(logic, { raw: makeRaw(72), history: historyAtTemp(72) },
    { level: 3, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: false }, new Date());
  assert.strictEqual(d.zone, 'normal', 'sanity');
  assert.strictEqual(d.zoneLabel, 'No temperature restrictions');
});

test('river summary says "no river-level restrictions", never "clear"', () => {
  assert.strictEqual(logic.floodSummaryLabel(5).text, 'No river-level restrictions');
  for (const ft of [0, 3, 7.9, 8, 8.5, 9.5, 10.5, 11.5, 12.5]) {
    assert.ok(!/clear/i.test(logic.floodSummaryLabel(ft).text), `${ft} ft: "${logic.floodSummaryLabel(ft).text}"`);
  }
});

test('SAFETY: no subject ever contains "clear", in any scenario', () => {
  let n = 0;
  for (const tempF of [30, 38, 45, 52, 58, 65, 72, 80]) {
    for (const level of [null, 2.5, 7.9, 8.5, 9, 10, 10.4, 11, 12, 15]) {
      const s = M.renderSubject(M.computeDigest(logic,
        { raw: makeRaw(tempF), history: historyAtTemp(tempF) },
        { level, isEstimate: false, failed: level === null, stale: false, ageMs: 0, lastObsTs: Date.now() },
        { available: false }, new Date()));
      assert.ok(!/clear/i.test(s), `@${tempF}F/${level}ft: "${s}"`);
      n++;
    }
  }
  assert.ok(n >= 80);
});

// ═══════════════════════════════════════════════════════════════════════════
section('11. Fog outlook logic (real forecasts for real mornings)');
// ═══════════════════════════════════════════════════════════════════════════
//
// Fixtures are the archived Open-Meteo responses for four real mornings,
// fetched with the same eight models and units the site requests (sha256 of
// the canonical JSON: de5cc6c4...). Expected levels come from what those
// models actually said, cross-checked against observations.

const FOG_FX = require('./fixtures/fog_mornings.json');
const clone = (o) => JSON.parse(JSON.stringify(o));

// The UTC instant whose New York wall clock reads ymd hh:mm (first occurrence).
function etDate(ymd, hour, minute = 0) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const [y, m, d] = ymd.split('-').map(Number);
  for (const off of [4, 5]) {
    const cand = new Date(Date.UTC(y, m - 1, d, hour + off, minute));
    const p = fmt.formatToParts(cand); const g = t => p.find(x => x.type === t).value;
    if (`${g('year')}-${g('month')}-${g('day')}` === ymd && +g('hour') === hour && +g('minute') === minute) return cand;
  }
  throw new Error(`no New York time ${ymd} ${hour}:${minute}`);
}
const assess = (name, water, alerts = null, response) =>
  logic.assessFogRisk(response || FOG_FX[name].response, FOG_FX[name].date,
    water === undefined ? FOG_FX[name].waterTempF : water, alerts);

test('every fog export reaches the email (extraction skips missing names silently)', () => {
  for (const fn of ['assessFogRisk', 'fogText', 'fogTarget', 'fogOutlookUrl', 'fogAdvisory', 'nwsAlertsUrl', 'nwsPointsUrl',
    'nwsHourlyUrlFrom', 'nwsPageUrl', 'nwsAlertList', 'nwsHours', 'thunderOutlook', 'nwsWhen', 'nwsWhat', 'nwsOutlook']) {
    assert.strictEqual(typeof logic[fn], 'function', `${fn} missing from the email's copy of the site logic`);
  }
  for (const k of ['FOG_MODELS', 'FOG_RULES', 'FOG_LAUNCH_RULE', 'FOG_POINT', 'ALLOWED_NOTE_HTML',
    'WEATHER_STATION', 'DOCK_POINT', 'stationObservationsUrl', 'weatherForecastUrl', 'readStation', 'nwsWmo', 'windWords', 'clockTime']) {
    assert.ok(logic[k] !== undefined, `${k} missing`);
  }
});

test('the airport\'s readings: units, the newest full reading, gusts from its hour, and the NWS quality flags', () => {
  const now = Date.parse('2026-10-19T14:00:00Z');
  const R = (o) => logic.readStation(stationObs(now, o), now);
  assert.deepStrictEqual(Object.assign({}, R({})), { atMs: now - 5 * 60000, tempF: 59, windMph: 9, dir: 'NW', deg: 310, gustMph: null,
    humidity: 71, feelsF: null, cond: 'Mostly Cloudy', code: 3 });
  // Units as sent: °F passes through, m/s and knots are converted, anything else is not guessed at.
  const unit = (key, unitCode, value) => R({ each: (i, p) => { p[key] = { unitCode, value, qualityControl: 'V' }; } });
  assert.strictEqual(unit('temperature', 'wmoUnit:degF', 50).tempF, 50);
  assert.strictEqual(unit('windSpeed', 'wmoUnit:m_s-1', 4).windMph, 9);
  assert.strictEqual(unit('windSpeed', 'wmoUnit:kt', 10).windMph, 12);
  assert.strictEqual(unit('windSpeed', 'wmoUnit:furlong_fortnight-1', 3), null);
  // A value the NWS checks rejected or questioned is skipped: the next reading is used.
  for (const flag of ['X', 'Q', 'B']) {
    const r = R({ each: (i, p) => { if (i === 0) p.temperature = { unitCode: 'wmoUnit:degC', value: 99, qualityControl: flag }; } });
    assert.deepStrictEqual([r.tempF, r.atMs], [59, now - 10 * 60000], flag);
  }
  // Gusts: the highest in the hour before the reading, none from before that.
  const gusts = (list) => R({ count: 16, each: (i, p) => { if (list[i]) p.windGust.value = list[i]; } }).gustMph;
  assert.strictEqual(gusts({ 1: 30, 5: 45, 11: 20 }), 28, 'the highest of the hour');
  assert.strictEqual(gusts({ 14: 80 }), null, 'a gust 70 minutes before the reading is not in its hour');
  // Readings dated in the future are ignored; 2 hours old is still current, a moment more is not.
  assert.strictEqual(logic.readStation(stationObs(now + 20 * 60000, { count: 1 }), now), null);
  assert.strictEqual(R({ ageMin: 120, count: 1 }).tempF, 59);
  assert.deepStrictEqual(Object.assign({}, R({ ageMin: 120.01, count: 1 })), { stale: true, atMs: now - 120.01 * 60000 });
  // Feels like: only when the wind chill or heat index differs from the temperature.
  assert.strictEqual(R({ windChillC: 14.9 }).feelsF, null);
  assert.strictEqual(R({ windChillC: 12 }).feelsF, 54);
  assert.strictEqual(R({ each: (i, p) => { p.heatIndex = { unitCode: 'wmoUnit:degC', value: 35, qualityControl: 'V' }; } }).feelsF, 95);
  // The sky: from the newest reading in the hour that describes it - not from an older one.
  assert.strictEqual(R({ each: (i, p) => { if (i < 3) { p.textDescription = ''; p.icon = null; } } }).cond, 'Mostly Cloudy');
  assert.deepStrictEqual([R({ count: 16, each: (i, p) => { if (i < 14) { p.textDescription = ''; p.icon = null; } } }).cond], [null]);
  // Exact conversions, and a calm has no direction.
  assert.deepStrictEqual([R({ windKmh: 100 }).windMph, R({ tempC: -10 }).tempF, R({ tempC: 37 }).tempF], [62, 14, 99]);
  assert.deepStrictEqual([R({ windKmh: 0, dirDeg: 0 }).dir, R({ windKmh: 0, dirDeg: 0 }).deg], [null, null], 'a calm has no direction');
  assert.deepStrictEqual([R({ dirDeg: null }).dir, R({ dirDeg: null }).deg], ['variable', null]);
  assert.strictEqual(R({ windKmh: 0.4 }).dir, null, 'under half a mile an hour rounds to calm');
  // Nonsense: nothing, never a crash.
  for (const bad of [null, {}, { features: 'x' }, { features: [null, { properties: { timestamp: 'nope' } }] }]) {
    assert.strictEqual(logic.readStation(bad, now), null, JSON.stringify(bad));
  }
});

test('the station\'s sky as the codes the icons and alerts use', () => {
  const at = (code) => logic.nwsWmo(`https://api.weather.gov/icons/land/day/${code}?size=medium`);
  assert.deepStrictEqual(['skc', 'few', 'sct', 'bkn', 'ovc', 'fog', 'rain', 'rain_showers', 'tsra', 'snow', 'wind_bkn'].map(at),
    [0, 1, 2, 3, 3, 45, 63, 80, 95, 73, 3]);
  assert.strictEqual(logic.nwsWmo('https://api.weather.gov/icons/land/night/tsra_hi,40/rain,20?size=medium'), 95, 'the first of two');
  assert.deepStrictEqual([at('hot'), logic.nwsWmo(null), logic.nwsWmo('garbage'), logic.nwsWmo('https://x/icons/land/day/__proto__')],
    [null, null, null, null]);
});

test('the calibrated configuration is exactly what was backtested', () => {
  // The calibration notes in index.html describe THESE values. Changing any of
  // them changes what those numbers mean: re-run the backtest, then update both.
  assert.deepStrictEqual(plain(logic.FOG_MODELS), ['gfs_seamless', 'ncep_nbm_conus', 'ecmwf_ifs025',
    'icon_seamless', 'gem_seamless', 'meteofrance_seamless', 'ukmo_seamless', 'jma_seamless']);
  assert.deepStrictEqual(plain(logic.FOG_RULES), { windowStartHour: 4, windowEndHour: 9, spreadMaxF: 2,
    windMaxMph: 8, steamDiffF: 18, minModels: 3, nextDayFromHour: 10 });
});

test('the picket-fence rule is quoted exactly as the Safety Handbook gives it', () => {
  assert.strictEqual(logic.FOG_LAUNCH_RULE,
    'If you cannot see the house with the picket fence, do not launch.');
});

test('REGRESSION 2 Oct 2026: the dense-fog morning that prompted this is LIKELY', () => {
  const a = assess('likely_2026_10_02');
  assert.strictEqual(a.level, 'likely');
  assert.strictEqual(a.modelsTotal, 8);
  assert.strictEqual(a.modelsFavorable, 7);
});

test('2 Oct: the default model on its own would have missed it', () => {
  // HRRR, which the site's weather card uses, had a 2.4F spread at best.
  const gfs = assess('likely_2026_10_02').perModel.find(m => m.model === 'gfs_seamless');
  assert.strictEqual(gfs.spreadF, 2.4);
  assert.strictEqual(gfs.favorable, false);
});

test('a 2.0F spread counts - float noise must not exclude it', () => {
  // NBM on 2 Oct: 64.4 - 62.4 = 2.0000000000000142 in floating point. Without
  // rounding, this one model's vote flips, and it was decisive at the margin.
  assert.ok(64.4 - 62.4 > 2, 'sanity: raw float subtraction overshoots');
  const nbm = assess('likely_2026_10_02').perModel.find(m => m.model === 'ncep_nbm_conus');
  assert.strictEqual(nbm.spreadF, 2);
  assert.strictEqual(nbm.favorable, true);
});

test('9 Sep 2026: five of eight models -> POSSIBLE', () => {
  const a = assess('possible');
  assert.strictEqual(a.modelsFavorable, 5);
  assert.strictEqual(a.level, 'possible');
});

test('31 May 2026: steam fog over warm water -> POSSIBLE with dry air', () => {
  const a = assess('steam_2026_05_31');
  assert.strictEqual(a.modelsFavorable, 1, 'sanity: the air itself was not saturated');
  assert.strictEqual(a.steam, true);
  assert.ok(a.waterMinusAirF >= 18 && a.waterMinusAirF < 22, `water-air ${a.waterMinusAirF}`);
  assert.strictEqual(a.level, 'possible');
});

test('the steam case depends on the water: without a water reading it is LOW', () => {
  assert.strictEqual(assess('steam_2026_05_31', null).level, 'low');
});

test('19 Sep 2026: dry air, 16.5F water-air gap -> LOW', () => {
  const a = assess('dry');
  assert.strictEqual(a.modelsFavorable, 0);
  assert.strictEqual(a.steam, false);
  assert.strictEqual(a.level, 'low');
});

test('only the 4-9 AM window counts: saturated air at 3 AM and 10 AM is ignored', () => {
  const r = clone(FOG_FX.dry.response);
  const h = r.hourly;
  for (const m of logic.FOG_MODELS) for (const hr of [0, 1, 2, 3, 10, 11]) {
    h['dew_point_2m_' + m][hr] = h['temperature_2m_' + m][hr];
    h['wind_speed_10m_' + m][hr] = 0;
  }
  assert.strictEqual(logic.assessFogRisk(r, '2026-09-19', 60, null).level, 'low');
});

test('the window is inclusive at both ends: 4 AM and 9 AM count', () => {
  for (const hr of [4, 9]) {
    const r = clone(FOG_FX.dry.response);
    for (const m of logic.FOG_MODELS) {
      r.hourly['dew_point_2m_' + m][hr] = r.hourly['temperature_2m_' + m][hr];
      r.hourly['wind_speed_10m_' + m][hr] = 2;
    }
    assert.strictEqual(logic.assessFogRisk(r, '2026-09-19', 60, null).level, 'likely', `${hr} AM`);
  }
});

test('the date must match: tomorrow\'s fog is not reported for this morning', () => {
  assert.strictEqual(logic.assessFogRisk(FOG_FX.likely_2026_10_02.response, '2026-10-03', 65, null).level,
    'unknown', 'a date absent from the forecast is unknown, not low');
});

test('SAFETY: a missing reading is skipped, never read as zero spread and zero wind', () => {
  // isFinite(null) is true - the trap fogNum() avoids. Null every dew point in
  // the dry fixture: if nulls were read as 0 the spread would be huge, but if
  // temperature were nulled and read as 0 alongside a 0 dew point, the spread
  // would be ZERO - perfect fog. Both must simply drop the model.
  const r = clone(FOG_FX.dry.response);
  for (const m of logic.FOG_MODELS) {
    r.hourly['temperature_2m_' + m] = r.hourly['temperature_2m_' + m].map(() => null);
    r.hourly['dew_point_2m_' + m] = r.hourly['dew_point_2m_' + m].map(() => null);
  }
  const a = logic.assessFogRisk(r, '2026-09-19', 72, null);
  assert.strictEqual(a.modelsTotal, 0);
  assert.strictEqual(a.level, 'unknown');
});

test('SAFETY: thin data is "unknown", never "low"', () => {
  const r = clone(FOG_FX.dry.response);
  for (const m of logic.FOG_MODELS.slice(2)) delete r.hourly['temperature_2m_' + m];
  const a = logic.assessFogRisk(r, '2026-09-19', 72, null);
  assert.strictEqual(a.modelsTotal, 2);
  assert.strictEqual(a.level, 'unknown', 'two models are not enough to reassure anyone');
  for (const bad of [null, undefined, {}, { hourly: null }, { hourly: { time: 'x' } }, 'garbage']) {
    assert.strictEqual(logic.assessFogRisk(bad, '2026-09-19', 72, null).level, 'unknown', JSON.stringify(bad));
  }
});

test('levels are decided in integer arithmetic at the two-thirds and one-third lines', () => {
  // Build N models of which F are favourable, by editing the dry fixture.
  function scenario(n, f) {
    const r = clone(FOG_FX.dry.response);
    logic.FOG_MODELS.forEach((m, i) => {
      if (i >= n) { delete r.hourly['temperature_2m_' + m]; return; }
      if (i < f) {
        r.hourly['dew_point_2m_' + m][6] = r.hourly['temperature_2m_' + m][6] - 1;
        r.hourly['wind_speed_10m_' + m][6] = 3;
      }
    });
    return logic.assessFogRisk(r, '2026-09-19', 60, null).level;
  }
  assert.strictEqual(scenario(6, 4), 'likely', '4 of 6 is exactly two thirds');
  assert.strictEqual(scenario(6, 3), 'possible');
  assert.strictEqual(scenario(6, 2), 'possible', '2 of 6 is exactly one third');
  assert.strictEqual(scenario(6, 1), 'low');
  assert.strictEqual(scenario(8, 6), 'likely');
  assert.strictEqual(scenario(8, 5), 'possible');
  assert.strictEqual(scenario(8, 3), 'possible');
  assert.strictEqual(scenario(8, 2), 'low');
  assert.strictEqual(scenario(3, 2), 'likely');
});

test('wind above 8 mph disqualifies a saturated model', () => {
  const r = clone(FOG_FX.dry.response);
  for (const m of logic.FOG_MODELS) {
    r.hourly['dew_point_2m_' + m][6] = r.hourly['temperature_2m_' + m][6];
    r.hourly['wind_speed_10m_' + m][6] = 8.1;
  }
  assert.strictEqual(logic.assessFogRisk(r, '2026-09-19', 60, null).level, 'low');
});

// The next 9:00 AM in New York, strictly in the future, as the feed writes it
// (local time with offset). Advisories that have ended are now ignored, so a
// fixed date here would turn these tests into a time bomb.
function nextNineAmEt() {
  const ymdNY = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
  let t = etDate(ymdNY(new Date()), 9);
  if (t.getTime() <= Date.now()) t = etDate(ymdNY(new Date(Date.now() + 86400000)), 9);
  const off = /EDT/.test(logic.nyTzAbbr(t.getTime())) ? '-04:00' : '-05:00';
  return `${ymdNY(t)}T09:00:00${off}`;
}
const NINE_AM = nextNineAmEt();

// Shaped exactly like the live api.weather.gov feed (checked 2 Oct 2026).
function nwsAlerts(props) {
  return { type: 'FeatureCollection', features: [{ type: 'Feature', properties: Object.assign({
    event: 'Dense Fog Advisory', status: 'Actual', messageType: 'Alert', severity: 'Minor',
    headline: 'Dense Fog Advisory issued October 3 at 3:12AM EDT until October 3 at 9:00AM EDT by NWS Upton NY',
    onset: new Date(Date.now() - 2 * 3600000).toISOString(), ends: NINE_AM, expires: NINE_AM,
  }, props) }] };
}

test('an NWS Dense Fog Advisory makes it LIKELY, whatever the models say', () => {
  assert.strictEqual(assess('dry', 60, nwsAlerts({})).level, 'likely');
  const a = logic.assessFogRisk(null, '2026-09-19', null, nwsAlerts({}));
  assert.strictEqual(a.level, 'likely', 'even with no model data at all');
  assert.strictEqual(a.advisory.event, 'Dense Fog Advisory');
});

test('NWS test messages, cancellations and non-fog alerts are ignored', () => {
  // The live feed carried a "Test Message" when this was built.
  assert.strictEqual(assess('dry', 60, nwsAlerts({ status: 'Test' })).level, 'low');
  assert.strictEqual(assess('dry', 60, nwsAlerts({ status: 'Exercise' })).level, 'low');
  assert.strictEqual(assess('dry', 60, nwsAlerts({ messageType: 'Cancel' })).level, 'low');
  assert.strictEqual(assess('dry', 60, nwsAlerts({ event: 'Small Craft Advisory' })).level, 'low');
  assert.strictEqual(assess('dry', 60, { features: 'nonsense' }).level, 'low');
  assert.strictEqual(assess('dry', 60, nwsAlerts({ event: 'Freezing Fog Advisory' })).level, 'likely');
});

test('an alert with no end time falls back to its expiry (12 of 423 live alerts had none)', () => {
  const a = assess('dry', 60, nwsAlerts({ ends: null }));
  assert.strictEqual(a.advisory.until, NINE_AM);
  assert.ok(/until 9:00 AM/.test(logic.fogText(a, 'this morning').headline), logic.fogText(a, 'this morning').headline);
});

test('an advisory past its end time is over, even while the feed still lists it', () => {
  // The active feed keeps an alert until it "expires", which can be after it
  // "ends"; at 9:30 the page would have said "in effect until 9:00 AM".
  const past = new Date(Date.now() - 30 * 60000).toISOString();
  const later = new Date(Date.now() + 30 * 60000).toISOString();
  assert.strictEqual(assess('dry', 60, nwsAlerts({ ends: past, expires: later })).level, 'low', 'ended');
  assert.strictEqual(assess('dry', 60, nwsAlerts({ ends: null, expires: past })).level, 'low', 'expired, no end time');
  assert.strictEqual(assess('dry', 60, nwsAlerts({ ends: later, expires: later })).level, 'likely', 'still running');
  assert.strictEqual(assess('dry', 60, nwsAlerts({ ends: null, expires: null })).level, 'likely',
    'no times at all: trust the feed that it is active');
  assert.strictEqual(assess('dry', 60, nwsAlerts({ ends: 'garbage', expires: null })).level, 'likely',
    'an unreadable time is not a reason to drop an advisory');
});

test('SECURITY: text from the NWS feed is escaped before it reaches any HTML', () => {
  const a = assess('dry', 60, nwsAlerts({ event: 'Fog <img src=x onerror=alert(1)>' }));
  const t = logic.fogText(a, 'this morning');
  for (const s of [t.headline, t.detail]) {
    assert.ok(!/<img/i.test(s), `unescaped markup: ${s}`);
    assert.ok(/&lt;img/.test(s), `expected escaped markup: ${s}`);
  }
});

test('fog wording for each level', () => {
  const t = (name, water, alerts) => logic.fogText(assess(name, water, alerts), 'this morning');
  assert.ok(/^Fog likely at dawn this morning$/.test(t('likely_2026_10_02').headline));
  assert.ok(/7 of 8 forecast models/.test(t('likely_2026_10_02').detail));
  assert.ok(/^Fog possible at dawn this morning$/.test(t('possible').headline));
  assert.ok(/steam fog/.test(t('steam_2026_05_31').detail), 'steam case should explain itself');
  assert.ok(/^Fog not indicated this morning$/.test(t('dry').headline));
  assert.ok(/can still form/.test(t('dry').detail), '"not indicated" must not read as "no fog"');
  assert.strictEqual(logic.fogText(logic.assessFogRisk(null, '2026-09-19', null, null), 'x').headline,
    'Fog outlook unavailable');
  for (const s of [t('likely_2026_10_02'), t('possible'), t('dry')]) {
    assert.ok(!GO_AHEAD.test(s.headline + s.detail));
    assert.strictEqual(nonAsciiChars(s.headline + s.detail).length, 0, 'fog text must be pure ASCII');
  }
});

test('fogTarget: this morning until 10 AM, then tomorrow - by calendar, across DST and year-end', () => {
  const T = (d) => plain(logic.fogTarget(d));
  assert.deepStrictEqual(T(etDate('2026-10-02', 0, 0)), { date: '2026-10-02', label: 'this morning' });
  assert.deepStrictEqual(T(etDate('2026-10-02', 1, 0)), { date: '2026-10-02', label: 'this morning' });
  assert.deepStrictEqual(T(etDate('2026-10-02', 9, 59)), { date: '2026-10-02', label: 'this morning' });
  assert.deepStrictEqual(T(etDate('2026-10-02', 10, 0)), { date: '2026-10-03', label: 'tomorrow morning' });
  assert.deepStrictEqual(T(etDate('2026-10-02', 23, 59)), { date: '2026-10-03', label: 'tomorrow morning' });
  assert.deepStrictEqual(T(etDate('2026-10-31', 11, 0)), { date: '2026-11-01', label: 'tomorrow morning' });
  assert.deepStrictEqual(T(etDate('2026-12-31', 15, 0)), { date: '2027-01-01', label: 'tomorrow morning' });
  assert.deepStrictEqual(T(etDate('2028-02-28', 12, 0)), { date: '2028-02-29', label: 'tomorrow morning' });
  // Spring forward (8 Mar 2026): 2 AM never happens.
  assert.deepStrictEqual(T(etDate('2026-03-08', 1, 30)), { date: '2026-03-08', label: 'this morning' });
  assert.deepStrictEqual(T(etDate('2026-03-08', 3, 30)), { date: '2026-03-08', label: 'this morning' });
  assert.deepStrictEqual(T(etDate('2026-03-08', 10, 30)), { date: '2026-03-09', label: 'tomorrow morning' });
  // Fall back (1 Nov 2026): 1:30 AM happens twice; both are this morning.
  assert.deepStrictEqual(T(new Date(Date.UTC(2026, 10, 1, 5, 30))), { date: '2026-11-01', label: 'this morning' });
  assert.deepStrictEqual(T(new Date(Date.UTC(2026, 10, 1, 6, 30))), { date: '2026-11-01', label: 'this morning' });
  // The email's own send time.
  assert.strictEqual(logic.fogTarget(etDate('2026-07-15', 1, 0)).label, 'this morning');
});

test('the forecast URL asks for exactly the calibrated models, variables and units', () => {
  const u = new URL(logic.fogOutlookUrl(41.437, -73.119));
  assert.strictEqual(u.hostname, 'api.open-meteo.com');
  assert.strictEqual(u.searchParams.get('models'), logic.FOG_MODELS.join(','));
  assert.strictEqual(u.searchParams.get('hourly'), 'temperature_2m,dew_point_2m,wind_speed_10m');
  assert.strictEqual(u.searchParams.get('temperature_unit'), 'fahrenheit');
  assert.strictEqual(u.searchParams.get('wind_speed_unit'), 'mph');
  assert.strictEqual(u.searchParams.get('timezone'), 'America/New_York');
  assert.strictEqual(u.searchParams.get('forecast_days'), '2', 'must cover tomorrow\'s dawn after 10 AM');
  const al = new URL(logic.nwsAlertsUrl());
  assert.strictEqual(al.hostname, 'api.weather.gov');
  assert.strictEqual(al.searchParams.get('point'), '41.3685,-73.1478', 'the NWS alerts are the dock\'s');
});

test('the fog outlook stays at the point it was calibrated for', () => {
  assert.deepStrictEqual([logic.FOG_POINT.lat, logic.FOG_POINT.lon], [41.437, -73.119]);
});

// ═══════════════════════════════════════════════════════════════════════════
section('12. Fog and wording in the email');
// ═══════════════════════════════════════════════════════════════════════════

// The digest as the 1 AM run would build it on a fixture's morning.
function fogDigest(name, opts = {}) {
  const fx = FOG_FX[name];
  const now = opts.now || etDate(fx.date, 1, 0);
  const water = opts.water !== undefined ? opts.water : fx.waterTempF;
  const level = opts.riverLevel !== undefined ? opts.riverLevel : 3.1;
  return M.computeDigest(logic,
    { raw: makeRaw(water, now), history: historyAtTemp(water) },
    { level, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: now.getTime() },
    { available: true, code: 0, tempF: 64, feelsF: 64, windMph: 3, gustMph: 6, dir: 'S', precip: '0.00' },
    now,
    opts.inputs !== undefined ? opts.inputs : { response: fx.response, alerts: opts.alerts || null });
}
function fogVariants() {
  return [
    fogDigest('likely_2026_10_02'),
    fogDigest('possible'),
    fogDigest('steam_2026_05_31'),
    fogDigest('dry'),
    fogDigest('dry', { alerts: nwsAlerts({}) }),
    fogDigest('dry', { inputs: null }),
    fogDigest('likely_2026_10_02', { riverLevel: 11.5, water: 45 }),
  ];
}

test('the digest carries the site\'s fog verdict, using the water temperature for steam fog', () => {
  assert.strictEqual(fogDigest('likely_2026_10_02').fog.level, 'likely');
  assert.strictEqual(fogDigest('possible').fog.level, 'possible');
  const steam = fogDigest('steam_2026_05_31');
  assert.strictEqual(steam.fog.level, 'possible');
  assert.strictEqual(steam.fog.steam, true, 'the email must pass the river temperature through');
  assert.strictEqual(fogDigest('dry').fog.level, 'low');
  assert.strictEqual(fogDigest('dry', { inputs: null }).fog.level, 'unknown');
  assert.strictEqual(fogDigest('dry', { inputs: { response: null, alerts: null } }).fog.level, 'unknown');
});

test('SAFETY: unreadable fog data can never stop the email from being built', () => {
  // The email carries the boat restrictions. Fog is a heads-up; a surprise in
  // its data must degrade to "unavailable", never throw out of computeDigest.
  const bomb = new Proxy({}, { get() { throw new Error('boom'); } });
  for (const inputs of [{ response: bomb, alerts: null }, { response: null, alerts: bomb },
                        { response: { hourly: bomb }, alerts: { features: bomb } }]) {
    let d;
    assert.doesNotThrow(() => { d = fogDigest('likely_2026_10_02', { inputs }); });
    assert.strictEqual(d.fog.level, 'unknown');
    const html = M.renderEmailHtml(d);
    assert.ok(/Fog outlook unavailable/.test(html));
    assert.ok(/Allowed/.test(html), 'boat restrictions still rendered');
    assert.ok(!/FOG RISK/.test(M.renderSubject(d)));
  }
});

test('SAFETY: fog never changes which boats are allowed', () => {
  for (const [tempF, level] of [[72, 3], [55, 9.5], [45, 10.4], [35, 5]]) {
    const base = { raw: makeRaw(tempF, etDate('2026-10-02', 1)), history: historyAtTemp(tempF) };
    const river = { level, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() };
    const withFog = M.computeDigest(logic, base, river, { available: false }, etDate('2026-10-02', 1),
      { response: FOG_FX.likely_2026_10_02.response, alerts: nwsAlerts({}) });
    const noFog = M.computeDigest(logic, base, river, { available: false }, etDate('2026-10-02', 1), null);
    assert.strictEqual(withFog.fog.level, 'likely', 'sanity');
    assert.deepStrictEqual(plain(withFog.rows), plain(noFog.rows), `@${tempF}F/${level}ft`);
    assert.strictEqual(withFog.zone, noFog.zone);
  }
});

test('subject leads with FOG RISK on a likely-fog morning, and only then', () => {
  const s = M.renderSubject(fogDigest('likely_2026_10_02'), etDate('2026-10-02', 1));
  assert.ok(/^NHRC Oct 2 - FOG RISK - /.test(s), s);
  assert.ok(/^NHRC [A-Z][a-z]{2} \d{1,2} - FOG RISK - /.test(
    M.renderSubject(fogDigest('dry', { alerts: nwsAlerts({}) }))), 'an NWS advisory is a fog risk');
  for (const name of ['possible', 'steam_2026_05_31', 'dry']) {
    assert.ok(!/FOG/.test(M.renderSubject(fogDigest(name))), `${name}: "possible" and below stay out of the subject`);
  }
  assert.ok(!/FOG/.test(M.renderSubject(fogDigest('dry', { inputs: null }))));
});

test('subject length: within 78 normally; with FOG RISK the warning survives any truncation', () => {
  const worst = M.renderSubject(M.computeDigest(logic,
    { raw: makeRaw(48, etDate('2026-09-30', 1)), history: historyAtTemp(48) },
    { level: 11.5, isEstimate: true, failed: false, stale: true, ageMs: 0, lastObsTs: Date.now() },
    { available: false }, etDate('2026-09-30', 1),
    { response: null, alerts: nwsAlerts({}) }), etDate('2026-09-30', 1));
  assert.ok(/FOG RISK/.test(worst), `sanity: ${worst}`);
  assert.ok(worst.length <= 85, `${worst.length}: "${worst}"`);
  assert.ok(worst.indexOf('FOG RISK') <= 15, `the warning must sit at the front: "${worst}"`);
  for (const name of ['possible', 'dry']) {
    const s = M.renderSubject(fogDigest(name));
    assert.ok(s.length <= 78, `${s.length}: "${s}"`);
  }
});

test('a likely-fog email shows the warning box, the picket-fence rule, and that boats are unaffected', () => {
  const html = M.renderEmailHtml(fogDigest('likely_2026_10_02'));
  assert.ok(html.includes('Fog likely at dawn this morning'));
  assert.ok(html.includes('Club rule: If you cannot see the house with the picket fence, do not launch.'));
  assert.ok(html.includes('Fog does not change which boats are allowed.'));
  assert.ok(html.indexOf('Fog likely at dawn') < html.indexOf('Boat restrictions'),
    'the fog warning belongs above the boat list');
});

test('a "not indicated" or "unavailable" email still carries the fog line and the rule', () => {
  for (const d of [fogDigest('dry'), fogDigest('dry', { inputs: null })]) {
    const html = M.renderEmailHtml(d);
    assert.ok(/Fog not indicated this morning|Fog outlook unavailable/.test(html));
    assert.ok(html.includes('picket fence'), 'the rule applies every day');
    assert.ok(!html.includes('Fog does not change which boats'), 'no warning box on a quiet morning');
  }
});

test('an NWS advisory renders in the red style; a model-only warning in amber', () => {
  const adv = M.renderEmailHtml(fogDigest('dry', { alerts: nwsAlerts({}) }));
  assert.ok(/NWS Dense Fog Advisory in effect until 9:00 AM/.test(adv), 'advisory headline');
  assert.ok(adv.includes('background-color:#fdeaea'), 'advisory should use the "no" palette');
  const likely = M.renderEmailHtml(fogDigest('likely_2026_10_02'));
  assert.ok(likely.includes('background-color:#fdf2d8'), 'model warning should use the caution palette');
});

test('every email says "Allowed" is not a go-ahead', () => {
  for (const d of [...everyDigest(), ...fogVariants()]) {
    const html = M.renderEmailHtml(d);
    assert.ok(/is not a go-ahead/.test(html), 'missing the not-a-go-ahead note');
    assert.ok(/Fog, wind and water conditions are not measured here/.test(html));
  }
});

test('SAFETY: no email variant contains go-ahead language or a Go pill', () => {
  for (const d of [...everyDigest(), ...fogVariants()]) {
    const html = M.renderEmailHtml(d);
    assert.ok(!GO_AHEAD.test(html), `go-ahead phrase: ${(html.match(GO_AHEAD) || [])[0]}`);
    assert.ok(!/>(Go|Row|Clear)<\/span>/.test(html), 'go-ahead status pill');
  }
});

test('fog variants pass every email-client constraint the main sweep enforces', () => {
  for (const d of fogVariants()) {
    const html = M.renderEmailHtml(d);
    assert.ok(!/<style|@media|\sclass=|rgba\(/i.test(html), 'style, media query, class or rgba');
    assert.ok(!/<!DOCTYPE|<html|<head|<body/i.test(html), 'document wrapper');
    assert.strictEqual(nonAsciiChars(html).length, 0, 'non-ASCII in body');
    assert.strictEqual(nonAsciiChars(M.renderSubject(d)).length, 0, 'non-ASCII in subject');
    for (const tag of html.match(/<(td|div)\b[^>]*style="[^"]*"[^>]*>/gi) || []) {
      const style = tag.match(/style="([^"]*)"/)[1];
      if (/(^|;)\s*color\s*:/.test(style)) assert.ok(/background-color\s*:/.test(style), `no background: ${tag}`);
      if (/font-size|font-weight/.test(style) && !/font-size\s*:\s*0\b/.test(style)) {
        assert.ok(/(^|;)\s*color\s*:/.test(style), `no colour: ${tag}`);
      }
    }
    const opens = (html.match(/<(table|tr|td|div)\b/gi) || []).length;
    const closes = (html.match(/<\/(table|tr|td|div)>/gi) || []).length;
    assert.strictEqual(opens, closes, 'unbalanced tags');
    assert.ok(html.includes('{{ unsubscribe_url }}') && /guidance only/i.test(html));
    assert.ok(!/undefined|NaN|\[object/.test(html), 'leaked undefined/NaN/object');
  }
});

// ═══════════════════════════════════════════════════════════════════════════
section('13. Website rendering (index.html in a DOM stub)');
// ═══════════════════════════════════════════════════════════════════════════
//
// The email shares the site's logic, but the site's own render functions are
// separate code. Run the real page script with a DOM that remembers what was
// written, at a fixed clock, and read the result back.

// nowMs: a fixed clock in ms, or a function returning the current ms (for tests
// that let time pass). opts overrides parts of the environment: Chart,
// AbortController, setTimeout, clearTimeout, Image.
function loadSite(nowMs, fetchImpl, opts = {}) {
  const clock = typeof nowMs === 'function' ? nowMs : () => nowMs;
  const src = (opts.transform || (x => x))(fsT.readFileSync(INDEX_PATH, 'utf8').match(/<script>([\s\S]*)<\/script>\s*<\/body>/)[1]);
  const els = {};
  const el = id => els[id] || (els[id] = {
    id, innerHTML: '', textContent: '', className: '', style: {}, value: '',
    getContext: () => ({ createLinearGradient: () => ({ addColorStop() {} }) }),
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
    classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, appendChild() {},
    click() { this.clicked = (this.clicked || 0) + 1; }, remove() { this.removed = true; },
    get parentElement() { return el(id + '__parent'); },
  });
  class FixedDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(clock()); }
    static now() { return clock(); }
  }
  // The chart's range buttons, so their click handlers get attached and can be
  // fired - without them nothing tests that clicking "7 days" updates anything.
  const rangeButtons = [1, 7, 30, 90, 0].map(d => ({
    dataset: { d: String(d) }, classList: { add() {}, remove() {}, toggle() {} }, handlers: {},
    addEventListener(type, fn) { this.handlers[type] = fn; },
  }));
  els.__rangeButtons = rangeButtons;
  // Page-level event listeners, so tests can fire DOMContentLoaded,
  // visibilitychange and pageshow.
  const listeners = { document: {}, window: {} };
  const on = (bucket) => (type, fn) => { (listeners[bucket][type] = listeners[bucket][type] || []).push(fn); };
  els.__listeners = listeners;
  els.__fire = (bucket, type, event = {}) => (listeners[bucket][type] || []).forEach(fn => fn(event));
  const logged = [];
  els.__logged = logged;
  const blobs = { made: 0, live: new Set(), revoked: [] };
  els.__blobs = blobs;
  // Scripts the page adds (the chart library): each its own element, kept in
  // order, for a test to load or fail.
  const scripts = [];
  els.__scripts = scripts;
  const newScript = () => ({ tagName: 'SCRIPT', src: '', async: true, onload: null, onerror: null });
  const document = { getElementById: el, querySelectorAll: (sel) => (/#range-btns/.test(sel) ? rangeButtons : []),
    querySelector: (sel) => (opts.querySelector ? opts.querySelector(sel, el) : null), addEventListener: on('document'),
    createElement: (tag) => (String(tag).toLowerCase() === 'script' ? newScript() : el('__created')),
    head: { appendChild: (s) => { scripts.push(s); return s; } },
    visibilityState: 'visible', body: el('__body') };
  els.__document = document;
  const sandbox = {
    document,
    window: { addEventListener: on('window') }, fetch: fetchImpl || (() => new Promise(() => {})),
    // Shaped like Chart.js where the page touches it: data and options come
    // from the config it was built with.
    // opts.Chart: undefined is the library not loaded yet (it loads on demand).
    Chart: Object.prototype.hasOwnProperty.call(opts, 'Chart') && opts.Chart === undefined ? undefined
      : opts.Chart || function (ctx, cfg) { return { data: cfg && cfg.data, options: (cfg && cfg.options) || {}, destroy() {}, update() {} }; },
    IntersectionObserver: opts.IntersectionObserver,
    moment: {},
    setInterval: opts.setInterval || (() => 0), setTimeout: opts.setTimeout || (() => 0), clearTimeout: opts.clearTimeout || (() => {}),
    AbortController: opts.AbortController,
    console: { log() {}, warn: (...a) => logged.push(['warn', ...a]), error: (...a) => logged.push(['error', ...a]) },
    URL: { createObjectURL() { const u = 'blob:fake-' + (++blobs.made); blobs.live.add(u); return u; },
           revokeObjectURL(u) { blobs.live.delete(u); blobs.revoked.push(u); } },
    Blob: function (parts, o) { this.parts = parts; this.type = o && o.type; els.__blobParts = parts; els.__blobType = this.type; },
    // By default an image fails to load, as it would with no network, and
    // says so asynchronously like a browser.
    Image: opts.Image || function () {
      const self = this; let src = '';
      Object.defineProperty(self, 'src', { get: () => src, set: (v) => { src = v; Promise.resolve().then(() => self.onerror && self.onerror()); } });
    },
    Intl, Date: FixedDate, Math, JSON, isNaN, parseInt, parseFloat, Number, Array, Object, String,
  };
  els.__sandbox = sandbox;
  const ctx = vmT.createContext(sandbox);
  vmT.runInContext(src + '\n;this.__site = { state, renderRowingStatus, getEffectiveLevel, morningsNeeded, zoneCount, winterRowingConfirmed, inMorningWindow, rulesMornings, sideOfLine, wind24, renderWind24, wireWind24, smoothPath, renderFogOutlook, renderFloodGrid, renderDashboard,' +
    ' renderSummaryWeather, renderSummaryRiver, renderRiverCardUnavailable, updateStats, loadWeather, loadRiverData,' +
    ' loadData, loadHistory, refreshAll, loadFogOutlook, loadCameraSnapshot, historyNeedsRefresh, pickRiverLevel,' +
    ' fetchWithTimeout, renderRiverCard, renderChartData, updateFreshnessWarnings, updateInfoBar, isCameraBackupAsleep,' +
    ' cameraCaption, cameraMissingMessage, CAMERA_SNAPSHOT_URL, nearestReading, downloadCSV, withGapBreaks,' +
    ' checkCameraForNewPhoto, newestReading, mergeHistory, normalizeHistory, readingTime, WATER_LATEST_URL, WATER_RECENT_URL,' +
    ' ARCHIVE_REFRESH_MS, loadNwsAlerts, loadNwsForecast, renderNwsOutlook, nwsOutlook, nwsAlertsUrl, nwsPointsUrl,' +
    ' NWS_ALERTS_KEEP_MS, NWS_FORECAST_KEEP_MS, loadChartLibs, chartsWhenReady, watchChartsNear, chartLibs, CHART_LIBS,' +
    ' CHART_LIBS_RETRY_MS, CHART_NEAR_MARGIN, initRiverChart, get chart() { return chart; }, get riverChart() { return riverChart; },' +
    ' __rulesCoveredBy: rulesCoveredBy, __recentGap: recentGap, __MORNING_WINDOW: MORNING_WINDOW, ensureArchive, loadHistory };',
    ctx, { timeout: 10000 });
  return { site: ctx.__site, els };
}

test('site: every zone shows "Allowed", never Row/Go/Clear, with the not-a-go-ahead note first', () => {
  const { site, els } = loadSite(Date.now());
  for (const tempF of [35, 45, 55, 72]) {
    site.state.allHistory = historyAtTemp(tempF);
    site.state.riverLevel = 3;
    site.renderRowingStatus(tempF);
    const grid = els['tiers-grid'].innerHTML, notes = els['rowing-notes'].innerHTML;
    assert.ok(!/>(Row|Go|Clear)</.test(grid), `${tempF}F: go-ahead pill in the site grid`);
    if (tempF === 72) assert.ok(/>Allowed</.test(grid), 'normal zone should show Allowed');
    assert.ok(/^<div class="allowed-note"><strong>&ldquo;Allowed&rdquo; is not a go-ahead/.test(notes),
      `${tempF}F: the note must come first: ${notes.slice(0, 80)}`);
    assert.ok(!GO_AHEAD.test(els['rule-banner'].innerHTML), els['rule-banner'].innerHTML);
  }
  assert.ok(/No temperature restrictions/.test(els['rule-banner'].innerHTML));
});

test('site: the Four Oar Rule in words says what its boat table says - life jackets only in a 2x', () => {
  // Until 27 Nov 2026 the words asked for life jackets in fours, which the
  // club does not (Emre), and let Tier 3 row singles and pairs, which the
  // table does not.
  const { site, els } = loadSite(Date.now());
  site.state.allHistory = historyAtTemp(45);
  site.state.riverLevel = 3;
  site.renderRowingStatus(45);
  const words = els['rowing-notes'].innerHTML.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
  assert.ok(words.includes('Four Oar Rule: No singles or pairs for anyone. Tier 1 may row 4x and 8+, with a launch. ' +
    'Tier 2 may row 4+, 4- and above. Tier 3 may also row 2x, with auto-inflate life jackets. No life jackets required in 4+, 4-, 4x or 8+.'), words);
  // The table, tier by tier: what each may row, and its notes. (As JSON: the
  // page's arrays are from its own sandbox.)
  const json = (x) => JSON.parse(JSON.stringify(x));
  const allowed = json(logic.ZONE_TIERS.fourOar.map(t => t.boats.filter(b => b.s === 'go').map(b => b.name + (b.note ? ` (${b.note})` : ''))));
  assert.deepStrictEqual(allowed, [['4x / 8+ (w/ launch)'], ['4+ / 4-', '4x / 8+'], ['2x (Life jackets req.)', '4+ / 4-', '4x / 8+']],
    'the table changed: change the words with it');
  // Nowhere else in the table, for any zone but Winter Rowing, are life jackets asked for.
  const jackets = json(['fourOar', 'coldWater', 'normal'].flatMap(z => json(logic.ZONE_TIERS[z]).flatMap(t => t.boats
    .filter(b => /life jacket/i.test(b.note || '')).map(b => `${z} ${t.name.split(' ')[1]} ${b.name}`))));
  assert.deepStrictEqual(jackets, ['fourOar 3 2x']);
});

test('site: the river panel labels permitted boats "Allowed"', () => {
  const { site, els } = loadSite(Date.now());
  site.renderFloodGrid(3);
  assert.ok(/>Allowed</.test(els['flood-grid'].innerHTML));
  assert.ok(!/>Clear</.test(els['flood-grid'].innerHTML));
});

test('site: the page never flashes an all-clear before data loads', () => {
  const html = fsT.readFileSync(INDEX_PATH, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const markup = html.slice(0, html.indexOf('<script>'));
  assert.ok(/id="rule-banner" class="rule-banner neutral"/.test(markup), 'placeholder must be neutral, not green');
  assert.ok(!GO_AHEAD.test(markup), `go-ahead phrase in static markup: ${(markup.match(GO_AHEAD) || [])[0]}`);
  assert.ok(!/Current Conditions/.test(markup), 'the rules card must not claim to show current conditions');
});

test('site: 5 AM on 2 Oct shows fog LIKELY in the card and the top banner, with the rule', () => {
  const { site, els } = loadSite(etDate('2026-10-02', 5).getTime());
  Object.assign(site.state, { fogLoaded: true, fogResponse: FOG_FX.likely_2026_10_02.response,
    nwsAlerts: null, lastTempF: 65.7 });
  site.renderFogOutlook();
  const box = els['fog-outlook'].innerHTML;
  assert.ok(/fog-pill likely/.test(box) && /Fog likely at dawn this morning/.test(box), box);
  assert.ok(/If you cannot see the house with the picket fence, do not launch\./.test(box));
  assert.strictEqual(els['warn-fog'].style.display, 'flex');
  assert.ok(/picket fence/.test(els['warn-fog-text'].innerHTML));
  assert.ok(/does not change which boats are allowed/.test(els['warn-fog-text'].innerHTML));
});

test('site: a quiet morning shows the outlook but no banner; nothing renders before loading', () => {
  const { site, els } = loadSite(etDate('2026-09-19', 6).getTime());
  site.renderFogOutlook();
  assert.strictEqual(els['fog-outlook'].innerHTML, '', 'must not render before the forecast has loaded');
  Object.assign(site.state, { fogLoaded: true, fogResponse: FOG_FX.dry.response, nwsAlerts: null, lastTempF: 72.3 });
  site.renderFogOutlook();
  assert.ok(/Fog not indicated this morning/.test(els['fog-outlook'].innerHTML));
  assert.ok(/picket fence/.test(els['fog-outlook'].innerHTML));
  assert.strictEqual(els['warn-fog'].style.display, 'none');
});

test('site: a failed fog fetch says "unavailable" - never silence, never "not indicated"', () => {
  const { site, els } = loadSite(etDate('2026-10-02', 5).getTime());
  Object.assign(site.state, { fogLoaded: true, fogResponse: null, nwsAlerts: null, lastTempF: 65 });
  site.renderFogOutlook();
  assert.ok(/Fog outlook unavailable/.test(els['fog-outlook'].innerHTML));
  assert.ok(!/not indicated/.test(els['fog-outlook'].innerHTML));
});

test('site: after 10 AM the outlook is about tomorrow morning', () => {
  const { site, els } = loadSite(etDate('2026-10-01', 14).getTime());
  Object.assign(site.state, { fogLoaded: true, fogResponse: FOG_FX.likely_2026_10_02.response,
    nwsAlerts: null, lastTempF: 65.7 });
  site.renderFogOutlook();
  assert.ok(/Fog likely at dawn tomorrow morning/.test(els['fog-outlook'].innerHTML), els['fog-outlook'].innerHTML);
});

// Forecast data that throws the moment anything reads it - standing in for any
// shape of surprise the API, a proxy or a browser extension might produce.
const EXPLODING = new Proxy({}, { get() { throw new Error('boom: unreadable forecast'); } });

test('SAFETY site: a fog failure cannot suppress the stale-data or offline-sensor warnings', () => {
  // renderFogOutlook used to run BEFORE updateFreshnessWarnings() and the
  // offline banner, so an exception in it would have skipped both.
  const now = Date.now();
  const { site, els } = loadSite(now);
  site.state.allHistory = historyAtTemp(72);
  Object.assign(site.state, { fogLoaded: true, fogResponse: EXPLODING, nwsAlerts: null });
  const fourHoursAgo = new Date(now - 4 * 3600000);
  const tempC = (72 - 32) * 5 / 9;
  assert.doesNotThrow(() => site.renderDashboard(tempC, makeRaw(72, fourHoursAgo)));
  assert.strictEqual(els['warn-offline'].style.display, 'flex', 'offline banner must still appear');
  assert.strictEqual(els['status-text'].textContent, 'Sensor offline');
  assert.ok(/Fog outlook unavailable/.test(els['fog-outlook'].innerHTML), 'fog failure must be stated');
});

test('site: renderFogOutlook never throws, whatever the forecast data looks like', () => {
  const { site, els } = loadSite(etDate('2026-10-02', 5).getTime());
  for (const bad of [EXPLODING, { hourly: EXPLODING }, { hourly: { time: EXPLODING } }, 42, 'x', [], { hourly: [] }]) {
    Object.assign(site.state, { fogLoaded: true, fogResponse: bad, nwsAlerts: bad, lastTempF: 65 });
    assert.doesNotThrow(() => site.renderFogOutlook());
    assert.ok(/Fog outlook unavailable|Fog not indicated/.test(els['fog-outlook'].innerHTML),
      els['fog-outlook'].innerHTML.slice(0, 120));
    assert.strictEqual(els['warn-fog'].style.display, 'none', 'no banner from unreadable data');
  }
});

test('site: footer status describes the sensor feed, never "Normal"', () => {
  const now = Date.now();
  const tempC = (72 - 32) * 5 / 9;
  for (const [ageMin, expected] of [[1, 'Sensor live'], [44, 'Sensor live'], [60, 'Sensor delayed'],
                                    [179, 'Sensor delayed'], [181, 'Sensor offline'], [3000, 'Sensor offline']]) {
    const { site, els } = loadSite(now);
    site.state.allHistory = historyAtTemp(72);
    site.renderDashboard(tempC, makeRaw(72, new Date(now - ageMin * 60000)));
    assert.strictEqual(els['status-text'].textContent, expected, `${ageMin} min old`);
  }
});

test('site: the steam-fog check uses the river temperature once it arrives', () => {
  const { site, els } = loadSite(etDate('2026-05-31', 2).getTime());
  Object.assign(site.state, { fogLoaded: true, fogResponse: FOG_FX.steam_2026_05_31.response,
    nwsAlerts: null, lastTempF: null });
  site.renderFogOutlook();
  assert.ok(/Fog not indicated/.test(els['fog-outlook'].innerHTML), 'no water reading yet');
  site.state.lastTempF = 63.25;
  site.renderFogOutlook();
  assert.ok(/Fog possible at dawn this morning/.test(els['fog-outlook'].innerHTML));
  assert.ok(/steam fog/.test(els['fog-outlook'].innerHTML));
});

// ═══════════════════════════════════════════════════════════════════════════
section('13b. Conditions summary and history stats');
// ═══════════════════════════════════════════════════════════════════════════
//
// Top of the page: a snapshot at first sight - water, weather (with a fog
// line), river - each tile from its own source. Min/max/avg moved into the
// Temperature History card and follow its range buttons.

const okJson = (body) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
// The dock's forecast, as far as the weather card needs it without the 24-hour line.
const WEATHER_FORECAST = { daily: { sunrise: ['2026-10-03T06:53'], sunset: ['2026-10-03T18:32'] } };
// The site's two weather sources answered: the airport's readings and the
// dock's forecast (either an Error, for an outage).
const weatherFetch = (obs, forecast = WEATHER_FORECAST, urls = []) => (url, init) => {
  urls.push({ url: String(url), init });
  const answer = (x) => (x instanceof Error ? Promise.reject(x) : okJson(x));
  if (/api\.weather\.gov\/stations\//.test(url)) return answer(obs);
  if (/api\.open-meteo\.com/.test(url)) return answer(forecast);
  return Promise.reject(new Error('unexpected ' + url));
};
const TIME = '\\d{1,2}:\\d{2}\\s[AP]M';

test('layout: summary at the top, stats inside the history chart, nothing left in between', () => {
  const html = fsT.readFileSync(INDEX_PATH, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const markup = html.slice(0, html.indexOf('<script>'));
  const at = (s) => markup.indexOf(s);
  assert.ok(/<h2>Conditions Summary<\/h2>/.test(markup), 'heading');
  assert.ok(at('class="summary-grid"') > 0 && at('class="summary-grid"') < at('class="rowing-status-card"'),
    'the summary must sit above the rules card');
  for (const id of ['current-f', 'sum-weather', 'sum-fog', 'sum-river']) {
    assert.ok(at(`id="${id}"`) > at('class="summary-grid"') && at(`id="${id}"`) < at('class="rowing-status-card"'), id);
  }
  for (const id of ['min-val', 'max-val', 'avg-val', 'min-label']) {
    assert.ok(at(`id="${id}"`) > at('class="chart-card"'), `${id} must live in the Temperature History card`);
  }
  assert.ok(!/temp-hero|id="device-name"/.test(markup), 'old hero box and sensor-name heading are gone');
});

test('summary water tile: shows the reading, and still turns red when the sensor is stale', () => {
  const now = Date.now();
  const tempC = (66.3 - 32) * 5 / 9;
  let { site, els } = loadSite(now);
  site.state.allHistory = historyAtTemp(66);
  site.renderDashboard(tempC, makeRaw(66.3, new Date(now - 10 * 60000)));
  assert.strictEqual(String(els['current-f'].textContent), '66.3');
  assert.strictEqual(els['current-f'].style.color, 'var(--white)');
  assert.ok(/^Water sensor reading: /.test(els['last-updated'].textContent), els['last-updated'].textContent);
  ({ site, els } = loadSite(now));
  site.state.allHistory = historyAtTemp(66);
  site.renderDashboard(tempC, makeRaw(66.3, new Date(now - 4 * 3600000)));
  assert.strictEqual(els['current-f'].style.color, 'var(--bad)', 'stale water reading must still be flagged red (the theme\'s red)');
});

test('summary weather tile: the airport\'s reading - temperature, sky, wind, and where and when it was taken', async () => {
  const now = Date.now();
  const { site, els } = loadSite(now, weatherFetch(stationObs(now)));
  await site.loadWeather();
  const t = els['sum-weather'].innerHTML;
  assert.ok(/59°F/.test(t) && /Mostly Cloudy/.test(t) && /Wind 9 mph NW</.test(t), t);
  assert.ok(new RegExp(`Waterbury-Oxford Airport, ${TIME}`).test(t), t);
  assert.ok(!/gusts/.test(t), 'no gust reported: none claimed');
  assert.ok(!/summary-alert/.test(t), 'no alert in a light wind');
  const card = els['weather-content'].innerHTML;
  assert.ok(new RegExp(`Measured at Waterbury-Oxford Airport, on a hilltop 7\\.6 mi north of the dock, at ${TIME}\\.`).test(card), card.slice(0, 900));
  assert.ok(/<div class="wk">Wind<\/div><div class="wv">9<span class="wu">mph<\/span><\/div><div class="wd">From the NW<\/div>/.test(card));
  assert.ok(/<div class="wk">Gusts<\/div><div class="wv">None<\/div><div class="wd">In the last hour<\/div>/.test(card));
  assert.ok(/<div class="wk">Humidity<\/div><div class="wv">71<span class="wu">%<\/span><\/div>/.test(card));
  assert.ok(!/Precip|Feels like|Clear sky/.test(card), 'nothing the station did not measure');
  assert.ok(/forecast\.weather\.gov\/data\/obhistory\/KOXC\.html/.test(card) && /Readings: National Weather Service/.test(card)
    && /open-meteo\.com/.test(card), 'where the numbers come from, and the credits');
});

test('the weather card: the station\'s gusts, wind chill and its own words; calm, and a shifting wind', async () => {
  const now = Date.now();
  let { site, els } = loadSite(now, weatherFetch(stationObs(now, { tempC: 5, windChillC: 1.7, gustKmh: 38.3, textDescription: 'Light Rain', icon: 'https://api.weather.gov/icons/land/day/rain?size=medium' })));
  await site.loadWeather();
  let card = els['weather-content'].innerHTML;
  assert.ok(/41°F/.test(card) && /Feels like 35°F/.test(card) && /Light Rain/.test(card), card.slice(0, 700));
  assert.ok(/<div class="wk">Gusts<\/div><div class="wv">24<span class="wu">mph/.test(card), 'the highest gust in the hour');
  assert.ok(/Rain — check conditions at the dock/.test(card), 'its rain is still the rain alert');
  assert.ok(/Wind 9 mph NW, gusts 24/.test(els['sum-weather'].innerHTML));
  ({ site, els } = loadSite(now, weatherFetch(stationObs(now, { windKmh: 0, dirDeg: 0 }))));
  await site.loadWeather();
  assert.ok(/<div class="wv">Calm<\/div><div class="wd">No wind<\/div>/.test(els['weather-content'].innerHTML));
  assert.ok(/>Calm</.test(els['sum-weather'].innerHTML) && !/from the N|mph N/.test(els['sum-weather'].innerHTML), 'a calm has no direction');
  ({ site, els } = loadSite(now, weatherFetch(stationObs(now, { dirDeg: null }))));
  await site.loadWeather();
  assert.ok(/Variable direction/.test(els['weather-content'].innerHTML) && /Wind 9 mph, variable/.test(els['sum-weather'].innerHTML));
  // Markup in the station's words stays words.
  ({ site, els } = loadSite(now, weatherFetch(stationObs(now, { textDescription: '<img src=x onerror=alert(1)>' }))));
  await site.loadWeather();
  assert.ok(!/<img src=x/.test(els['weather-content'].innerHTML + els['sum-weather'].innerHTML) && /&lt;img src=x/.test(els['weather-content'].innerHTML));
});

test('summary weather tile: carries the same alert as the weather card (wind, storms)', async () => {
  const now = Date.now();
  const { site, els } = loadSite(now, weatherFetch(stationObs(now, { windKmh: 35.4, gustKmh: 49.9 })));
  await site.loadWeather();
  assert.ok(/summary-alert danger/.test(els['sum-weather'].innerHTML), els['sum-weather'].innerHTML);
  assert.ok(/High wind/.test(els['sum-weather'].innerHTML));
  assert.ok(/High wind/.test(els['weather-content'].innerHTML), 'and the card below agrees');
  const storm = loadSite(now, weatherFetch(stationObs(now, { icon: 'https://api.weather.gov/icons/land/day/tsra?size=medium', textDescription: 'Thunderstorm' })));
  await storm.site.loadWeather();
  assert.ok(/Severe weather — stay off the water/.test(storm.els['sum-weather'].innerHTML));
});

test('summary weather tile: an outage says "Weather unavailable" and breaks nothing', async () => {
  const { site, els } = loadSite(Date.now(), () => Promise.reject(new Error('offline')));
  await site.loadWeather();
  assert.ok(/Weather unavailable/.test(els['sum-weather'].innerHTML));
  assert.ok(/Could not load weather/.test(els['weather-content'].innerHTML));
  assert.doesNotThrow(() => site.renderSummaryWeather({ get tempF() { throw new Error('boom'); } }));
});

test('no current reading: the card says why - never an old reading as now - and the forecast still shows', async () => {
  const now = etDate('2026-10-18', 20, 14).getTime();
  const fc = Object.assign({}, WEATHER_FORECAST, windDays());
  // The airport's last reading 2½ hours ago.
  let { site, els } = loadSite(now, weatherFetch(stationObs(now, { ageMin: 150 }), fc));
  await site.loadWeather();
  let card = plainSpaces(els['weather-content'].innerHTML);
  assert.ok(/No current reading from Waterbury-Oxford Airport: the last was at 5:44 PM\./.test(card), card.slice(0, 300));
  assert.ok(!/Measured at|59°F/.test(card) && /class="w24"/.test(card) && /Sunrise/.test(card));
  assert.ok(/No current reading from Waterbury-Oxford Airport/.test(els['sum-weather'].innerHTML));
  // A day old: the date too.
  ({ site, els } = loadSite(now, weatherFetch(stationObs(now, { ageMin: 26 * 60 }), fc)));
  await site.loadWeather();
  assert.ok(/the last was at 6:14 PM on Oct 17\./.test(plainSpaces(els['weather-content'].innerHTML)));
  // The station's server down, or answering with nothing usable.
  ({ site, els } = loadSite(now, weatherFetch(new Error('NWS down'), fc)));
  await site.loadWeather();
  assert.ok(/The readings from Waterbury-Oxford Airport could not be loaded\./.test(els['weather-content'].innerHTML) && /class="w24"/.test(els['weather-content'].innerHTML));
  ({ site, els } = loadSite(now, weatherFetch({ features: [] }, fc)));
  await site.loadWeather();
  assert.ok(/No usable reading from Waterbury-Oxford Airport right now\./.test(els['weather-content'].innerHTML));
  assert.strictEqual(site.state.station, null);
  // And the other way round: no forecast, the reading still shows.
  ({ site, els } = loadSite(now, weatherFetch(stationObs(now), new Error('Open-Meteo down'))));
  await site.loadWeather();
  card = els['weather-content'].innerHTML;
  assert.ok(/59°F/.test(card) && /Measured at/.test(card) && !/class="w24"|Sunrise/.test(card));
  assert.strictEqual(site.state.station.tempF, 59, 'the reading, for the map');
});

// ── Wind, next 24 hours (in the weather card) ───────────────────────────────

// Two days of hourly wind from midnight ET on 2026-10-18, as Open-Meteo sends it
// with timeformat=unixtime: speed 5-14 mph in a 10-hour cycle, gusts 6 above.
function windDays(over = {}) {
  const t0 = etDate('2026-10-18', 0).getTime() / 1000;
  const time = [], sp = [], gu = [], dir = [];
  for (let h = 0; h < 48; h++) { time.push(t0 + h * 3600); sp.push(5 + (h % 10)); gu.push(11 + (h % 10)); dir.push(315); }
  return Object.assign({
    hourly: { time, wind_speed_10m: sp, wind_gusts_10m: gu, wind_direction_10m: dir },
    daily: { sunrise: [etDate('2026-10-18', 7, 12).getTime() / 1000, etDate('2026-10-19', 7, 13).getTime() / 1000],
             sunset: [etDate('2026-10-18', 18, 8).getTime() / 1000, etDate('2026-10-19', 18, 6).getTime() / 1000] },
  }, over);
}
const plainSpaces = (s) => String(s).replace(/[  ]/g, ' ');

test('wind, next 24 hours: from the current hour, the night shaded from sunset to sunrise, the strongest hour', () => {
  const now = etDate('2026-10-18', 20, 14).getTime();
  const { site } = loadSite(now);
  const w = site.wind24(windDays(), now);
  assert.strictEqual(w.hours.length, 24);
  assert.strictEqual(w.hours[0].t, etDate('2026-10-18', 20).getTime(), 'starts with the current hour, 8 PM');
  assert.strictEqual(w.hours[23].t, etDate('2026-10-19', 19).getTime(), 'ends at 7 PM tomorrow');
  const night = (h) => w.hours.find(x => x.t === h.getTime()).night;
  assert.deepStrictEqual([night(etDate('2026-10-18', 20)), night(etDate('2026-10-19', 7)), night(etDate('2026-10-19', 8)),
    night(etDate('2026-10-19', 18)), night(etDate('2026-10-19', 19))], [true, true, false, false, true],
    '8 PM dark; 7 AM, before the 7:13 sunrise, dark; 8 AM light; 6 PM, before the 6:06 sunset, light; 7 PM dark');
  assert.strictEqual(w.peak.speed, 14);
  assert.strictEqual(w.top, 20, 'the scale runs to the strongest gust');
  // Too little to show: nothing, rather than a strip of gaps.
  const half = windDays(); half.hourly.wind_speed_10m = half.hourly.wind_speed_10m.map((v, i) => (i % 2 ? null : v));
  const fromMidnight = etDate('2026-10-18', 0, 30).getTime();
  assert.ok(site.wind24(half, fromMidnight), 'half the hours (12) is enough to draw');
  half.hourly.wind_speed_10m[0] = null;
  assert.strictEqual(site.wind24(half, fromMidnight), null, '11 is not: nothing, rather than a strip of gaps');
  assert.strictEqual(site.wind24({}, now), null);
  assert.strictEqual(site.wind24({ hourly: { time: 'x' } }, now), null);
  assert.strictEqual(site.wind24(windDays(), etDate('2026-10-17', 23).getTime()), null, 'a forecast that starts later than now');
  const late = site.wind24(windDays(), etDate('2026-10-19', 12).getTime());
  assert.strictEqual(late.hours.length, 24 - 12, 'fewer hours left: only what there is');
});

// The strip's drawing: its paths, and the points a path passes through (after
// the M, the last pair of each C; the fill's closing L/Z left off).
function w24Paths(html) {
  const get = (cls) => { const m = String(html).match(new RegExp(`<path class="${cls}"[^>]* d="([^"]+)"`)); return m ? m[1] : null; };
  return { line: get('w24-line'), area: get('w24-area'), gust: get('w24-gline') };
}
function pathEnds(d) {
  const num = (s) => s.trim().split(/[ ,]+/).map(Number);
  const segs = d.split('L')[0].split('C');
  return [num(segs[0].slice(1)), ...segs.slice(1).map(s => num(s).slice(4, 6))];
}

test('the wind line: smooth through every hour, and never past them - no wind below calm, no peak above the forecast', () => {
  const { site } = loadSite(Date.now());
  const sp = site.smoothPath;
  assert.strictEqual(sp([]), '');
  assert.strictEqual(sp([[1, 2]]), 'M1 2');
  // A steady change draws straight - no wobble that the forecast does not have.
  const steady = sp([[0, 50], [10, 40], [20, 30], [30, 20]]);
  assert.strictEqual(steady, 'M0 50C3.33 46.67 6.67 43.33 10 40C13.33 36.67 16.67 33.33 20 30C23.33 26.67 26.67 23.33 30 20');
  const r2 = (v) => Math.round(v * 100) / 100;
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let run = 0; run < 300; run++) {
    const pts = [];
    let x = 0;
    const n = 2 + Math.floor(rnd() * 30);
    for (let i = 0; i < n; i++) {
      x += 1 + rnd() * 20;
      // Some flat stretches, some sharp turns, as wind forecasts have.
      const y = i && rnd() < 0.25 ? pts[i - 1][1] : Math.round(rnd() * 500) / 10;
      pts.push([x, y]);
    }
    const d = sp(pts);
    assert.ok(/^M-?[\d.]+ -?[\d.]+(C(-?[\d.]+ ){5}-?[\d.]+)+$/.test(d), d);
    assert.deepStrictEqual(pathEnds(d), pts.map(([a, b]) => [r2(a), r2(b)]), 'through every point');
    const segs = d.split('C').slice(1).map(s => s.split(' ').map(Number));
    segs.forEach((c, i) => {
      const [y0, y3] = [r2(pts[i][1]), r2(pts[i + 1][1])];
      const lo = Math.min(y0, y3), hi = Math.max(y0, y3);
      const x0 = r2(pts[i][0]);
      assert.ok(x0 <= c[0] && c[0] <= c[2] && c[2] <= c[4], `x in order: ${d}`);
      for (let k = 0; k <= 20; k++) {
        const t = k / 20, u = 1 - t;
        const y = u * u * u * y0 + 3 * u * u * t * c[1] + 3 * u * t * t * c[3] + t * t * t * y3;
        assert.ok(y >= lo - 1e-9 && y <= hi + 1e-9, `segment ${i} strays to ${y} outside ${lo}..${hi}: ${d}`);
      }
      if (y0 === y3) assert.ok(c[1] === y0 && c[3] === y0, 'a level stretch stays level');
    });
  }
});

test('wind, next 24 hours: one smooth line through the hours, the gusts dashed above, the night shaded, every 3 hours which way and how hard', () => {
  const now = etDate('2026-10-18', 20, 14).getTime();
  const { site } = loadSite(now);
  const html = plainSpaces(site.renderWind24(site.wind24(windDays(), now)));
  const { line, area, gust } = w24Paths(html);
  assert.ok(line && area && gust, 'the wind line, its fill, the gust line');
  // Each hour in the middle of its 24th of the width, scaled so the strongest gust (20) is the top.
  const Y = (v) => Math.round((54 - (v / 20) * 50) * 100) / 100;  // as drawn: to a hundredth
  const speeds = [], gusts = [];
  for (let h = 20; h < 44; h++) { speeds.push(5 + (h % 10)); gusts.push(11 + (h % 10)); }
  const want = (vals) => [[0, Y(vals[0])], ...vals.map((v, i) => [i * 10 + 5, Y(v)]), [240, Y(vals[23])]];
  assert.deepStrictEqual(pathEnds(line), want(speeds), 'the wind: each hour where it belongs, held level to both edges');
  assert.deepStrictEqual(pathEnds(gust), want(gusts), 'the gusts likewise');
  assert.strictEqual(Math.min(...pathEnds(gust).map(p => p[1])), 4, 'the strongest gust at the top of the strip');
  assert.ok(area.startsWith(line) && /L240 58L0 58Z$/.test(area), 'the fill: the line, closed along the bottom');
  for (const d of [line, gust]) {
    const nums = d.match(/-?\d+(?:\.\d+)?/g).map(Number);
    for (let i = 0; i < nums.length; i += 2) {
      assert.ok(nums[i] >= 0 && nums[i] <= 240 && nums[i + 1] >= 4 && nums[i + 1] <= 54, `inside the strip: ${nums[i]},${nums[i + 1]}`);
    }
  }
  assert.ok(/<svg viewBox="0 0 240 58" preserveAspectRatio="none" aria-hidden="true">/.test(html));
  assert.ok(/<linearGradient id="w24-fill"/.test(html) && /fill="url\(#w24-fill\)"/.test(html));
  // The night: 8 PM to 7 AM, and 7 PM tomorrow.
  const nights = [...html.matchAll(/<rect class="w24-night" x="([\d.]+)" y="0" width="([\d.]+)" height="58"\/>/g)].map(m => [+m[1], +m[2]]);
  assert.deepStrictEqual(nights, [[0, 120], [230, 10]]);
  // Now: a dot on the line at the current hour.
  assert.ok(/<span class="w24-now" style="left:2\.08%;top:71\.55%"><\/span>/.test(html), (html.match(/w24-now[^>]*/) || ['no dot'])[0]);
  // Every 3 hours, under the middle of its three hours.
  assert.ok(/class="w24-ticks" style="grid-template-columns:repeat\(24,1fr\)"/.test(html));
  const cols = [...html.matchAll(/class="w24-tick" style="grid-column:(\d+) \/ span 3"/g)].map(m => +m[1]);
  assert.deepStrictEqual(cols, [1, 4, 7, 10, 13, 16, 19, 22]);
  assert.strictEqual((html.match(/rotate\(135 8 8\)/g) || []).length, 8, 'from the NW, the arrows point SE - the way it blows');
  const labels = [...html.matchAll(/<span>(\d+ [AP]M)<\/span>/g)].map(m => m[1]);
  assert.deepStrictEqual(labels, ['9 PM', '12 AM', '3 AM', '6 AM', '9 AM', '12 PM', '3 PM', '6 PM']);
  assert.deepStrictEqual([...html.matchAll(/<b>(\d+)<\/b>/g)].map(m => +m[1]), cols.map(c => speeds[c]),
    'each the speed of the hour it sits under');
  assert.ok(/Strongest 14 mph, gusts 20 around \d+ [AP]M/.test(html), html.match(/w24-peak">[^<]*/)[0]);
  assert.ok(/aria-label="Wind forecast for the dock, next 24 hours: 5 to 14 mph, gusts up to 20\. Strongest 14 mph, gusts 20 around \d+ [AP]M, from the NW\."/.test(html));
  assert.ok(!/w24-key|the dashed line the gusts/.test(html), 'no sentence explaining the drawing');
  assert.ok(/<div class="w24-legend" aria-hidden="true">\s*<span><svg[^>]*><line class="lw"[^>]*\/><\/svg>Wind<\/span>\s*<span><svg[^>]*><line class="lg"[^>]*\/><\/svg>Gust<\/span>/.test(html),
    'a small legend: the line is the wind, the dashed line the gusts');
  assert.ok(/<span class="wk">Wind forecast, next 24 hours<\/span>/.test(html));
  assert.ok(new RegExp('around ' + '\\d+' + '\u00a0[AP]M').test(site.renderWind24(site.wind24(windDays(), now))),
    'the hour and its AM/PM never split across lines');
  assert.ok(!/NaN|undefined|null|Infinity/.test(html));
  assert.ok(!/w24-bar/.test(html), 'no bars left');
});

test('wind, next 24 hours: a missing hour is bridged, calm shows circles, no gusts no gust line, fewer hours still line up', () => {
  const now = etDate('2026-10-18', 20, 14).getTime();
  const { site } = loadSite(now);
  // No speed at midnight: the line goes from 11 PM to 1 AM, and its tick says so.
  const gap = windDays(); gap.hourly.wind_speed_10m[24] = null;
  const gh = plainSpaces(site.renderWind24(site.wind24(gap, now)));
  const ends = pathEnds(w24Paths(gh).line);
  assert.strictEqual(ends.length, 25);
  assert.ok(!ends.some(p => p[0] === 45), 'no point for the missing hour - not dropped to calm');
  assert.ok(/<b>--<\/b><span>12 AM<\/span>/.test(gh));
  // No speed for the current hour: the dot goes on the first hour that has one.
  const late0 = windDays(); late0.hourly.wind_speed_10m[20] = null;
  assert.ok(/class="w24-now" style="left:6\.25%;top:67\.24%"/.test(site.renderWind24(site.wind24(late0, now))));
  assert.ok(!/NaN|undefined|null|Infinity/.test(gh.replace(/data-hours="[^"]*"/, '')), 'nothing broken in what is drawn');
  assert.strictEqual(JSON.parse(gh.match(/data-hours="([^"]*)"/)[1])[4][1], null, 'the missing hour stays missing for pointing at too');
  // Calm all day: circles, not arrows that point nowhere.
  const calm = windDays(); calm.hourly.wind_speed_10m = calm.hourly.wind_speed_10m.map(() => 0.2); calm.hourly.wind_gusts_10m = calm.hourly.wind_gusts_10m.map(() => 1);
  const ch = site.renderWind24(site.wind24(calm, now));
  assert.ok(!/rotate\(/.test(ch) && (ch.match(/<circle/g) || []).length === 8, 'calm: circles');
  assert.ok(/Calm all day/.test(ch));
  // No gusts in the forecast: just the wind line, and no gusts in the words.
  const still = windDays(); still.hourly.wind_gusts_10m = still.hourly.wind_gusts_10m.map(() => null);
  const sh = site.renderWind24(site.wind24(still, now));
  assert.ok(w24Paths(sh).line && !/w24-gline/.test(sh) && !/gusts/.test(sh), sh);
  // Twelve hours left: twelve columns, four ticks, each still under its three hours.
  const late = plainSpaces(site.renderWind24(site.wind24(windDays(), etDate('2026-10-19', 12).getTime())));
  assert.ok(/grid-template-columns:repeat\(12,1fr\)/.test(late) && /viewBox="0 0 120 58"/.test(late));
  assert.deepStrictEqual([...late.matchAll(/grid-column:(\d+) \/ span 3/g)].map(m => +m[1]), [1, 4, 7, 10]);
  // 23 hours left: the last full three hours end at 10 PM, so no tick hangs past the strip.
  const late23 = site.renderWind24(site.wind24(windDays(), etDate('2026-10-19', 1).getTime()));
  assert.deepStrictEqual([...late23.matchAll(/grid-column:(\d+) \/ span 3/g)].map(m => +m[1]), [1, 4, 7, 10, 13, 16, 19]);
  // Nothing to draw a line through: no strip, rather than a broken one.
  assert.strictEqual(site.renderWind24(null), '');
  assert.strictEqual(site.renderWind24({ hours: [] }), '');
  assert.strictEqual(site.renderWind24({ hours: [{ t: now, speed: 5, gust: 7, from: 0, night: false }], peak: null, top: 7 }), '');
});

test('wind, next 24 hours: pointing at the line shows that hour - date, time, wind and gusts - by mouse, finger or keys', () => {
  const now = etDate('2026-10-18', 20, 14).getTime();
  const { site } = loadSite(now);
  const html = site.renderWind24(site.wind24(windDays(), now));
  // The hours behind it: [time, wind, gust, from], numbers or null only.
  const attr = html.match(/data-hours="([^"]*)"/)[1];
  assert.ok(/^[\[\]0-9.,\-nul]*$/.test(attr), 'nothing but numbers, commas, brackets and null: no markup can hide in it');
  const hours = JSON.parse(attr);
  assert.strictEqual(hours.length, 24);
  assert.deepStrictEqual(hours[0], [etDate('2026-10-18', 20).getTime(), 5, 11, 315]);
  assert.ok(/class="w24-plot" role="img" tabindex="0"/.test(html) && /data-top="20"/.test(html), 'it can take focus, for the arrow keys');
  assert.ok(/<span class="w24-cursor" hidden><\/span><span class="w24-hdot" hidden><\/span><div class="w24-tip" aria-hidden="true" hidden><\/div>/.test(html));
  // A stand-in for the strip on the page, 240 px wide.
  const on = {};
  const part = () => ({ hidden: true, style: {}, innerHTML: '', offsetWidth: 110 });
  const tip = part(), cursor = part(), hdot = part();
  let wired = 0;
  const plot = {
    attrs: { 'data-hours': attr, 'data-top': '20' }, getAttribute(k) { return this.attrs[k]; }, clientWidth: 240,
    getBoundingClientRect: () => ({ left: 100, width: 240 }),
    querySelector: (sel) => ({ '.w24-tip': tip, '.w24-cursor': cursor, '.w24-hdot': hdot })[sel],
    addEventListener: (t, fn) => { on[t] = fn; wired++; },
  };
  site.wireWind24(plot);
  assert.deepStrictEqual(Object.keys(on).sort(), ['blur', 'focus', 'keydown', 'pointerdown', 'pointerleave', 'pointermove']);
  // The mouse over the middle of the strip: hour 12 of 24, 8 AM tomorrow.
  on.pointermove({ clientX: 100 + 125, pointerType: 'mouse' });
  assert.strictEqual(plainSpaces(tip.innerHTML), '<b>Mon, Oct 19, 8 AM</b><div>Wind 7 mph NW</div><div>Gusts 13 mph</div>');
  assert.deepStrictEqual([tip.hidden, cursor.hidden, hdot.hidden], [false, false, false]);
  assert.strictEqual(cursor.style.left, '52.08%', 'the guide over the middle of the hour');
  assert.deepStrictEqual([hdot.style.left, hdot.style.top], ['52.08%', '62.93%'], 'the dot on the wind line: 7 mph of 20');
  assert.strictEqual(tip.style.left, '125px');
  // At the edges the numbers stay inside the strip.
  on.pointermove({ clientX: 100 + 2, pointerType: 'mouse' });
  assert.ok(/8 PM/.test(plainSpaces(tip.innerHTML)) && tip.style.left === '55px', tip.style.left);
  on.pointermove({ clientX: 100 + 239, pointerType: 'mouse' });
  assert.ok(/Mon, Oct 19, 7 PM/.test(plainSpaces(tip.innerHTML)) && tip.style.left === '185px', tip.style.left);
  on.pointerleave({ pointerType: 'mouse' });
  assert.deepStrictEqual([tip.hidden, cursor.hidden, hdot.hidden], [true, true, true], 'gone when the mouse leaves');
  // The arrow keys, once it has focus.
  on.focus();
  assert.ok(/Sun, Oct 18, 8 PM/.test(plainSpaces(tip.innerHTML)) && !tip.hidden);
  on.keydown({ key: 'ArrowRight', preventDefault() {} });
  assert.ok(/9 PM/.test(plainSpaces(tip.innerHTML)));
  on.keydown({ key: 'ArrowLeft', preventDefault() {} }); on.keydown({ key: 'ArrowLeft', preventDefault() {} });
  assert.ok(/Sun, Oct 18, 8 PM/.test(plainSpaces(tip.innerHTML)), 'held at the first hour');
  on.keydown({ key: 'Escape' });
  assert.strictEqual(tip.hidden, true);
  on.blur();
  // A missing hour says so, and no dot is drawn for it.
  const gap = windDays(); gap.hourly.wind_speed_10m[24] = null; gap.hourly.wind_gusts_10m[24] = null;
  const gattr = site.renderWind24(site.wind24(gap, now)).match(/data-hours="([^"]*)"/)[1];
  const gtip = part(), gcur = part(), gdot = part();
  const gon = {};
  site.wireWind24(Object.assign({}, plot, { __w24wired: false, attrs: { 'data-hours': gattr, 'data-top': '20' }, getAttribute(k) { return this.attrs[k]; },
    querySelector: (sel) => ({ '.w24-tip': gtip, '.w24-cursor': gcur, '.w24-hdot': gdot })[sel], addEventListener: (t, fn) => { gon[t] = fn; } }));
  gon.pointermove({ clientX: 100 + 45, pointerType: 'mouse' });
  assert.ok(/12 AM<\/b><div>Wind --<\/div><div>Gusts --<\/div>/.test(plainSpaces(gtip.innerHTML)) && gdot.hidden === true, gtip.innerHTML);
  // Nothing to point at, or no strip at all: nothing happens, nothing breaks.
  assert.doesNotThrow(() => site.wireWind24(null));
  const bad = { getAttribute: () => 'not json', querySelector: () => null, addEventListener() { throw new Error('should not wire'); } };
  assert.doesNotThrow(() => site.wireWind24(bad));
  // Wired once, however often it is asked.
  const before = wired;
  site.wireWind24(plot);
  assert.strictEqual(wired, before);
});

test('wind, next 24 hours: the weather card wires up the line it has just drawn', async () => {
  const now = etDate('2026-10-18', 20, 14).getTime();
  const fc = Object.assign({}, WEATHER_FORECAST, windDays());
  const { site, els } = loadSite(now, weatherFetch(stationObs(now), fc));
  const on = {};
  const part = () => ({ hidden: true, style: {}, innerHTML: '', offsetWidth: 100 });
  const parts = { '.w24-tip': part(), '.w24-cursor': part(), '.w24-hdot': part() };
  const plot = {
    getAttribute: (k) => ((els['weather-content'].innerHTML.match(new RegExp(`${k}="([^"]*)"`)) || [])[1]),
    querySelector: (sel) => parts[sel], addEventListener: (t, fn) => { on[t] = fn; },
    clientWidth: 240, getBoundingClientRect: () => ({ left: 0, width: 240 }),
  };
  els.__document.querySelector = (sel) => (sel === '#weather-content .w24-plot' ? plot : null);
  await site.loadWeather();
  assert.ok(on.pointermove, 'listening');
  on.pointermove({ clientX: 5, pointerType: 'mouse' });
  assert.ok(/Sun, Oct 18, 8 PM/.test(plainSpaces(parts['.w24-tip'].innerHTML)), parts['.w24-tip'].innerHTML);
  // A strip that cannot be wired never costs the card.
  const r = loadSite(now, weatherFetch(stationObs(now), fc));
  r.els.__document.querySelector = () => { throw new Error('boom'); };
  await r.site.loadWeather();
  assert.ok(/59°F/.test(r.els['weather-content'].innerHTML) && /class="w24"/.test(r.els['weather-content'].innerHTML));
});

test('the weather card asks for the dock\'s forecast - two days of hourly wind, as instants - and the airport\'s readings', async () => {
  const now = etDate('2026-10-18', 20, 14).getTime();
  const urls = [];
  const fc = Object.assign({}, WEATHER_FORECAST, windDays());
  const { site, els } = loadSite(now, weatherFetch(stationObs(now), fc, urls));
  await site.loadWeather();
  const f = urls.find(x => /api\.open-meteo\.com/.test(x.url));
  const u = new URL(f.url);
  assert.deepStrictEqual([u.searchParams.get('latitude'), u.searchParams.get('longitude')], ['41.3685422', '-73.1478128'], 'the dock');
  assert.strictEqual(u.searchParams.get('hourly'), 'wind_speed_10m,wind_gusts_10m,wind_direction_10m');
  assert.deepStrictEqual([u.searchParams.get('forecast_days'), u.searchParams.get('timeformat')], ['2', 'unixtime']);
  assert.strictEqual(u.searchParams.get('current'), null, 'nothing from the model is shown as now');
  const st = urls.find(x => /api\.weather\.gov/.test(x.url));
  assert.strictEqual(st.url, 'https://api.weather.gov/stations/KOXC/observations?limit=15');
  assert.strictEqual(st.init.headers.Accept, 'application/geo+json');
  const card = plainSpaces(els['weather-content'].innerHTML);
  assert.ok(/class="w24"/.test(card) && /Wind forecast, next 24 hours/.test(card), 'the strip is in the card');
  assert.ok(card.indexOf('class="w24"') > card.indexOf('Humidity') && card.indexOf('class="w24"') < card.indexOf('Sunrise'),
    'under the measured tiles, above sunrise and sunset');
  assert.ok(/7:12 AM/.test(card) && /6:08 PM/.test(card), 'sunrise and sunset, given as instants, in boathouse time');
  // Without hourly wind, or with nonsense, the card is just as before.
  for (const hourly of [undefined, { time: 'x' }, { time: [1, 2], wind_speed_10m: ['a', 'b'] }]) {
    const d2 = JSON.parse(JSON.stringify(WEATHER_FORECAST)); if (hourly) d2.hourly = hourly;
    const r = loadSite(now, weatherFetch(stationObs(now), d2));
    await r.site.loadWeather();
    assert.ok(!/class="w24"/.test(r.els['weather-content'].innerHTML) && /59°F/.test(r.els['weather-content'].innerHTML), JSON.stringify(hourly));
  }  // Whatever goes wrong drawing the strip, the card above it still shows.
  const odd = JSON.parse(JSON.stringify(WEATHER_FORECAST));
  odd.hourly = { get time() { throw new Error('boom'); } };
  const r = loadSite(now, weatherFetch(stationObs(now), odd));
  await r.site.loadWeather();
  assert.ok(/59°F/.test(r.els['weather-content'].innerHTML) && !/Could not load/.test(r.els['weather-content'].innerHTML));
});

test('summary river tile: filled by the real river loader - level, gauge, restriction', async () => {
  const now = Date.now();
  const series = (dir) => ({ data: Array.from({ length: 12 }, (_, i) => ({
    validTime: new Date(now + dir * (11 - i) * 3600e3).toISOString(), primary: 3.1 })) });
  const { site, els } = loadSite(now, (url) => okJson(/observed$/.test(url) ? series(-1) : series(1)));
  await site.loadRiverData();
  const r = els['sum-river'].innerHTML;
  assert.ok(/3\.1 ft/.test(r) && /Stevenson Dam gauge/.test(r) && /No river-level restrictions/.test(r), r);
  assert.ok(/river-status-pill rp-normal/.test(r));
});

test('summary river tile: restrictions, forecast estimates and outages are all stated', () => {
  const { site, els } = loadSite(Date.now());
  Object.assign(site.state, { riverLevel: 10.4, riverLevelIsEstimate: false });
  site.renderSummaryRiver();
  assert.ok(/10\.4 ft/.test(els['sum-river'].innerHTML));
  assert.ok(els['sum-river'].innerHTML.includes(logic.floodSummaryLabel(10.4).text), 'same words as the river card');
  Object.assign(site.state, { riverLevel: 3.1, riverLevelIsEstimate: true });
  site.renderSummaryRiver();
  assert.ok(/Forecast estimate/.test(els['sum-river'].innerHTML), 'an estimate must never look like a live gauge');
  // After a failed refresh state.riverLevel still holds the OLD reading; the
  // summary must not keep showing it as current.
  site.renderRiverCardUnavailable('Could not load river data.');
  assert.ok(/River level unavailable/.test(els['sum-river'].innerHTML));
  assert.ok(!/3\.1 ft/.test(els['sum-river'].innerHTML));
  Object.assign(site.state, { riverLevel: null });
  site.renderSummaryRiver();
  assert.ok(/River level unavailable/.test(els['sum-river'].innerHTML));
});

test('summary fog line: same verdict as the fog outlook, naming which morning', () => {
  let { site, els } = loadSite(etDate('2026-10-02', 5).getTime());
  Object.assign(site.state, { fogLoaded: true, fogResponse: FOG_FX.likely_2026_10_02.response, nwsAlerts: null, lastTempF: 65.7 });
  site.renderFogOutlook();
  assert.ok(/Fog this morning:/.test(els['sum-fog'].innerHTML) && /fog-pill likely">Likely/.test(els['sum-fog'].innerHTML),
    els['sum-fog'].innerHTML);
  ({ site, els } = loadSite(etDate('2026-10-01', 14).getTime()));
  Object.assign(site.state, { fogLoaded: true, fogResponse: FOG_FX.likely_2026_10_02.response, nwsAlerts: null, lastTempF: 65.7 });
  site.renderFogOutlook();
  assert.ok(/Fog tomorrow morning:/.test(els['sum-fog'].innerHTML), els['sum-fog'].innerHTML);
  ({ site, els } = loadSite(etDate('2026-10-02', 5).getTime()));
  Object.assign(site.state, { fogLoaded: true, fogResponse: null, nwsAlerts: null });
  site.renderFogOutlook();
  assert.ok(/fog-pill unknown">Unavailable/.test(els['sum-fog'].innerHTML), 'an outage is stated in the summary too');
});

// Readings at known temperatures in known age bands, so every range has a
// different correct answer.
function bandedHistory(now) {
  const out = [];
  const band = (fromH, toH, tempF) => { for (let h = fromH; h < toH; h += 1) out.push({ ts: now - h * 3600e3, tempF }); };
  band(1, 23, 72);        // last day
  band(30, 160, 60);      // 2-7 days ago
  band(200, 700, 50);     // 8-30 days ago
  band(800, 2100, 40);    // 1-3 months ago
  band(2300, 3000, 30);   // older than 3 months
  out.push({ ts: now - 2 * 3600e3, tempF: 74 });
  return out.sort((a, b) => a.ts - b.ts);
}

test('history stats follow the chart range, and say which range', () => {
  const now = Date.now();
  const { site, els } = loadSite(now);
  site.state.allHistory = site.state.archive = bandedHistory(now);   // the archive is here
  const expect = { 1: ['24h', 72, 74], 7: ['7 days', 60, 74], 30: ['30 days', 50, 74], 90: ['3 months', 40, 74], 0: ['all time', 30, 74] };
  for (const [range, [label, min, max]] of Object.entries(expect)) {
    site.state.currentRange = Number(range);
    site.updateStats();
    assert.strictEqual(els['min-label'].textContent, `Min (${label})`);
    assert.strictEqual(els['avg-label'].textContent, `Avg (${label})`);
    assert.strictEqual(els['min-val'].textContent, `${min.toFixed(1)}°F`, `min over ${label}`);
    assert.strictEqual(els['max-val'].textContent, `${max.toFixed(1)}°F`, `max over ${label}`);
  }
});

test('clicking a range button updates the stats, not just the chart', () => {
  const now = Date.now();
  const { site, els } = loadSite(now);
  site.state.allHistory = bandedHistory(now);
  site.state.currentRange = 1;
  site.updateStats();
  assert.strictEqual(els['min-val'].textContent, '72.0°F', 'sanity: 24h');
  const seven = els.__rangeButtons.find(b => b.dataset.d === '7');
  assert.strictEqual(typeof seven.handlers.click, 'function', 'the page must wire a click handler to the range buttons');
  seven.handlers.click();
  assert.strictEqual(els['min-label'].textContent, 'Min (7 days)');
  assert.strictEqual(els['min-val'].textContent, '60.0°F');
});

test('the beta notice is gone from the top; the disclaimer sits at the bottom, out of the way', () => {
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  const markup = html.slice(0, html.indexOf('<script>')).replace(/<!--[\s\S]*?-->/g, '');
  assert.ok(!/This website is in beta|Beta — data may not be accurate/.test(markup), 'no beta banner');
  const dash = markup.indexOf('<div id="dashboard">'), summary = markup.indexOf('class="dash-top"');
  const between = markup.slice(dash, summary);
  assert.ok(!/guidance only|thermometer/.test(between), 'nothing standing between the top of the page and the summary');
  const disc = markup.match(/<div id="site-disclaimer"[^>]*>([\s\S]*?)<\/div>/);
  assert.ok(disc, 'the disclaimer exists');
  const text = disc[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
  assert.ok(/guidance only/.test(text) && /thermometer on the side of the dock at the boathouse/.test(text)
    && /before making rowing decisions/.test(text), text);
  assert.ok(markup.indexOf('id="site-disclaimer"') > markup.indexOf('Daily Conditions Email'), 'after the last card');
  assert.ok(markup.indexOf('id="site-disclaimer"') > markup.lastIndexOf('</div>\n\n  <!-- FOOTER -->') ||
    markup.indexOf('id="site-disclaimer"') > markup.indexOf('id="status-text"'), 'at the bottom, by the footer');
  assert.ok(!/id="site-disclaimer"[^>]*display:\s*none/.test(markup), 'and visible');
});

test('the email sign-up box tells members about the fog outlook', () => {
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  const box = html.slice(html.indexOf('<div class="section-label">Daily Conditions Email</div>'), html.indexOf('<form action="https://buttondown.com'));
  assert.ok(/dawn fog outlook/.test(box), 'the sign-up box should say the email includes fog');
  assert.ok(/FOG RISK/.test(box), 'and what a FOG RISK subject line means');
  assert.ok(!/rowing status/i.test(box));
});

test('history stats: "all time" survives the full 525,600-reading history cap', () => {
  // Math.min(...readings) throws past ~65,000 values in Safari and ~120,000 in
  // Chrome; the history file is allowed to reach 525,600.
  const now = Date.now();
  const { site, els } = loadSite(now);
  const big = new Array(525600);
  for (let i = 0; i < big.length; i++) big[i] = { ts: now - (big.length - i) * 60000, tempF: 50 + (i % 200) / 10 };
  site.state.allHistory = site.state.archive = big;
  site.state.currentRange = 0;
  assert.doesNotThrow(() => site.updateStats());
  assert.strictEqual(els['min-val'].textContent, '50.0°F');
  assert.strictEqual(els['max-val'].textContent, '69.9°F');
});

test('history stats: an empty range shows "--", never the previous numbers', () => {
  const now = Date.now();
  const { site, els } = loadSite(now);
  site.state.allHistory = bandedHistory(now);
  site.state.currentRange = 1;
  site.updateStats();
  assert.notStrictEqual(els['min-val'].textContent, '--', 'sanity');
  site.state.allHistory = [];
  site.updateStats();
  assert.strictEqual(els['min-val'].textContent, '--');
  assert.strictEqual(els['avg-val'].textContent, '--');
});

// ═══════════════════════════════════════════════════════════════════════════
section('13c. Website resilience: failed refreshes, slow networks, missing libraries');
// ═══════════════════════════════════════════════════════════════════════════
//
// The page runs for hours on phones with one bar of signal at the river. Each
// test drives the real loaders through a fake network, with a clock the test
// moves forward.

const HOUR = 3600000;
// A fake network: [regex, handler] pairs, every call recorded.
function fakeNet(routes) {
  const calls = [];
  const fetch = (url, opts) => {
    url = String(url); calls.push(url);
    for (const [re, h] of routes) if (re.test(url)) return h(url, opts);
    return Promise.reject(new Error('unexpected request ' + url));
  };
  return { fetch, calls, count: (re) => calls.filter(u => re.test(u)).length };
}
const reply = (body, status = 200) =>
  Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) });
const offline = () => Promise.reject(new TypeError('Failed to fetch'));
const settle = async (rounds = 20) => { for (let i = 0; i < rounds; i++) await new Promise(r => setImmediate(r)); };
// history.json as the site serves it: a reading every 15 minutes, ISO strings,
// ending exactly at endMs (the time data.json's fetchedAt carries).
function histUpTo(endMs, tempF, days = 10) {
  const out = [];
  for (let ts = endMs - days * 24 * HOUR; ts <= endMs; ts += 15 * 60000) out.push({ ts: new Date(ts).toISOString(), tempF });
  if (Date.parse(out[out.length - 1].ts) !== endMs) out.push({ ts: new Date(endMs).toISOString(), tempF });
  return out;
}
const riverSeries = (t0, ft, kind) => ({ data: kind === 'observed'
  ? Array.from({ length: 24 }, (_, i) => ({ validTime: new Date(t0 - (23 - i) * 15 * 60000).toISOString(), primary: ft }))
  : Array.from({ length: 12 }, (_, i) => ({ validTime: new Date(t0 + (1 + i * 6) * HOUR).toISOString(), primary: ft + 0.3 })) });

test('a failed refresh keeps the last reading on screen - it used to replace the whole page', async () => {
  let t = Date.now(), up = true, reading = t - 10 * 60000;
  const net = fakeNet([
    [/^data\.json/, () => up ? reply(makeRaw(66.3, new Date(reading))) : offline()],
    [/^history\.json/, () => reply(histUpTo(reading, 66))],
  ]);
  const { site, els } = loadSite(() => t, net.fetch);
  await site.loadData();
  assert.strictEqual(els['dashboard'].style.display, 'block');
  assert.strictEqual(els['pill-text'].textContent, 'Live');
  up = false; t += 60000;
  await site.loadData();
  assert.strictEqual(els['dashboard'].style.display, 'block', 'the dashboard must stay');
  assert.notStrictEqual(els['error-view'].style.display, 'block', 'no error page over good data');
  assert.strictEqual(String(els['current-f'].textContent), '66.3', 'the last reading stays');
  assert.strictEqual(els['pill-text'].textContent, 'Reconnecting…', 'and the pill says it could not refresh');
  // The reading keeps ageing while the connection is down: the warnings still come.
  t += 4 * HOUR;
  await site.loadData();
  assert.strictEqual(els['warn-offline'].style.display, 'flex', 'offline banner after 3 h, even with no connection');
  assert.strictEqual(els['status-text'].textContent, 'Sensor offline');
  assert.strictEqual(els['current-f'].style.color, 'var(--bad)');
  // Back online with a fresh reading: everything recovers.
  up = true; reading = t - 5 * 60000;
  await site.loadData();
  assert.strictEqual(els['pill-text'].textContent, 'Live');
  assert.strictEqual(els['warn-offline'].style.display, 'none');
});

test('a data.json with no usable reading, after a good load, is treated as a failed refresh', async () => {
  let t = Date.now(), body = makeRaw(64.0, new Date(t - 5 * 60000));
  const net = fakeNet([[/^data\.json/, () => reply(body)], [/^history\.json/, () => reply(histUpTo(t - 5 * 60000, 64))]]);
  const { site, els } = loadSite(() => t, net.fetch);
  await site.loadData();
  for (const bad of [{ error: true }, { data: { devices: [] } }, null]) {
    body = bad; t += 60000;
    await site.loadData();
    assert.strictEqual(els['dashboard'].style.display, 'block', JSON.stringify(bad));
    assert.strictEqual(String(els['current-f'].textContent), '64');
    assert.strictEqual(els['pill-text'].textContent, 'Reconnecting…');
  }
});

test('a failed FIRST load shows an error written for members, not for the repository owner', async () => {
  const { site, els } = loadSite(Date.now(), () => offline());
  await site.loadData();
  assert.strictEqual(els['error-view'].style.display, 'block');
  assert.strictEqual(els['dashboard'].style.display, 'none');
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  const view = html.slice(html.indexOf('<div id="error-view">'), html.indexOf('<div id="dashboard">'));
  assert.ok(!/Actions|repo|workflow|GitHub/i.test(view), 'no developer instructions on the public page');
  assert.ok(/onclick="refreshAll\(\)"/.test(view), 'a Try again button');
  assert.ok(/thermometer on the dock/.test(view), 'and what to do instead');
});

test('history.json is downloaded only when it lacks the latest reading - not every minute', async () => {
  let t = Date.now(), reading = t - 3 * 60000, served = reading;
  const net = fakeNet([
    [/^data\.json/, () => reply(makeRaw(66, new Date(reading)))],
    [/^history\.json/, () => reply(histUpTo(served, 66))],
  ]);
  const { site } = loadSite(() => t, net.fetch);
  const hist = () => net.count(/^history\.json/);
  await site.loadData();
  assert.strictEqual(hist(), 1, 'first load');
  for (let i = 0; i < 10; i++) { t += 60000; await site.loadData(); }
  assert.strictEqual(net.count(/^data\.json/), 11, 'data.json every minute');
  assert.strictEqual(hist(), 1, 'history not re-downloaded while it already has the reading');
  // A new reading arrives in both files.
  reading = served = t - 30000; t += 60000;
  await site.loadData();
  assert.strictEqual(hist(), 2, 'fetched once for the new reading');
  t += 60000; await site.loadData();
  assert.strictEqual(hist(), 2, 'and not again');
  // history.json lags behind data.json: retried, but at most every 2 minutes.
  reading = t - 10000; t += 60000;
  await site.loadData();
  assert.strictEqual(hist(), 3, 'fetched for the new reading, still behind');
  t += 60000; await site.loadData();
  assert.strictEqual(hist(), 3, 'not again within 2 minutes');
  t += 61000; await site.loadData();
  assert.strictEqual(hist(), 4, 'retried after 2 minutes');
  served = reading; t += 2 * 60000 + 1000; await site.loadData();
  assert.strictEqual(hist(), 5, 'caught up');
  t += 3 * 60000; await site.loadData();
  assert.strictEqual(hist(), 5, 'and then left alone');
});

test('history: readings stored as strings are parsed; junk rows are dropped, not fatal', async () => {
  const t = Date.now();
  const rows = histUpTo(t - 60000, 66).map((r, i) => i % 2 ? { ts: r.ts, tempF: String(r.tempF) } : r);
  rows.push({ ts: 'garbage', tempF: 70 }, { ts: new Date(t - 30000).toISOString(), tempF: '' }, { ts: new Date(t - 20000).toISOString() });
  const net = fakeNet([[/^data\.json/, () => reply(makeRaw(66, new Date(t - 60000)))], [/^history\.json/, () => reply(rows)]]);
  const { site, els } = loadSite(t, net.fetch);
  await site.loadData();
  assert.ok(site.state.allHistory.every(h => typeof h.tempF === 'number' && Number.isFinite(h.tempF)));
  assert.strictEqual(site.state.allHistory.length, histUpTo(t - 60000, 66).length, 'every real reading kept, the three junk rows dropped');
  assert.strictEqual(els['min-val'].textContent, '66.0°F');
});

test('river: a failed refresh keeps the last good data - card, summary and rules agree', async () => {
  let t = Date.now(), up = true;
  const t0 = t;
  const net = fakeNet([
    [/^data\.json/, () => reply(makeRaw(72, new Date(t - 5 * 60000)))],
    [/^history\.json/, () => reply(histUpTo(t - 5 * 60000, 72))],
    [/stageflow\/observed$/, () => up ? reply(riverSeries(t0, 10.5, 'observed')) : offline()],
    [/stageflow\/forecast$/, () => up ? reply(riverSeries(t0, 10.5, 'forecast')) : offline()],
  ]);
  const { site, els } = loadSite(() => t, net.fetch);
  await site.loadData();
  await site.loadRiverData();
  const twoX = () => (els['tiers-grid'].innerHTML.match(/<span class="boat-name">2x<\/span>\s*<span class="boat-status (\w+-\w+)"/) || [])[1];
  assert.ok(/10\.5 ft/.test(els['sum-river'].innerHTML), 'sanity: summary');
  assert.strictEqual(twoX(), 'bs-no', 'sanity: at 10.5 ft the river restricts 2x');
  // NOAA unreachable for one refresh.
  up = false; t += 15 * 60000;
  await site.loadRiverData();
  assert.ok(/10\.5 ft/.test(els['sum-river'].innerHTML), 'the summary keeps the level: ' + els['sum-river'].innerHTML);
  assert.ok(!/Could not load|unavailable/i.test(els['river-content'].innerHTML), 'the card keeps it too');
  assert.strictEqual(twoX(), 'bs-no', 'and the rules still apply it');
  // Seven hours of outage: the reading is stale, the forecast stands in - labelled.
  t = t0 + 7 * HOUR + 15 * 60000;
  await site.loadRiverData();
  assert.ok(/Forecast estimate/.test(els['sum-river'].innerHTML), els['sum-river'].innerHTML);
  assert.ok(/10\.8 ft/.test(els['sum-river'].innerHTML), 'the forecast value');
  assert.ok(/forecast estimate/.test(els['rowing-notes'].innerHTML), 'the rules card says so too');
  assert.ok(/River gauge data is stale/.test(els['river-content'].innerHTML));
  // Five days: even the forecast has run out. The last reading, flagged stale.
  t = t0 + 5 * 24 * HOUR;
  await site.loadRiverData();
  assert.ok(/10\.5 ft/.test(els['sum-river'].innerHTML) && /not current/.test(els['sum-river'].innerHTML), els['sum-river'].innerHTML);
  assert.ok(/that last reading, not a current one/.test(els['river-content'].innerHTML));
  assert.ok(/last gauge reading, not current/.test(els['rowing-notes'].innerHTML));
  assert.strictEqual(twoX(), 'bs-no', 'still restricting, and saying why');
});

test('river: with no data at all, card, summary and rules all say no flood restrictions are applied', async () => {
  const t = Date.now();
  const net = fakeNet([
    [/^data\.json/, () => reply(makeRaw(72, new Date(t - 5 * 60000)))],
    [/^history\.json/, () => reply(histUpTo(t - 5 * 60000, 72))],
    [/stageflow/, () => offline()],
  ]);
  const { site, els } = loadSite(t, net.fetch);
  await site.loadData();
  await site.loadRiverData();
  assert.ok(/Could not load river data\. Flood restrictions not applied\./.test(els['river-content'].innerHTML));
  assert.ok(/River level unavailable/.test(els['sum-river'].innerHTML));
  assert.ok(!/bs-no|bs-caution/.test(els['tiers-grid'].innerHTML), 'no river restriction applied at 72°F');
  assert.ok(!/River level:/.test(els['rowing-notes'].innerHTML), 'no river level claimed in the rules card');
});

test('river: NOAA answering with errors is a failed refresh too, not an empty river', async () => {
  let t = Date.now(), status = 200;
  const t0 = t;
  const net = fakeNet([
    [/stageflow\/observed$/, () => status === 200 ? reply(riverSeries(t0, 3.1, 'observed')) : reply({ error: 'x' }, status)],
    [/stageflow\/forecast$/, () => status === 200 ? reply(riverSeries(t0, 3.1, 'forecast')) : reply({ error: 'x' }, status)],
  ]);
  const { site, els } = loadSite(() => t, net.fetch);
  await site.loadRiverData();
  status = 503; t += 15 * 60000;
  await site.loadRiverData();
  assert.ok(/3\.1 ft/.test(els['sum-river'].innerHTML), els['sum-river'].innerHTML);
  assert.ok(/Stevenson Dam gauge/.test(els['sum-river'].innerHTML), 'a 15-minute-old reading is still the live gauge');
});

test('chart library missing: the river card still shows the level, the pill and the boat grid', async () => {
  const t = Date.now();
  const net = fakeNet([[/stageflow\/(observed|forecast)$/, (u) => reply(riverSeries(t, 9.5, /observed$/.test(u) ? 'observed' : 'forecast'))]]);
  const { site, els } = loadSite(t, net.fetch, { Chart: function () { throw new ReferenceError('Chart is not defined'); } });
  await site.loadRiverData();
  const card = els['river-content'].innerHTML;
  assert.ok(/9\.5/.test(card) && /river-status-pill rp-caution/.test(card), 'level and pill');
  assert.ok(!/Could not load/.test(card), 'not declared unavailable');
  assert.ok(/1x/.test(els['flood-grid'].innerHTML) && /No/.test(els['flood-grid'].innerHTML), 'boat grid');
  assert.ok(/9\.5 ft/.test(els['sum-river'].innerHTML), 'summary');
  assert.ok(/Chart unavailable/.test(els['river-chart__parent'].innerHTML), 'the chart area says why it is empty');
});

test('chart library missing: the history stats, info bar and rules still update', async () => {
  const t = Date.now();
  const net = fakeNet([[/^data\.json/, () => reply(makeRaw(66, new Date(t - 60000)))], [/^history\.json/, () => reply(histUpTo(t - 60000, 66))]]);
  const { site, els } = loadSite(t, net.fetch, { Chart: function () { throw new ReferenceError('Chart is not defined'); } });
  await site.loadData();
  assert.strictEqual(els['min-val'].textContent, '66.0°F');
  assert.ok(/readings/.test(els['info-count'].textContent));
  assert.ok(/Allowed/.test(els['tiers-grid'].innerHTML), 'rules rendered');
  assert.ok(/Chart unavailable/.test(els['chart-single-msg'].innerHTML));
  assert.strictEqual(els['dashboard'].style.display, 'block');
  els.__rangeButtons.find(b => b.dataset.d === '7').handlers.click();
  assert.strictEqual(els['min-label'].textContent, 'Min (7 days)', 'range buttons still update the stats');
});

test('a chart library of a different shape cannot break the range buttons or the history loader', async () => {
  const t = Date.now();
  const net = fakeNet([[/^data\.json/, () => reply(makeRaw(66, new Date(t - 60000)))], [/^history\.json/, () => reply(histUpTo(t - 60000, 66))]]);
  // Constructs fine, but has no options/scales and its update throws.
  const odd = function () { return { data: { datasets: [{}] }, update() { throw new Error('no date adapter'); }, destroy() {} }; };
  const { site, els } = loadSite(t, net.fetch, { Chart: odd });
  await site.loadData();
  assert.strictEqual(els['min-val'].textContent, '66.0°F');
  assert.doesNotThrow(() => els.__rangeButtons.find(b => b.dataset.d === '30').handlers.click());
  assert.strictEqual(els['min-label'].textContent, 'Min (30 days)');
  assert.ok(els.__logged.some(l => /temperature chart/.test(String(l[1]))), 'the failure is logged, not swallowed silently');
});

test('weather: a missing temperature or wind is never 0°F or 0 mph; a missing extra is left out or "--"', async () => {
  const now = Date.now();
  let { site, els } = loadSite(now, weatherFetch(stationObs(now, { each: (i, p) => { p.temperature.value = null; } })));
  await site.loadWeather();
  assert.ok(/No usable reading from Waterbury-Oxford Airport/.test(els['sum-weather'].innerHTML));
  assert.ok(!/0°F/.test(els['sum-weather'].innerHTML + els['weather-content'].innerHTML));
  // The newest reading lacks the wind: the one before it, which has both, is used.
  ({ site, els } = loadSite(now, weatherFetch(stationObs(now, { each: (i, p) => { if (i === 0) p.windSpeed.value = null; } }))));
  await site.loadWeather();
  assert.strictEqual(site.state.station.atMs, now - 10 * 60000);
  ({ site, els } = loadSite(now, weatherFetch(stationObs(now, { rh: null, textDescription: '', icon: null }))));
  await site.loadWeather();
  const sum = els['sum-weather'].innerHTML, card = els['weather-content'].innerHTML;
  assert.ok(/59°F/.test(sum) && /Wind 9 mph NW</.test(sum), sum);
  assert.ok(/<div class="wk">Humidity<\/div><div class="wv">--<\/div>/.test(card) && !/NaN|null|undefined/.test(card + sum), card.slice(0, 400));
  assert.ok(/&#127777;/.test(card), 'no sky reported: the thermometer, not a made-up sun');
  ({ site, els } = loadSite(now, (u) => (/weather\.gov/.test(u) ? reply({ error: true }, 429) : okJson(WEATHER_FORECAST))));
  await site.loadWeather();
  assert.ok(/The readings from Waterbury-Oxford Airport could not be loaded/.test(els['sum-weather'].innerHTML), 'an HTTP error is an outage');
});

test('one request per source at a time: a slow network cannot pile up overlapping refreshes', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const t = Date.now();
  const net = fakeNet([
    [/^data\.json/, () => gate.then(() => reply(makeRaw(66, new Date(t - 60000))))],
    [/^history\.json/, () => reply(histUpTo(t - 60000, 66))],
  ]);
  const { site } = loadSite(t, net.fetch);
  const a = site.loadData(), b = site.loadData(), c = site.loadData();
  await settle();
  assert.strictEqual(net.count(/^data\.json/), 1, 'one request while the first is outstanding');
  release();
  await Promise.all([a, b, c]);
  await site.loadData();
  assert.strictEqual(net.count(/^data\.json/), 2, 'and the next refresh runs once it is done');
});

test('a request that never answers is abandoned after 20 s, and refreshing works again', async () => {
  const timers = [];
  const hang = (url, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const net = fakeNet([[/^data\.json/, hang]]);
  const { site, els } = loadSite(Date.now(), net.fetch, {
    AbortController, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {},
  });
  const p = site.loadData();
  await settle();
  // Two requests now: the Worker's reading (8 s, refused at once here) and data.json (20 s).
  assert.deepStrictEqual(timers.map(t => t.ms).sort((a, b) => a - b), [8000, 20000], 'a deadline was set on each');
  timers.find(t => t.ms === 20000).fn();
  await p;
  assert.strictEqual(els['error-view'].style.display, 'block', 'the stuck first load ends in the error view');
  site.loadData();
  await settle();
  assert.strictEqual(net.count(/^data\.json/), 2, 'the next refresh is not blocked by the stuck one');
});

test('returning to the tab after more than a minute refreshes everything; a quick glance does not', async () => {
  let t = Date.now();
  const net = fakeNet([
    [/^data\.json/, () => reply(makeRaw(66, new Date(t - 60000)))],
    [/^history\.json/, () => reply(histUpTo(t - 60000, 66))],
    [/api\.open-meteo\.com.*models=/, () => reply(FOG_FX.dry.response)],
    [/api\.open-meteo\.com/, () => reply(WEATHER_FORECAST)],
    [/api\.weather\.gov\/stations\//, () => reply(stationObs(t))],
    [/api\.weather\.gov/, () => reply({ features: [] })],
    [/stageflow/, (u) => reply(riverSeries(t, 3, /observed$/.test(u) ? 'observed' : 'forecast'))],
  ]);
  const { site, els } = loadSite(() => t, net.fetch);
  const counts = () => ['data\\.json', 'forecast\\?latitude=41\\.3685', 'models=', 'alerts/active', 'stageflow/observed', 'stations/KOXC']
    .map(p => net.count(new RegExp(p)));
  els.__fire('window', 'DOMContentLoaded');
  await settle();
  assert.deepStrictEqual(counts(), [1, 1, 1, 1, 1, 1], 'page load fetches every source once');
  const away = async (ms) => {
    els.__document.visibilityState = 'hidden'; els.__fire('document', 'visibilitychange');
    t += ms;
    els.__document.visibilityState = 'visible'; els.__fire('document', 'visibilitychange');
    await settle();
  };
  await away(30000);
  assert.deepStrictEqual(counts(), [1, 1, 1, 1, 1, 1], 'back after 30 s: nothing refetched');
  await away(8 * HOUR);
  assert.deepStrictEqual(counts(), [2, 2, 2, 2, 2, 2], 'back after a night away: everything refreshed');
  els.__fire('window', 'pageshow', { persisted: false });
  await settle();
  assert.deepStrictEqual(counts(), [2, 2, 2, 2, 2, 2], 'an ordinary page show changes nothing');
  els.__fire('window', 'pageshow', { persisted: true });
  await settle();
  assert.deepStrictEqual(counts(), [3, 3, 3, 3, 3, 3], 'restored from the back/forward cache: refreshed');
});

test('data-gap banner: whole minutes (never "6h 60m"), days once it is days, boathouse time', () => {
  const now = etDate('2026-10-03', 7, 0).getTime();
  const gap = (ageMs) => {
    const { site, els } = loadSite(now);
    site.state.lastFetchedAt = new Date(now - ageMs);
    site.updateFreshnessWarnings();
    assert.strictEqual(els['warn-gap'].style.display, 'flex');
    return els['warn-gap-text'].textContent;
  };
  let t = gap(6 * HOUR + 59.6 * 60000);
  assert.ok(/for 7h 0m\./.test(t), t);
  t = gap(6 * HOUR + 59.4 * 60000);
  assert.ok(/for 6h 59m\./.test(t), t);
  t = gap(51 * HOUR);
  assert.ok(/for 2 days 3h\./.test(t), t);
  assert.ok(/Last reading: Oct 1, 4:00(\u202f| )AM EDT\./.test(t), t);
  assert.ok(!/GitHub|Actions/.test(t), 'no developer jargon on the public page');
});

test('delayed-data banner speaks to members, not to the repository owner', () => {
  const now = Date.now();
  const { site, els } = loadSite(now);
  site.state.lastFetchedAt = new Date(now - 50 * 60000);
  site.updateFreshnessWarnings();
  assert.strictEqual(els['warn-stale'].style.display, 'flex');
  assert.ok(/50 minutes ago/.test(els['warn-stale-text'].textContent));
  assert.ok(!/GitHub|Actions tab/.test(els['warn-stale-text'].textContent), els['warn-stale-text'].textContent);
});

test('the chart info bar gives the last reading in boathouse time', async () => {
  const t = etDate('2026-10-03', 6, 30).getTime();
  const net = fakeNet([[/^data\.json/, () => reply(makeRaw(66, new Date(t - 15 * 60000)))], [/^history\.json/, () => reply(histUpTo(t - 15 * 60000, 66))]]);
  const { site, els } = loadSite(t, net.fetch);
  await site.loadData();
  assert.ok(/^Last reading: Oct 3, 6:15(\u202f| )AM EDT \(15 min ago\)$/.test(els['info-last'].textContent), els['info-last'].textContent);
});

test('chart scrubber: the nearest READING, never a gap-break point (it used to throw at every gap)', () => {
  const { site } = loadSite(Date.now());
  const H = HOUR;
  const pts = site.withGapBreaks([{ x: 0, y: 60 }, { x: H, y: 61 }, { x: 30 * H, y: 62 }, { x: 31 * H, y: 63 }]);
  assert.ok(pts.some(p => p.y === null), 'sanity: the gap is broken with null points');
  for (const ts of [H + 1, H + 2, 2 * H, 15 * H, 29.9 * H, 30 * H - 1]) {
    const p = site.nearestReading(pts, ts);
    assert.ok(p && typeof p.y === 'number', `at ${ts / H} h: ${JSON.stringify(p)}`);
  }
  assert.strictEqual(site.nearestReading(pts, H + 1).y, 61);
  assert.strictEqual(site.nearestReading(pts, 30 * H - 1).y, 62);
  assert.strictEqual(site.nearestReading([{ x: 0, y: null }], 0), null, 'nothing to show is null, not a crash');
  assert.strictEqual(site.nearestReading([], 0), null);
});

test('CSV download: UTF-8 marked for Excel, boathouse date in the name, link attached while clicked', () => {
  const now = etDate('2026-10-03', 23, 30).getTime();   // already Oct 4 in UTC
  const { site, els } = loadSite(now);
  site.state.allHistory = site.state.archive = [{ ts: now - 2 * HOUR, tempF: 65.4 }, { ts: now - HOUR, tempF: 65.25 }];
  site.downloadCSV();   // the archive is here: nothing to wait for
  const text = els.__blobParts.join('');
  assert.ok(text.startsWith('\ufeffTimestamp (UTC),Temperature (°F),Temperature (°C)\n'), JSON.stringify(text.slice(0, 60)));
  assert.strictEqual(text.trim().split('\n').length, 3);
  assert.ok(/charset=utf-8/.test(els.__blobType));
  const a = els['__created'];
  assert.strictEqual(a.download, 'NHRC_water_temp_2026-10-03.csv', 'not the UTC date');
  assert.strictEqual(a.clicked, 1);
  assert.ok(a.removed, 'the temporary link is removed afterwards');
});

test('the Refresh button refreshes the whole summary, not just the water reading', () => {
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  const btn = html.match(/<button[^>]*>Refresh<\/button>/);
  assert.ok(btn && /onclick="refreshAll\(\)"/.test(btn[0]), btn && btn[0]);
  const body = html.match(/function refreshAll\(\) \{([\s\S]*?)\n\}/)[1];
  for (const f of ['loadData', 'loadWeather', 'loadRiverData', 'loadCameraSnapshot', 'loadFogOutlook']) {
    assert.ok(new RegExp(f + '\\(\\)').test(body), `refreshAll must call ${f}`);
  }
});

test('fog: a failed refresh keeps the previous outlook for up to 6 hours, then says unavailable', async () => {
  const start = etDate('2026-10-02', 2).getTime();
  let t = start, up = true;
  const net = fakeNet([
    [/models=/, () => up ? reply(FOG_FX.likely_2026_10_02.response) : offline()],
    [/api\.weather\.gov/, () => up ? reply({ features: [] }) : offline()],
  ]);
  const { site, els } = loadSite(() => t, net.fetch);
  site.state.lastTempF = 65.7;
  await site.loadFogOutlook();
  assert.ok(/Fog likely at dawn this morning/.test(els['fog-outlook'].innerHTML), 'sanity');
  up = false; t = start + 30 * 60000;
  await site.loadFogOutlook();
  assert.ok(/Fog likely at dawn this morning/.test(els['fog-outlook'].innerHTML), 'one failed refresh keeps the outlook');
  assert.strictEqual(els['warn-fog'].style.display, 'flex', 'and the banner');
  t = start + 6 * HOUR + 60000;
  await site.loadFogOutlook();
  assert.ok(/Fog outlook unavailable/.test(els['fog-outlook'].innerHTML), 'past 6 hours it is stated as unavailable');
  assert.strictEqual(els['warn-fog'].style.display, 'none');
});

test('fog: an NWS advisory that has ended is not shown as in effect', async () => {
  let t = etDate('2026-10-02', 9, 30).getTime();
  const alerts = { features: [{ properties: { event: 'Dense Fog Advisory', status: 'Actual', messageType: 'Alert',
    ends: new Date(etDate('2026-10-02', 9).getTime()).toISOString(), expires: new Date(etDate('2026-10-02', 10).getTime()).toISOString() } }] };
  const net = fakeNet([[/models=/, () => reply(FOG_FX.dry.response)], [/api\.weather\.gov/, () => reply(alerts)]]);
  const { site, els } = loadSite(() => t, net.fetch);
  await site.loadFogOutlook();
  assert.ok(!/NWS Dense Fog Advisory in effect/.test(els['fog-outlook'].innerHTML), els['fog-outlook'].innerHTML.slice(0, 200));
  t = etDate('2026-10-02', 8, 30).getTime();
  await site.loadFogOutlook();
  assert.ok(/NWS Dense Fog Advisory in effect until 9:00/.test(els['fog-outlook'].innerHTML), 'before its end it is shown');
});

// ═══════════════════════════════════════════════════════════════════════════
section('13d. Boathouse camera on the website');
// ═══════════════════════════════════════════════════════════════════════════

// An image element that loads (or fails) as the test decides.
const imageThat = (ok) => function () {
  const self = this; let src = '';
  Object.defineProperty(self, 'src', { get: () => src,
    set: (v) => { src = v; Promise.resolve().then(() => (ok(v) ? self.onload && self.onload() : self.onerror && self.onerror())); } });
};
// The Worker's answer: the frame, when it was taken, and (from the current
// Worker) which camera took it.
const frameReply = (lastModified, role, name) => Promise.resolve({ ok: true, status: 200,
  headers: { get: (h) => ({ 'last-modified': lastModified, 'x-camera-role': role, 'x-camera-name': name })[h.toLowerCase()] || null },
  blob: () => Promise.resolve({ size: 48213, type: 'image/jpeg' }) });
const camUrl = /nhrc-camera\./;

test('camera: the caption says when the photo was TAKEN, from the Worker\'s Last-Modified', async () => {
  const t = etDate('2026-10-03', 7, 42).getTime();
  const taken = new Date(etDate('2026-10-03', 7, 30).getTime()).toUTCString();
  const net = fakeNet([[camUrl, () => frameReply(taken)]]);
  const { site, els } = loadSite(t, net.fetch, { Image: imageThat(() => true) });
  await site.loadCameraSnapshot();
  const note = els['camera-note'].textContent;
  assert.ok(/taken 7:30(\u202f| )AM EDT \(12 min ago\)/.test(note), note);
  assert.ok(!/60 min/.test(note), 'no more "up to 60 min older" promise');
  assert.ok(/^blob:fake-/.test(els['camera-img'].src), 'shown from the fetched bytes');
  assert.strictEqual(els['camera-card'].style.display, '');
});

test('camera: an old photo says how old - the Worker serves up to 130 minutes', async () => {
  const t = etDate('2026-10-03', 17, 5).getTime();
  const taken = new Date(etDate('2026-10-03', 15, 0).getTime()).toUTCString();
  const { site, els } = loadSite(t, fakeNet([[camUrl, () => frameReply(taken)]]).fetch, { Image: imageThat(() => true) });
  await site.loadCameraSnapshot();
  assert.ok(/taken 3:00(\u202f| )PM EDT \(2 h 5 min ago\)/.test(els['camera-note'].textContent), els['camera-note'].textContent);
});

test('camera: if the fetch route fails, the plain image route still shows the photo, with an honest bound', async () => {
  const t = etDate('2026-10-03', 8, 0).getTime();
  const net = fakeNet([[camUrl, () => Promise.reject(new TypeError('CORS'))]]);
  const { site, els } = loadSite(t, net.fetch, { Image: imageThat((src) => /^https:/.test(src)) });
  await site.loadCameraSnapshot();
  assert.ok(/^https:\/\/nhrc-camera\./.test(els['camera-img'].src), 'the plain URL, cache-busted');
  assert.ok(/[?&]_=\d+$/.test(els['camera-img'].src));
  assert.ok(/can be up to 2 hours older/.test(els['camera-note'].textContent), els['camera-note'].textContent);
});

test('camera: no photo explains itself - at night the backup is asleep by design, by day it is a fault', async () => {
  const msg = async (h, m) => {
    const { site, els } = loadSite(etDate('2026-10-03', h, m).getTime(),
      fakeNet([[camUrl, () => reply({}, 404)]]).fetch);
    await site.loadCameraSnapshot();
    assert.strictEqual(els['camera-img__parent'].style.display, 'none', 'no broken image');
    assert.strictEqual(els['camera-card'].style.display, '', 'but the card stays');
    assert.strictEqual(els['camera-badge'].style.display, 'none');
    return els['camera-note'].textContent;
  };
  for (const [h, m] of [[0, 30], [4, 59], [16, 0], [23, 30]]) {
    const t = await msg(h, m);
    assert.ok(/dock camera is not responding, and the backup camera only runs 5am–4pm/.test(t), `${h}:${m} ${t}`);
  }
  for (const [h, m] of [[5, 0], [9, 0], [15, 59]]) {
    const t = await msg(h, m);
    assert.ok(/the boathouse cameras could not be reached/.test(t), `${h}:${m} ${t}`);
  }
  assert.ok(/water temperature, river level and weather on this page are unaffected/.test(await msg(12, 0)));
});

test('camera: the dock camera\'s photo is captioned as the dock\'s, with no badge', async () => {
  const t = etDate('2026-10-03', 2, 20).getTime();   // around the clock: a 2 AM photo is normal
  const taken = new Date(etDate('2026-10-03', 2, 15).getTime()).toUTCString();
  const { site, els } = loadSite(t, fakeNet([[camUrl, () => frameReply(taken, 'primary', 'Dock Wired')]]).fetch,
    { Image: imageThat(() => true) });
  await site.loadCameraSnapshot();
  assert.ok(/^View from the dock camera, taken 2:15(\u202f| )AM EDT \(5 min ago\)\.$/.test(els['camera-note'].textContent),
    els['camera-note'].textContent);
  assert.strictEqual(els['camera-badge'].style.display, 'none');
});

test('camera: a backup photo is labelled as the backup - on the photo and in the caption', async () => {
  let t = etDate('2026-10-03', 9, 20).getTime(), role = 'backup';
  const net = fakeNet([[camUrl, () => frameReply(new Date(t - 5 * 60000).toUTCString(), role, role === 'backup' ? 'Downstream Lot' : 'Dock Wired')]]);
  const { site, els } = loadSite(() => t, net.fetch, { Image: imageThat(() => true) });
  await site.loadCameraSnapshot();
  const note = els['camera-note'].textContent;
  assert.ok(/^Backup view from the Downstream Lot camera, taken 9:15(\u202f| )AM EDT \(5 min ago\) — the dock camera is not responding\.$/.test(note), note);
  assert.strictEqual(els['camera-badge'].style.display, '', 'the badge is shown');
  assert.strictEqual(els['camera-badge'].textContent, 'Backup view — Downstream Lot');
  // The dock camera answers again: the badge goes.
  role = 'primary'; t += 15 * 60000;
  await site.loadCameraSnapshot();
  assert.strictEqual(els['camera-badge'].style.display, 'none');
  assert.ok(/^View from the dock camera/.test(els['camera-note'].textContent));
});

test('camera: an unknown or missing role is never presented as the dock camera', async () => {
  for (const role of [null, '', 'admin']) {
    const t = etDate('2026-10-03', 9, 20).getTime();
    const { site, els } = loadSite(t, fakeNet([[camUrl, () => frameReply(new Date(t).toUTCString(), role, 'X')]]).fetch,
      { Image: imageThat(() => true) });
    await site.loadCameraSnapshot();
    assert.ok(/^View from the boathouse camera, taken/.test(els['camera-note'].textContent), `${role}: ${els['camera-note'].textContent}`);
    assert.strictEqual(els['camera-badge'].style.display, 'none');
  }
});

test('camera: the title states the around-the-clock cadence, and no daylight window', () => {
  const { site, els } = loadSite(Date.now());
  site.loadCameraSnapshot();
  assert.strictEqual(els['camera-title'].textContent, 'Boathouse Camera — Still Image, Updates every 15 min');
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  assert.ok(!/paused overnight|first photo of the day|returns at 5:00/.test(html), 'no leftovers from the daylight-only camera');
});

test('camera: what the page says about the Pi matches the Pi\'s own defaults', () => {
  // The page describes the Pi's timetable in constants it cannot read from the
  // Pi. In October 2026 the two drifted: the page said "every 5 min" while the
  // Pi ran every 15. Tie them to the service's defaults.
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  const svc = fsT.readFileSync(path.join(__dirname, '..', 'camera', 'snapshot_service.js'), 'utf8');
  const piMinutes = Number(/CAMERA_INTERVAL_MINUTES \|\| (\d+)\)/.exec(svc)[1]);
  const label = /const CAMERA_CADENCE_LABEL = 'every (\d+) min';/.exec(html);
  assert.ok(label, 'CAMERA_CADENCE_LABEL not found');
  assert.strictEqual(Number(label[1]), piMinutes, `page says every ${label[1]} min, the Pi's default is ${piMinutes}`);
  const piStart = Number(/BACKUP_ACTIVE_START_HOUR, (\d+)\)/.exec(svc)[1]);
  const piEnd = Number(/BACKUP_ACTIVE_END_HOUR, (\d+)\)/.exec(svc)[1]);
  assert.strictEqual(Number(/const CAMERA_BACKUP_START_HOUR = (\d+);/.exec(html)[1]), piStart);
  assert.strictEqual(Number(/const CAMERA_BACKUP_END_HOUR = (\d+);/.exec(html)[1]), piEnd);
});

// A camera Worker whose photo changes when the test says so; HEAD and GET
// requests are counted separately.
function cameraWorker(clock) {
  const w = { photoAt: clock() - 60000, role: 'primary', status: 200, heads: 0, gets: 0, headFails: false };
  w.route = [camUrl, (url, opts) => {
    const head = opts && opts.method === 'HEAD';
    if (head) { w.heads++; if (w.headFails) return Promise.reject(new TypeError('CORS')); }
    else w.gets++;
    if (w.status !== 200) return reply({}, w.status);
    return frameReply(new Date(w.photoAt).toUTCString(), w.role, w.role === 'backup' ? 'Downstream Lot' : 'Dock Wired');
  }];
  return w;
}

test('camera: every minute the page asks for a newer photo, and downloads only a changed one', async () => {
  let t = etDate('2026-10-03', 9, 0, ).getTime() + 30000;
  const w = cameraWorker(() => t);
  w.photoAt = etDate('2026-10-03', 9, 0).getTime();
  // With AbortController, as in every browser: the request deadline path is
  // the one that must still send HEAD.
  const { site, els } = loadSite(() => t, fakeNet([w.route]).fetch, { Image: imageThat(() => true), AbortController });
  await site.loadCameraSnapshot();
  assert.deepStrictEqual([w.gets, w.heads], [1, 0]);
  assert.ok(/taken 9:00(\u202f| )AM EDT \(1 min ago\)/.test(els['camera-note'].textContent), els['camera-note'].textContent);
  // Forty-five minutes, a check each minute, a new photo every fifteen.
  for (let minute = 1; minute <= 45; minute++) {
    t += 60000;
    if (minute % 15 === 0) w.photoAt = t - 20000;   // the Pi uploads a little after each slot
    await site.checkCameraForNewPhoto();
  }
  assert.strictEqual(w.heads, 45, 'one small check a minute');
  assert.strictEqual(w.gets, 1 + 3, 'the photo itself only when it changed');
  assert.ok(/\(0 min ago\)|just now/.test(els['camera-note'].textContent), els['camera-note'].textContent);
  // A minute later, with no new photo, only the caption's age moves on.
  t += 60000;
  await site.checkCameraForNewPhoto();
  assert.strictEqual(w.gets, 4);
  assert.ok(/\(1 min ago\)/.test(els['camera-note'].textContent), els['camera-note'].textContent);
});

test('camera: the switch to the backup reaches the page at the next check', async () => {
  let t = etDate('2026-10-03', 9, 30).getTime();
  const w = cameraWorker(() => t);
  const { site, els } = loadSite(() => t, fakeNet([w.route]).fetch, { Image: imageThat(() => true) });
  await site.loadCameraSnapshot();
  assert.strictEqual(els['camera-badge'].style.display, 'none');
  w.role = 'backup'; w.photoAt = t + 30000; t += 60000;
  await site.checkCameraForNewPhoto();
  assert.strictEqual(els['camera-badge'].style.display, '', 'badge shown within the minute');
  assert.ok(/^Backup view from the Downstream Lot camera/.test(els['camera-note'].textContent));
});

test('camera: a photo going stale is noticed at the next check, and its return too', async () => {
  let t = etDate('2026-10-03', 12, 0).getTime();
  const w = cameraWorker(() => t);
  // The plain image route gets the same answer from the Worker as fetch does.
  const { site, els } = loadSite(() => t, fakeNet([w.route]).fetch, { Image: imageThat((src) => /^blob:/.test(src) || w.status === 200) });
  await site.loadCameraSnapshot();
  w.status = 404; t += 60000;
  await site.checkCameraForNewPhoto();
  assert.ok(/could not be reached/.test(els['camera-note'].textContent), els['camera-note'].textContent);
  const gets = w.gets;
  t += 60000;
  await site.checkCameraForNewPhoto();
  assert.strictEqual(w.gets, gets, 'still stale: nothing to download');
  w.status = 200; w.photoAt = t; t += 60000;
  await site.checkCameraForNewPhoto();
  assert.ok(/^View from the dock camera/.test(els['camera-note'].textContent), 'back as soon as there is a photo');
});

test('camera: with an older Worker that cannot be asked, the photo still refreshes every 5 minutes', async () => {
  let t = etDate('2026-10-03', 12, 0).getTime();
  const w = cameraWorker(() => t);
  w.headFails = true;
  const { site } = loadSite(() => t, fakeNet([w.route]).fetch, { Image: imageThat(() => true) });
  await site.loadCameraSnapshot();
  for (let minute = 1; minute <= 10; minute++) { t += 60000; await site.checkCameraForNewPhoto(); }
  assert.strictEqual(w.gets, 3, 'at load, then after 5 and 10 minutes');
});

test('camera: the page runs the check every minute (not a full download every 5)', () => {
  const intervals = [];
  const { site, els } = loadSite(Date.now(), () => new Promise(() => {}),
    { setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; } });
  els.__fire('window', 'DOMContentLoaded');
  const cam = intervals.filter(i => i.fn === site.checkCameraForNewPhoto);
  assert.deepStrictEqual(cam.map(i => i.ms), [60000]);
  assert.ok(!intervals.some(i => i.fn && i.fn.name === 'loadCameraSnapshot'), 'no blind 5-minute re-download');
});

test('camera: each new photo releases the previous one\'s memory', async () => {
  let t = etDate('2026-10-03', 8, 0).getTime();
  const { site, els } = loadSite(() => t, fakeNet([[camUrl, () => frameReply(new Date(t - 60000).toUTCString())]]).fetch,
    { Image: imageThat(() => true) });
  for (let i = 0; i < 5; i++) { await site.loadCameraSnapshot(); t += 5 * 60000; }
  assert.strictEqual(els.__blobs.made, 5);
  assert.strictEqual(els.__blobs.live.size, 1, 'only the photo on screen is kept');
});

test('camera: a photo that fails to decode is released too, and the card says why', async () => {
  const t = etDate('2026-10-03', 9, 0).getTime();
  const { site, els } = loadSite(t, fakeNet([[camUrl, () => frameReply(new Date(t).toUTCString())]]).fetch,
    { Image: imageThat(() => false) });
  await site.loadCameraSnapshot();
  assert.strictEqual(els.__blobs.live.size, 0);
  assert.ok(/could not be reached/.test(els['camera-note'].textContent));
});

test('camera: an image that never settles cannot block later refreshes', async () => {
  const timers = [];
  const net = fakeNet([[camUrl, () => frameReply(new Date().toUTCString())]]);
  const { site } = loadSite(etDate('2026-10-03', 9, 0).getTime(), net.fetch,
    { Image: function () { this.src = ''; }, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return 1; } });
  const p = site.loadCameraSnapshot();
  await settle();
  const safety = timers.find(x => x.ms === 30000);
  assert.ok(safety, 'a 30-second safety timer');
  safety.fn();
  await p;
  site.loadCameraSnapshot();
  await settle();
  assert.strictEqual(net.count(camUrl), 2, 'the next refresh runs');
});

// ═══════════════════════════════════════════════════════════════════════════
section('13d2. Zones change after three mornings in a row on the other side of a line - warmer or colder');
// ═══════════════════════════════════════════════════════════════════════════

// A New York wall-clock time as UTC ms (the same offset rule index.html uses).
function etAt(y, mo, d, h, mi = 0) {
  const noonUTC = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0));
  const nyHourAtNoon = parseInt(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: 'numeric', hour12: false,
  }).format(noonUTC), 10);
  return Date.UTC(y, mo - 1, d, h - (nyHourAtNoon - 12), mi, 0);
}
// Readings at 7 and 9 AM ET on the given mornings: [[y, mo, d, tempF], ...],
// plus any extra [ms, tempF] readings.
function mornings(list, extra = []) {
  const out = [];
  for (const [y, mo, d, t] of list) for (const h of [7, 9]) out.push({ ts: etAt(y, mo, d, h), tempF: t });
  for (const [ts, t] of extra) out.push({ ts, tempF: t });
  return out.sort((a, b) => a.ts - b.ts);
}
// The rules card at a given moment, with a live reading taken 5 minutes earlier.
// One page for all of them, its clock moved to each moment: a page per card
// added half a gigabyte to the suite, too much for four time-travel runs at once.
let cardClock = 0, cardSite = null;
function cardAt(nowMs, history, liveF) {
  cardClock = nowMs;
  if (!cardSite) cardSite = loadSite(() => cardClock);
  const { site, els } = cardSite;
  site.state.allHistory = history;
  site.state.lastTempF = liveF;
  site.state.lastFetchedAt = new Date(nowMs - 5 * 60000);
  site.state.riverLevel = 3;
  site.renderRowingStatus(liveF);
  const grid = els['tiers-grid'].innerHTML;
  const status = (tier, boat) => {
    const block = grid.split('tier-card').filter(b => b.includes(tier))[0];
    return (block.match(new RegExp(boat.replace(/[+/]/g, '\\$&') + '</span>\\s*<span class="boat-status (\\w+-\\w+)"')) || [])[1];
  };
  return { rule: els['rule-banner'].innerHTML, notes: els['rowing-notes'].innerHTML, status, eff: site.getEffectiveLevel(liveF), site };
}
// The email's digest at a moment: its logic loaded once, on a clock moved to
// each moment (the sandbox takes Date when it loads).
let emailClock = 0, emailLogic = null;
function emailAt(nowMs, history, liveF) {
  emailClock = nowMs;
  if (!emailLogic) {
    const RealDate = Date;
    class ClockDate extends RealDate {
      constructor(...a) { if (a.length) super(...a); else super(emailClock); }
      static now() { return emailClock; }
    }
    global.Date = ClockDate;
    try { emailLogic = M.loadSiteLogic(); } finally { global.Date = RealDate; }
  }
  const d = M.computeDigest(emailLogic, { raw: makeRaw(liveF, new Date(nowMs - 5 * 60000)), history },
    { level: 3, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: nowMs }, { available: false }, new Date(nowMs));
  return { d, html: M.renderEmailHtml(d) };
}
function emailZoneAt(nowMs, history, liveF) {
  return emailAt(nowMs, history, liveF).d.zone;
}
const text = (html) => html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
// The banner's title, and the count under it (zoneCount; null when there is none), as text.
const bannerTitle = (html) => text(html.split('<span class="zone-count">')[0]);
const bannerCount = (html) => { const parts = html.split('<span class="zone-count">'); return parts.length > 1 ? text(parts[1]) : null; };
const countText = (c) => (c ? c.lead + c.rest : null);

test('three mornings in a row, every day of the year', () => {
  const { site } = loadSite(Date.now());
  for (let d = 0; d < 366; d++) {
    const ms = etAt(2028, 1, 1, 8) + d * 86400000;
    assert.strictEqual(site.morningsNeeded(new Date(ms)), 3, new Date(ms).toISOString());
  }
});

// The highest reading of each morning, 5-11 AM, from history.json (November 2026).
const NOV = [[2026, 11, 6, 57.16], [2026, 11, 7, 56.66], [2026, 11, 8, 56.03], [2026, 11, 9, 55.4], [2026, 11, 10, 54.93],
  [2026, 11, 11, 55.05], [2026, 11, 12, 54.93], [2026, 11, 13, 54.37], [2026, 11, 14, 53.24], [2026, 11, 15, 54.26],
  [2026, 11, 16, 52.77], [2026, 11, 17, 52.34], [2026, 11, 18, 51.54], [2026, 11, 19, 50.77]];
// November 20, 2026 as the sensor read it: just below 50°F from 6:45 to 8:45 AM.
const NOV20 = [[5, 0, 50.28], [6, 30, 50.03], [6, 45, 49.98], [7, 30, 49.87], [8, 30, 49.91], [8, 45, 49.85], [9, 0, 50], [9, 30, 50.07],
  [10, 45, 50.25], [12, 0, 51.04]].map(([h, mi, t]) => [etAt(2026, 11, 20, h, mi), t]);

test('November 20, 2026: 49.98°F at 6:45 AM and 50.07°F at 9:30 change nothing - Cold Water all day, on the page and in the email', () => {
  for (const [h, mi] of [[6, 50], [8, 30], [9, 31], [12, 5]]) {
    const now = etAt(2026, 11, 20, h, mi);
    const hist = mornings(NOV, NOV20.filter(([ts]) => ts <= now));
    const live = NOV20.filter(([ts]) => ts <= now).pop()[1];
    const c = cardAt(now, hist, live);
    assert.strictEqual(c.eff.zone, 'coldWater', `${h}:${mi} at ${live}°F`);
    assert.strictEqual(bannerTitle(c.rule), 'COLD WATER restrictions apply (water 50–60°F)');
    assert.strictEqual(c.eff.change, null, 'no morning has been below 50°F (this one peaked at 50.28)');
    // The count is said all the same: none yet, and the latest morning it read.
    const count = h < 11
      ? 'Mornings toward a change: 0 of 3. The latest, Thu, Nov 19, was 50.8°F, inside 50–60°F. This morning counts at 11 AM.'
      : 'Mornings toward a change: 0 of 3. The latest, Fri, Nov 20, was 50.3°F, inside 50–60°F.';
    assert.strictEqual(bannerCount(c.rule), count, `${h}:${mi}`);
    assert.ok(!/zone-change/.test(c.notes), 'no list of mornings: none has been below 50°F');
    assert.ok(text(c.notes).includes('Zones change only after three mornings in a row on the other side of 40, 50 or 60°F'), c.notes);
    assert.deepStrictEqual([c.status('Tier 3', '1x / 2-'), c.status('Tier 2', '2x'), c.status('Tier 1', '2x')], ['bs-go', 'bs-go', 'bs-no'], 'the Cold Water tiers');
    const e = emailAt(now, hist, live);
    assert.deepStrictEqual([e.d.zone, countText(e.d.zoneCount)], ['coldWater', count], 'the email agrees, in the same words');
  }
});

test('the count is said every day, as on November 25, 2026: 0 of 3 - and the email at 1 AM says it too', () => {
  // The real mornings of November 20-24, 2026 (history.json): all just above 50°F.
  const late = NOV.concat([[2026, 11, 20, 50.28], [2026, 11, 21, 50.59], [2026, 11, 22, 50.91], [2026, 11, 23, 52.01], [2026, 11, 24, 50.82]]);
  const hist = mornings(late);
  const words = 'Mornings toward a change: 0 of 3. The latest, Tue, Nov 24, was 50.8°F, inside 50–60°F.';
  const night = emailAt(etAt(2026, 11, 25, 1, 5), hist, 50.4);
  assert.strictEqual(countText(night.d.zoneCount), words);
  assert.ok(night.html.includes('<strong>Mornings toward a change: 0 of 3.</strong> The latest, Tue, Nov 24, was 50.8&#176;F, inside 50&#8211;60&#176;F.'),
    'in the zone box, its lead in bold (the email\'s entities)');
  const dawn = cardAt(etAt(2026, 11, 25, 6, 30), hist, 50.2);
  assert.strictEqual(bannerCount(dawn.rule), words + ' This morning counts at 11 AM.');
  const afternoon = cardAt(etAt(2026, 11, 25, 15), hist.concat(mornings([[2026, 11, 25, 51.3]])), 52);
  assert.strictEqual(bannerCount(afternoon.rule), 'Mornings toward a change: 0 of 3. The latest, Wed, Nov 25, was 51.3°F, inside 50–60°F.');
  assert.ok(/<span class="zone-count"><strong>Mornings toward a change: 0 of 3\.<\/strong> The latest/.test(afternoon.rule), afternoon.rule);
});

test('the count on the page: under the title, in the zone\'s colour, smaller and lighter - visible, not taking over the banner', () => {
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  const rule = (sel) => { const m = new RegExp(sel.replace(/[.]/g, '\\.') + '\\{([^}]*)\\}').exec(html); return m ? m[1] : ''; };
  const rem = (css) => Number((/font-size:([\d.]+)rem/.exec(css) || [])[1]);
  const banner = rule('.rule-banner'), count = rule('.rule-banner .zone-count');
  assert.ok(/display:block/.test(count), 'on a line of its own, under the title');
  assert.ok(rem(count) < rem(banner) && rem(count) >= 0.72, `smaller than the title (${rem(banner)}rem), still readable: ${rem(count)}rem`);
  assert.ok(/font-weight:400/.test(count) && /font-weight:600/.test(banner), 'lighter than the title');
  assert.ok(!/color:/.test(count), 'no colour of its own: the zone\'s, already checked for contrast in every theme');
  assert.ok(!/\b(background|border|padding):/.test(count), 'no box of its own inside the banner');
});

test('the water cooling past 50°F: one morning below changes nothing, nor two - the third brings the Four Oar Rule, once it is over', () => {
  const cool = NOV.concat([[2026, 11, 20, 49.5], [2026, 11, 21, 49], [2026, 11, 22, 48.5]]);
  const upTo = (d) => mornings(cool.filter(m => m[2] <= d));
  // One: the 20th, seen at noon.
  const now1 = etAt(2026, 11, 20, 12);
  const c1 = cardAt(now1, upTo(20), 50.4);
  assert.deepStrictEqual([c1.eff.zone, c1.eff.change.direction, c1.eff.change.line, c1.eff.change.count], ['coldWater', 'colder', 50, 1]);
  assert.strictEqual(bannerCount(c1.rule), 'Mornings toward the Four Oar Rule: 1 of 3 below 50°F. It starts after 2 more in a row.');
  assert.strictEqual(countText(c1.site.zoneCount(c1.eff, now1, true)),
    'Mornings toward the Four Oar Rule: 1 of 3 below 50°F (Fri, Nov 20: 49.5°F). It starts after 2 more in a row.', 'with its reading, for the email');
  assert.ok(/class="zone-change"[\s\S]*Colder<\/strong>: the morning below 50°F so far/.test(c1.notes), 'listed on the card, as a caution');
  assert.ok(!text(c1.notes).includes('after 2 more in a row'), 'the list does not repeat the count');
  // Two: the 21st. Still Cold Water - its boats too.
  const now2 = etAt(2026, 11, 21, 12);
  const c2 = cardAt(now2, upTo(21), 50.1);
  assert.deepStrictEqual([c2.eff.zone, c2.eff.change.count], ['coldWater', 2]);
  assert.strictEqual(bannerCount(c2.rule),
    'Mornings toward the Four Oar Rule: 2 of 3 below 50°F. If the next morning is below 50°F too, it starts at 11 AM that day.');
  assert.ok(/Colder<\/strong>: the 2 mornings below 50°F so far[\s\S]*Fri, Nov 20[\s\S]*Sat, Nov 21/.test(c2.notes), 'the mornings, oldest first');
  assert.strictEqual(c2.status('Tier 2', '2x'), 'bs-go');
  const e2 = emailAt(now2, upTo(21), 50.1);
  assert.strictEqual(e2.d.zone, 'coldWater');
  assert.strictEqual(countText(e2.d.zoneCount), countText(c2.site.zoneCount(c2.eff, now2, true)), 'the email says it in the same words');
  assert.strictEqual(countText(e2.d.zoneCount),
    'Mornings toward the Four Oar Rule: 2 of 3 below 50°F (Fri, Nov 20: 49.5°F; Sat, Nov 21: 49.0°F). If the next morning is below 50°F too, it starts at 11 AM that day.');
  assert.ok(text(e2.html).includes('Mornings toward the Four Oar Rule: 2 of 3 below 50&#176;F (Fri, Nov 20: 49.5&#176;F; Sat, Nov 21: 49.0&#176;F).'),
    'in the email itself (its degree signs are entities)');
  // The third morning, still under way at 10 AM: not yet - and the count says it is this one.
  const c3a = cardAt(etAt(2026, 11, 22, 10), mornings(cool), 48.5);
  assert.deepStrictEqual([c3a.eff.zone, c3a.eff.change.count], ['coldWater', 2], 'a morning counts once it is over');
  assert.strictEqual(bannerCount(c3a.rule),
    'Mornings toward the Four Oar Rule: 2 of 3 below 50°F. If this morning is below 50°F too, it starts at 11 AM today.');
  // 11 AM: it is over - the Four Oar Rule, and its boats.
  const now3 = etAt(2026, 11, 22, 11, 5);
  const c3 = cardAt(now3, mornings(cool), 48.6);
  assert.strictEqual(c3.eff.zone, 'fourOar');
  assert.strictEqual(bannerTitle(c3.rule), 'FOUR OAR RULE in effect (water 40–50°F)');
  assert.strictEqual(bannerCount(c3.rule), 'Mornings toward a change: 0 of 3. The latest, Sun, Nov 22, was 48.5°F, inside 40–50°F.', 'the count starts afresh');
  assert.strictEqual(c3.eff.change, null);
  assert.deepStrictEqual([c3.status('Tier 2', '2x'), c3.status('Tier 3', '1x / 2-'), c3.status('Tier 2', '4+ / 4-')], ['bs-no', 'bs-no', 'bs-go']);
  assert.strictEqual(emailAt(now3, mornings(cool), 48.6).d.zone, 'fourOar', 'the email agrees');
});

test('and back past 50°F: a cooler morning in between starts the count again; three in a row at 50°F or more lift the Four Oar Rule', () => {
  const cool = NOV.concat([[2026, 11, 20, 49.5], [2026, 11, 21, 49], [2026, 11, 22, 48.5]]);
  const back = cool.concat([[2026, 11, 23, 50.5], [2026, 11, 24, 49.5], [2026, 11, 25, 50.5], [2026, 11, 26, 51], [2026, 11, 27, 51]]);
  const at = (d, list = back) => cardAt(etAt(2026, 11, d, 12), mornings(list.filter(m => m[2] <= d)), 51);
  const c23 = at(23);
  assert.deepStrictEqual([c23.eff.zone, c23.eff.change.direction, c23.eff.change.count], ['fourOar', 'warmer', 1]);
  assert.strictEqual(countText(c23.site.zoneCount(c23.eff, etAt(2026, 11, 23, 12), true)),
    'Mornings toward Cold Water restrictions: 1 of 3 at 50°F or more (Mon, Nov 23: 50.5°F). The Four Oar Rule lifts after 2 more in a row.');
  assert.ok(!/Colder/.test(c23.notes), 'warmer is not a caution');
  assert.ok(/<strong>Warmer<\/strong>: the morning at 50°F or more so far/.test(c23.notes), c23.notes);
  assert.deepStrictEqual([at(24).eff.zone, at(24).eff.change], ['fourOar', null], 'the 24th was below 50 again: the count starts over');
  assert.strictEqual(bannerCount(at(24).rule), 'Mornings toward a change: 0 of 3. The latest, Tue, Nov 24, was 49.5°F, inside 40–50°F.', 'and says so');
  assert.deepStrictEqual([at(26).eff.zone, at(26).eff.change.count], ['fourOar', 2]);
  assert.strictEqual(bannerCount(at(26).rule),
    'Mornings toward Cold Water restrictions: 2 of 3 at 50°F or more. If the next morning is at 50°F or more too, the Four Oar Rule lifts at 11 AM that day.');
  const c27 = at(27);
  assert.deepStrictEqual([c27.eff.zone, c27.eff.change], ['coldWater', null], 'three in a row from the 25th');
  assert.strictEqual(emailAt(etAt(2026, 11, 27, 12), mornings(back), 51).d.zone, 'coldWater');
});

// The highest morning readings around the Cold Water announcement of October 22, 2026 (history.json).
const OCT = [[2026, 10, 10, 63.53], [2026, 10, 11, 63.24], [2026, 10, 12, 63.82], [2026, 10, 13, 63.14], [2026, 10, 14, 62.74],
  [2026, 10, 15, 62.16], [2026, 10, 16, 62.07], [2026, 10, 17, 62.22], [2026, 10, 18, 59.64], [2026, 10, 19, 60.36],
  [2026, 10, 20, 59.41], [2026, 10, 21, 59.19], [2026, 10, 22, 59.14]];

test('the 60°F line in the fall: Cold Water came on October 22, 2026 at 11 AM - the third morning below 60 in a row', () => {
  // Before: a reading of exactly 60.0°F at 12:39 AM on the 18th brought Cold Water at once.
  const night = cardAt(etAt(2026, 10, 18, 1), mornings(OCT.filter(m => m[2] <= 17), [[etAt(2026, 10, 18, 0, 39), 60]]), 60);
  assert.deepStrictEqual([night.eff.zone, night.eff.change], ['normal', null], 'a night reading moves nothing');
  assert.strictEqual(bannerTitle(night.rule), 'No temperature restrictions (water 60°F or more)');
  assert.strictEqual(bannerCount(night.rule), 'Mornings toward a change: 0 of 3. The latest, Sat, Oct 17, was 62.2°F, at 60°F or more.');
  // The 19th (60.4°F) broke the run of the 18th; the 20th and 21st make two.
  const c22 = cardAt(etAt(2026, 10, 22, 9), mornings(OCT), 59.1);
  assert.deepStrictEqual([c22.eff.zone, c22.eff.change.direction, c22.eff.change.count], ['normal', 'colder', 2]);
  // At 9 AM on the 22nd, the morning that brought Cold Water at 11.
  assert.strictEqual(countText(c22.site.zoneCount(c22.eff, etAt(2026, 10, 22, 9), true)),
    'Mornings toward Cold Water restrictions: 2 of 3 below 60°F (Tue, Oct 20: 59.4°F; Wed, Oct 21: 59.2°F). If this morning is below 60°F too, they start at 11 AM today.');
  const now = etAt(2026, 10, 22, 11, 5);
  const c = cardAt(now, mornings(OCT), 59.2);
  assert.strictEqual(c.eff.zone, 'coldWater');
  assert.strictEqual(bannerTitle(c.rule), 'COLD WATER restrictions apply (water 50–60°F)');
  assert.deepStrictEqual([c.status('Tier 1', '1x / 2-'), c.status('Tier 2', '1x / 2-'), c.status('Tier 2', '2x')], ['bs-no', 'bs-no', 'bs-go']);
  assert.strictEqual(emailAt(now, mornings(OCT), 59.2).d.zone, 'coldWater', 'the email agrees');
  // One warm morning does not lift it, nor two; three in a row do.
  const warm = OCT.concat([[2026, 10, 23, 60.5], [2026, 10, 24, 61], [2026, 10, 25, 60]]);
  assert.deepStrictEqual([cardAt(etAt(2026, 10, 23, 15), mornings(warm.slice(0, -2)), 61.2).eff.zone, cardAt(etAt(2026, 10, 24, 15), mornings(warm.slice(0, -1)), 61.2).eff.zone],
    ['coldWater', 'coldWater']);
  assert.strictEqual(cardAt(etAt(2026, 10, 25, 15), mornings(warm), 61.2).eff.zone, 'normal');
});

// The highest morning readings in May 2026 (history.json): around 59-61°F for two weeks.
const MAY = [[2026, 5, 1, 58.42], [2026, 5, 2, 57.07], [2026, 5, 3, 57.42], [2026, 5, 4, 58.62], [2026, 5, 5, 59.77], [2026, 5, 6, 59.07],
  [2026, 5, 7, 60.85], [2026, 5, 8, 60.08], [2026, 5, 9, 59.52], [2026, 5, 10, 61.75], [2026, 5, 11, 59.32], [2026, 5, 12, 60.66],
  [2026, 5, 13, 61.07], [2026, 5, 14, 58.87], [2026, 5, 15, 60.87], [2026, 5, 16, 64.24], [2026, 5, 17, 63.66]];

test('the 60°F line in the spring: May 2026 went back and forth for two weeks; the restrictions lifted on the 17th at 11 AM', () => {
  for (let d = 8; d <= 16; d++) {
    const c = cardAt(etAt(2026, 5, d, 12), mornings(MAY.filter(m => m[2] <= d)), 61);
    assert.strictEqual(c.eff.zone, 'coldWater', `May ${d}`);
  }
  const c16 = cardAt(etAt(2026, 5, 17, 9), mornings(MAY), 63);
  assert.deepStrictEqual([c16.eff.change.direction, c16.eff.change.count], ['warmer', 2]);
  assert.strictEqual(bannerCount(c16.rule),
    'Mornings toward no temperature restrictions: 2 of 3 at 60°F or more. If this morning is at 60°F or more too, Cold Water restrictions lift at 11 AM today.');
  const c = cardAt(etAt(2026, 5, 17, 11, 5), mornings(MAY), 63.7);
  assert.strictEqual(c.eff.zone, 'normal');
  assert.strictEqual(emailAt(etAt(2026, 5, 17, 11, 5), mornings(MAY), 63.7).d.zone, 'normal');
  // And a cool morning in July does not bring Cold Water back.
  const july = mornings([[2026, 7, 11, 62], [2026, 7, 12, 62], [2026, 7, 13, 62], [2026, 7, 14, 59.5], [2026, 7, 15, 61]]);
  assert.strictEqual(cardAt(etAt(2026, 7, 14, 15), july.filter(h => h.ts < etAt(2026, 7, 15, 0)), 62).eff.zone, 'normal');
});

test('the 40°F line, both ways: Winter Rowing after three mornings below 40, lifted after three at 40 or more', () => {
  const dec = [[2026, 12, 10, 43], [2026, 12, 11, 42], [2026, 12, 12, 41], [2026, 12, 13, 39.5], [2026, 12, 14, 39], [2026, 12, 15, 38.5]];
  const c13 = cardAt(etAt(2026, 12, 13, 12), mornings(dec.slice(0, 4)), 39.5);
  assert.strictEqual(bannerCount(c13.rule), 'Mornings toward Winter Rowing: 1 of 3 below 40°F. It starts after 2 more in a row.');
  const c14 = cardAt(etAt(2026, 12, 14, 12), mornings(dec.slice(0, 5)), 39);
  assert.deepStrictEqual([c14.eff.zone, c14.eff.change.count], ['fourOar', 2]);
  assert.strictEqual(bannerCount(c14.rule),
    'Mornings toward Winter Rowing: 2 of 3 below 40°F. If the next morning is below 40°F too, it starts at 11 AM that day.');
  const c15 = cardAt(etAt(2026, 12, 15, 12), mornings(dec), 38.5);
  assert.strictEqual(c15.eff.zone, 'winter');
  assert.strictEqual(bannerTitle(c15.rule), 'WINTER ROWING in effect (water below 40°F)');
  assert.strictEqual(bannerCount(c15.rule), 'Mornings toward a change: 0 of 3. The latest, Tue, Dec 15, was 38.5°F, below 40°F.');
  assert.strictEqual(c15.status('Tier 3', '4x / 8+'), 'bs-go', 'the Winter Rowing tiers');
  assert.strictEqual(c15.status('Tier 2', '4x / 8+'), 'bs-no');
  const spring = [[2027, 3, 1, 37], [2027, 3, 2, 38], [2027, 3, 3, 38], [2027, 3, 4, 40.5], [2027, 3, 5, 41], [2027, 3, 6, 40]];
  assert.strictEqual(bannerCount(cardAt(etAt(2027, 3, 4, 12), mornings(spring.slice(0, 4)), 40.5).rule),
    'Mornings toward the Four Oar Rule: 1 of 3 at 40°F or more. Winter Rowing lifts after 2 more in a row.');
  const c5 = cardAt(etAt(2027, 3, 5, 12), mornings(spring.slice(0, 5)), 41);
  assert.deepStrictEqual([c5.eff.zone, c5.eff.change.count], ['winter', 2]);
  assert.strictEqual(bannerCount(c5.rule),
    'Mornings toward the Four Oar Rule: 2 of 3 at 40°F or more. If the next morning is at 40°F or more too, Winter Rowing lifts at 11 AM that day.');
  assert.strictEqual(cardAt(etAt(2027, 3, 6, 12), mornings(spring), 40).eff.zone, 'fourOar');
  assert.strictEqual(emailAt(etAt(2027, 3, 6, 12), mornings(spring), 40).d.zone, 'fourOar');
});

test('two lines at once: from 61°F to 48°F, Cold Water after three mornings below 60 - the Four Oar Rule only after three below 50', () => {
  const drop = [[2026, 10, 1, 61], [2026, 10, 2, 61], [2026, 10, 3, 61], [2026, 10, 4, 58], [2026, 10, 5, 48], [2026, 10, 6, 48]];
  const c6 = cardAt(etAt(2026, 10, 6, 12), mornings(drop), 48);
  assert.strictEqual(c6.eff.zone, 'coldWater', 'three below 60 (58, 48, 48), two below 50');
  assert.deepStrictEqual([c6.eff.change.line, c6.eff.change.count], [50, 2]);
  const c7 = cardAt(etAt(2026, 10, 7, 12), mornings(drop.concat([[2026, 10, 7, 47.5]])), 47.5);
  assert.strictEqual(c7.eff.zone, 'fourOar');
  // Straight from 61 to 48: both lines at the third morning.
  const fall = [[2026, 10, 1, 61], [2026, 10, 2, 61], [2026, 10, 3, 61], [2026, 10, 4, 48], [2026, 10, 5, 48], [2026, 10, 6, 48]];
  const c = cardAt(etAt(2026, 10, 5, 12), mornings(fall.slice(0, 5)), 48);
  assert.deepStrictEqual([c.eff.zone, c.eff.change.line, c.eff.change.count], ['normal', 60, 2], 'the change it is heading for is the next one: Cold Water');
  assert.strictEqual(cardAt(etAt(2026, 10, 6, 12), mornings(fall), 48).eff.zone, 'fourOar');
});

test('the reading now never moves the zone - a cold afternoon, a warm one, a morning still under way', () => {
  const settled = mornings([[2026, 9, 1, 65], [2026, 9, 2, 65], [2026, 9, 3, 65]]);
  for (const live of [35, 45, 55, 59.9, 60, 61, 75]) {
    assert.strictEqual(cardAt(etAt(2026, 9, 3, 15), settled.concat([{ ts: etAt(2026, 9, 3, 14, 50), tempF: live }]), live).eff.zone, 'normal', String(live));
  }
  // Two mornings below 60 and the third under way, below 60 since 5 AM: not until 11.
  const two = mornings([[2026, 9, 1, 65], [2026, 9, 2, 65], [2026, 9, 3, 65], [2026, 9, 4, 59], [2026, 9, 5, 59]],
    [[etAt(2026, 9, 6, 5, 15), 58.5], [etAt(2026, 9, 6, 9, 45), 58.8]]);
  assert.strictEqual(cardAt(etAt(2026, 9, 6, 10, 55), two, 58.8).eff.zone, 'normal');
  assert.strictEqual(cardAt(etAt(2026, 9, 6, 11, 0), two, 58.8).eff.zone, 'coldWater', 'at 11:00 the morning is over');
});

test('a day the water flips across the line is one data point, its morning\'s highest reading: 50.1°F in the morning and 49°F that afternoon count as a day at 50 or more', () => {
  // The Safety Handbook as Emre reads it (November 2026): in the spring, water
  // that reaches 50.1°F in the morning and drops to 49 in the afternoon counts
  // as one day towards lifting the Four Oar Rule - however often it flips.
  const flips = (d) => [[6, 0, 49.6], [8, 0, 50.1], [10, 0, 49.8], [14, 0, 49.0], [16, 0, 48.8]]
    .map(([h, mi, t]) => [etAt(2027, 3, d, h, mi), t]);
  const hist = mornings([[2027, 3, 20, 47], [2027, 3, 21, 47], [2027, 3, 22, 47]], [...flips(23), ...flips(24), ...flips(25)]);
  const upTo = (ms) => hist.filter(h => h.ts <= ms);
  const d1 = cardAt(etAt(2027, 3, 23, 15), upTo(etAt(2027, 3, 23, 15)), 49);
  assert.deepStrictEqual([d1.eff.zone, d1.eff.change.direction, d1.eff.change.count], ['fourOar', 'warmer', 1]);
  assert.strictEqual(countText(d1.site.zoneCount(d1.eff, etAt(2027, 3, 23, 15), true)),
    'Mornings toward Cold Water restrictions: 1 of 3 at 50°F or more (Tue, Mar 23: 50.1°F). The Four Oar Rule lifts after 2 more in a row.');
  assert.strictEqual(d1.eff.mornings.filter(mo => mo.ts >= etAt(2027, 3, 23, 0) && mo.ts < etAt(2027, 3, 24, 0)).length, 1,
    'one data point for the day');
  const d3a = cardAt(etAt(2027, 3, 25, 10, 59), upTo(etAt(2027, 3, 25, 10, 59)), 49.8);
  assert.deepStrictEqual([d3a.eff.zone, d3a.eff.change.count], ['fourOar', 2], 'the third morning, not over yet');
  assert.strictEqual(cardAt(etAt(2027, 3, 25, 11, 0), upTo(etAt(2027, 3, 25, 11, 0)), 49.8).eff.zone, 'coldWater',
    'the third such morning lifts it, at 11 AM');
  assert.strictEqual(cardAt(etAt(2027, 3, 25, 15), hist, 49).eff.zone, 'coldWater', 'and it stays lifted that afternoon at 49°F');
  assert.strictEqual(emailZoneAt(etAt(2027, 3, 25, 15), hist, 49), 'coldWater', 'the email agrees');
});

test('the newest reading counts for its morning when the readings do not have it yet (the archive lags it)', () => {
  const now = etAt(2026, 11, 22, 11, 5);
  const hist = mornings([[2026, 11, 17, 52], [2026, 11, 18, 51], [2026, 11, 19, 51], [2026, 11, 20, 49], [2026, 11, 21, 49]]);
  const { site } = loadSite(now);
  site.state.allHistory = hist; site.state.lastTempF = 49.2; site.state.riverLevel = 3;
  site.state.lastFetchedAt = new Date(etAt(2026, 11, 22, 10, 58));
  assert.strictEqual(site.getEffectiveLevel(49.2).zone, 'fourOar', 'the 22nd\'s morning, from the newest reading alone: the third below 50');
  site.state.lastFetchedAt = new Date(etAt(2026, 11, 22, 11, 2));   // after the morning: not part of it
  assert.strictEqual(site.getEffectiveLevel(49.2).zone, 'coldWater');
});

test('rounding to 0.5°F, as before: a morning of 49.75°F counts as 50, 49.74°F as below it; 59.75°F as 60', () => {
  const base = [[2026, 11, 1, 55], [2026, 11, 2, 55], [2026, 11, 3, 55]];
  const z = (t, line) => {
    const c = cardAt(etAt(2026, 11, 6, 12), mornings(base.concat([[2026, 11, 4, t], [2026, 11, 5, t], [2026, 11, 6, t]])), t);
    return c.eff.zone;
  };
  assert.strictEqual(z(49.75), 'coldWater');
  assert.strictEqual(z(49.74), 'fourOar');
  assert.strictEqual(z(59.75), 'normal');
  assert.strictEqual(z(59.74), 'coldWater');
  // A morning that rounds up to the line starts the count - and the words say how it was counted.
  const fourOar = [[2026, 11, 1, 48], [2026, 11, 2, 48], [2026, 11, 3, 48], [2026, 11, 4, 49.8]];
  const c = cardAt(etAt(2026, 11, 4, 12), mornings(fourOar), 49.8);
  assert.deepStrictEqual([c.eff.zone, c.eff.change && c.eff.change.direction, c.eff.change && c.eff.change.count], ['fourOar', 'warmer', 1]);
  assert.strictEqual(countText(c.site.zoneCount(c.eff, etAt(2026, 11, 4, 12), true)),
    'Mornings toward Cold Water restrictions: 1 of 3 at 50°F or more (Wed, Nov 4: 49.8°F, counted as 50.0°F). The Four Oar Rule lifts after 2 more in a row.');
  assert.ok(c.notes.includes('49.8°F, counted as 50.0°F'), 'on the card\'s list too');
  // At the line exactly, nothing to explain.
  const at50 = cardAt(etAt(2026, 11, 4, 12), mornings(fourOar.slice(0, 3).concat([[2026, 11, 4, 50]])), 50);
  const at50Words = countText(at50.site.zoneCount(at50.eff, etAt(2026, 11, 4, 12), true));
  assert.ok(at50Words.includes('(Wed, Nov 4: 50.0°F)'), at50Words);
  // And a morning that rounds up to the zone's own line is inside it - said so, with no count.
  const cold = cardAt(etAt(2026, 11, 4, 12), mornings(base.concat([[2026, 11, 4, 49.8]])), 49.8);
  assert.strictEqual(bannerCount(cold.rule), 'Mornings toward a change: 0 of 3. The latest, Wed, Nov 4, was 49.8°F, counted as 50.0°F, inside 50–60°F.');
});

test('a morning with no readings is passed over: it neither continues nor breaks a run', () => {
  const list = [[2026, 11, 1, 55], [2026, 11, 2, 55], [2026, 11, 3, 55], [2026, 11, 4, 49], [2026, 11, 6, 49], [2026, 11, 8, 49]];
  const c = cardAt(etAt(2026, 11, 8, 12), mornings(list), 49);
  assert.strictEqual(c.eff.zone, 'fourOar', 'three below 50, with gaps on the 5th and 7th');
  const broken = cardAt(etAt(2026, 11, 8, 12), mornings([[2026, 11, 1, 55], [2026, 11, 2, 55], [2026, 11, 3, 55], [2026, 11, 4, 49], [2026, 11, 6, 51], [2026, 11, 8, 49]]), 49);
  assert.deepStrictEqual([broken.eff.zone, broken.eff.change.count], ['coldWater', 1], 'a warm morning in between does break it');
});

test('mornings back and forth across a line for two weeks: the stricter zone, and the card says why', () => {
  const list = [];
  for (let d = 1; d <= 15; d++) list.push([2026, 11, d, d % 2 ? 49 : 51]);
  const c = cardAt(etAt(2026, 11, 15, 12), mornings(list), 49);
  assert.deepStrictEqual([c.eff.zone, c.eff.unsettled], ['fourOar', 50]);
  assert.strictEqual(bannerTitle(c.rule), 'FOUR OAR RULE in effect — no three mornings in a row on one side of 50°F');
  assert.ok(text(c.notes).includes('The mornings have gone back and forth across 50°F, with no three in a row on one side of it in the last 15 days, so the stricter rules apply.'), c.notes);
  assert.strictEqual(emailAt(etAt(2026, 11, 15, 12), mornings(list), 49).d.zone, 'fourOar', 'the email agrees');
  // The count still says where things stand: three in a row on one side is what settles it.
  assert.strictEqual(bannerCount(c.rule), 'Mornings toward a change: 0 of 3. The latest, Sun, Nov 15, was 49.0°F, inside 40–50°F.');
  const warm = cardAt(etAt(2026, 11, 16, 12), mornings(list.concat([[2026, 11, 16, 51]])), 51);
  assert.strictEqual(bannerCount(warm.rule), 'Mornings toward Cold Water restrictions: 1 of 3 at 50°F or more. The Four Oar Rule lifts after 2 more in a row.');
});

test('with fewer than three mornings with readings, the card says it cannot confirm the zone: Winter Rowing', () => {
  const now = etAt(2026, 10, 20, 15, 0);
  for (const hist of [[{ ts: etAt(2026, 10, 20, 13, 0), tempF: 62 }], mornings([[2026, 10, 19, 62], [2026, 10, 20, 62]])]) {
    const c = cardAt(now, hist, 62);
    assert.deepStrictEqual([c.eff.zone, c.eff.insufficient], ['winter', true]);
    assert.strictEqual(text(c.rule), 'WINTER ROWING in effect — too few mornings with readings');
    assert.ok(c.notes.includes('<strong>Fewer than 3 mornings (5–11 AM ET) have readings</strong>'), c.notes);
    assert.strictEqual(c.site.zoneCount(c.eff, now, true), null, 'no count towards a change it cannot see');
    assert.strictEqual(bannerCount(c.rule), null);
    assert.strictEqual(emailAt(now, hist, 62).d.zoneCount, null, 'nor in the email');
  }
});

test('the morning window, for "this morning counts at 11 AM": from 5:00 to 10:59, on daylight-saving days too', () => {
  const { site } = loadSite(Date.now());
  for (const [y, mo, d] of [[2026, 11, 25], [2026, 11, 1], [2027, 3, 14], [2026, 7, 4]]) {
    const at = (h, mi) => site.inMorningWindow(etAt(y, mo, d, h, mi));
    assert.deepStrictEqual([at(4, 59), at(5, 0), at(8, 0), at(10, 59), at(11, 0), at(23, 0)], [false, true, true, true, false, false], `${y}-${mo}-${d}`);
  }
});

test('every count the rules can give reads as a count of rules - never a go-ahead, every zone, either way', () => {
  const zones = { winter: 38, fourOar: 45, coldWater: 55, normal: 65 };
  const lines = { winter: [40], fourOar: [40, 50], coldWater: [50, 60], normal: [60] };
  const seen = new Set();
  for (const [zone, t] of Object.entries(zones)) {
    for (const line of lines[zone]) {
      for (const n of [0, 1, 2]) {
        const other = line > t ? line + 0.5 : line - 1;
        const list = [[2026, 11, 1, t], [2026, 11, 2, t], [2026, 11, 3, t]];
        for (let k = 0; k < n; k++) list.push([2026, 11, 4 + k, other]);
        // The day after the last of those mornings: at 1 AM (the email), in the morning, in the afternoon.
        for (const [h, mi] of [[1, 5], [8, 0], [15, 0]]) {
          const now = etAt(2026, 11, 4 + n, h, mi);
          const c = cardAt(now, mornings(list), t);
          assert.strictEqual(c.eff.change ? c.eff.change.count : 0, n, `${zone} ${line} ${n} ${h}:${mi}`);
          const words = bannerCount(c.rule);
          assert.ok(words && /^Mornings toward /.test(words), `${zone} ${line} ${n} ${h}:${mi}: ${words}`);
          assert.ok(!GO_AHEAD.test(words) && !/\b(safe|clear|go-ahead|good)\b/i.test(words), words);
          seen.add(words.replace(/\d+\.\d°F|[A-Z][a-z]{2}, [A-Z][a-z]{2} \d+/g, '#'));
        }
      }
    }
  }
  assert.ok(seen.size >= 12, `the counts differ by zone, line and morning: ${seen.size}`);
});

// ═══════════════════════════════════════════════════════════════════════════
section('13d3. No daily email during Winter Rowing - confirmed by three mornings below 40°F, or by the Committee');
// ═══════════════════════════════════════════════════════════════════════════
//
// Safety Committee, 25 November 2026: the email goes out every day of the
// year except while Winter Rowing is confirmed, and the night after it starts
// a last one says so. Until then it ran from March 15 to November 15, and
// from November 16, 2026 sent nothing while Cold Water restrictions applied.

// The real mornings of November 20-24, 2026 (history.json) after NOV, then a
// cooling into December as the water may well go: the Four Oar Rule from
// November 27, below 40°F from December 7, Winter Rowing from the 9th at 11 AM.
const TO_WINTER = NOV.concat([[2026, 11, 20, 50.28], [2026, 11, 21, 50.59], [2026, 11, 22, 50.91], [2026, 11, 23, 52.01], [2026, 11, 24, 50.82],
  [2026, 11, 25, 49.6], [2026, 11, 26, 49.1], [2026, 11, 27, 48.4], [2026, 11, 28, 47.2], [2026, 11, 29, 46.0], [2026, 11, 30, 45.1],
  [2026, 12, 1, 44.0], [2026, 12, 2, 43.2], [2026, 12, 3, 42.5], [2026, 12, 4, 41.6], [2026, 12, 5, 40.8], [2026, 12, 6, 40.2],
  [2026, 12, 7, 39.6], [2026, 12, 8, 39.1], [2026, 12, 9, 38.4], [2026, 12, 10, 38.0], [2026, 12, 11, 37.6]]);
// Mornings for `n` days from `from` ([y, mo, d]), at `temps` in turn.
function dailyList(from, n, ...temps) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(from[0], from[1] - 1, from[2] + i));
    out.push([d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), temps[i % temps.length]]);
  }
  return out;
}
// The email at a moment, from the readings of these mornings up to then.
function emailOn(nowMs, list) {
  const hist = mornings(list).filter(h => h.ts <= nowMs);
  const e = emailAt(nowMs, hist, hist.length ? hist[hist.length - 1].tempF : 50);
  return Object.assign(e, { subject: M.renderSubject(e.d, new Date(nowMs)) });
}
const LAST_WORDS = 'This is the last daily email until Winter Rowing ends. The emails pause during Winter Rowing and start again once it lifts. roworno.com stays up to date.';
const RIVER_OK = { level: 3, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() };

test('every night of the year but Winter Rowing\'s - no dates: from November 16, 2026, Cold Water and the Four Oar Rule, the report goes out again', () => {
  for (let d = 16; d <= 39; d++) {   // November 16 to December 9
    const now = etAt(2026, 11, d, 1, 5);
    const e = emailOn(now, TO_WINTER);
    assert.strictEqual(e.d.pause.state, 'send', `${new Date(now).toISOString()} (${e.d.zone}): ${e.d.pause.why}`);
    assert.ok(!/last email/.test(e.subject) && !text(e.html).includes('last daily email'), e.subject);
  }
  // Summer, fall, spring: the report, whatever the date.
  for (const [y, mo, d, t] of [[2026, 7, 15, 75], [2026, 10, 1, 62], [2027, 3, 15, 41], [2027, 1, 20, 42]]) {
    const e = emailOn(etAt(y, mo, d, 1, 5), dailyList([y, mo, d - 6], 6, t));
    assert.strictEqual(e.d.pause.state, 'send', `${y}-${mo}-${d} at ${t}°F: ${e.d.pause.why}`);
  }
  // And Winter Rowing in March: none - March 15 is no longer a start.
  assert.strictEqual(emailOn(etAt(2027, 3, 15, 1, 5), dailyList([2027, 3, 1], 14, 37)).d.pause.state, 'paused');
});

test('the night after Winter Rowing starts: one last email, which says so in its zone box and its subject - then none', () => {
  const d8 = emailOn(etAt(2026, 12, 8, 1, 5), TO_WINTER);
  assert.deepStrictEqual([d8.d.zone, d8.d.pause.state], ['fourOar', 'send']);
  assert.strictEqual(countText(d8.d.zoneCount), 'Mornings toward Winter Rowing: 1 of 3 below 40°F (Mon, Dec 7: 39.6°F). It starts after 2 more in a row.');
  const d9 = emailOn(etAt(2026, 12, 9, 1, 5), TO_WINTER);
  assert.deepStrictEqual([d9.d.zone, d9.d.pause.state], ['fourOar', 'send']);
  assert.strictEqual(countText(d9.d.zoneCount),
    'Mornings toward Winter Rowing: 2 of 3 below 40°F (Mon, Dec 7: 39.6°F; Tue, Dec 8: 39.1°F). If the next morning is below 40°F too, it starts at 11 AM that day.');
  // December 9 at 11 AM: the third morning below 40°F is over - Winter Rowing.
  const c9 = cardAt(etAt(2026, 12, 9, 11, 5), mornings(TO_WINTER).filter(h => h.ts <= etAt(2026, 12, 9, 11, 5)), 38.4);
  assert.strictEqual(c9.eff.zone, 'winter');
  for (const [h, mi] of [[1, 5], [4, 55]]) {   // on time, and as late as the job sends
    const d10 = emailOn(etAt(2026, 12, 10, h, mi), TO_WINTER);
    assert.deepStrictEqual([d10.d.zone, d10.d.pause.state], ['winter', 'last'], `${h}:${mi}: ${d10.d.pause.why}`);
    assert.ok(text(d10.html).includes(LAST_WORDS), 'said in the zone box');
    assert.ok(d10.html.includes(`<strong>${LAST_WORDS.split('. ')[0]}.</strong>`), 'its first words in bold');
    assert.ok(d10.subject.endsWith(' - last email'), d10.subject);
    assert.ok(/^NHRC Dec 10 - Winter Rowing - /.test(d10.subject), d10.subject);
  }
  // Its subject keeps to the 78 characters of every subject - at the river
  // levels that test checks, a high river ("+ high river") the longest.
  const e = emailOn(etAt(2026, 12, 10, 1, 5), TO_WINTER);
  for (const level of [5, 11.5, 13]) {
    const s = M.renderSubject(Object.assign({}, e.d, { river: Object.assign({}, e.d.river, { level }) }), new Date(etAt(2026, 12, 10, 1, 5)));
    assert.ok(s.length <= 78 && s.endsWith(' - last email'), `${level} ft, ${s.length}: ${s}`);
  }
  for (const d of [11, 12]) {
    const e = emailOn(etAt(2026, 12, d, 1, 5), TO_WINTER);
    assert.deepStrictEqual([e.d.zone, e.d.pause.state], ['winter', 'paused'], `Dec ${d}: ${e.d.pause.why}`);
    assert.strictEqual(e.d.pause.why, 'Winter Rowing is in effect (three mornings in a row below 40°F): the daily email is paused until it ends.');
    assert.ok(!text(e.html).includes('last daily email') && !/last email/.test(e.subject), 'a preview made meanwhile does not say it is the last');
  }
});

test('Winter Rowing lifts after three mornings at 40°F or more: the emails start again that night', () => {
  const winter = TO_WINTER.concat(dailyList([2026, 12, 12], 95, 36.5), [[2027, 3, 17, 40.4], [2027, 3, 18, 41.2], [2027, 3, 19, 41.9]]);
  assert.strictEqual(emailOn(etAt(2027, 1, 20, 1, 5), winter).d.pause.state, 'paused', 'all winter');
  const m19 = emailOn(etAt(2027, 3, 19, 1, 5), winter);
  assert.deepStrictEqual([m19.d.zone, m19.d.pause.state], ['winter', 'paused'], 'two mornings at 40°F or more: not yet');
  assert.strictEqual(countText(m19.d.zoneCount),
    'Mornings toward the Four Oar Rule: 2 of 3 at 40°F or more (Wed, Mar 17: 40.4°F; Thu, Mar 18: 41.2°F). If the next morning is at 40°F or more too, Winter Rowing lifts at 11 AM that day.');
  const m20 = emailOn(etAt(2027, 3, 20, 1, 5), winter);
  assert.deepStrictEqual([m20.d.zone, m20.d.pause.state], ['fourOar', 'send'], 'the third, on the 19th: the Four Oar Rule, and the email');
  assert.ok(!text(m20.html).includes('last daily email'));
});

test('a sensor taken out for the winter: Winter Rowing stays confirmed and the email paused - while the page says too few mornings', () => {
  // Readings to December 11, 2026, then none.
  for (const [y, mo, d] of [[2026, 12, 30], [2027, 2, 10], [2027, 11, 30]]) {
    const e = emailOn(etAt(y, mo, d, 1, 5), TO_WINTER);
    assert.deepStrictEqual([e.d.zone, e.d.pause.state], ['winter', 'paused'], `${y}-${mo}-${d}: ${e.d.pause.why}`);
    assert.strictEqual(e.d.zoneCount, null, 'too few mornings to count');
  }
  assert.strictEqual(text(cardAt(etAt(2027, 2, 10, 12), mornings(TO_WINTER), 37.6).rule), 'WINTER ROWING in effect — too few mornings with readings');
  // Over a year on, with still none, nothing is confirmed: the email goes out again, and says Winter Rowing applies.
  const e = emailOn(etAt(2027, 12, 12, 1, 5), TO_WINTER);
  assert.deepStrictEqual([e.d.zone, e.d.pause.state], ['winter', 'send'], e.d.pause.why);
});

test('a sensor that fails in the fall does not stop the email: Winter Rowing on the page for want of readings is not confirmed', () => {
  const toNov24 = TO_WINTER.filter(m => m[1] === 11 && m[2] <= 24);
  const e = emailOn(etAt(2026, 12, 12, 1, 5), toNov24);
  assert.deepStrictEqual([e.d.zone, e.d.pause.state], ['winter', 'send'], e.d.pause.why);
  assert.strictEqual(e.d.zoneLabel, 'Winter Rowing in effect', 'the email says Winter Rowing, as the page does');
  assert.strictEqual(text(cardAt(etAt(2026, 12, 12, 12), mornings(toNov24), 50).rule), 'WINTER ROWING in effect — too few mornings with readings');
});

test('mornings back and forth across 40°F: after the Four Oar Rule the email goes on; after Winter Rowing it stays paused', () => {
  // From the Four Oar Rule (to December 5), then 39 and 41 in turn for 18 days.
  const fromFourOar = TO_WINTER.filter(m => m[1] === 11 || m[2] <= 5).concat(dailyList([2026, 12, 6], 18, 39, 41));
  const a = emailOn(etAt(2026, 12, 24, 1, 5), fromFourOar);
  assert.deepStrictEqual([a.d.zone, a.d.pause.state], ['winter', 'send'], `the stricter zone, not confirmed: ${a.d.pause.why}`);
  assert.strictEqual(bannerTitle(cardAt(etAt(2026, 12, 24, 12), mornings(fromFourOar), 40).rule), 'WINTER ROWING in effect — no three mornings in a row on one side of 40°F');
  // From Winter Rowing (to December 11), then 41 and 39 in turn.
  const fromWinter = TO_WINTER.concat(dailyList([2026, 12, 12], 18, 41, 39));
  const b = emailOn(etAt(2026, 12, 30, 1, 5), fromWinter);
  assert.deepStrictEqual([b.d.zone, b.d.pause.state], ['winter', 'paused'], b.d.pause.why);
});

test('set by the Safety Committee: Winter Rowing pauses the email, with no last one (it cannot tell when it was set); any other zone does not', () => {
  const tmp = path.join(require('os').tmpdir(), `nhrc_pause_override_${process.pid}.html`);
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  const now = etAt(2026, 12, 21, 1, 5);
  const cold = mornings(TO_WINTER.concat(dailyList([2026, 12, 12], 9, 36))).filter(h => h.ts <= now);
  const summer = mornings(dailyList([2026, 7, 10], 5, 75));
  try {
    for (const [zone, hist, want] of [['winter', summer, 'paused'], ['winter', cold, 'paused'], ['fourOar', cold, 'send'], ['coldWater', cold, 'send'], ['normal', cold, 'send']]) {
      fsT.writeFileSync(tmp, html.replace('const ZONE_OVERRIDE = null;', `const ZONE_OVERRIDE = '${zone}';`));
      const L = M.loadSiteLogic(tmp);
      const d = M.computeDigest(L, { raw: makeRaw(36, new Date(now - 300000)), history: hist }, RIVER_OK, { available: false }, new Date(now));
      assert.strictEqual(d.pause.state, want, `${zone}: ${d.pause.why}`);
      if (want === 'paused') assert.strictEqual(d.pause.why, 'Winter Rowing is in effect (set by the Safety Committee): the daily email is paused until it ends.');
    }
  } finally { fsT.unlinkSync(tmp); }
});

test('pauseFor: should the rules ever say Winter Rowing is confirmed while the zone is not, the report goes out; "last" looks back a day', () => {
  const since = (fromMs) => ({ winterRowingConfirmed: (hist, ms) => ms >= fromMs });
  const now = Date.UTC(2026, 11, 10, 6, 5);
  for (const zone of ['fourOar', 'coldWater', 'normal']) {
    const p = M.pauseFor(since(0), { zone, override: false }, [], now);
    assert.strictEqual(p.state, 'send', `${zone}: ${p.why}`);
    assert.ok(/looks confirmed but the zone is/.test(p.why), p.why);
  }
  const winter = { zone: 'winter', override: false };
  assert.strictEqual(M.pauseFor(since(now + 1), winter, [], now).state, 'send', 'not confirmed');
  assert.strictEqual(M.pauseFor(since(now - 3600000), winter, [], now).state, 'last', 'confirmed an hour ago');
  assert.strictEqual(M.pauseFor(since(now - 86399000), winter, [], now).state, 'last', 'confirmed a day ago less a second');
  assert.strictEqual(M.pauseFor(since(now - 86400000), winter, [], now).state, 'paused', 'confirmed at last night\'s send');
  assert.strictEqual(M.pauseFor(since(now - 3600000), { zone: 'winter', override: true }, [], now).state, 'paused', 'the Committee: no last one');
});

test('daily_email.js --due says one word - send, last or paused - and why; --send sends nothing while paused, and --force does', () => {
  const { spawnSync } = require('child_process');
  const dir = fsT.mkdtempSync(path.join(require('os').tmpdir(), 'nhrc-due-'));
  try {
    fsT.mkdirSync(path.join(dir, 'scripts'));
    fsT.copyFileSync(path.join(__dirname, 'daily_email.js'), path.join(dir, 'scripts', 'daily_email.js'));
    fsT.copyFileSync(INDEX_PATH, path.join(dir, 'index.html'));
    // No network: every request fails, and each is noted - a send's subject too.
    const calls = path.join(dir, 'calls.log');
    fsT.writeFileSync(path.join(dir, 'nonet.js'), `globalThis.fetch = async (url, o) => {
      const body = o && o.body ? (() => { try { return JSON.parse(o.body).subject || ''; } catch (e) { return ''; } })() : '';
      require('fs').appendFileSync(${JSON.stringify(calls)}, ((o && o.method) || 'GET') + ' ' + String(url) + ' ' + body + '\\n');
      throw new TypeError('fetch failed (no network in tests)');
    };`);
    const run = (iso, args) => {
      const nowMs = Date.parse(iso);
      const hist = mornings(TO_WINTER).filter(h => h.ts <= nowMs);
      fsT.writeFileSync(path.join(dir, 'history.json'), JSON.stringify(hist.map(h => ({ ts: new Date(h.ts).toISOString(), tempF: h.tempF }))));
      fsT.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(makeRaw(hist[hist.length - 1].tempF, new Date(nowMs - 300000))));
      try { fsT.unlinkSync(calls); } catch (e) { /* none yet */ }
      const env = Object.assign({}, process.env, { FAKE_NOW: iso, FAKE_OFFSET_MS: '', BUTTONDOWN_API_KEY: 'test-key' });
      const r = spawnSync(process.execPath, ['-r', path.join(__dirname, 'fakenow.js'), '-r', path.join(dir, 'nonet.js'),
        path.join(dir, 'scripts', 'daily_email.js'), ...args], { encoding: 'utf8', env, timeout: 90000 });
      return Object.assign(r, { calls: fsT.existsSync(calls) ? fsT.readFileSync(calls, 'utf8') : '' });
    };
    // 1:05 AM EST on November 25, December 10 and December 11, 2026.
    for (const [iso, want, why] of [['2026-11-25T06:05:00Z', 'send', /^Winter Rowing is not confirmed \(Cold Water restrictions apply\): the report is due\.$/m],
      ['2026-12-10T06:05:00Z', 'last', /^Winter Rowing started \(three mornings in a row below 40°F\): tonight's report goes out, the last until it ends, and says so\.$/m],
      ['2026-12-11T06:05:00Z', 'paused', /^Winter Rowing is in effect \(three mornings in a row below 40°F\): the daily email is paused until it ends\.$/m]]) {
      const r = run(iso, ['--due']);
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(r.stdout, `${want}\n`, `${iso}: one word, alone on stdout`);
      assert.ok(why.test(r.stderr), `${iso}: ${r.stderr}`);
      assert.ok(!/buttondown/i.test(r.calls), 'asks Buttondown nothing');
    }
    let r = run('2026-12-11T06:05:00Z', ['--send']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.ok(/the daily email is paused until it ends\. Nothing sent\./.test(r.stdout), r.stdout);
    assert.ok(!/buttondown/i.test(r.calls), `nothing asked of Buttondown, nothing sent: ${r.calls}`);
    r = run('2026-12-11T06:05:00Z', ['--send', '--force']);
    assert.ok(/^POST https:\/\/api\.buttondown\.com\/v1\/emails NHRC Dec 11 - Winter Rowing - /m.test(r.calls), `--force sends: ${r.calls}`);
    r = run('2026-12-10T06:05:00Z', ['--send']);
    assert.ok(/^POST https:\/\/api\.buttondown\.com\/v1\/emails NHRC Dec 10 - Winter Rowing - .* - last email$/m.test(r.calls), `the last one goes: ${r.calls}`);
  } finally { fsT.rmSync(dir, { recursive: true, force: true }); }
});

// The email job's steps, as [name, text].
function emailJobSteps() {
  const wf = fsT.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'daily_email.yml'), 'utf8');
  return { wf, steps: wf.split(/\n(?=      - name: )/).slice(1).map(s => [/^ {6}- name: (.*)/.exec(s)[1].trim(), s]) };
}
const DUE_STEP = 'Is a report due tonight? (none during Winter Rowing)';

test('the email job asks "is a report due?" before its tests: a clear "paused" skips the tests, the build, the send and the notice', () => {
  const { wf, steps } = emailJobSteps();
  const names = steps.map(([n]) => n);
  const step = (n) => ((steps.find(([x]) => x === n) || [])[1] || '').replace(/\s+/g, ' ');
  const i = (n) => names.indexOf(n);
  assert.ok(i('Get the readings made while this job waited') < i(DUE_STEP) && i(DUE_STEP) < i('Run test suite'), names.join(' | '));
  assert.ok(step(DUE_STEP).includes("id: due if: steps.gate.outputs.proceed == 'true'"), step(DUE_STEP));
  const skip = "(steps.due.outputs.paused != 'true' || steps.mode.outputs.nightly != 'true')";
  for (const n of ['Run test suite', 'Build email (dry run preview)', 'Send via Buttondown']) assert.ok(step(n).includes(skip), `${n}: ${step(n)}`);
  assert.ok(step('No report today - tell the subscribers instead').includes("steps.due.outputs.paused != 'true' &&"), 'never a notice while paused - nor on a run by hand');
  assert.ok(step('Send via Buttondown').includes('FORCE: ${{ steps.mode.outputs.force }} run: | if [ "$FORCE" = "true" ]; then node scripts/daily_email.js --send --force'), step('Send via Buttondown'));
  assert.ok(/\n {6}force_during_pause:\n {8}description: 'Send even while Winter Rowing pauses the email'\n/.test(wf));
  assert.ok(!/force_off_season|rowing season|off-season/i.test(wf), 'no word of the old season');
});

test('the due step itself: "paused" only on a clear "paused" - send, last, nonsense, nothing or a crash let the report go ahead, and it never fails the job', () => {
  const { spawnSync } = require('child_process');
  const { steps } = emailJobSteps();
  const s = (steps.find(([x]) => x === DUE_STEP) || [])[1] || '';
  const body = /\n {8}run: \|\n((?: {10}.*\n?)+)/.exec(s)[1].replace(/^ {10}/gm, '');
  const dir = fsT.mkdtempSync(path.join(require('os').tmpdir(), 'nhrc-due-step-'));
  try {
    fsT.mkdirSync(path.join(dir, 'bin'));
    fsT.writeFileSync(path.join(dir, 'bin', 'node'), '#!/bin/sh\n[ -n "$FAKE_OUT" ] && printf \'%s\\n\' "$FAKE_OUT"\nexit "$FAKE_CODE"\n', { mode: 0o755 });
    for (const [out, code, want] of [['paused', 0, 'true'], ['send', 0, 'false'], ['last', 0, 'false'], ['Paused', 0, 'false'], ['paused now', 0, 'false'],
      ['', 0, 'false'], ['paused', 1, 'false'], ['', 1, 'false'], ['a note\npaused', 0, 'true']]) {
      const output = path.join(dir, 'output');
      fsT.writeFileSync(output, '');
      // As GitHub runs a step: bash -e with pipefail.
      const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', body],
        { encoding: 'utf8', env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, GITHUB_OUTPUT: output, FAKE_OUT: out, FAKE_CODE: String(code) } });
      assert.strictEqual(r.status, 0, `${JSON.stringify(out)} exit ${code}: the step failed: ${r.stderr}`);
      assert.strictEqual(fsT.readFileSync(output, 'utf8'), `paused=${want}\n`, `${JSON.stringify(out)} exit ${code}`);
    }
  } finally { fsT.rmSync(dir, { recursive: true, force: true }); }
});

// ═══════════════════════════════════════════════════════════════════════════
section('13d4. Who starts the email: the Worker at 1 AM, the schedule as a backup');
// ═══════════════════════════════════════════════════════════════════════════
//
// From 23 to 27 November 2026 GitHub started the first scheduled run of each
// night 7 to 9.5 hours late, so the Cloudflare Worker starts the job at 1 AM
// with the input "nightly". Its run must be the nightly send - taken for a run
// by hand, with "dry run" at its default, it would send nothing.

const MODE_STEP = 'The nightly send, or a run by hand?';
const NOTICE_STEP = 'No report today - tell the subscribers instead';

/** A step of the email job: its id, `if:` (folded onto one line), env, and script. */
function stepParts(text) {
  const one = (re) => { const m = re.exec(text); return m ? m[1] : null; };
  const folded = one(/\n {8}if: >-\n((?: {10}.*\n)+)/);
  const env = {};
  for (const l of (one(/\n {8}env:\n((?: {10}.*\n)+)/) || '').split('\n').filter(Boolean)) {
    const m = /^ {10}([A-Z_]+): (.*)$/.exec(l);
    assert.ok(m, `an env line the stand-in does not know: ${l}`);
    env[m[1]] = m[2];
  }
  const run = one(/\n {8}run: \|\n((?:(?: {10}.*)?\n?)+)/);
  return { id: one(/\n {8}id: (\S+)\n/), if: folded ? folded.replace(/\s+/g, ' ').trim() : one(/\n {8}if: (?!>-)(.+)\n/),
    env, run: run === null ? null : run.replace(/^ {10}/gm, '') };
}

/** A `${{ }}` reference as GitHub gives it: the value, or '' where there is none. */
function ghValue(ref, ctx) {
  let m;
  if (ref === 'github.event_name') return ctx.event;
  if ((m = /^github\.event\.inputs\.(\w+)$/.exec(ref))) return ctx.inputs[m[1]] === undefined ? '' : String(ctx.inputs[m[1]]);
  if ((m = /^steps\.(\w+)\.outputs\.(\w+)$/.exec(ref))) return (ctx.outputs[m[1]] || {})[m[2]] || '';
  if ((m = /^steps\.(\w+)\.outcome$/.exec(ref))) return ctx.outcomes[m[1]] || '';
  if (/^secrets\.\w+$/.test(ref)) return '';
  throw new Error(`the stand-in does not know ${ref}`);
}

/**
 * A step's `if:` as GitHub works it out: strings compared ignoring case,
 * && || ( ), failure() - and success() where no status function is named,
 * so a step after a failure is skipped unless its `if:` says failure().
 */
function ghIf(expr, ctx) {
  let e = expr || 'success()';
  if (!/\b(success|failure|always|cancelled)\(\)/.test(e)) e = `success() && (${e})`;
  const js = e.replace(/\bfailure\(\)/g, String(ctx.failed)).replace(/\bsuccess\(\)/g, String(!ctx.failed))
    .replace(/'([^']*)'/g, (_, s) => JSON.stringify(s.toLowerCase()))
    .replace(/\b(?:github|steps|secrets)(?:\.\w+)+/g, (ref) => JSON.stringify(ghValue(ref, ctx).toLowerCase()))
    .replace(/==/g, '===').replace(/!=(?!=)/g, '!==');
  assert.ok(/^[\s()&|!=]*$/.test(js.replace(/"[^"]*"/g, '').replace(/\b(true|false)\b/g, '')), `the stand-in cannot work out: ${expr}`);
  return Function(`"use strict"; return (${js});`)();
}

/**
 * The email job as GitHub runs it, for one start: the event, the inputs (as
 * "Run workflow" or the Worker gives them), what send_window.sh says, what
 * --due says, and which of tests, build and send fail. The first step's, the
 * gate's and the send's scripts run for real - bash, with stand-ins for
 * send_window.sh and node; the other steps succeed unless told. Gives which
 * steps ran, the send's arguments and the steps' outputs.
 */
function runEmailJob({ event, inputs = {}, window = 'SEND', due = 'send', failing = [] }) {
  const { spawnSync } = require('child_process');
  const { steps } = emailJobSteps();
  const dir = fsT.mkdtempSync(path.join(require('os').tmpdir(), 'nhrc-email-job-'));
  const ctx = { event, inputs, outputs: {}, outcomes: {}, failed: false };
  const ran = [];
  let sent = null;
  try {
    fsT.mkdirSync(path.join(dir, 'bin'));
    fsT.mkdirSync(path.join(dir, 'scripts'));
    fsT.writeFileSync(path.join(dir, 'scripts', 'send_window.sh'), 'echo "$FAKE_WINDOW"\n');
    fsT.writeFileSync(path.join(dir, 'bin', 'node'), '#!/bin/sh\necho "$*" > "$NODE_ARGS"\nexit "$FAKE_CODE"\n', { mode: 0o755 });
    for (const [name, text] of steps) {
      const s = stepParts(text);
      const key = s.id || name;
      if (!ghIf(s.if, ctx)) { ctx.outcomes[key] = 'skipped'; continue; }
      ran.push(key);
      let ok = !failing.includes(key);
      if (['mode', 'gate', 'send'].includes(key)) {
        assert.ok(s.run && !s.run.includes('${{'), `${name}: a script, with nothing written into it`);
        const output = path.join(dir, 'output');
        fsT.writeFileSync(output, '');
        const env = { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, GITHUB_OUTPUT: output, FAKE_WINDOW: window,
          NODE_ARGS: path.join(dir, 'args'), FAKE_CODE: ok ? '0' : '1' };
        for (const [k, v] of Object.entries(s.env)) env[k] = v.replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, ref) => ghValue(ref, ctx));
        const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', s.run], { cwd: dir, encoding: 'utf8', env });
        assert.ok(r.status === 0 || key === 'send', `${name} failed: ${r.stdout}${r.stderr}`);
        ok = r.status === 0;
        ctx.outputs[key] = Object.fromEntries(fsT.readFileSync(output, 'utf8').split('\n').filter(Boolean).map((l) => l.split('=')));
        if (key === 'send') sent = fsT.readFileSync(path.join(dir, 'args'), 'utf8').trim();
      } else if (key === 'due') {
        ctx.outputs.due = { paused: due === 'paused' ? 'true' : 'false' };
      }
      ctx.outcomes[key] = ok ? 'success' : 'failure';
      if (!ok) ctx.failed = true;
    }
  } finally { fsT.rmSync(dir, { recursive: true, force: true }); }
  return { ran, sent, outputs: ctx.outputs };
}

test('the email job\'s first step tells the nightly send from a run by hand - for every kind of start, and never fails', () => {
  const { spawnSync } = require('child_process');
  const { steps } = emailJobSteps();
  assert.strictEqual(steps[0][0], MODE_STEP, 'the first step, before the checkout');
  const s = stepParts(steps[0][1]);
  assert.strictEqual(s.id, 'mode');
  assert.strictEqual(s.if, null, 'it always runs');
  assert.deepStrictEqual(s.env, { EVENT: '${{ github.event_name }}', NIGHTLY: '${{ github.event.inputs.nightly }}',
    DRY_RUN: '${{ github.event.inputs.dry_run }}', FORCE: '${{ github.event.inputs.force_during_pause }}' });
  const dir = fsT.mkdtempSync(path.join(require('os').tmpdir(), 'nhrc-mode-step-'));
  try {
    for (const [event, nightly, dryRun, force, want, says] of [
      ['schedule', '', '', '', 'true true false', /^The nightly send \(started by schedule\)/],
      ['workflow_dispatch', 'true', 'true', 'false', 'true true false', /^The nightly send \(started by workflow_dispatch\)/],   // the Worker
      ['workflow_dispatch', 'true', '', '', 'true true false', /^The nightly send/],       // the Worker, should GitHub leave out the rest
      ['workflow_dispatch', 'true', 'true', 'true', 'true true false', /never forced/],    // "the two above are ignored"
      ['workflow_dispatch', 'false', 'true', 'false', 'false false false', /^Run by hand: a preview, nothing sent\.$/],   // as "Run workflow" opens
      ['workflow_dispatch', 'false', 'true', 'true', 'false false false', /a preview/],
      ['workflow_dispatch', 'false', 'false', 'false', 'false true false', /^Run by hand: sent for real \(forced: false\)\.$/],
      ['workflow_dispatch', 'false', 'false', 'true', 'false true true', /^Run by hand: sent for real \(forced: true\)\.$/],
      ['workflow_dispatch', '', '', '', 'false false false', /a preview/],                 // no inputs at all
      ['workflow_dispatch', 'TRUE', 'false', '', 'false true false', /by hand/],           // only "true" is the nightly send
      ['workflow_dispatch', '$(echo true)', '', '', 'false false false', /a preview/],
      ['workflow_dispatch', 'false', 'false"; echo INJECTED; "', '', 'false false false', /a preview/],
      ['push', '', 'false', 'true', 'false false false', /a preview/],                     // an event the job does not expect
    ]) {
      const output = path.join(dir, 'output');
      fsT.writeFileSync(output, '');
      const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', s.run], { encoding: 'utf8',
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, EVENT: event, NIGHTLY: nightly, DRY_RUN: dryRun, FORCE: force } });
      const what = `${event} nightly=${nightly} dry_run=${dryRun} force=${force}`;
      assert.strictEqual(r.status, 0, `${what}: the step failed: ${r.stderr}`);
      const [n, sd, f] = want.split(' ');
      assert.strictEqual(fsT.readFileSync(output, 'utf8'), `nightly=${n}\nsend=${sd}\nforce=${f}\n`, what);
      assert.ok(says.test(r.stdout.trim()) && r.stdout.trim().split('\n').length === 1, `${what}: ${r.stdout}`);
      assert.ok(!/INJECTED/.test(r.stdout + r.stderr), `${what}: an input ran as a command`);
    }
  } finally { fsT.rmSync(dir, { recursive: true, force: true }); }
});

test('SAFETY the email job, run for every kind of start: the Worker\'s run and the schedule\'s are the nightly send, a run by hand stays one', () => {
  const WORKER = { nightly: 'true', dry_run: 'true', force_during_pause: 'false' };    // the Worker's: the others at their defaults
  const BY_HAND = { nightly: 'false', dry_run: 'true', force_during_pause: 'false' };  // "Run workflow" as it opens
  const SENT = ['tests', 'build', 'send'];
  for (const [what, start, want, args] of [
    ['the schedule', { event: 'schedule' }, SENT, '--send'],
    ['the Worker at 1 AM', { event: 'workflow_dispatch', inputs: WORKER }, SENT, '--send'],
    ['the Worker, should GitHub leave out the other inputs', { event: 'workflow_dispatch', inputs: { nightly: 'true' } }, SENT, '--send'],
    ['the Worker, "force" ticked: never forced', { event: 'workflow_dispatch', inputs: { ...WORKER, force_during_pause: 'true' } }, SENT, '--send'],
    ['the Worker, before 1 AM: waits, then sends', { event: 'workflow_dispatch', inputs: WORKER, window: 'WAIT 0' }, SENT, '--send'],
    ['the Worker, from 5 AM: nothing', { event: 'workflow_dispatch', inputs: WORKER, window: 'SKIP started at 5:00' }, [], null],
    ['the schedule, from 5 AM: nothing', { event: 'schedule', window: 'SKIP started at 5:00' }, [], null],
    ['the Worker, during Winter Rowing: nothing, no notice', { event: 'workflow_dispatch', inputs: WORKER, due: 'paused' }, [], null],
    ['the Worker, "force" ticked, during Winter Rowing: still nothing', { event: 'workflow_dispatch', inputs: { nightly: 'true', force_during_pause: 'true' }, due: 'paused' }, [], null],
    ['the Worker, the tests failing: the notice', { event: 'workflow_dispatch', inputs: WORKER, failing: ['tests'] }, ['tests', NOTICE_STEP], null],
    ['the Worker, the build failing: the notice', { event: 'workflow_dispatch', inputs: WORKER, failing: ['build'] }, ['tests', 'build', NOTICE_STEP], null],
    ['the Worker, the send failing: the notice', { event: 'workflow_dispatch', inputs: WORKER, failing: ['send'] }, [...SENT, NOTICE_STEP], '--send'],
    ['the schedule, the tests failing: the notice', { event: 'schedule', failing: ['tests'] }, ['tests', NOTICE_STEP], null],
    ['by hand, as "Run workflow" opens: a preview, at any hour', { event: 'workflow_dispatch', inputs: BY_HAND, window: 'SKIP started at 15:00' }, ['tests', 'build'], null],
    ['by hand, a preview during Winter Rowing: built all the same', { event: 'workflow_dispatch', inputs: BY_HAND, due: 'paused' }, ['tests', 'build'], null],
    ['by hand, a preview, the tests failing: no notice', { event: 'workflow_dispatch', inputs: BY_HAND, failing: ['tests'] }, ['tests'], null],
    ['by hand, "dry run" unticked: sent', { event: 'workflow_dispatch', inputs: { ...BY_HAND, dry_run: 'false' } }, SENT, '--send'],
    ['by hand, sent, the send failing: the notice', { event: 'workflow_dispatch', inputs: { ...BY_HAND, dry_run: 'false' }, failing: ['send'] }, [...SENT, NOTICE_STEP], '--send'],
    ['by hand, sent during Winter Rowing, the send failing: no notice while paused', { event: 'workflow_dispatch', inputs: { ...BY_HAND, dry_run: 'false' }, due: 'paused', failing: ['send'] }, SENT, '--send'],
    ['by hand, forced, during Winter Rowing: sent', { event: 'workflow_dispatch', inputs: { ...BY_HAND, dry_run: 'false', force_during_pause: 'true' }, due: 'paused' }, SENT, '--send --force'],
    ['by hand, no inputs at all: a preview', { event: 'workflow_dispatch', inputs: {} }, ['tests', 'build'], null],
    ['an event the job does not expect: a preview', { event: 'push' }, ['tests', 'build'], null],
  ]) {
    const r = runEmailJob(start);
    assert.deepStrictEqual(['tests', 'build', 'send', NOTICE_STEP].filter((k) => r.ran.includes(k)), want, what);
    assert.strictEqual(r.sent, args ? `scripts/daily_email.js ${args}` : null, `${what}: the send`);
    assert.ok(r.ran.slice(0, 4).join() === 'mode,Checkout repo,Set up Node,gate', `${what}: ${r.ran.join(' | ')}`);
  }
});

test('SECURITY no workflow writes an expression into a script: inputs and outputs reach scripts as values (env), never as code', () => {
  // The send step once wrote the "force" input into its script, next to Buttondown's key. Since November 2026 a
  // token on the Cloudflare Worker may start this job: no input of any workflow may become a command.
  const dir = path.join(__dirname, '..', '.github', 'workflows');
  const files = fsT.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.includes('daily_email.yml') && files.length >= 5, files.join(' '));
  for (const f of files) {
    const lines = fsT.readFileSync(path.join(dir, f), 'utf8').split('\n');
    let scripts = 0;
    for (let i = 0; i < lines.length; i++) {
      const m = /^( *)(- )?run:\s*(.*)$/.exec(lines[i]);
      if (!m) continue;
      scripts++;
      let body = m[3];
      if (/^[|>][-+]?$/.test(body.trim())) {
        const indent = m[1].length + (m[2] ? 2 : 0);
        body = '';
        for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/) > indent); j++) body += `${lines[j]}\n`;
      }
      assert.ok(!body.includes('${{'), `${f}, line ${i + 1}: an expression inside a script - pass it through env instead`);
    }
    assert.ok(scripts > 0, `${f}: no scripts found, so nothing was checked`);
  }
});

test('the email job may only read the repository, and the Worker\'s input is one it knows', () => {
  const { wf } = emailJobSteps();
  assert.ok(/\npermissions:\n {2}contents: read\n/.test(wf), 'contents: read, for the whole job');
  assert.ok(!/:\s*write\b/.test(wf), 'nothing it may write');
  assert.ok(/\n {6}nightly:\n {8}description: '[^'\n]*Worker[^'\n]*'\n {8}type: boolean\n {8}default: false\n/.test(wf));
  // The Worker names the job and sends this input; GitHub refuses a start with an input the job does not have.
  const w = fsT.readFileSync(path.join(__dirname, '..', 'camera', 'cloudflare_worker.js'), 'utf8');
  assert.ok(w.includes("/actions/workflows/daily_email.yml/dispatches'"), 'the Worker starts this workflow');
  assert.ok(w.includes("JSON.stringify({ ref: 'main', inputs: { nightly: 'true' } })"), 'with only "nightly"');
});

// ═══════════════════════════════════════════════════════════════════════════
section('13e. Safety Committee manual zone setting (ZONE_OVERRIDE)');
// ═══════════════════════════════════════════════════════════════════════════
//
// Dormant today (null), but the committee can set it any morning; it must
// work, read honestly, and survive a typo.

const withOverride = (v) => (src) => {
  const out = src.replace('const ZONE_OVERRIDE = null;', `const ZONE_OVERRIDE = ${JSON.stringify(v)};`);
  assert.notStrictEqual(out, src, 'ZONE_OVERRIDE anchor not found');
  return out;
};
function overrideSite(v, tempF = 72) {
  const r = loadSite(Date.now(), undefined, { transform: withOverride(v) });
  r.site.state.allHistory = historyAtTemp(tempF);
  r.site.state.riverLevel = 3;
  r.site.renderRowingStatus(tempF);
  return r.els;
}

test('override: each zone is stated as set by the committee, with that zone\'s rules', () => {
  const expect = {
    winter: [/WINTER ROWING in effect \(set by the Safety Committee\)/, /Eight Oar Rule:/],
    fourOar: [/FOUR OAR RULE in effect \(set by the Safety Committee\)/, /Four Oar Rule:/],
    coldWater: [/COLD WATER restrictions apply \(set by the Safety Committee\)/, /Tier 1 may row 4\+/],
    normal: [/No temperature restrictions \(set by the Safety Committee\)/, /Buddy Boat/],
  };
  for (const [zone, [ruleRe, notesRe]] of Object.entries(expect)) {
    const els = overrideSite(zone);
    const rule = els['rule-banner'].innerHTML, notes = els['rowing-notes'].innerHTML;
    assert.ok(ruleRe.test(rule), `${zone}: ${rule}`);
    assert.ok(!/awaiting|3-day confirmed/.test(rule), `${zone}: a manual setting is not a confirmation: ${rule}`);
    assert.ok(!/zone-count|Mornings toward/.test(rule), `${zone}: no count of mornings under a manual setting: ${rule}`);
    assert.ok(notesRe.test(notes), `${zone}: the zone's rules must still be shown`);
    assert.ok(/Safety Committee Notice/.test(notes), `${zone}: notice`);
    assert.ok(!GO_AHEAD.test(rule + notes), `${zone}: go-ahead wording: ${(rule + notes).match(GO_AHEAD)}`);
    assert.ok(!/Normal conditions/i.test(notes), `${zone}: "Normal conditions" is banned wording`);
  }
});

test('override: the tiers follow the set zone, and river restrictions still apply on top', () => {
  const r = loadSite(Date.now(), undefined, { transform: withOverride('normal') });
  r.site.state.allHistory = historyAtTemp(45);
  r.site.state.riverLevel = 10.5;
  r.site.renderRowingStatus(45);   // 45F would be Four Oar automatically
  const grid = r.els['tiers-grid'].innerHTML;
  const status = (tier, boat) => {
    const block = grid.split('tier-card').filter(b => b.includes(tier))[0];
    return (block.match(new RegExp(boat.replace(/[+/]/g, '\\$&') + '</span>\\s*<span class="boat-status (\\w+-\\w+)"')) || [])[1];
  };
  assert.strictEqual(status('Tier 1', '1x / 2-'), 'bs-no', 'river at 10.5 ft still restricts singles');
  assert.strictEqual(status('Tier 1', '4x / 8+'), 'bs-go', 'the override, not 45F, decides the temperature rule');
  assert.ok(/River-level restrictions still apply/.test(r.els['rowing-notes'].innerHTML));
});

test('override: a typo cannot break the page - it is ignored, and the card says so', () => {
  for (const bad of ['cold', 'Winter', 'four oar', '<b>x</b>', 42]) {
    let els;
    assert.doesNotThrow(() => { els = overrideSite(bad, 72); }, String(bad));
    assert.ok(/No temperature restrictions \(water 60°F or more\)/.test(els['rule-banner'].innerHTML),
      `${bad}: automatic rules: ${els['rule-banner'].innerHTML}`);
    assert.ok(/is not recognised/.test(els['rowing-notes'].innerHTML), `${bad}: the mistake is visible`);
    assert.ok(!/<b>x<\/b>/.test(els['rowing-notes'].innerHTML), 'and cannot inject markup');
  }
});

test('override: the email labels it too, and gives the same tiers', () => {
  const tmp = path.join(require('os').tmpdir(), 'nhrc_override_index.html');
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  for (const zone of ['winter', 'fourOar', 'coldWater', 'normal']) {
    fsT.writeFileSync(tmp, html.replace('const ZONE_OVERRIDE = null;', `const ZONE_OVERRIDE = '${zone}';`));
    const L = M.loadSiteLogic(tmp);
    const d = M.computeDigest(L, { raw: makeRaw(72), history: historyAtTemp(72) },
      { level: 3, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() }, { available: false }, new Date());
    assert.strictEqual(d.zone, zone);
    assert.ok(/\(set by the Safety Committee\)$/.test(d.zoneLabel), d.zoneLabel);
    assert.deepStrictEqual(d.rows.map(r => r.boats.map(b => b.status)),
      L.ZONE_TIERS[zone].map(t => t.boats.map(b => b.s === 'go' ? 'go' : b.s)), `${zone}: tiers`);
  }
  fsT.unlinkSync(tmp);
});

// ═══════════════════════════════════════════════════════════════════════════
section('14. Fog network loader');
// ═══════════════════════════════════════════════════════════════════════════

test('loadFogInputs: both sources fetched, NWS gets a User-Agent, one failure does not hide the other', async () => {
  const realFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), headers: opts.headers || {} });
    if (/api\.weather\.gov/.test(url)) throw new Error('NWS down');
    return { ok: true, json: async () => FOG_FX.likely_2026_10_02.response };
  };
  try {
    const r = await M.loadFogInputs(logic);
    assert.strictEqual(calls.length, 2);
    const nws = calls.find(c => /api\.weather\.gov/.test(c.url));
    assert.ok(nws && /roworno\.com/.test(nws.headers['User-Agent']), 'NWS rejects requests without a User-Agent');
    assert.ok(!/@/.test(nws.headers['User-Agent']), 'no personal address in the User-Agent');
    assert.ok(calls.some(c => c.url === logic.fogOutlookUrl(logic.FOG_POINT.lat, logic.FOG_POINT.lon)), 'the site\'s own fog point');
    assert.strictEqual(r.alerts, null, 'a failed source comes back null');
    assert.ok(r.response && r.response.hourly, 'the other source still arrives');
  } finally {
    global.fetch = realFetch;
  }
});

test('loadFogInputs: total network failure yields nulls, which assess as "unknown"', async () => {
  const realFetch = global.fetch;
  global.fetch = async () => { throw new Error('offline'); };
  try {
    const r = await M.loadFogInputs(logic);
    assert.deepStrictEqual(r, { response: null, alerts: null });
    assert.strictEqual(logic.assessFogRisk(r.response, '2026-10-02', 65, r.alerts).level, 'unknown');
  } finally {
    global.fetch = realFetch;
  }
});

// ═══════════════════════════════════════════════════════════════════════════
section('15. Water readings: the Worker\'s first, the repository\'s alongside');
// ═══════════════════════════════════════════════════════════════════════════
//
// The Worker takes a reading every 15 minutes; GitHub's scheduler, which used
// to, left the reading over 45 minutes old 41% of the time between 5 and 11 AM.
// The page and the email read the Worker first and the repository's files
// alongside: the newest reading wins, and without the Worker they are exactly
// what they were.

const W_LATEST = logic.WATER_LATEST_URL, W_RECENT = logic.WATER_RECENT_URL;
const exact = (u) => new RegExp('^' + u.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '$');
/** The Worker's 14 days as it stores them: a reading every 15 minutes up to endMs. */
function workerDays(endMs, tempF, days = 14) {
  const out = [];
  for (let ts = endMs - days * 24 * HOUR; ts <= endMs; ts += 15 * 60000) out.push({ ts: new Date(ts).toISOString().replace(/\.\d{3}Z$/, 'Z'), tempC: Math.trunc((tempF - 32) * 500 / 9) / 100, tempF });
  return out;
}
/** A page on a fake network: data.json/history.json from the repository, and the Worker's answers. */
function waterPage(clock, { repo, archive, latest, recent }) {
  const net = fakeNet([
    [exact(W_LATEST), (u) => (typeof latest === 'function' ? latest(u) : latest === undefined ? offline() : reply(latest))],
    [exact(W_RECENT), (u) => (typeof recent === 'function' ? recent(u) : recent === undefined ? offline() : reply(recent))],
    [/^data\.json/, () => (typeof repo === 'function' ? repo() : reply(repo))],
    [/^history\.json/, () => (typeof archive === 'function' ? archive() : reply(archive))],
  ]);
  const page = loadSite(clock, net.fetch);
  return Object.assign(page, { net });
}

test('water: the Worker\'s newer reading is shown - the repository\'s, three hours old, is not', async () => {
  const t = Date.now();
  const p = waterPage(t, { repo: makeRaw(66, new Date(t - 3 * HOUR)), archive: histUpTo(t - 3 * HOUR, 66),
    latest: makeRaw(64, new Date(t - 5 * 60000)), recent: workerDays(t - 5 * 60000, 64) });
  await p.site.loadData();
  assert.strictEqual(p.els['current-f'].textContent, 64);
  assert.strictEqual(p.site.state.waterSource, 'worker');
  assert.strictEqual(p.els['pill-text'].textContent, 'Live');
  assert.strictEqual(p.els['status-text'].textContent, 'Sensor live');
  const h = p.site.state.allHistory;
  assert.strictEqual(h[h.length - 1].ts, Math.floor((t - 5 * 60000) / 1000) * 1000, 'the history reaches the shown reading (to the second, as stored)');
  assert.strictEqual(new Set(h.map(x => x.ts)).size, h.length, 'one reading per moment');
});

test('water: without the Worker - down, failing, or saying nothing usable - the page is exactly what it was', async () => {
  const t = Date.now();
  const answers = [undefined, () => reply('busy', 503), () => reply({}), () => reply({ data: { devices: [] } }),
    () => reply({ error: 'x', fetchedAt: new Date(t).toISOString() }), () => reply(null), () => reply([1, 2])];
  for (const latest of answers) {
    const p = waterPage(t, { repo: makeRaw(66, new Date(t - 10 * 60000)), archive: histUpTo(t - 10 * 60000, 66), latest, recent: undefined });
    await p.site.loadData();
    assert.strictEqual(p.els['current-f'].textContent, 66, String(latest));
    assert.strictEqual(p.site.state.waterSource, 'repo');
    assert.strictEqual(p.els['pill-text'].textContent, 'Live');
    assert.strictEqual(p.els['error-view'].style.display, 'none');
  }
});

test('water: a Worker that has fallen behind the repository loses to it', async () => {
  const t = Date.now();
  const p = waterPage(t, { repo: makeRaw(66, new Date(t - 10 * 60000)), archive: histUpTo(t - 10 * 60000, 66),
    latest: makeRaw(61, new Date(t - 5 * HOUR)), recent: workerDays(t - 5 * HOUR, 61) });
  await p.site.loadData();
  assert.strictEqual(p.els['current-f'].textContent, 66);
  assert.strictEqual(p.site.state.waterSource, 'repo');
});

test('water: the page never goes back to an older reading than it shows', async () => {
  let t = Date.now(), workerUp = true;
  const p = waterPage(() => t, { repo: () => reply(makeRaw(66, new Date(t - 3 * HOUR))), archive: () => reply(histUpTo(t - 3 * HOUR, 66)),
    latest: () => (workerUp ? reply(makeRaw(64, new Date(t - 5 * 60000))) : offline()), recent: () => (workerUp ? reply(workerDays(t - 5 * 60000, 64)) : offline()) });
  await p.site.loadData();
  assert.strictEqual(p.els['current-f'].textContent, 64);
  const shownAt = p.site.state.lastFetchedAt.getTime();
  workerUp = false; t += 60000;
  await p.site.loadData();
  assert.strictEqual(p.els['current-f'].textContent, 64, 'not the repository\'s three-hour-old 66');
  assert.strictEqual(p.site.state.lastFetchedAt.getTime(), shownAt);
  assert.strictEqual(p.els['data-age'].textContent, '6 min ago', 'its age keeps counting');
});

// The mornings for the rule: history.json has them up to the 23rd; the Worker has the 23rd to the 25th.
// Noon on the 25th: that morning is over, and counts.
test('water: the 3-morning rule counts the Worker\'s mornings that history.json does not have yet', async () => {
  const now = etAt(2026, 10, 25, 12, 0);
  const archiveList = [[2026, 10, 18, 58], [2026, 10, 19, 58], [2026, 10, 20, 58], [2026, 10, 21, 58], [2026, 10, 22, 59], [2026, 10, 23, 61]];
  const archive = mornings(archiveList).map(x => ({ ts: new Date(x.ts).toISOString(), tempF: x.tempF }));
  const days = mornings([[2026, 10, 23, 61], [2026, 10, 24, 61.5], [2026, 10, 25, 62]]).map(x => ({ ts: new Date(x.ts).toISOString().replace(/\.\d{3}Z$/, 'Z'), tempF: x.tempF, tempC: 16 }));
  const repo = makeRaw(61, new Date(etAt(2026, 10, 23, 9)));
  const withWorker = waterPage(now, { repo, archive, latest: makeRaw(62, new Date(etAt(2026, 10, 25, 9))), recent: days });
  withWorker.site.state.riverLevel = 3;
  await withWorker.site.loadData();
  assert.ok(/No temperature restrictions \(water 60°F or more\)/.test(withWorker.els['rule-banner'].innerHTML), withWorker.els['rule-banner'].innerHTML);
  const without = waterPage(now, { repo, archive, latest: undefined, recent: undefined });
  without.site.state.riverLevel = 3;
  await without.site.loadData();
  assert.strictEqual(bannerTitle(without.els['rule-banner'].innerHTML), 'COLD WATER restrictions apply (water 50–60°F)', 'archive alone: one warm morning of three');
  assert.strictEqual(bannerCount(without.els['rule-banner'].innerHTML),
    'Mornings toward no temperature restrictions: 1 of 3 at 60°F or more. Cold Water restrictions lift after 2 more in a row.', 'and its count');
});

test('water: history.json (over 1 MB) is downloaded again only every 30 minutes while the Worker keeps up', async () => {
  // A fixed afternoon, not the real clock: from 3 PM, 14 days miss the
  // morning 14 days back (5-11 AM), so the rules need the archive. Before
  // 11 AM the same 14 days hold every morning the rules read, the archive is
  // not needed at all, and the counts below would not be these. The 2 Nov
  // 2026 email run at 1:58 AM failed on exactly that.
  let t = etDate('2026-10-31', 15).getTime();
  const p = waterPage(() => t, { repo: () => reply(makeRaw(66, new Date(t - 2 * HOUR))), archive: () => reply(histUpTo(t - 2 * HOUR, 66)),
    latest: () => reply(makeRaw(64, new Date(t))), recent: () => reply(workerDays(t, 64)) });
  const counts = [];
  for (let i = 0; i < 5; i++) {
    await p.site.loadData();
    counts.push([p.net.count(/^history\.json/), p.net.count(exact(W_RECENT))]);
    t += 15 * 60000;
  }
  assert.deepStrictEqual(counts, [[1, 1], [1, 2], [1, 3], [2, 4], [2, 5]], 'the 14 days each time there is a new reading; the archive at 0 and 45 min');
  assert.strictEqual(p.site.ARCHIVE_REFRESH_MS, 30 * 60000);
});

test('water: with the Worker down, history.json is asked for whenever it is behind - as before', async () => {
  let t = Date.now();
  const p = waterPage(() => t, { repo: () => reply(makeRaw(66, new Date(t))), archive: () => reply(histUpTo(t, 66)) });
  for (let i = 0; i < 3; i++) { await p.site.loadData(); t += 15 * 60000; }
  assert.strictEqual(p.net.count(/^history\.json/), 3);
  assert.strictEqual(p.site.state.waterSource, 'repo');
});

test('water: the Worker\'s addresses are asked as they are (it caches for a minute); data.json keeps its cache-buster', async () => {
  const t = Date.now();
  const p = waterPage(t, { repo: makeRaw(66, new Date(t - 10 * 60000)), archive: histUpTo(t - 10 * 60000, 66),
    latest: makeRaw(64, new Date(t - 5 * 60000)), recent: workerDays(t - 5 * 60000, 64) });
  await p.site.loadData();
  assert.ok(p.net.calls.includes(W_LATEST) && p.net.calls.includes(W_RECENT), p.net.calls.join(' '));
  assert.ok(p.net.calls.some(u => /^data\.json\?_=\d+$/.test(u)));
  assert.strictEqual(W_LATEST, 'https://nhrc-camera.gurpinar-emre.workers.dev/water/latest.json');
  assert.strictEqual(W_RECENT, 'https://nhrc-camera.gurpinar-emre.workers.dev/water/recent.json');
});

test('water: newest, merged, normalized - the pieces on their own', () => {
  const { site } = loadSite(Date.now());
  const a = makeRaw(60, new Date('2026-10-30T10:00:00Z')), b = makeRaw(61, new Date('2026-10-30T10:15:00Z'));
  assert.strictEqual(site.newestReading(a, b), b);
  assert.strictEqual(site.newestReading(b, a), b);
  assert.strictEqual(site.newestReading(null, a, { error: 'x' }, { data: {} }, 'x', 5), a);
  assert.strictEqual(site.newestReading(), null);
  const noTime = makeRaw(62); delete noTime.fetchedAt;
  assert.strictEqual(site.newestReading(noTime, a), a, 'a reading that does not say when loses to one that does');
  assert.strictEqual(site.newestReading(noTime), noTime, 'but is used when it is all there is');
  assert.deepStrictEqual(JSON.parse(JSON.stringify(site.normalizeHistory([{ ts: '2026-10-30T10:00:00Z', tempC: 15 }, { ts: '2026-10-30T09:45:00Z', tempF: '58.5' },
    { ts: 'nope', tempF: 60 }, null, 7, { ts: '2026-10-30T10:15:00Z', tempF: 'warm' }]))),
    [{ ts: Date.parse('2026-10-30T09:45:00Z'), tempF: 58.5 }, { ts: Date.parse('2026-10-30T10:00:00Z'), tempF: 59 }]);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(site.normalizeHistory('x'))), []);
  const arch = [{ ts: 1, tempF: 50 }, { ts: 3, tempF: 52 }], rec = [{ ts: 3, tempF: 52 }, { ts: 2, tempF: 51 }, { ts: 4, tempF: 53 }];
  assert.deepStrictEqual(JSON.parse(JSON.stringify(site.mergeHistory(arch, rec))).map(x => x.ts), [1, 2, 3, 4]);
  assert.strictEqual(site.mergeHistory(arch, []), arch);
  assert.strictEqual(site.mergeHistory([], rec), rec);
  assert.deepStrictEqual(JSON.parse(JSON.stringify(site.mergeHistory(null, null))), []);
});

/**
 * The checkout's data.json and history.json as given (text; null: not there)
 * while fn runs - stand-ins, not the repository's own files. What those hold
 * on the morning of a run (minutes or days old, cut short, missing) is not
 * the email code's doing, and must not decide whether its tests pass: these
 * read the real files until 2 Nov 2026, so an empty or broken history.json
 * would have failed them - and stopped the email - with the email itself fine.
 */
async function withCheckout(files, fn) {
  const root = path.resolve(__dirname, '..');
  const stand = new Map([[path.join(root, 'data.json'), files.data], [path.join(root, 'history.json'), files.history]]);
  const real = fsT.readFileSync;
  fsT.readFileSync = function (p, ...rest) {
    const k = typeof p === 'string' ? path.resolve(p) : null;
    if (k !== null && stand.has(k)) {
      if (stand.get(k) == null) { const e = new Error(`ENOENT: no such file or directory, open '${k}'`); e.code = 'ENOENT'; throw e; }
      return stand.get(k);
    }
    return real.call(this, p, ...rest);
  };
  try { return await fn(); } finally { fsT.readFileSync = real; }
}
/** A checkout as the job finds it: data.json two hours old, history.json the ten days up to it. */
const usualCheckout = (t) => ({ data: JSON.stringify(makeRaw(58, new Date(t - 2 * HOUR))), history: JSON.stringify(histUpTo(t - 2 * HOUR, 58)) });
/** The Worker answering with a reading at t and its day up to t - or not answering. */
function workerAt(t) {
  return async (url) => {
    if (url === W_LATEST) return { ok: true, status: 200, json: async () => makeRaw(57.5, new Date(t)) };
    if (url === W_RECENT) return { ok: true, status: 200, json: async () => workerDays(t, 57.5, 1) };
    throw new Error('unexpected ' + url);
  };
}
const workerDown = async () => { throw new Error('offline'); };

test('water, email: the Worker\'s fresh reading and its days, together with the checkout\'s files', async () => {
  const t = Date.now();
  const realFetch = global.fetch;
  global.fetch = workerAt(t);
  try {
    await withCheckout(usualCheckout(t), async () => {
      const local = M.loadLocalData();
      const w = await M.loadWater(logic);
      assert.strictEqual(w.source, 'worker');
      assert.strictEqual(w.raw.fetchedAt, new Date(t).toISOString());
      assert.strictEqual(w.history[w.history.length - 1].ts, Date.parse(new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')));
      assert.ok(w.history.length > local.history.length, 'the archive is all still there, and the Worker\'s newer readings with it');
      assert.strictEqual(w.history[0].ts, local.history[0].ts);
    });
  } finally { global.fetch = realFetch; }
});

test('water, email: without the Worker, exactly the checkout\'s data.json and history.json', async () => {
  const t = Date.now();
  const realFetch = global.fetch;
  global.fetch = workerDown;
  try {
    await withCheckout(usualCheckout(t), async () => {
      const w = await M.loadWater(logic);
      const local = M.loadLocalData();
      assert.strictEqual(w.source, 'repo');
      assert.deepStrictEqual(w.raw, local.raw);
      assert.deepStrictEqual(JSON.parse(JSON.stringify(w.history)), JSON.parse(JSON.stringify(local.history)));
      assert.strictEqual(w.history.length, histUpTo(t - 2 * HOUR, 58).length);
    });
  } finally { global.fetch = realFetch; }
  const src = fsT.readFileSync(path.join(__dirname, 'daily_email.js'), 'utf8');
  assert.ok(/const local = await loadWater\(logic\);/.test(src), 'build() uses it');
});

test('water, email: a checkout cut short or missing - the Worker\'s reading and days carry the email; without the Worker a broken data.json stops it, loudly', async () => {
  const t = Date.now();
  const good = usualCheckout(t);
  const cut = (s) => s.slice(0, Math.floor(s.length / 2));
  const noTemp = JSON.stringify({ data: { devices: [{ deviceName: 'NHRC Water Sensor', deviceExt: { lastDeviceData: '{"online":false}' } }] },
    fetchedAt: new Date(t - 2 * HOUR).toISOString() });
  const states = {
    'data.json missing': { data: null, history: good.history },
    'data.json cut short': { data: cut(good.data), history: good.history },
    'data.json without a temperature': { data: noTemp, history: good.history },
    'history.json missing': { data: good.data, history: null },
    'history.json cut short': { data: good.data, history: cut(good.history) },
    'history.json empty': { data: good.data, history: '[]' },
    'both missing': { data: null, history: null },
  };
  const realFetch = global.fetch;
  try {
    for (const [name, files] of Object.entries(states)) {
      global.fetch = workerAt(t);
      await withCheckout(files, async () => {
        const w = await M.loadWater(logic);
        assert.strictEqual(w.source, 'worker', name);
        assert.strictEqual(w.raw.fetchedAt, new Date(t).toISOString(), name);
        assert.ok(w.history.length >= workerDays(t, 57.5, 1).length, `${name}: the Worker's day at least`);
      });
    }
    global.fetch = workerDown;
    for (const name of ['data.json missing', 'data.json cut short', 'both missing']) {
      await withCheckout(states[name], async () => {
        await assert.rejects(M.loadWater(logic), /Could not read data\.json/, name);
      });
    }
    for (const name of ['history.json missing', 'history.json cut short', 'history.json empty']) {
      await withCheckout(states[name], async () => {
        const w = await M.loadWater(logic);
        assert.strictEqual(w.source, 'repo', name);
        assert.strictEqual(logic.extractTemp(w.raw), logic.extractTemp(JSON.parse(good.data)), `${name}: the reading is still there`);
        assert.ok(logic.extractTemp(w.raw) > 14 && logic.extractTemp(w.raw) < 15, `${name}: 58 F, in C`);
        assert.deepStrictEqual(w.history, [], name);
      });
    }
  } finally { global.fetch = realFetch; }
});

// ═══════════════════════════════════════════════════════════════════════════
section('16. NWS alerts and thunderstorms: the page and the email');
// ═══════════════════════════════════════════════════════════════════════════
//
// Every NWS alert for the dock - not only fog - and thunderstorms in the NWS
// hourly forecast for the next 24 hours. The NWS's words and times; nothing
// added, never "safe". The fixtures are shaped like the live feeds (31 Oct
// 2026), and are function declarations so section 8a2's email checks can use
// them.

/** One alert, shaped like the live feed. Times are relative to nowMs. */
function nwsAlert(nowMs, props = {}) {
  const iso = (ms) => new Date(ms).toISOString();
  return { type: 'Feature', properties: Object.assign({
    id: 'urn:oid:2.49.0.1.840.0.' + Math.random().toString(16).slice(2), event: 'Wind Advisory',
    status: 'Actual', messageType: 'Alert', severity: 'Moderate', urgency: 'Expected', certainty: 'Likely',
    sent: iso(nowMs - 2 * 3600000), effective: iso(nowMs - 2 * 3600000), onset: iso(nowMs - 3600000),
    expires: iso(nowMs + 3 * 3600000), ends: iso(nowMs + 6 * 3600000),
    headline: 'Wind Advisory issued October 31 at 6:26AM EDT until October 31 at 6:00PM EDT by NWS Upton NY',
    description: '* WHAT...Northwest winds 20 to 30 mph with gusts up to 50 mph.\n\n* WHERE...Northern New Haven.\n\n' +
      '* WHEN...Until 6 PM EDT this evening.\n\n* IMPACTS...Gusty winds will blow around unsecured\nobjects.',
    instruction: 'Use extra caution.', references: [],
  }, props) };
}
function nwsFeed(...features) { return { type: 'FeatureCollection', features }; }
/**
 * The NWS hourly forecast: one period an hour from the start of nowMs's hour,
 * 156 of them as the live one has. at(i, startMs) changes hour i.
 */
function nwsHourly(nowMs, at = () => ({}), hours = 156) {
  const start = Math.floor(nowMs / 3600000) * 3600000, periods = [];
  for (let i = 0; i < hours; i++) {
    const s = start + i * 3600000;
    periods.push(Object.assign({ number: i + 1, name: '', startTime: new Date(s).toISOString(), endTime: new Date(s + 3600000).toISOString(),
      isDaytime: true, temperature: 60, temperatureUnit: 'F', probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: 0 },
      windSpeed: '5 mph', windDirection: 'NW', icon: 'https://api.weather.gov/icons/land/day/few?size=small',
      shortForecast: 'Mostly Sunny', detailedForecast: '' }, at(i, s)));
  }
  return { type: 'Feature', properties: { units: 'us', generatedAt: new Date(nowMs).toISOString(), periods } };
}
/** Thunder from hour `from` for `n` hours, at `pop`%, in the NWS's words. */
function thunderAt(from, n, pop = 46, words = 'Chance Showers And Thunderstorms') {
  return (i) => (i >= from && i < from + n
    ? { shortForecast: words, probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: pop },
        icon: `https://api.weather.gov/icons/land/day/tsra_sct,${pop}?size=small` } : {});
}
const NWS_HOURLY_URL = 'https://api.weather.gov/gridpoints/OKX/58,76/forecast/hourly';
const nwsPoints = (url = NWS_HOURLY_URL) => ({ properties: { gridId: 'OKX', gridX: 58, gridY: 76, forecastHourly: url } });

test('NWS: alerts in force or still to come; tests, cancellations, ended ones, replaced ones and repeats left out', () => {
  const now = etDate('2026-10-31', 10).getTime();
  const old = nwsAlert(now, { event: 'Wind Advisory', id: 'urn:old' });
  const feed = nwsFeed(
    nwsAlert(now, { event: 'Test Message', status: 'Test' }),
    nwsAlert(now, { event: 'Flood Watch', status: 'Exercise' }),
    nwsAlert(now, { event: 'Wind Advisory', messageType: 'Cancel' }),
    nwsAlert(now, { event: 'Frost Advisory', ends: new Date(now - 60000).toISOString() }),
    nwsAlert(now, { event: 'Special Weather Statement', ends: null, expires: new Date(now - 60000).toISOString() }),
    old,
    nwsAlert(now, { event: 'Wind Advisory', messageType: 'Update', references: [{ identifier: 'urn:old' }],
      description: '* WHAT...Northwest winds 25 to 35 mph with gusts up to 55 mph.' }),
    nwsAlert(now, { event: 'Flood Watch', onset: new Date(now + 20 * 3600000).toISOString(), ends: new Date(now + 44 * 3600000).toISOString() }),
    nwsAlert(now, { event: 'Flood Watch', onset: new Date(now + 20 * 3600000).toISOString(), ends: new Date(now + 44 * 3600000).toISOString() }),
  );
  const list = plain(logic.nwsAlertList(feed, now));
  assert.deepStrictEqual(list.map(a => a.event), ['Wind Advisory', 'Flood Watch'], JSON.stringify(list.map(a => a.event)));
  assert.ok(/25 to 35 mph/.test(list[0].what), 'the update, not the alert it replaced');
  assert.strictEqual(list[0].inEffect, true);
  assert.strictEqual(list[1].inEffect, false, 'the watch starts tomorrow');
  assert.deepStrictEqual(plain(logic.nwsAlertList({ features: 'nonsense' }, now)), []);
  assert.deepStrictEqual(plain(logic.nwsAlertList(null, now)), []);
  assert.deepStrictEqual(plain(logic.nwsAlertList({ features: [null, {}, { properties: { event: '' } }, { properties: 7 }] }, now)), []);
});

test('NWS: an alert whose every VTEC code ends, cancels or upgrades it is over - the feed lists those as updates until they expire', () => {
  // As the live feed had them on 31 Oct 2026: "The threat for winds ... has ended."
  // Times from the real clock: fogAdvisory reads it (Date.now()), so alerts
  // set on a fixed day would all be past their end time on any later day.
  const now = Date.now();
  const vtec = (...v) => ({ parameters: { VTEC: v } });
  const ended = nwsAlert(now, Object.assign({ messageType: 'Update', description: 'The threat for winds gusting up to Wind Advisory criteria has ended.' },
    vtec('/O.EXP.KOKX.WI.Y.0043.000000T0000Z-261031T1500Z/')));
  const cancelled = nwsAlert(now, Object.assign({ event: 'Flood Watch', messageType: 'Update' }, vtec('/O.CAN.KOKX.FA.A.0012.000000T0000Z-261101T1200Z/')));
  const upgraded = nwsAlert(now, Object.assign({ event: 'Winter Storm Watch', messageType: 'Update' }, vtec('/O.UPG.KOKX.WS.A.0004.261101T0600Z-261102T0000Z/')));
  const going = nwsAlert(now, Object.assign({ event: 'High Wind Warning', messageType: 'Update' }, vtec('/O.CON.KOKX.HW.W.0002.000000T0000Z-261031T2200Z/')));
  const partly = nwsAlert(now, Object.assign({ event: 'Winter Weather Advisory', messageType: 'Update' },
    vtec('/O.EXP.KOKX.WW.Y.0085.000000T0000Z-261031T1500Z/', '/O.EXT.KOKX.WW.Y.0085.000000T0000Z-261031T2100Z/')));
  assert.deepStrictEqual(plain(logic.nwsAlertList(nwsFeed(ended, cancelled, upgraded, going, partly), now)).map(a => a.event),
    ['High Wind Warning', 'Winter Weather Advisory']);
  // The fog advisory reads the same rule: one that has ended is not "in effect".
  const fogEnded = nwsFeed(nwsAlert(now, Object.assign({ event: 'Dense Fog Advisory', messageType: 'Update' }, vtec('/O.EXP.KOKX.FG.Y.0021.000000T0000Z-261031T1500Z/'))));
  assert.strictEqual(logic.fogAdvisory(fogEnded), null);
  const fogOn = nwsFeed(nwsAlert(now, Object.assign({ event: 'Dense Fog Advisory', messageType: 'Update' }, vtec('/O.CON.KOKX.FG.Y.0021.000000T0000Z-261031T1500Z/'))));
  assert.strictEqual(logic.fogAdvisory(fogOn).event, 'Dense Fog Advisory');
  assert.strictEqual(logic.fogAdvisory(nwsFeed(nwsAlert(now, { event: 'Dense Fog Advisory', parameters: { VTEC: 'nonsense' } }))).event,
    'Dense Fog Advisory', 'a VTEC that is not a list is not a reason to drop it');
});

test('NWS: in force before still to come, then warnings, watches, advisories, statements, then severity', () => {
  const now = etDate('2026-10-31', 10).getTime();
  const later = { onset: new Date(now + 5 * 3600000).toISOString() };
  const feed = nwsFeed(
    nwsAlert(now, { event: 'Special Weather Statement', ends: null }),
    nwsAlert(now, { event: 'Tornado Watch', severity: 'Severe' }),
    nwsAlert(now, Object.assign({ event: 'Severe Thunderstorm Warning', severity: 'Severe' }, later)),
    nwsAlert(now, { event: 'Wind Advisory' }),
    nwsAlert(now, { event: 'Flood Warning', severity: 'Moderate' }),
    nwsAlert(now, { event: 'High Wind Warning', severity: 'Severe' }),
  );
  assert.deepStrictEqual(plain(logic.nwsAlertList(feed, now)).map(a => a.event),
    ['High Wind Warning', 'Flood Warning', 'Tornado Watch', 'Wind Advisory', 'Special Weather Statement', 'Severe Thunderstorm Warning']);
});

test('NWS: "until" is the alert\'s own end, never its expiry - a watch from Sunday to Monday can expire on Saturday', () => {
  // The live Flood Watch of 31 Oct 2026, Pueblo CO, moved to the boathouse's clock.
  const now = etDate('2026-10-31', 10).getTime();
  const feed = nwsFeed(nwsAlert(now, { event: 'Flood Watch', severity: 'Severe', urgency: 'Future',
    onset: etDate('2026-11-01', 6).toISOString(), expires: etDate('2026-10-31', 14).toISOString(), ends: etDate('2026-11-02', 11).toISOString() }));
  const o = logic.nwsOutlook(feed, undefined, now);
  assert.strictEqual(o.items.length, 1);
  assert.strictEqual(o.items[0].headline, 'NWS Flood Watch from Sun 6:00 AM until Mon 11:00 AM', o.items[0].headline);
  assert.ok(!/2:00 PM/.test(o.items[0].headline), 'the expiry is not an end');
  // A statement with no end time: in effect, no "until" (its expiry is only when it is reissued).
  const sws = logic.nwsOutlook(nwsFeed(nwsAlert(now, { event: 'Special Weather Statement', ends: null, description: 'Patchy dense smoke has been observed. Visibility may drop.' })), undefined, now);
  assert.strictEqual(sws.items[0].headline, 'NWS Special Weather Statement in effect');
  assert.strictEqual(sws.items[0].detail, 'Patchy dense smoke has been observed.');
});

test('NWS: the WHAT line, or a statement\'s first sentence - one line, at most 240 characters', () => {
  assert.strictEqual(logic.nwsWhat('* WHAT...Northwest winds 20 to 30 mph with gusts up to\n50 mph.\n\n* WHERE...Northern New Haven.'),
    'Northwest winds 20 to 30 mph with gusts up to 50 mph.');
  assert.strictEqual(logic.nwsWhat('* WHAT...Sub-freezing temperatures as low as 27.\n* WHERE...Northern New Haven.'),
    'Sub-freezing temperatures as low as 27.');
  assert.strictEqual(logic.nwsWhat('Patchy dense fog has been observed in the valley. Use extra caution.'),
    'Patchy dense fog has been observed in the valley.');
  const long = logic.nwsWhat('* WHAT...' + 'very '.repeat(80) + 'windy.');
  assert.ok(long.length <= 240 && /\.\.\.$/.test(long), long);
  for (const nothing of [null, undefined, '', '   ', 7]) assert.strictEqual(logic.nwsWhat(nothing), null);
});

test('NWS: warnings are red, the rest orange; fog alerts are left to the fog outlook', () => {
  const now = etDate('2026-10-31', 10).getTime();
  const o = logic.nwsOutlook(nwsFeed(nwsAlert(now, { event: 'Severe Thunderstorm Warning', severity: 'Severe',
    ends: etDate('2026-10-31', 11, 15).toISOString() }), nwsAlert(now)), undefined, now);
  assert.deepStrictEqual(plain(o.items.map(i => [i.level, i.headline])),
    [['danger', 'NWS Severe Thunderstorm Warning until 11:15 AM'], ['warn', 'NWS Wind Advisory until 4:00 PM']]);
  assert.strictEqual(o.level, 'danger');
  assert.strictEqual(o.warning, 'Severe Thunderstorm Warning');
  assert.strictEqual(o.items[1].detail, 'Northwest winds 20 to 30 mph with gusts up to 50 mph.');
  const fogOnly = logic.nwsOutlook(nwsFeed(nwsAlert(now, { event: 'Dense Fog Advisory' })), undefined, now);
  assert.strictEqual(fogOnly.items.length, 0, 'the fog banner has it');
  assert.deepStrictEqual(plain(fogOnly.notes), ['No other NWS alerts in effect for the dock.']);
  assert.strictEqual(fogOnly.level, null);
  assert.strictEqual(logic.nwsOutlook(nwsFeed(nwsAlert(now)), undefined, now).warning, null, 'an advisory is not a warning');
});

test('NWS: thunderstorms in the next 24 hours of the hourly forecast, hours in a row as one window', () => {
  const now = etDate('2026-10-31', 10, 20).getTime();   // the forecast starts at 10 AM
  const t = logic.thunderOutlook(nwsHourly(now, (i) => Object.assign({}, thunderAt(4, 4, 46)(i), thunderAt(6, 1, 61, 'Showers And Thunderstorms Likely')(i),
    thunderAt(11, 1, 30)(i), thunderAt(30, 2, 90)(i))), now);
  assert.strictEqual(t.known, true);
  const w = plain(t.windows);
  assert.strictEqual(w.length, 2, 'hour 30 is beyond the 24 hours');
  assert.deepStrictEqual([w[0].startMs, w[0].endMs], [etDate('2026-10-31', 14).getTime(), etDate('2026-10-31', 18).getTime()]);
  assert.deepStrictEqual([w[0].maxPop, w[0].words], [61, 'Showers And Thunderstorms Likely'], 'the words of its most likely hour');
  assert.deepStrictEqual([w[1].startMs, w[1].maxPop], [etDate('2026-10-31', 21).getTime(), 30]);
  const o = logic.nwsOutlook(undefined, nwsHourly(now, thunderAt(4, 4, 61, 'Showers And Thunderstorms Likely')), now);
  assert.strictEqual(o.items[0].headline, 'Thunderstorms in the NWS forecast, 2 PM &ndash; 6 PM');
  assert.strictEqual(o.items[0].detail, 'NWS hourly forecast: Showers and thunderstorms likely, chance of rain up to 61%.');
  assert.strictEqual(o.thunderLikely, true);
  assert.strictEqual(logic.nwsOutlook(undefined, nwsHourly(now, thunderAt(4, 4, 54)), now).thunderLikely, false, 'a 54% chance is not "likely"');
});

test('NWS: thunder is in the words or in the icon (tsra); an hour already over does not count', () => {
  const now = etDate('2026-10-31', 10, 59).getTime();
  const iconOnly = (i) => (i === 3 ? { shortForecast: 'Showers', icon: 'https://api.weather.gov/icons/land/day/tsra,40?size=small', probabilityOfPrecipitation: { value: 40 } } : {});
  assert.strictEqual(logic.thunderOutlook(nwsHourly(now, iconOnly), now).windows.length, 1);
  const wordsOnly = (i) => (i === 3 ? { shortForecast: 'Isolated Thunderstorms', probabilityOfPrecipitation: { value: 20 } } : {});
  assert.strictEqual(logic.thunderOutlook(nwsHourly(now, wordsOnly), now).windows.length, 1);
  // The 10 AM hour is nearly over and stormy; it still counts until 11.
  assert.strictEqual(logic.thunderOutlook(nwsHourly(now, thunderAt(0, 1)), now).windows.length, 1);
  assert.strictEqual(logic.thunderOutlook(nwsHourly(now, thunderAt(0, 1)), now + 60000).windows.length, 0, 'past 11 it is over');
  // The live format: local time with its offset.
  const live = { properties: { periods: [{ startTime: '2026-11-06T01:00:00-05:00', endTime: '2026-11-06T02:00:00-05:00',
    shortForecast: 'Showers And Thunderstorms Likely', probabilityOfPrecipitation: { unitCode: 'wmoUnit:percent', value: 56 },
    icon: 'https://api.weather.gov/icons/land/night/tsra,60?size=small' }] } };
  assert.deepStrictEqual(plain(logic.nwsHours(live)).map(h => [h.startMs, h.pop, h.thunder]), [[Date.parse('2026-11-06T06:00:00Z'), 56, true]]);
});

test('NWS: an old, short or broken forecast is "could not be loaded", never "no thunderstorms"', () => {
  const now = etDate('2026-10-31', 10).getTime();
  const stale = nwsHourly(now - 150 * 3600000);              // ends hours before now
  const short = nwsHourly(now, () => ({}), 8);
  for (const f of [stale, short, {}, { properties: { periods: 'x' } }, { properties: { periods: [{ startTime: 'garbage', endTime: 'x' }] } }]) {
    const o = logic.nwsOutlook(undefined, f, now);
    assert.deepStrictEqual(plain(o.notes), ['The NWS hourly forecast could not be loaded, so thunderstorms are not shown.'], JSON.stringify(f).slice(0, 60));
    assert.strictEqual(o.items.length, 0);
  }
  assert.deepStrictEqual(plain(logic.nwsOutlook(undefined, nwsHourly(now), now).notes), ['No thunderstorms in the NWS hourly forecast for the next 24 hours.']);
});

test('NWS: what is not there is said - none in effect, or could not be loaded; nothing for what was not asked', () => {
  const now = etDate('2026-10-31', 10).getTime();
  assert.deepStrictEqual(plain(logic.nwsOutlook(nwsFeed(), nwsHourly(now), now).notes),
    ['No NWS alerts in effect for the dock.', 'No thunderstorms in the NWS hourly forecast for the next 24 hours.']);
  assert.deepStrictEqual(plain(logic.nwsOutlook(null, null, now).notes),
    ['NWS alerts could not be loaded.', 'The NWS hourly forecast could not be loaded, so thunderstorms are not shown.']);
  assert.deepStrictEqual(plain(logic.nwsOutlook(undefined, undefined, now)), { items: [], level: null, warning: null, thunderLikely: false, notes: [] });
  const o = logic.nwsOutlook(nwsFeed(nwsAlert(now)), null, now);
  assert.strictEqual(o.items.length, 1);
  assert.deepStrictEqual(plain(o.notes), ['The NWS hourly forecast could not be loaded, so thunderstorms are not shown.'], 'said beside the alerts too');
});

test('NWS: times in boathouse time - today, a weekday this week, a date further out; across the end of daylight saving', () => {
  const now = etDate('2026-10-31', 10).getTime();   // Saturday
  assert.strictEqual(logic.nwsWhen(etDate('2026-10-31', 18).getTime(), now), '6:00 PM');
  assert.strictEqual(logic.nwsWhen(etDate('2026-11-01', 9).getTime(), now), 'Sun 9:00 AM');
  assert.strictEqual(logic.nwsWhen(etDate('2026-11-09', 9).getTime(), now), 'Nov 9, 9:00 AM');
  assert.strictEqual(logic.nwsWhen(etDate('2026-10-31', 14).getTime(), now, true), '2 PM');
  assert.strictEqual(logic.nwsWhen(etDate('2026-10-31', 14, 30).getTime(), now, true), '2:30 PM');
  // 1 AM happens twice on 1 Nov 2026: hours are instants, so the window is right.
  const night = etDate('2026-10-31', 23).getTime();
  const o = logic.nwsOutlook(undefined, nwsHourly(night, thunderAt(1, 3)), night);
  assert.ok(/^Thunderstorms in the NWS forecast, Sun 12 AM &ndash; 2 AM$/.test(o.items[0].headline), o.items[0].headline);
});

test('SECURITY NWS: the feed\'s words are escaped, and the output is ASCII', () => {
  const now = etDate('2026-10-31', 10).getTime();
  const o = logic.nwsOutlook(nwsFeed(nwsAlert(now, { event: 'Wind <img src=x onerror=alert(1)> Advisory',
    description: '* WHAT...Gusts <script>alert(1)</script> to 50 mph — strong.' })),
    nwsHourly(now, (i) => (i === 2 ? { shortForecast: 'Thunder <b>x</b>', probabilityOfPrecipitation: { value: 50 } } : {})), now);
  const all = JSON.stringify(plain(o));
  assert.ok(!/<img|<script|<b>/i.test(all), all);
  assert.ok(/&lt;img/.test(o.items[0].headline) && /&lt;script&gt;/.test(o.items[0].detail));
  for (const i of o.items) assert.ok(/^[\x20-\x7e]*$/.test(i.headline), i.headline);
  // The subject takes the name only as letters, digits and spaces.
  const d = M.computeDigest(logic, { raw: makeRaw(66), history: historyAtTemp(66) },
    { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() }, { available: false }, new Date(),
    { response: null, alerts: nwsFeed(nwsAlert(Date.now(), { event: 'High Wind Warning\r\nBcc: x@example.com' })) }, undefined);
  const s = M.renderSubject(d);
  assert.ok(/^NHRC [A-Za-z]{3} \d+ - NWS High Wind Warning Bcc x example com - /.test(s), s);
  assert.ok(!/[\r\n@]/.test(s), s);
});

test('NWS: nothing in the alerts or the forecast ever says it is safe or clear to row', () => {
  const now = etDate('2026-10-31', 10).getTime();
  const outs = [logic.nwsOutlook(nwsFeed(), nwsHourly(now), now), logic.nwsOutlook(null, null, now),
    logic.nwsOutlook(nwsFeed(nwsAlert(now)), nwsHourly(now, thunderAt(2, 2)), now)];
  for (const o of outs) assert.ok(!GO_AHEAD.test(JSON.stringify(plain(o))) && !/\bsafe\b/i.test(JSON.stringify(plain(o))), JSON.stringify(plain(o)));
});

// ── The page ────────────────────────────────────────────────────────────────

/** A page on a fake NWS: alerts, /points and the hourly forecast. */
function nwsPage(clock, { alerts, points, hourly }) {
  const answer = (v, u) => (typeof v === 'function' ? v(u) : v === undefined ? offline() : reply(v));
  const net = fakeNet([
    [/^https:\/\/api\.weather\.gov\/alerts\/active\?point=/, (u) => answer(alerts, u)],
    [/^https:\/\/api\.weather\.gov\/points\//, (u) => answer(points, u)],
    [/\/forecast\/hourly$/, (u) => answer(hourly, u)],
  ]);
  return Object.assign(loadSite(clock, net.fetch), { net });
}

test('page: a warning and thunder - the red banner, two lines in the summary, the block in the weather card', async () => {
  const now = etDate('2026-10-31', 10).getTime();
  const p = nwsPage(now, { alerts: nwsFeed(nwsAlert(now, { event: 'High Wind Warning', severity: 'Severe' }), nwsAlert(now)),
    points: nwsPoints(), hourly: nwsHourly(now, thunderAt(4, 3, 61, 'Showers And Thunderstorms Likely')) });
  await p.site.loadNwsAlerts();
  await p.site.loadNwsForecast();
  const b = p.els['warn-nws'];
  assert.strictEqual(b.style.display, 'flex');
  assert.strictEqual(b.className, 'warn-banner level-danger');
  assert.strictEqual(p.els['warn-nws-dot'].style.background, 'var(--bad-dot)');
  // Three: their names and times, and where the rest is - a phone keeps the summary on its first screen.
  const body = p.els['warn-nws-body'].innerHTML;
  for (const s of ['<strong>NWS High Wind Warning until 4:00 PM</strong>', '<strong>NWS Wind Advisory until 4:00 PM</strong>',
    '<strong>Thunderstorms in the NWS forecast, 2 PM &ndash; 5 PM</strong>', '<a href="#nws-outlook">details in the weather card</a>',
    'href="https://forecast.weather.gov/MapClick.php?lat=41.3685&lon=-73.1478"']) {
    assert.ok(body.includes(s), `${s} in ${body}`);
  }
  assert.ok(!/Northwest winds|chance of rain/.test(body), 'the details are in the weather card');
  const sum = p.els['sum-nws'].innerHTML;
  assert.ok(/summary-alert danger">NWS High Wind Warning until 4:00 PM</.test(sum), sum);
  assert.ok(/summary-alert warn">NWS Wind Advisory/.test(sum) && /and 1 more, above/.test(sum), sum);
  const card = p.els['nws-outlook'].innerHTML;
  assert.ok(/NWS alerts &amp; thunderstorms/.test(card) && /fog-title">NWS High Wind Warning/.test(card) && /alerts checked 10:00 AM/.test(card), card);
  for (const s of ['Northwest winds 20 to 30 mph', 'chance of rain up to 61%']) assert.ok(card.includes(s), `${s} in the weather card`);
});

test('page: one alert - the banner gives its name, its time and what the NWS says; orange for an advisory', async () => {
  const now = etDate('2026-10-31', 10).getTime();
  const p = nwsPage(now, { alerts: nwsFeed(nwsAlert(now)), points: nwsPoints(), hourly: nwsHourly(now) });
  await p.site.loadNwsAlerts();
  await p.site.loadNwsForecast();
  assert.strictEqual(p.els['warn-nws'].className, 'warn-banner level-warn');
  assert.strictEqual(p.els['warn-nws-dot'].style.background, 'var(--warn-dot)');
  const body = p.els['warn-nws-body'].innerHTML;
  assert.ok(/<strong>NWS Wind Advisory until 4:00 PM<\/strong><span>Northwest winds 20 to 30 mph with gusts up to 50 mph\.<\/span>/.test(body), body);
  assert.ok(!/details in the weather card/.test(body));
  assert.strictEqual(p.els['sum-nws'].innerHTML, '<div class="summary-alert warn">NWS Wind Advisory until 4:00 PM</div>');
});

test('page: no alerts and no thunder - no banner, nothing in the summary, and the card says so', async () => {
  const now = etDate('2026-10-31', 10).getTime();
  const p = nwsPage(now, { alerts: nwsFeed(), points: nwsPoints(), hourly: nwsHourly(now) });
  await p.site.loadNwsAlerts();
  await p.site.loadNwsForecast();
  assert.strictEqual(p.els['warn-nws'].style.display, 'none');
  assert.strictEqual(p.els['sum-nws'].innerHTML, '');
  assert.ok(/No NWS alerts in effect for the dock\. No thunderstorms in the NWS hourly forecast for the next 24 hours\./.test(p.els['nws-outlook'].innerHTML));
});

test('page: the alerts and the forecast come from the dock, with the NWS\'s own JSON; /points once a visit', async () => {
  const now = etDate('2026-10-31', 10).getTime();
  const seen = [];
  const p = nwsPage(now, { alerts: (u) => { seen.push(u); return reply(nwsFeed()); }, points: nwsPoints(), hourly: nwsHourly(now) });
  await p.site.loadNwsAlerts();
  await p.site.loadNwsForecast();
  await p.site.loadNwsForecast();
  assert.deepStrictEqual(seen, ['https://api.weather.gov/alerts/active?point=41.3685,-73.1478']);
  assert.strictEqual(p.net.count(/\/points\/41\.3685,-73\.1478$/), 1, 'the grid square is looked up once');
  assert.strictEqual(p.net.count(/forecast\/hourly$/), 2);
});

test('page: a /points answer pointing anywhere but an NWS gridpoint is refused, and never fetched', async () => {
  const now = etDate('2026-10-31', 10).getTime();
  for (const bad of ['https://evil.example/gridpoints/OKX/58,76/forecast/hourly', 'http://api.weather.gov/gridpoints/OKX/58,76/forecast/hourly',
    'https://api.weather.gov.evil.example/gridpoints/OKX/58,76/forecast/hourly', 'javascript:alert(1)', 42, null]) {
    const p = nwsPage(now, { alerts: nwsFeed(), points: nwsPoints(bad), hourly: nwsHourly(now) });
    await p.site.loadNwsForecast();
    assert.strictEqual(p.net.count(/forecast\/hourly/), 0, String(bad));
    assert.ok(/The NWS hourly forecast could not be loaded/.test(p.els['nws-outlook'].innerHTML), String(bad));
  }
});

test('page: a failed refresh keeps the last alerts for an hour, then says they could not be loaded', async () => {
  let t = etDate('2026-10-31', 10).getTime(), up = true;
  const start = t;
  const p = nwsPage(() => t, { alerts: () => (up ? reply(nwsFeed(nwsAlert(start, { ends: new Date(start + 8 * 3600000).toISOString() }))) : offline()),
    points: nwsPoints(), hourly: nwsHourly(start) });
  await p.site.loadNwsAlerts();
  assert.strictEqual(p.els['warn-nws'].style.display, 'flex');
  up = false; t = start + 30 * 60000;
  await p.site.loadNwsAlerts();
  assert.strictEqual(p.els['warn-nws'].style.display, 'flex', 'one dropped request does not hide the advisory');
  t = start + p.site.NWS_ALERTS_KEEP_MS + 60000;
  await p.site.loadNwsAlerts();
  assert.strictEqual(p.els['warn-nws'].style.display, 'none');
  assert.ok(/NWS alerts could not be loaded\./.test(p.els['nws-outlook'].innerHTML));
  // An answer that is not an alerts list counts as a failure, not as "none".
  const q = nwsPage(start, { alerts: { error: 'busy' }, points: nwsPoints(), hourly: nwsHourly(start) });
  await q.site.loadNwsAlerts();
  assert.ok(/NWS alerts could not be loaded\./.test(q.els['nws-outlook'].innerHTML), q.els['nws-outlook'].innerHTML);
});

test('page: an alert past its end goes at the next minute\'s render, without a new request', async () => {
  let t = etDate('2026-10-31', 10).getTime();
  const start = t;
  const p = nwsPage(() => t, { alerts: nwsFeed(nwsAlert(start, { ends: new Date(start + 20 * 60000).toISOString() })), points: nwsPoints(), hourly: nwsHourly(start) });
  await p.site.loadNwsAlerts();
  assert.strictEqual(p.els['warn-nws'].style.display, 'flex');
  t = start + 21 * 60000;
  p.site.renderNwsOutlook();
  assert.strictEqual(p.els['warn-nws'].style.display, 'none');
  assert.strictEqual(p.net.count(/alerts\/active/), 1);
  const src = fsT.readFileSync(INDEX_PATH, 'utf8');
  const dash = src.slice(src.indexOf('function renderDashboard('), src.indexOf('/* ── RANGE BUTTONS ── */'));
  assert.ok(/renderNwsOutlook\(\);\s*\}\s*$/.test(dash.trim() + '\n') || /renderNwsOutlook\(\);/.test(dash), 'renderDashboard re-renders it every minute');
});

test('page: the fog outlook reads the same dock alerts - a fog advisory makes it likely, and is not repeated in the NWS banner', async () => {
  const now = etDate('2026-10-02', 7).getTime();
  const fog = nwsAlert(now, { event: 'Dense Fog Advisory', severity: 'Moderate', ends: etDate('2026-10-02', 9).toISOString() });
  const net = fakeNet([[/models=/, () => reply(FOG_FX.dry.response)], [/alerts\/active\?point=41\.3685,-73\.1478$/, () => reply(nwsFeed(fog))]]);
  const { site, els } = loadSite(now, net.fetch);
  await site.loadFogOutlook();
  assert.ok(/NWS Dense Fog Advisory in effect until 9:00/.test(els['fog-outlook'].innerHTML), els['fog-outlook'].innerHTML.slice(0, 300));
  assert.strictEqual(els['warn-fog'].style.display, 'flex');
  assert.strictEqual(els['warn-nws'].style.display, 'none', 'one banner for the fog, not two');
  assert.ok(/No other NWS alerts in effect for the dock\./.test(els['nws-outlook'].innerHTML));
  assert.strictEqual(net.count(/alerts\/active/), 1, 'one request serves both');
});

test('page: a fog advisory issued between fog refreshes shows at the next 5-minute alerts check', async () => {
  const now = etDate('2026-10-02', 6).getTime();
  let alerts = nwsFeed();
  const net = fakeNet([[/models=/, () => reply(FOG_FX.dry.response)], [/alerts\/active/, () => reply(alerts)]]);
  const { site, els } = loadSite(now, net.fetch);
  await site.loadFogOutlook();
  assert.ok(!/Dense Fog Advisory/.test(els['fog-outlook'].innerHTML), 'sanity: none yet');
  alerts = nwsFeed(nwsAlert(now, { event: 'Dense Fog Advisory', ends: etDate('2026-10-02', 9).toISOString() }));
  await site.loadNwsAlerts();                    // the 5-minute timer - not the 30-minute fog one
  assert.ok(/NWS Dense Fog Advisory in effect until 9:00/.test(els['fog-outlook'].innerHTML), els['fog-outlook'].innerHTML.slice(0, 200));
  assert.strictEqual(els['warn-fog'].style.display, 'flex');
  assert.strictEqual(net.count(/models=/), 1, 'the models were not asked again');
});

test('page: nothing the NWS sends can break the page - the banner and block simply hold what they can', async () => {
  const now = etDate('2026-10-31', 10).getTime();
  const bomb = new Proxy({}, { get() { throw new Error('boom'); } });
  const { site, els } = loadSite(now);
  for (const [a, f] of [[bomb, bomb], [{ features: bomb }, { properties: bomb }], [{ features: [{ properties: bomb }] }, { properties: { periods: [bomb] } }]]) {
    Object.assign(site.state, { nwsAlertsLoaded: true, nwsForecastLoaded: true, nwsAlerts: a, nwsForecast: f });
    site.renderNwsOutlook();   // must not throw
  }
  assert.ok(els.__logged.some(l => /NWS alerts failed/.test(String(l[1]))), 'the failure is logged');
});

test('page: refreshAll and the timers load the NWS alerts every 5 minutes and the forecast every 30', () => {
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  const body = html.match(/function refreshAll\(\) \{([\s\S]*?)\n\}/)[1];
  assert.ok(/loadNwsForecast\(\)/.test(body) && /loadFogOutlook\(\)/.test(body), body);
  assert.ok(/setInterval\(loadNwsAlerts, 300_000\)/.test(html));
  assert.ok(/setInterval\(loadNwsForecast, 1_800_000\)/.test(html));
  const fog = html.slice(html.indexOf('function loadFogOutlook()'), html.indexOf('const FOG_KEEP_MS'));
  assert.ok(/loadNwsAlerts\(\)/.test(fog), 'the fog outlook loads the alerts through the shared loader');
  assert.ok(!/alerts\/active/.test(fog), 'and does not fetch them itself');
});

test('page: the page load asks the NWS once for each: alerts, /points, the hourly forecast', async () => {
  const t = etDate('2026-10-31', 10).getTime();
  const net = fakeNet([
    [/^data\.json/, () => reply(makeRaw(66, new Date(t - 60000)))], [/^history\.json/, () => reply(histUpTo(t - 60000, 66))],
    [/api\.open-meteo\.com.*models=/, () => reply(FOG_FX.dry.response)], [/api\.open-meteo\.com/, () => reply(WEATHER_FORECAST)],
    [/api\.weather\.gov\/stations\//, () => reply(stationObs(t))], [/alerts\/active/, () => reply(nwsFeed())],
    [/api\.weather\.gov\/points\//, () => reply(nwsPoints())], [/forecast\/hourly$/, () => reply(nwsHourly(t))],
    [/stageflow/, (u) => reply(riverSeries(t, 3, /observed$/.test(u) ? 'observed' : 'forecast'))],
  ]);
  const { els } = loadSite(t, net.fetch);
  els.__fire('window', 'DOMContentLoaded');
  await settle();
  assert.deepStrictEqual([/alerts\/active/, /\/points\//, /forecast\/hourly$/].map(r => net.count(r)), [1, 1, 1]);
  assert.ok(/No NWS alerts in effect/.test(els['nws-outlook'].innerHTML), els['nws-outlook'].innerHTML);
});

// ── The email ───────────────────────────────────────────────────────────────

function nwsDigest({ alerts, forecast, now = new Date() } = {}) {
  return M.computeDigest(logic, { raw: makeRaw(66), history: historyAtTemp(66) },
    { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() },
    { available: true, code: 3, tempF: 60, feelsF: null, windMph: 8, gustMph: 14, dir: 'NW', atMs: Date.now() }, now,
    { response: null, alerts }, forecast);
}

test('email: alerts and thunder in a box under the rules banner, red for a warning, with the NWS link', () => {
  const now = Date.now();
  const d = nwsDigest({ alerts: nwsFeed(nwsAlert(now, { event: 'Flood Warning', severity: 'Severe' }), nwsAlert(now)),
    forecast: nwsHourly(now, thunderAt(3, 2, 70, 'Showers And Thunderstorms')) });
  const html = M.renderEmailHtml(d);
  assert.strictEqual(d.nws.level, 'danger');
  for (const s of ['NWS Flood Warning until', 'NWS Wind Advisory until', 'Thunderstorms in the NWS forecast,', 'Northwest winds 20 to 30 mph',
    'chance of rain up to 70%', 'https://forecast.weather.gov/MapClick.php?lat=41.3685&amp;lon=-73.1478']) {
    assert.ok(html.includes(s), `${s} missing`);
  }
  assert.ok(html.indexOf('NWS Flood Warning') < html.indexOf('Boat restrictions'.toUpperCase()) || html.indexOf('NWS Flood Warning') < html.indexOf('Boat restrictions'), 'above the boats');
  assert.ok(html.includes('#96201f'), 'the red of a "no" status');
  assert.ok(!/[^\x00-\x7f]/.test(html), 'ASCII only');
  assert.ok(!/rgba\(|\sclass=|<style/i.test(html));
});

test('email: no alerts and no thunder - one line in the weather section; failures said there too', () => {
  const now = Date.now();
  const quiet = M.renderEmailHtml(nwsDigest({ alerts: nwsFeed(), forecast: nwsHourly(now) }));
  assert.ok(/No NWS alerts in effect for the dock\. No thunderstorms in the NWS hourly forecast for the next 24 hours\./.test(quiet));
  assert.ok(!/full text at weather\.gov/.test(quiet), 'no box');
  const failed = M.renderEmailHtml(nwsDigest({ alerts: null, forecast: null }));
  assert.ok(/NWS alerts could not be loaded\. The NWS hourly forecast could not be loaded, so thunderstorms are not shown\./.test(failed));
  // A digest built without the NWS inputs (as older callers do) says nothing about them.
  const none = M.renderEmailHtml(M.computeDigest(logic, { raw: makeRaw(66), history: historyAtTemp(66) },
    { level: 5, isEstimate: false, failed: false, stale: false, ageMs: 0, lastObsTs: Date.now() }, { available: false }, new Date()));
  assert.ok(!/NWS alerts|NWS hourly/.test(none));
});

test('email subject: an NWS warning leads it, then likely thunderstorms; advisories, watches and slight chances do not', () => {
  const now = Date.now();
  const subj = (alerts, forecast) => M.renderSubject(nwsDigest({ alerts, forecast }));
  assert.ok(/^NHRC \S+ \d+ - NWS High Wind Warning - /.test(subj(nwsFeed(nwsAlert(now, { event: 'High Wind Warning' })), nwsHourly(now))));
  assert.ok(/^NHRC \S+ \d+ - THUNDERSTORMS LIKELY - /.test(subj(nwsFeed(), nwsHourly(now, thunderAt(5, 2, 60)))));
  assert.ok(/ - NWS Severe Thunderstorm Warning - /.test(subj(nwsFeed(nwsAlert(now, { event: 'Severe Thunderstorm Warning' })), nwsHourly(now, thunderAt(1, 2, 80)))),
    'the warning, not both');
  for (const [a, f] of [[nwsFeed(nwsAlert(now)), nwsHourly(now)], [nwsFeed(nwsAlert(now, { event: 'Tornado Watch' })), nwsHourly(now)],
    [nwsFeed(), nwsHourly(now, thunderAt(5, 2, 20, 'Slight Chance Showers And Thunderstorms'))], [null, null]]) {
    const s = subj(a, f);
    assert.ok(!/NWS|THUNDER/.test(s), s);
  }
  // Fog and a warning together: both, the warning first.
  const both = M.renderSubject(Object.assign(nwsDigest({ alerts: nwsFeed(nwsAlert(now, { event: 'Flood Warning' })), forecast: nwsHourly(now) }),
    { fog: { level: 'likely' } }));
  assert.ok(/ - NWS Flood Warning - FOG RISK - /.test(both), both);
});

test('email: the NWS loaders - the dock\'s alerts, /points then the hourly forecast, with the NWS headers; null on any failure', async () => {
  const realFetch = global.fetch;
  const calls = [];
  const answer = (url) => {
    if (/alerts\/active/.test(url)) return nwsFeed(nwsAlert(Date.now()));
    if (/\/points\//.test(url)) return nwsPoints();
    if (/forecast\/hourly$/.test(url)) return nwsHourly(Date.now(), thunderAt(2, 2));
    if (/models=/.test(url)) return FOG_FX.dry.response;
    throw new Error('unexpected ' + url);
  };
  global.fetch = async (url, opts) => { calls.push({ url: String(url), headers: (opts && opts.headers) || {} }); return { ok: true, status: 200, json: async () => answer(String(url)) }; };
  try {
    const fi = await M.loadFogInputs(logic);
    assert.strictEqual(fi.alerts.features.length, 1);
    const f = await M.loadNwsForecast(logic);
    assert.ok(f && f.properties.periods.length === 156);
    const nws = calls.filter(c => /api\.weather\.gov/.test(c.url));
    assert.deepStrictEqual(nws.map(c => c.url), ['https://api.weather.gov/alerts/active?point=41.3685,-73.1478',
      'https://api.weather.gov/points/41.3685,-73.1478', NWS_HOURLY_URL]);
    for (const c of nws) assert.ok(/roworno\.com/.test(c.headers['User-Agent']) && c.headers.Accept === 'application/geo+json', JSON.stringify(c.headers));
    global.fetch = async (url) => ({ ok: true, status: 200, json: async () => (/\/points\//.test(String(url)) ? nwsPoints('https://evil.example/x') : nwsHourly(Date.now())) });
    assert.strictEqual(await M.loadNwsForecast(logic), null, 'a foreign forecast address is refused');
    global.fetch = async () => { throw new Error('offline'); };
    assert.strictEqual(await M.loadNwsForecast(logic), null);
    assert.strictEqual((await M.loadFogInputs(logic)).alerts, null);
    global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ error: 'busy' }) });
    assert.strictEqual((await M.loadFogInputs(logic)).alerts, null, 'not an alerts list is a failure, not "none"');
  } finally { global.fetch = realFetch; }
  const src = fsT.readFileSync(path.join(__dirname, 'daily_email.js'), 'utf8');
  assert.ok(/loadFogInputs\(logic\), loadNwsForecast\(logic\),/.test(src) && /computeDigest\(logic, local, river, weather, new Date\(\), fogInputs, nwsForecast\)/.test(src), 'build() uses them');
});

test('email: a broken NWS answer never stops the email', () => {
  const bomb = new Proxy({}, { get() { throw new Error('boom'); } });
  for (const [a, f] of [[bomb, bomb], [{ features: bomb }, { properties: bomb }]]) {
    const d = nwsDigest({ alerts: a, forecast: f });
    const html = M.renderEmailHtml(d);
    assert.ok(/NWS alerts could not be loaded\./.test(html), 'stated as unavailable');
    assert.ok(/Boat restrictions/i.test(html), 'the rest of the email is there');
  }
});

// ═══════════════════════════════════════════════════════════════════════════
section('17. Fast and dependable on a phone');
// ═══════════════════════════════════════════════════════════════════════════

test('phone: the header logo is an 11 KB picture, three times its shown size - not the 107 KB SVG, as a picture or as an icon', () => {
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  assert.ok(/<div class="header-logo-wrap"><img src="nhrc-logo-header\.png" width="240" height="200" alt="NHRC Logo"\/><\/div>/.test(markup));
  assert.ok(!/(src|href)="NHRC_logo\.svg"/.test(markup), 'the SVG is not loaded by the page');
  const png = fsT.readFileSync(path.join(__dirname, '..', 'nhrc-logo-header.png'));
  assert.strictEqual(png.slice(1, 4).toString(), 'PNG');
  assert.deepStrictEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [240, 200], 'width, height');
  assert.ok(png.length <= 16 * 1024, `${png.length} bytes`);
  // Shown at most 96px x 78% across - 75 CSS pixels - so 240 covers a 3x screen.
  assert.ok(/\.header-logo-wrap\{width:clamp\(72px,12vw,96px\)/.test(html) && /\.header-logo-wrap img\{width:78%;height:78%;object-fit:contain;\}/.test(html));
});

// The chart library as it arrives on a page: a stand-in Chart that records what it drew.
function arriveChartLibs(els, ok = true) {
  const drawn = [];
  if (ok) {
    els.__sandbox.Chart = function (ctx, cfg) { drawn.push(cfg); return { data: cfg.data, options: cfg.options || {}, destroy() {}, update() {} }; };
    els.__sandbox.moment = function () {};
    els.__scripts.forEach(s => s.onload && s.onload());
  } else {
    els.__scripts[0].onerror();
  }
  return drawn;
}

test('phone: no chart library in <head> - nothing on the page waits for it', () => {
  const html = fsT.readFileSync(INDEX_PATH, 'utf8');
  const head = html.slice(0, html.indexOf('</head>')).replace(/<!--[\s\S]*?-->/g, '');
  assert.ok(!/<script[^>]+src=/i.test(head), 'no external script in <head>');
  assert.ok(!/chart\.umd|moment\.min|chartjs-adapter/.test(head));
  const css = head.match(/<link rel="stylesheet" href="https:\/\/unpkg\.com\/leaflet@1\.9\.4\/dist\/leaflet\.css"[^>]*>/)[0];
  assert.ok(/media="print" onload="this\.media='all'"/.test(css), 'the map\'s styles do not hold up the page either');
});

test('phone: the chart library loads once, in order, when a chart is near - then both charts are drawn', async () => {
  const t = Date.now();
  const net = fakeNet([[/^data\.json/, () => reply(makeRaw(66, new Date(t - 60000)))], [/^history\.json/, () => reply(histUpTo(t - 60000, 66))],
    [/stageflow\/(observed|forecast)$/, (u) => reply(riverSeries(t, 3, /observed$/.test(u) ? 'observed' : 'forecast'))]]);
  let near = null;
  class IO { constructor(cb, o) { this.cb = cb; this.o = o; this.watched = []; near = this; } observe(e) { this.watched.push(e); } disconnect() { this.off = true; } }
  const { site, els } = loadSite(t, net.fetch, { Chart: undefined, IntersectionObserver: IO,
    querySelector: (sel, el) => (sel === '.chart-card' ? el('__chart-card') : null) });
  site.watchChartsNear();
  await site.loadData();
  await site.loadRiverData();
  assert.strictEqual(els.__scripts.length, 0, 'nothing loaded while the charts are far down the page');
  assert.ok(/Loading the chart/.test(els['chart-single-msg'].innerHTML), els['chart-single-msg'].innerHTML);
  assert.strictEqual(near.o.rootMargin, site.CHART_NEAR_MARGIN);
  assert.deepStrictEqual(near.watched.map(e => e.id), ['__chart-card', 'river-content'], 'the cards, not the hidden charts');
  near.cb([{ isIntersecting: false }]);
  assert.strictEqual(els.__scripts.length, 0);
  near.cb([{ isIntersecting: true }]);
  assert.ok(near.off, 'watched once');
  assert.deepStrictEqual(els.__scripts.map(s => [s.src.replace(/^.*\/ajax\/libs\//, ''), s.async]),
    [['Chart.js/4.4.1/chart.umd.min.js', false], ['moment.js/2.29.4/moment.min.js', false], ['chartjs-adapter-moment/1.0.1/chartjs-adapter-moment.min.js', false]],
    'all three, run in order');
  assert.ok(els.__scripts.every(s => /^sha512-[A-Za-z0-9+/]{86}==$/.test(s.integrity) && s.crossOrigin === 'anonymous'),
    'each with its fingerprint (Subresource Integrity): a file the CDN changed is refused, never run');
  assert.strictEqual(new Set(els.__scripts.map(s => s.integrity)).size, 3, 'its own, each');
  const drawn = arriveChartLibs(els);
  await settle();
  assert.strictEqual(drawn.length, 2, 'the temperature chart and the river chart');
  assert.ok(site.chart && site.riverChart);
  assert.strictEqual(els['chart-single-msg'].style.display, 'none');
  site.loadChartLibs();
  assert.strictEqual(els.__scripts.length, 3, 'never loaded twice');
});

test('SECURITY: every script and style from another server is pinned by its hash, and a link that opens a new tab gets no hold on this one', () => {
  const html = fsT.readFileSync(INDEX_PATH, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const loads = (html.match(/<(script|link)\b[^>]*\b(src|href)="https?:\/\/[^"]*"[^>]*>/g) || [])
    .filter(t => /^<script/.test(t) || /\brel="stylesheet"/.test(t));
  assert.ok(loads.length >= 2, 'the map\'s script and styles at least');
  for (const t of loads) {
    assert.ok(/\bintegrity="sha(256|384|512)-[A-Za-z0-9+/]{43,86}=*"/.test(t) && /\bcrossorigin=/.test(t), `not pinned: ${t}`);
  }
  // The chart libraries, added later by the page's script: each has its own.
  const libs = [...html.match(/const CHART_LIBS = \[([\s\S]*?)\];/)[1].matchAll(/'(https:[^']+)'/g)].map(m => m[1]);
  const sri = html.match(/const CHART_LIBS_SRI = \{([\s\S]*?)\};/)[1];
  assert.strictEqual(libs.length, 3);
  for (const u of libs) assert.ok(new RegExp(`'${u.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}':\\s*'sha512-`).test(sri), `no fingerprint for ${u}`);
  // A tab opened by a link gets no hold on this page (window.opener), in older browsers too.
  const blank = html.match(/<a\b[^>]*\btarget="_blank"[^>]*>/g) || [];
  assert.ok(blank.length >= 10, `${blank.length} links`);
  for (const l of blank) assert.ok(/\brel="[^"]*\bnoopener\b/.test(l), `no rel="noopener": ${l.slice(0, 100)}`);
});

test('phone: the chart library cannot load - each chart says so, the rest of the page is untouched, and it is tried again after 5 minutes', async () => {
  let t = Date.now();
  const net = fakeNet([[/^data\.json/, () => reply(makeRaw(66, new Date(t - 60000)))], [/^history\.json/, () => reply(histUpTo(t - 60000, 66))],
    [/stageflow\/(observed|forecast)$/, (u) => reply(riverSeries(t, 9.5, /observed$/.test(u) ? 'observed' : 'forecast'))]]);
  const { site, els } = loadSite(() => t, net.fetch, { Chart: undefined });
  site.watchChartsNear();                       // no IntersectionObserver: at once
  await site.loadData();
  await site.loadRiverData();
  arriveChartLibs(els, false);
  await settle();
  assert.ok(/Chart unavailable/.test(els['chart-single-msg'].innerHTML), els['chart-single-msg'].innerHTML);
  assert.ok(/Chart unavailable/.test(els['river-chart__parent'].innerHTML));
  assert.strictEqual(els['min-val'].textContent, '66.0°F', 'the stats');
  assert.ok(/9\.5 ft/.test(els['sum-river'].innerHTML) && /Allowed/.test(els['tiers-grid'].innerHTML), 'the river and the rules');
  const tried = els.__scripts.length;
  await site.loadData();
  els.__rangeButtons.find(b => b.dataset.d === '7').handlers.click();   // the chart is drawn again
  await settle();
  assert.strictEqual(els.__scripts.length, tried, 'not again at the next refresh, nor at a click');
  assert.ok(/Chart unavailable/.test(els['chart-single-msg'].innerHTML));
  t += site.CHART_LIBS_RETRY_MS + 1000;
  site.chartsWhenReady();
  assert.strictEqual(els.__scripts.length, tried + 3, 'tried again after 5 minutes');
});

test('phone: the page starts watching for the charts when it opens', async () => {
  const t = Date.now();
  const net = fakeNet([[/^data\.json/, () => reply(makeRaw(66, new Date(t - 60000)))], [/^history\.json/, () => reply(histUpTo(t - 60000, 66))]]);
  let watching = 0;
  class IO { constructor() { watching += 1; } observe() {} disconnect() {} }
  const { els } = loadSite(t, net.fetch, { Chart: undefined, IntersectionObserver: IO });
  els.__fire('window', 'DOMContentLoaded');
  await settle();
  assert.strictEqual(watching, 1, 'one watcher, for both charts');
  assert.strictEqual(els.__scripts.length, 0, 'and nothing loaded until a chart is near');
  // Where the browser cannot watch, the library loads as soon as a chart is drawn.
  const p = loadSite(t, net.fetch, { Chart: undefined });
  p.els.__fire('window', 'DOMContentLoaded');
  await settle();
  assert.strictEqual(p.els.__scripts.length, 3);
});

// ── The Worker's days first, the archive when it is needed ──

/** Readings every 15 minutes, `days` back from endMs; skip(ts) leaves some out. */
function quarterHours(endMs, days, tempAt = () => 66, skip = () => false) {
  const out = [];
  for (let ts = endMs - days * 86400000; ts <= endMs; ts += 15 * 60000) if (!skip(ts)) out.push({ ts, tempF: tempAt(ts) });
  return out;
}
/** Boathouse date and hour of an instant. */
function etParts(ms) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const g = t => p.find(x => x.type === t).value;
  return { ymd: `${g('year')}-${g('month')}-${g('day')}`, hour: +g('hour') };
}

test('rules: the Worker\'s 16 days hold every morning the rules read, at any hour, across daylight saving; 14 days would not', () => {
  const { site } = loadSite(Date.now());
  const cover = (nowMs, days) => site.__rulesCoveredBy(quarterHours(nowMs, days), nowMs);
  for (const day of ['2026-10-31', '2026-11-01', '2026-11-02', '2026-03-08', '2026-07-15']) {
    for (let h = 0; h < 24; h++) {
      let now;
      try { now = etDate(day, h, 7).getTime(); } catch (e) { continue; }   // 2:07 AM does not happen on 8 March
      assert.strictEqual(cover(now, 16), true, `${day} ${h}:07 with 16 days`);
    }
  }
  // 14 days stop short of the oldest morning once the day is past 5 AM.
  assert.strictEqual(cover(etDate('2026-10-31', 12).getTime(), 14), false);
  assert.strictEqual(site.__MORNING_WINDOW.lookbackDays, 14);
});

test('rules: a morning missing from the Worker\'s days means the archive is needed - today\'s only once it is over', () => {
  const { site } = loadSite(Date.now());
  const now = etDate('2026-10-31', 12).getTime();
  const missing = (ymd) => quarterHours(now, 16, () => 60, ts => { const e = etParts(ts); return e.ymd === ymd && e.hour >= 5 && e.hour < 11; });
  assert.strictEqual(site.__rulesCoveredBy(missing('2026-10-24'), now), false, 'a whole morning a week ago');
  assert.strictEqual(site.__rulesCoveredBy(missing('2026-10-17'), now), false, 'the oldest morning the rules read');
  assert.strictEqual(site.__rulesCoveredBy(missing('2026-10-16'), now), true, 'a morning older than the rules read');
  // One reading in a morning is enough to hold it.
  const one = quarterHours(now, 16, () => 60, ts => { const e = etParts(ts); return e.ymd === '2026-10-24' && e.hour >= 5 && e.hour < 11 && e.hour !== 8; });
  assert.strictEqual(site.__rulesCoveredBy(one, now), true);
  // 5:07 AM: today's morning has begun, with no reading yet - the rules read
  // it only once it is over (at 11), so it is not asked for.
  const early = etDate('2026-10-31', 5, 7).getTime();
  assert.strictEqual(site.__rulesCoveredBy(quarterHours(etDate('2026-10-31', 4, 59).getTime(), 16), early), true);
  // 3 AM: nor before it begins.
  const night = etDate('2026-10-31', 3).getTime();
  assert.strictEqual(site.__rulesCoveredBy(quarterHours(night, 16), night), true);
  // 11:07 AM: it is over, and without its readings the archive is needed.
  const late = etDate('2026-10-31', 11, 7).getTime();
  assert.strictEqual(site.__rulesCoveredBy(missing('2026-10-31').filter(h => h.ts <= late), late), false);
  assert.strictEqual(site.__rulesCoveredBy(quarterHours(late, 16), late), true);
  for (const bad of [null, [], 'x', [{}]]) assert.strictEqual(site.__rulesCoveredBy(bad, now), false);
});

test('SAFETY rules: from the Worker\'s days the rules are never laxer than from the whole archive - 400 random histories', () => {
  // The archive may hold readings the Worker missed (GitHub polls the sensor
  // when the Worker falls behind). Whenever the Worker's days hold a reading in
  // every morning the rules read, the zone they give is the archive's, or a
  // stricter one. Seeded, so a failure can be replayed.
  let seed = 20261031;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  let clockNow = 0;
  const { site } = loadSite(() => clockNow);              // the page's clock follows each case
  const STRICT = { winter: 3, fourOar: 2, coldWater: 1, normal: 0 };
  const zoneFrom = (hist, nowMs, tempF) => {
    site.state.allHistory = hist; site.state.lastTempF = tempF; site.state.lastFetchedAt = new Date(nowMs);
    return site.getEffectiveLevel(tempF).zone;
  };
  let compared = 0, stricter = 0;
  const same = new Set();
  for (let i = 0; i < 400; i++) {
    const day = ['2026-10-31', '2026-11-01', '2026-11-20', '2026-05-12', '2026-08-02'][Math.floor(rnd() * 5)];
    const now = etDate(day, Math.floor(rnd() * 24) === 2 ? 3 : Math.floor(rnd() * 24), Math.floor(rnd() * 60)).getTime();
    clockNow = now;
    const base = 38 + rnd() * 30, swing = rnd() * 8;
    const full = quarterHours(now, 16, (ts) => Math.round((base + swing * Math.sin(ts / 9e6) + rnd() * 2) * 10) / 10,
      () => rnd() < 0.03);                                   // the archive has its own small gaps
    const sub = full.filter(() => rnd() > rnd() * 0.6);      // the Worker misses up to 60% of them
    if (!site.__rulesCoveredBy(sub, now)) continue;          // the page would fetch the archive
    const tempF = full[full.length - 1].tempF;
    const a = zoneFrom(full, now, tempF), b = zoneFrom(sub, now, tempF);
    assert.ok(STRICT[b] >= STRICT[a], `case ${i} (${day}): the Worker's days gave ${b}, the archive ${a}`);
    compared++; if (STRICT[b] > STRICT[a]) stricter++; else if (a !== 'winter') same.add(a);
  }
  assert.ok(compared > 100, `${compared} compared`);
  assert.ok(same.size >= 2, `the zones compared vary: ${[...same]}`);
});

test('SAFETY rules: why the check exists - a cold morning missing from the Worker\'s days would lift a restriction early', () => {
  const now = etDate('2026-10-31', 12).getTime();
  const { site } = loadSite(now);
  // Warm (61°F) mornings, then three cold ones in a row (55°F, the 29th to
  // the 31st): the archive has Cold Water. Without the 30th, the Worker's
  // days would have two cold mornings, not three.
  const tempAt = (ts) => (['2026-10-29', '2026-10-30', '2026-10-31'].includes(etParts(ts).ymd) ? 55 : 61);
  const full = quarterHours(now, 16, tempAt);
  const sub = full.filter(h => !(etParts(h.ts).ymd === '2026-10-30' && etParts(h.ts).hour >= 5 && etParts(h.ts).hour < 11));
  const realNow = Date.now; Date.now = () => now;
  try {
    site.state.lastTempF = 61; site.state.lastFetchedAt = new Date(now);
    site.state.allHistory = full;
    const fromArchive = site.getEffectiveLevel(61).zone;
    site.state.allHistory = sub;
    const fromGap = site.getEffectiveLevel(61).zone;
    const STRICT = { winter: 3, fourOar: 2, coldWater: 1, normal: 0 };
    assert.ok(STRICT[fromGap] < STRICT[fromArchive], `without that morning the rules would be laxer: ${fromGap}, not ${fromArchive}`);
    assert.strictEqual(site.__rulesCoveredBy(sub, now), false, 'so with that gap the page fetches the archive');
  } finally { Date.now = realNow; }
});

/** A page whose history.json can be held, answered, or stopped. */
function archivePage(clock, { worker, archive }) {
  const ctl = { calls: 0, aborted: 0, release: null };
  const fetch = (url, opts = {}) => {
    url = String(url);
    if (url === W_RECENT) return worker === undefined ? offline() : reply(typeof worker === 'function' ? worker() : worker);
    if (url === W_LATEST) return offline();
    if (/^data\.json/.test(url)) return reply(makeRaw(64, new Date(typeof clock === 'function' ? clock() : clock)));
    if (/^history\.json/.test(url)) {
      ctl.calls++;
      return new Promise((resolve, reject) => {
        if (opts.signal) opts.signal.addEventListener('abort', () => { ctl.aborted++; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
        const answer = () => (archive === null ? resolve({ ok: false, status: 503, json: () => Promise.resolve({}) })
          : resolve({ ok: true, status: 200, json: () => Promise.resolve(typeof archive === 'function' ? archive() : archive) }));
        ctl.release = answer;
        if (!ctl.hold) answer();
      });
    }
    return Promise.reject(new Error('unexpected ' + url));
  };
  const p = loadSite(clock, fetch, { AbortController });
  return Object.assign(p, { ctl });
}
const iso = (list) => list.map(h => ({ ts: new Date(h.ts).toISOString().replace(/\.\d{3}Z$/, 'Z'), tempF: h.tempF, tempC: 18 }));

test('phone: with the Worker\'s 16 days, history.json is stopped the first time and never asked for again', async () => {
  let t = etDate('2026-10-31', 9).getTime();
  const p = archivePage(() => t, { worker: () => iso(quarterHours(t, 16, () => 64)), archive: () => iso(quarterHours(t - HOUR, 400, () => 60)) });
  p.ctl.hold = true;                                        // the archive is slower than the Worker's days
  await p.site.loadData();
  assert.deepStrictEqual([p.ctl.calls, p.ctl.aborted], [1, 1], 'asked for while unsure, then stopped');
  assert.strictEqual(p.site.state.archive.length, 0);
  assert.strictEqual(p.site.state.recentCovers, true);
  assert.ok(/^\d{1,3}(,\d{3})* readings in the last 16 days$/.test(p.els['info-count'].textContent), p.els['info-count'].textContent);
  assert.ok(/No temperature restrictions|COLD|Cold|restriction/i.test(p.els['rule-banner'].innerHTML), 'the rules were applied');
  for (let i = 0; i < 4; i++) { t += 15 * 60000; await p.site.loadData(); }
  assert.strictEqual(p.ctl.calls, 1, 'and never again');
});

test('outage: over an hour between two of the Worker\'s readings in the last week - the archive is wanted too; a gap still open, an older one, or a short one is not', () => {
  const now = etDate('2026-11-16', 12).getTime();
  const { site } = loadSite(now);
  const gap = (from, to) => quarterHours(now, 16, () => 53, ts => ts > from && ts < to);
  assert.strictEqual(site.__recentGap(quarterHours(now, 16), now), false, 'every quarter hour');
  const t = etDate('2026-11-14', 8, 15).getTime();
  assert.strictEqual(site.__recentGap(gap(t, t + 3 * HOUR), now), true, 'three hours, two days ago (the internet down)');
  assert.strictEqual(site.__recentGap(gap(t, t + 45 * 60000), now), false, 'two readings missed: 45 minutes between two');
  assert.strictEqual(site.__recentGap(gap(t, t + 60 * 60000), now), false, 'three missed: an hour - not more than an hour');
  assert.strictEqual(site.__recentGap(gap(t, t + 75 * 60000), now), true, 'four missed: 75 minutes');
  const old = now - 10 * 86400000;
  assert.strictEqual(site.__recentGap(gap(old, old + 5 * HOUR), now), false, 'ten days ago: the 30-day chart fetches the archive anyway');
  const edge = now - 7 * 86400000;
  assert.strictEqual(site.__recentGap(gap(edge - 2 * HOUR, edge + 2 * HOUR), now), true, 'one that ends inside the week');
  assert.strictEqual(site.__recentGap(gap(now - 3 * HOUR, now + 1), now), false, 'still open: nothing since - the archive has nothing either');
  for (const bad of [null, [], 'x', [{}], [{ ts: NaN }]]) assert.strictEqual(site.__recentGap(bad, now), false);
});

test('outage: readings added to the archive later (a Govee export) show on opening - the Worker\'s days with a gap are not taken as enough', async () => {
  const t = etDate('2026-11-16', 12).getTime();
  const out = [etDate('2026-11-14', 13).getTime(), etDate('2026-11-14', 18).getTime()];   // an afternoon: every morning still there
  const worker = iso(quarterHours(t, 16, () => 64, ts => ts > out[0] && ts < out[1]));
  const archive = iso(quarterHours(t - 2 * HOUR, 30, (ts) => (ts > out[0] && ts < out[1] ? 51 : 64)));
  const p = archivePage(t, { worker, archive });
  assert.strictEqual(p.site.__rulesCoveredBy(p.site.normalizeHistory(worker), t), true, 'the mornings are all there');
  await p.site.loadData();
  assert.deepStrictEqual([p.ctl.calls, p.ctl.aborted], [1, 0], 'the archive is downloaded, not stopped');
  assert.strictEqual(p.site.state.recentCovers, false);
  const inGap = p.site.state.allHistory.filter(h => h.ts > out[0] && h.ts < out[1]);
  assert.ok(inGap.length >= 18 && inGap.every(h => h.tempF === 51), `the afternoon's readings, from the archive: ${inGap.length}`);
  // Without the gap the archive is stopped, as before (see the first of these tests).
  const q = archivePage(t, { worker: iso(quarterHours(t, 16, () => 64)), archive });
  q.ctl.hold = true;
  await q.site.loadData();
  assert.deepStrictEqual([q.ctl.calls, q.ctl.aborted], [1, 1]);
});

test('phone: a new Worker (3 days) - the archive is downloaded and merged, as before', async () => {
  const t = etDate('2026-10-31', 9).getTime();
  const p = archivePage(t, { worker: iso(quarterHours(t, 3, () => 64)), archive: iso(quarterHours(t - 6 * HOUR, 30, () => 60)) });
  await p.site.loadData();
  assert.deepStrictEqual([p.ctl.calls, p.ctl.aborted], [1, 0]);
  assert.ok(p.site.state.archive.length > 2000);
  assert.ok(p.site.state.allHistory[0].ts <= t - 29 * 86400000, 'the archive\'s 30 days are in');
  assert.ok(/^[\d,]+ readings$/.test(p.els['info-count'].textContent), p.els['info-count'].textContent);
});

test('phone: 30 days, 3 months, all time - the page says it is loading the full history, then shows it; a failure says so, and a click tries again', async () => {
  const t = etDate('2026-10-31', 9).getTime();
  let archive = null;
  const p = archivePage(t, { worker: iso(quarterHours(t, 16, () => 64)), archive: () => archive });
  await p.site.loadData();
  const click = (d) => p.els.__rangeButtons.find(b => b.dataset.d === d).handlers.click();
  p.ctl.hold = true;
  click('30');
  assert.ok(/Loading the full history/.test(p.els['chart-single-msg'].innerHTML), p.els['chart-single-msg'].innerHTML);
  assert.strictEqual(p.els['min-val'].textContent, '--', 'no 16-day numbers under a 30-day label');
  p.ctl.release();                                          // history.json answers 503
  await settle();
  assert.ok(/The full history could not be loaded/.test(p.els['chart-single-msg'].innerHTML));
  archive = iso(quarterHours(t - HOUR, 90, (ts) => (ts < t - 20 * 86400000 ? 50 : 64)));
  p.ctl.hold = false;
  click('90');
  await settle();
  assert.strictEqual(p.els['min-val'].textContent, '50.0°F', 'the archive\'s older, colder readings are in');
  assert.strictEqual(p.els['min-label'].textContent, 'Min (3 months)');
  click('1');
  assert.strictEqual(p.els['min-val'].textContent, '64.0°F');
  const before = p.ctl.calls;
  click('0');
  await settle();
  assert.strictEqual(p.ctl.calls, before, 'kept: not downloaded again');
});

test('phone: each of 30 days, 3 months and all time asks for the archive; 24h and 7 days do not', async () => {
  const t = etDate('2026-10-31', 9).getTime();
  for (const [d, needs] of [['30', true], ['90', true], ['0', true], ['7', false], ['1', false]]) {
    const p = archivePage(t, { worker: iso(quarterHours(t, 16, () => 64)), archive: iso(quarterHours(t - HOUR, 40, () => 60)) });
    await p.site.loadData();
    p.ctl.hold = true;
    const before = p.ctl.calls;
    p.els.__rangeButtons.find(b => b.dataset.d === d).handlers.click();
    assert.strictEqual(p.ctl.calls - before, needs ? 1 : 0, `range ${d}`);
    assert.strictEqual(/Loading the full history/.test(p.els['chart-single-msg'].innerHTML), needs, `range ${d}`);
  }
});

test('phone: Download CSV with only the Worker\'s days downloads the archive first, then every reading', async () => {
  const t = etDate('2026-10-31', 9).getTime();
  const p = archivePage(t, { worker: iso(quarterHours(t, 16, () => 64)), archive: iso(quarterHours(t - HOUR, 40, () => 60)) });
  await p.site.loadData();
  const n16 = p.site.state.allHistory.length;
  await p.site.downloadCSV();
  const rows = p.els.__blobParts.join('').trim().split('\n').length - 1;
  assert.ok(rows > n16 * 2, `${rows} rows, not just the Worker's ${n16}`);
  assert.strictEqual(p.els['__created'].clicked, 1);
});

test('phone: Download CSV when the archive cannot be loaded says so, and downloads nothing', async () => {
  const t = etDate('2026-10-31', 9).getTime();
  const p = archivePage(t, { worker: iso(quarterHours(t, 16, () => 64)), archive: null });
  await p.site.loadData();
  await p.site.downloadCSV();
  assert.ok(!p.els.__blobParts, 'no file');
  assert.ok(/could not be loaded/.test(p.els['toast'].textContent || p.els['toast'].innerHTML), p.els['toast'].textContent);
});

// ── No connection: what this phone saved, and from when ──

test('offline: readings the phone saved are shown under a "No connection" banner with the time they were saved - gone once the network answers', async () => {
  let t = etDate('2026-10-31', 7, 30).getTime();
  const savedAt = new Date(etDate('2026-10-31', 6, 15).getTime()).toISOString();
  let up = false;
  const withHeaders = (body, saved) => ({ ok: true, status: 200, json: () => Promise.resolve(body),
    headers: { get: (h) => (saved && /^x-nhrc-saved$/i.test(h) ? saved : null) } });
  const fetch = (url) => {
    url = String(url);
    if (/^data\.json/.test(url)) return Promise.resolve(withHeaders(makeRaw(64, new Date(etDate('2026-10-31', 6, 15).getTime())), up ? null : savedAt));
    if (/^history\.json/.test(url)) return Promise.resolve(withHeaders(histUpTo(etDate('2026-10-31', 6, 15).getTime(), 64), up ? null : savedAt));
    return Promise.reject(new TypeError('Failed to fetch'));
  };
  const { site, els } = loadSite(() => t, fetch);
  await site.loadData();
  assert.strictEqual(els['warn-saved'].style.display, 'flex');
  assert.ok(/^ Showing what this phone saved at Oct 31, 6:15( | )AM EDT\. Readings, river and weather may have changed since\.$/.test(els['warn-saved-text'].textContent),
    els['warn-saved-text'].textContent);
  assert.strictEqual(els['current-f'].textContent, 64, 'the saved reading, with its own time');
  assert.strictEqual(els['pill-text'].textContent, 'Delayed', 'and the usual age warnings still apply');
  up = true; t += 60000;
  await site.loadData();
  assert.strictEqual(els['warn-saved'].style.display, 'none', 'fresh answers: no banner');
});

test('offline: with several saved copies the banner gives the oldest time', async () => {
  const t = etDate('2026-10-31', 9).getTime();
  const at = (h) => new Date(etDate('2026-10-31', h).getTime()).toISOString();
  const res = (saved) => ({ ok: true, status: 200, json: () => Promise.resolve({}), headers: { get: () => saved } });
  const answers = { 'data.json': at(8), 'https://api.weather.gov/stations/KOXC/observations': at(5) };
  const { site, els } = loadSite(t, (url) => Promise.resolve(res(answers[String(url).replace(/\?.*$/, '')] || null)));
  await site.fetchWithTimeout('data.json?_=1');
  await site.fetchWithTimeout('https://api.weather.gov/stations/KOXC/observations?limit=15');
  assert.ok(/saved at Oct 31, 5:00/.test(els['warn-saved-text'].textContent), els['warn-saved-text'].textContent);
  answers['https://api.weather.gov/stations/KOXC/observations'] = null;
  await site.fetchWithTimeout('https://api.weather.gov/stations/KOXC/observations?limit=15');
  assert.ok(/saved at Oct 31, 8:00/.test(els['warn-saved-text'].textContent), 'the airport answered fresh: the water copy is left');
  answers['data.json'] = null;
  await site.fetchWithTimeout('data.json?_=2');
  assert.strictEqual(els['warn-saved'].style.display, 'none');
});

test('offline: a fresh reading from the Worker is not "saved" because data.json was - only the reading shown counts', async () => {
  const t = etDate('2026-10-31', 9).getTime();
  const saved = new Date(etDate('2026-10-31', 6).getTime()).toISOString();
  const res = (body, s) => ({ ok: true, status: 200, json: () => Promise.resolve(body), headers: { get: (h) => (s && /x-nhrc-saved/i.test(h) ? s : null) } });
  const run = async (workerSaved, repoSaved, workerAt, repoAt) => {
    const fetch = (url) => {
      url = String(url);
      if (url === W_LATEST) return Promise.resolve(res(makeRaw(64, new Date(workerAt)), workerSaved ? saved : null));
      if (/^data\.json/.test(url)) return Promise.resolve(res(makeRaw(63, new Date(repoAt)), repoSaved ? saved : null));
      if (/^history\.json/.test(url)) return Promise.resolve(res(histUpTo(repoAt, 63), null));
      return Promise.reject(new TypeError('Failed to fetch'));
    };
    const { site, els } = loadSite(t, fetch);
    await site.loadData();
    return els['warn-saved'].style.display === 'flex';
  };
  assert.strictEqual(await run(false, true, t - 5 * 60000, t - 3 * HOUR), false, 'the Worker\'s fresh reading is shown: no banner');
  assert.strictEqual(await run(true, false, t - 2 * HOUR, t - 3 * HOUR), true, 'the saved Worker reading is the one shown: the banner');
  assert.strictEqual(await run(true, false, t - 4 * HOUR, t - 10 * 60000), false, 'data.json\'s fresh reading is newer and shown');
});

test('offline: an answer with no headers at all (an older browser, a stand-in) changes nothing', async () => {
  const { site, els } = loadSite(Date.now(), () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) }));
  await site.fetchWithTimeout('data.json');
  assert.notStrictEqual(els['warn-saved'].style.display, 'flex');
});

test('phone: a chart library that never answers counts as failed after 30 s', async () => {
  const t = Date.now();
  const timers = [];
  const { site, els } = loadSite(t, null, { Chart: undefined, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  const p = site.loadChartLibs();
  assert.strictEqual(els.__scripts.length, 3);
  const deadline = timers.find(x => x.ms === 30000);
  assert.ok(deadline, 'a 30 s deadline');
  deadline.fn();
  assert.strictEqual(await p, false);
  assert.ok(site.chartLibs.failedAt > 0);
});

// ═══════════════════════════════════════════════════════════════════════════
section('18. The new boathouse timelapse: a line at the end, when yesterday\'s is made');
// ═══════════════════════════════════════════════════════════════════════════

/** A timelapse day as the Worker lists it. */
const tlDay = (date, extra = {}) => Object.assign({ date, video: `videos/${date}-0123456789ab.mp4`, poster: `posters/${date}-0123456789ab.jpg`,
  frames: 112, first: '06:35', last: '16:15', seconds: 11.2, bytes: 6000000, width: 1280, height: 720, set: 'abcdef012345' }, extra);

test('timelapse, email: yesterday at the boathouse - by its own calendar, whatever the hour and the offset', () => {
  const idx = { days: [tlDay('2026-11-09'), tlDay('2026-11-08')] };
  // 1:05 AM EST on the 10th: yesterday is the 9th.
  assert.deepStrictEqual(M.timelapseFor(idx, new Date('2026-11-10T06:05:00Z')),
    { date: '2026-11-09', frames: 112, first: '06:35', last: '16:15', url: 'https://roworno.com/newboathouse/#2026-11-09' });
  // 11:30 PM EST on the 9th (04:30 UTC on the 10th): yesterday is still the 8th.
  assert.strictEqual(M.timelapseFor(idx, new Date('2026-11-10T04:30:00Z')).date, '2026-11-08');
  // The morning the clocks go back, and the new year.
  assert.strictEqual(M.timelapseFor({ days: [tlDay('2026-10-31')] }, new Date('2026-11-01T06:30:00Z')).date, '2026-10-31');
  assert.strictEqual(M.timelapseFor({ days: [tlDay('2026-12-31')] }, new Date('2027-01-01T06:05:00Z')).date, '2026-12-31');
});

test('timelapse, email: no line when yesterday\'s is not made yet, or the list is not well formed - never an error', () => {
  const at = new Date('2026-11-10T06:05:00Z');
  for (const idx of [null, undefined, 'x', {}, { days: 'x' }, { days: [] }, { days: [tlDay('2026-11-08')] },
    { days: [tlDay('2026-11-09', { frames: 0 })] }, { days: [tlDay('2026-11-09', { frames: '112' })] },
    { days: [tlDay('2026-11-09', { first: '6:35' })] }, { days: [tlDay('2026-11-09', { last: '<b>' })] },
    { days: [tlDay('2026-11-09', { video: 'videos/2026-11-08-0123456789ab.mp4' })] },
    { days: [tlDay('2026-11-09', { video: 'https://evil.example/x.mp4' })] },
    new Proxy({}, { get() { throw new Error('boom'); } })]) {
    let label = '(a list that throws)';
    try { label = JSON.stringify(idx === undefined ? 'undefined' : idx); } catch (e) { /* the Proxy */ }
    assert.strictEqual(M.timelapseFor(idx, at), null, label);
  }
});

test('timelapse, email: the line - a link to that day on the page, the day and its hours; plain ASCII, opaque blocks', () => {
  const d = everyDigest()[0];
  d.timelapse = M.timelapseFor({ days: [tlDay('2026-11-09')] }, new Date('2026-11-10T06:05:00Z'));
  const html = M.renderEmailHtml(d);
  assert.ok(html.includes('<a href="https://roworno.com/newboathouse/#2026-11-09"'), 'a link to that day');
  assert.ok(/Watch yesterday&rsquo;s timelapse<\/a>\s*&mdash; Mon, Nov 9: 112 photos, 6:35 AM to 4:15 PM\./.test(html), html.slice(html.indexOf('New boathouse') - 200, html.indexOf('New boathouse') + 900));
  assert.ok(html.indexOf('New boathouse') > html.indexOf('Weather &mdash;') || html.indexOf('New boathouse') > html.indexOf('Weather'), 'after the conditions');
  assert.ok(html.indexOf('New boathouse') < html.indexOf('View full conditions'), 'before the button and the footer');
  assert.strictEqual(nonAsciiChars(html).length, 0);
  assert.ok(!/<style|@media|\sclass=|rgba\(/i.test(html));
  for (const tag of html.match(/<(td|div)\b[^>]*style="[^"]*"[^>]*>/gi) || []) {
    const style = tag.match(/style="([^"]*)"/)[1];
    if (/(^|;)\s*color\s*:/.test(style)) assert.ok(/background-color\s*:/.test(style), `no background: ${tag}`);
  }
  d.timelapse = Object.assign({}, d.timelapse, { frames: 1 });
  assert.ok(/: 1 photo, 6:35 AM/.test(M.renderEmailHtml(d)));
  // And none without it: the email exactly as before.
  const plainD = everyDigest()[0];
  assert.ok(!/New boathouse|newboathouse/.test(M.renderEmailHtml(plainD)));
  plainD.timelapse = null;
  assert.ok(!/New boathouse/.test(M.renderEmailHtml(plainD)));
  assert.strictEqual(M.renderSubject(d), M.renderSubject(plainD), 'the subject never changes for it');
});

test('timelapse, email: read from the Worker that has the water readings; unreachable, missing or nonsense is no line', async () => {
  const realFetch = global.fetch;
  const asked = [];
  try {
    global.fetch = async (url, opts) => { asked.push(String(url)); assert.ok(opts && opts.signal, 'with a deadline'); return { ok: true, status: 200, json: async () => ({ days: [tlDay('2026-11-09')] }) }; };
    const idx = await M.loadTimelapse(logic);
    assert.deepStrictEqual(asked, [new URL('/timelapse/index.json', logic.WATER_LATEST_URL).href]);
    assert.strictEqual(idx.days[0].date, '2026-11-09');
    for (const f of [async () => { throw new Error('offline'); }, async () => ({ ok: false, status: 404, json: async () => ({}) }),
      async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token'); } })]) {
      global.fetch = f;
      assert.strictEqual(await M.loadTimelapse(logic), null);
    }
  } finally { global.fetch = realFetch; }
  const src = fsT.readFileSync(path.join(__dirname, 'daily_email.js'), 'utf8');
  assert.ok(/loadNwsForecast\(logic\), loadTimelapse\(logic\),\n {2}\]\);/.test(src), 'build() reads it beside the rest, not after');
  assert.ok(/digest\.timelapse = timelapseFor\(timelapseIndex, new Date\(\)\);/.test(src));
});

// ═══════════════════════════════════════════════════════════════════════════
// Report only once every async test has actually finished.
asyncChain.then(() => {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`${passed} passed, ${failed} failed`);
  console.log('='.repeat(60));
  if (failed > 0) {
    console.log('\nFailures:');
    failures.forEach(f => console.log(`  - ${f.name}\n    ${f.err.stack.split('\n').slice(0,3).join('\n    ')}`));
    process.exit(1);
  }
});
