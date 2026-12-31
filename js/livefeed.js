/* Lanka Metro's newer live feed (the one its LMT GO app uses), read straight from the visitor's
 * browser with a guest pass. LiveFeed.read() gives the same shape as the older feed:
 * { timestamp, buses: [...] }, so the rest of the app doesn't know which feed it came from.
 *
 * A pass lasts about 15 minutes. Lanka Metro may limit how many it gives one internet address (the
 * number isn't published; four in 20 minutes worked on 29 Dec 2026), so one is kept and shared between
 * tabs and reloads, and a refusal is respected (no asking again for a while).
 * If Lanka Metro gives NextHalt its own key, only this file changes: read from our server instead. */
(function () {
  'use strict';
  var BASE = 'https://metrobusapiprod.eimsky.com';
  var PASS_URL = BASE + '/user-service/api/v1/auth/guest-token';
  var BUSES_URL = BASE + '/ticketing-service/api/v1/fleet/snapshot';
  var KEY = 'nexthalt.livePass';
  var REFUSED_WAIT = 5 * 60 * 1000;

  // CM05 Ekala - Battaramulla also runs under a second direction id: same road, one stop recorded
  // differently. Lanka Metro's other extra ids arrive with the usual id alongside, so need nothing.
  var SAME_AS = { '30685d88-99d4-45ba-a81f-751b4d1208cb': 'fd7b32c1-7592-4c9c-8212-f1e9d6e5de91' };

  /* ---------- the pass ---------- */
  var memory = null, asking = null;   // memory: used when the browser won't store anything
  function saved() {
    try { return JSON.parse(localStorage.getItem(KEY)) || memory; } catch (e) { return memory; }
  }
  function save(p) {
    memory = p;
    try { localStorage.setItem(KEY, JSON.stringify(p)); } catch (e) {}
  }
  function fail(msg) { return new Error('live feed: ' + msg); }

  async function newPass() {
    var res = await fetch(PASS_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    var j = await res.json().catch(function () { return null; }), d = j && j.data;
    if (!res.ok || !d || !d.guest_token) {
      save({ waitUntil: Date.now() + REFUSED_WAIT });
      throw fail('no pass, ' + res.status);
    }
    // Counted from now on this device's own clock, less 30 s, so a clock that's off doesn't matter.
    save({ token: d.guest_token, until: Date.now() + (d.expires_in - 30) * 1000 });
    return d.guest_token;
  }
  function pass() {
    var p = saved(), now = Date.now();
    if (p && p.token && p.until > now) return Promise.resolve(p.token);
    if (p && p.waitUntil > now) return Promise.reject(fail('waiting before asking for a pass again'));
    if (!asking) asking = newPass().finally(function () { asking = null; });
    return asking;
  }

  /* ---------- the bus list ----------
   * Sent as protobuf: a run of (field number, type, value). Only the fields used here are named.
   * Lanka Metro doesn't publish their names; these were worked out from real readings. */
  function varint(b, o) {
    var v = 0, m = 1;
    for (;;) {
      if (o >= b.length) throw fail('cut short');
      var x = b[o++];
      v += (x & 127) * m;
      if (x < 128) return [v, o];
      m *= 128;
    }
  }
  function fields(b) {
    var out = [], o = 0;
    while (o < b.length) {
      var k = varint(b, o), n = Math.floor(k[0] / 8), type = k[0] % 8, v, len;
      o = k[1];
      if (type === 0) { v = varint(b, o); o = v[1]; v = v[0]; }
      else if (type === 1 || type === 2 || type === 5) {
        if (type === 2) { len = varint(b, o); o = len[1]; len = len[0]; } else len = type === 1 ? 8 : 4;
        if (o + len > b.length) throw fail('cut short');
        v = b.subarray(o, o + len);
        if (type !== 2) { var d = new DataView(v.buffer, v.byteOffset, len); v = type === 1 ? d.getFloat64(0, true) : d.getFloat32(0, true); }
        o += len;
      } else throw fail('unexpected format');
      out.push([n, v]);
    }
    return out;
  }
  function only(list, n) { return list.filter(function (f) { return f[0] === n; }).map(function (f) { return f[1]; }); }
  function text(v) { return v instanceof Uint8Array ? new TextDecoder().decode(v) : ''; }

  // What else each bus carries: the timetable slot it's running (with the direction, that's one departure), what it's doing, the last stop it
  // confirmed (a number on its direction's own list of stops), the next one, whether it's standing at a stop, and its exact pattern.
  function more(f) {
    var n = f[15];
    if (n > 1e6) n = null;                               // none confirmed yet: a negative number arrives as a very large one
    return { state: ['', 'idle', 'waiting', 'running', 'disabled'][f[13] || 0] || '', slot: text(f[14]), confirmed: n == null ? null : n, next_stop: text(f[16]), dwelling: !!f[17], pattern: text(f[10]), heading: f[7] == null ? null : f[7] };      // heading: degrees, the way it faces (31 Dec 2026: within 25 of its road's way in 99 of 100 readings on the move)
  }

  function decode(bytes) {
    var body = only(fields(bytes), 2)[0];
    if (!(body instanceof Uint8Array)) throw fail('no bus list');
    var all = fields(body), buses = [];
    only(all, 2).forEach(function (raw) {
      var f = {};
      fields(raw).forEach(function (x) { f[x[0]] = x[1]; });
      var dir = text(f[3]);
      if (!f[1] || !isFinite(f[5]) || !isFinite(f[6]) || !f[5] || !f[6]) return;   // no position
      buses.push(Object.assign(more(f), {
        bus_id: text(f[1]), route_id: text(f[2]), direction_id: SAME_AS[dir] || dir, registration_number: text(f[4]),
        lat: f[5], lng: f[6], timestamp: f[8] || 0,
        current_capacity: f[11] || 0, total_capacity: f[12] || 0
      }));
    });
    return { timestamp: only(all, 1)[0], buses: buses };
  }

  async function read() {
    var token = await pass();
    var res = await fetch(BUSES_URL, { cache: 'no-store', headers: { authorization: 'Bearer ' + token, accept: 'application/x-protobuf' } });
    if (res.status === 401) save(null);   // pass no longer good: a new one next time
    if (!res.ok) throw fail(String(res.status));
    return decode(new Uint8Array(await res.arrayBuffer()));
  }

  window.LiveFeed = { read: read, decode: decode };
})();
