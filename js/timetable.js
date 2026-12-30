/* Lanka Metro's public timetable: when buses set off, and which bus runs each trip.
 *
 * Used for buses that haven't left their first stop (live positions can't say when those will go), and
 * for all of them when there are no live buses. Checked on 29 Dec 2026: buses set off a median 2.5 minutes after the timetable, but ran about 14
 * minutes behind it by later stops, so from the first stop on, times come from traffic (app.js).
 * Trips with no bus assigned are left out, as LMT GO does: with those gone, all 54 CM03 trips at Delkanda
 * Junction on 29 Dec 2026 matched LMT GO's own schedule screen, to the minute and the bus. */
(function () {
  'use strict';
  var URL = 'https://metrobusapiprod.eimsky.com/fare-service/api/v1/public/timetable';
  var KEEP = 30 * 60 * 1000, RETRY = 2 * 60 * 1000, MIN = 60000;
  var SETS_OFF = 2.5 * MIN;      // after the timetable, typically
  var TURN = 4 * MIN;            // at least this long at the end of the line before going back
  var STALE = 30 * MIN;          // a trip this overdue, whose bus isn't at its start, is taken as not running
  var VERY_LATE = 90 * MIN;
  var AHEAD = 3 * 60 * MIN;
  var got = {};                  // routeId -> { at, day, dirs: { fwd: [{ t, plate }], rev: [...] } }

  // Lanka Metro's service day, in Colombo time whatever the phone is set to. Before 3 am it's still yesterday's.
  function dayStart(now) {
    var local = new Date(now + 330 * MIN - 180 * MIN);
    return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 330 * MIN;
  }
  function dayName(start) { return new Date(start + 330 * MIN).toISOString().slice(0, 10); }

  // Each route is listed as up to four directions (the extra two are for buses that start their day at
  // the other end). Put each with ours: by id, else by its first stop, else by the stops they share.
  function dirOf(route, d) {
    var keys = Object.keys(route.dirs), codes = d.stops.map(function (s) { return s.code; });
    var share = function (k) { return codes.filter(function (c) { return route.dirs[k].stops.indexOf(c) >= 0; }).length; };
    return keys.filter(function (k) { return route.dirs[k].id === d.direction_id; })[0] ||
      keys.filter(function (k) { return route.dirs[k].stops[0] === codes[0]; })[0] ||
      keys.sort(function (a, b) { return share(b) - share(a); })[0];
  }

  function load(route) {
    var g = got[route.id], now = Date.now(), start = dayStart(now);
    if (g && (g.loading || (g.day === start && now - g.at < KEEP) || now - g.tried < RETRY)) return g.loading || Promise.resolve(false);
    g = got[route.id] = g || {};
    g.tried = now;
    return (g.loading = fetch(URL + '?route=' + encodeURIComponent(route.id) + '&date=' + dayName(start)).then(function (r) {
      if (!r.ok) throw new Error('timetable ' + r.status);
      return r.json();
    }).then(function (j) {
      var dirs = {};
      Object.keys(route.dirs).forEach(function (k) { dirs[k] = []; });
      if (!j.data.roster_published) throw new Error('timetable not published');
      j.data.directions.forEach(function (d) {
        var k = dirOf(route, d);
        d.trips.forEach(function (x) {
          var p = /^(\d+):(\d+)$/.exec(x.times[0] || '');
          if (p && x.bus && x.bus.plate) dirs[k].push({ t: start + (p[1] * 60 + +p[2]) * MIN, plate: x.bus.plate });
        });
      });
      Object.keys(dirs).forEach(function (k) { dirs[k].sort(function (a, b) { return a.t - b.t; }); });
      g.dirs = dirs; g.day = start; g.at = Date.now(); g.loading = null;
      return true;
    }).catch(function (e) { console.warn(e); g.loading = null; return false; }));
  }

  // Buses still to set off on this route and direction, soonest first: { leaves (ms), due, plate, bus }.
  // buses = live buses; toEnd(bus) = minutes until a bus going the other way reaches the end of its line.
  // null when the timetable isn't in.
  function toLeave(routeId, dir, buses, toEnd, now) {
    var g = got[routeId], seen = {};
    if (!g || !g.dirs || g.day !== dayStart(now)) return null;
    return g.dirs[dir].map(function (trip) {
      var b = buses.filter(function (x) { return x.registration_number === trip.plate; })[0];
      var ready = b && b.dir && b.atStart && b.dir.route.id === routeId && b.dir.key === dir;   // standing at its start: late, but it will go
      if (trip.t < now - (ready ? VERY_LATE : STALE) || trip.t > now + AHEAD) return null;
      var leaves = trip.t + SETS_OFF;
      if (b && b.dir && b.dir.route.id === routeId && !seen[trip.plate]) {
        if (b.dir.key === dir && !b.atStart) { if (trip.t <= now + 5 * MIN) return null; }        // already on this trip
        else if (b.dir.key === dir) leaves = Math.max(leaves, now + MIN);                            // waiting to start it
        else leaves = Math.max(leaves, now + toEnd(b) * MIN + TURN);                                 // still coming the other way
      } else if (trip.t < now - 5 * MIN) return null;                                                 // overdue and not to be seen
      seen[trip.plate] = true;
      return { leaves: leaves, due: trip.t, plate: trip.plate, bus: b || null };
    }).filter(Boolean).sort(function (a, b) { return a.leaves - b.leaves; });
  }
  // With no live buses: each bus that should still reach a stop `run` minutes' drive from the first, from its
  // start time and the drive: { due, leaves, at (ms), plate }. Against 1,400 real arrivals on 29 and 30 Dec
  // 2026 this was 3 to 7 minutes out; the timetable's own times for later stops were 5 to 20 out.
  function byStart(routeId, dir, run, now) {
    var g = got[routeId];
    if (!g || !g.dirs || g.day !== dayStart(now)) return null;
    return g.dirs[dir].map(function (x) { return { due: x.t, leaves: x.t + SETS_OFF, at: x.t + SETS_OFF + run * MIN, plate: x.plate }; })
      .filter(function (x) { return x.at >= now && x.due <= now + AHEAD; });
  }
  function ready() { var d = dayStart(Date.now()); return Object.keys(got).some(function (id) { return got[id].dirs && got[id].day === d; }); }
  // Is anything due to set off this way later today than toLeave() looks? null when unknown.
  function anyLeft(routeId, dir) {
    var g = got[routeId], now = Date.now();
    return g && g.dirs && g.day === dayStart(now) ? g.dirs[dir].some(function (x) { return x.t > now + AHEAD; }) : null;
  }
  function pending(routeId) { return !!(got[routeId] && got[routeId].loading && !got[routeId].dirs); }

  window.Timetable = { load: load, toLeave: toLeave, byStart: byStart, ready: ready, anyLeft: anyLeft, pending: pending, dayStart: dayStart, dayName: dayName, _got: got };
})();
