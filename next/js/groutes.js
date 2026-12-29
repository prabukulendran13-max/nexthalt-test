/* Google Routes lookups: real walking routes, and traffic along the buses' roads.
 *
 * Costs are kept at zero by asking little and stopping early:
 * - A walk is asked once and remembered while the page is open.
 * - Traffic is asked for a whole route direction at once (up to 26 sections), so one lookup times
 *   every bus on it. It's kept for TRAFFIC_TTL.
 * - Each browser has a daily and a monthly cap, below Google's free monthly amounts (10,000 walks,
 *   5,000 traffic lookups, read 29 Dec 2026). The caps are per browser, not for the whole site: Google's
 *   own project limits are the only ones that can do that, and can't be edited during its free trial.
 * Over the cap, or when Google can't be reached, everything still works on estimates. */
(function () {
  'use strict';
  var MP = window.MetroPlanner;
  var KEY = String((window.APP_CONFIG || {}).GOOGLE_MAPS_API_KEY || '').trim();
  var URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
  var CAP = { walk: { day: 300, month: 9000 }, traffic: { day: 200, month: 4500 } };
  var STORE = 'nexthalt.googleUse';
  var TRAFFIC_TTL = 5 * 60 * 1000, TRAFFIC_OLD = 20 * 60 * 1000, PAUSE = 10 * 60 * 1000;
  var ACROSS = 100;
  var pausedUntil = 0;

  /* ---------- the cap ---------- */
  var mem = null;
  function use() {
    var d = new Date(), month = d.getFullYear() + '-' + (d.getMonth() + 1), day = month + '-' + d.getDate(), u = mem;
    try { u = JSON.parse(localStorage.getItem(STORE)) || mem; } catch (e) {}
    if (!u || u.month !== month) u = { month: month, m: { walk: 0, traffic: 0 } };
    if (u.day !== day) { u.day = day; u.d = { walk: 0, traffic: 0 }; }
    return (mem = u);
  }
  function allowed(kind) {
    var u = use();
    return !!KEY && Date.now() >= pausedUntil && u.d[kind] < CAP[kind].day && u.m[kind] < CAP[kind].month;
  }
  function count(kind) {
    var u = use();
    u.d[kind]++; u.m[kind]++;
    try { localStorage.setItem(STORE, JSON.stringify(u)); } catch (e) {}
  }

  async function ask(kind, fields, payload) {
    if (!allowed(kind)) return null;
    count(kind);   // counted when sent: Google may bill a request whose answer never arrives
    try {
      var res = await fetch(URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': KEY, 'X-Goog-FieldMask': fields },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        if (res.status === 403 || res.status === 429) pausedUntil = Date.now() + PAUSE;   // refused: don't keep asking
        throw new Error('Google Routes ' + res.status);
      }
      var j = await res.json();
      return j.routes && j.routes[0] || null;
    } catch (e) { console.warn(e); return null; }
  }
  function secs(s) { return parseInt(String(s || '0'), 10) || 0; }
  function point(p) { return { latitude: +p.lat.toFixed(6), longitude: +p.lng.toFixed(6) }; }

  /* ---------- walks, and tuk rides to a far stop ---------- */
  var walks = {}, asking = {};
  function walkKey(a, b, mode) { return [mode, a.lat.toFixed(5), a.lng.toFixed(5), b.lat.toFixed(5), b.lng.toFixed(5)].join(','); }
  // What's already known: { m, sec, path }, or null.
  function walkNow(a, b, mode) { return walks[walkKey(a, b, mode)] || null; }
  function walk(a, b, mode) {
    var k = walkKey(a, b, mode);
    if (walks[k]) return Promise.resolve(walks[k]);
    if (asking[k]) return asking[k];
    var tuk = mode === 'tuk';
    var payload = { origin: { location: { latLng: point(a) } }, destination: { location: { latLng: point(b) } }, travelMode: tuk ? 'DRIVE' : 'WALK' };
    if (tuk) payload.routingPreference = 'TRAFFIC_AWARE';
    asking[k] = ask(tuk ? 'traffic' : 'walk', 'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline', payload).then(function (r) {
      delete asking[k];
      if (!r) return null;
      // Two stops across a road: Google can go round the block to cross (322 m for 20 m at Borella).
      // Within ACROSS metres, a walk is never counted as more than 3 times the straight line.
      var straight = MP.haversine(a, b), most = Math.round(straight * 3);
      if (!tuk && straight <= ACROSS && r.distanceMeters > most) return (walks[k] = { m: most, sec: Math.round(most / 1.33), path: null });
      return (walks[k] = { m: r.distanceMeters || 0, sec: secs(r.duration), path: r.polyline ? MP.decodePolyline(r.polyline.encodedPolyline) : null });
    });
    return asking[k];
  }

  /* ---------- traffic along a route direction ----------
   * geom = { pts, cum }: the bus's road, and metres along it at each point. The sections' ends carry
   * the direction of travel, so Google picks the right side of a divided road. */
  var traffic = {};
  function along(g, m) {
    var i = 1;
    while (i < g.cum.length - 1 && g.cum[i] < m) i++;
    var a = g.pts[i - 1], b = g.pts[i], f = Math.min(1, Math.max(0, (m - g.cum[i - 1]) / Math.max(1e-6, g.cum[i] - g.cum[i - 1])));
    var x = (b.lng - a.lng) * Math.cos(a.lat * Math.PI / 180), y = b.lat - a.lat;
    return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f, heading: Math.round(Math.atan2(x, y) * 180 / Math.PI + 360) % 360 };
  }
  function loadTraffic(key, g) {
    var t = traffic[key], now = Date.now();
    if (t && (t.loading || now - t.at < TRAFFIC_TTL || now - t.tried < 60000)) return t.loading || Promise.resolve(false);
    t = traffic[key] = t || { at: 0 };
    t.tried = now;
    var L = g.cum[g.cum.length - 1], n = Math.min(26, Math.max(2, Math.round(L / 900))), ends = [], i;
    for (i = 0; i <= n; i++) ends.push(L * i / n);
    var wps = ends.map(function (m) {
      var p = along(g, Math.min(L - 1, Math.max(1, m)));
      return { location: { latLng: point(p), heading: p.heading } };
    });
    return (t.loading = ask('traffic', 'routes.legs.duration,routes.legs.distanceMeters', {
      origin: wps[0], destination: wps[n], intermediates: wps.slice(1, -1), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_AWARE'
    }).then(function (r) {
      t.loading = null;
      if (!r || !r.legs || r.legs.length !== n) return false;
      t.ends = ends;
      // A section where Google went round the block: keep its speed, on the bus's own distance.
      t.sec = r.legs.map(function (leg, k) {
        var ours = ends[k + 1] - ends[k], theirs = leg.distanceMeters || ours;
        return secs(leg.duration) * (theirs > ours * 1.3 ? ours / theirs : 1);
      });
      t.at = Date.now();
      return true;
    }));
  }
  // Driving seconds in today's traffic from one point of a route direction to another; null if unknown.
  function driveSecs(key, from, to) {
    var t = traffic[key];
    if (!t || !t.sec || Date.now() - t.at > TRAFFIC_OLD) return null;
    var s = 0;
    for (var k = 0; k < t.sec.length; k++) {
      var a = Math.max(from, t.ends[k]), b = Math.min(to, t.ends[k + 1]);
      if (b > a) s += t.sec[k] * (b - a) / (t.ends[k + 1] - t.ends[k]);
    }
    return s;
  }

  function trafficPending(key) { return !!(traffic[key] && traffic[key].loading && !traffic[key].sec); }

  window.GRoutes = { trafficPending: trafficPending, walk: walk, walkNow: walkNow, loadTraffic: loadTraffic, driveSecs: driveSecs, use: use, CAP: CAP, _traffic: traffic };
})();
