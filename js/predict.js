/* When will a bus get there? Pure functions: no page, no network, no clock of their own. Works in a browser (window.Predict) and in Node.
 *
 *   var P = Predict.make(tables);            // tables.json, written by `node evaluate.js --save ...`; learnt from the buses' own positions
 *   var on = P.match(buses, starts, now, hour, live);      // which timetable start each bus on the road is really running
 *   P.minutes({ key: 'CM01:fwd', from: 1200, to: 8400, hour: 17.5, buses: on, live: live })                -> { mid, early, late }
 *   P.starts({ key, now, starts, waiting, coming, taken })     // who leaves a first stop next, when, how sure
 *   P.missed(spare, ahead, notLeft, noLive)                    // chance of missing a change
 *
 * live  = { 'CM01:fwd': [seconds per equal section, ...] }: Google readings THIS browser fetched in the last few minutes, for the few
 *         directions on screen. Optional. Never stored in the tables.
 * buses = every bus in one snapshot of the live feed, { key, along (metres), plate }. One snapshot is enough: the timetable says when
 *         each left. Optional, but without it nothing says how slow today is.
 *
 * The method. Time on a road = its driving time x a pace. The driving time is Google's live reading where there is one, else the usual
 * bus time for that stretch and hour (tables). The pace is read off the buses out now: each one's minutes since it left, against the
 * driving time of the road it has covered; the middle value over all of them, pulled towards the usual pace when few are out.
 * Minutes everywhere, metres along the route, hours in Colombo time (17.5 = half past five). */
(function (root) {
  'use strict';
  var MIN = 60000;

  // Used until the tables say otherwise.
  var NUMBERS = {
    stop: 2 / 60,              // extra minutes for each stop on the way, on top of Google's driving time
    start: 1,                  // extra minutes for getting going from the first stop, on top of Google's driving time (bus times include it)
    leaves: 1.6,               // a bus moves off this long after its timetable start
    turn: 8,                   // least minutes at the end of the line before it goes back
    kmMins: 3.5,               // minutes a kilometre for a bus, where nothing has been recorded
    pace: 1.2,                 // bus time / Google's driving time before looking at the buses out now (it was 1.0 to 1.4 on 29-30 Dec 2026)
    pull: 100,                 // how hard the pace is pulled to that (or to 1, against usual bus times): worth this many minutes of driving. (Less than the
                               // 300 that suits a usual day by a hair: an evening 20 in 100 off the usual is then followed sooner.)
    outFor: 60,                // only buses that left in the last hour say how the road is now
    least: 8,                  // and only once they've covered this many minutes of driving
    trust: 0.3,                // weight of a bus on a road with no live reading, when other roads have one
    odd: [0.5, 2.2],           // a pace outside this means the start was wrong, not the traffic
    // The range: 1 in 10 come before `early`, 1 in 10 after `late`. [a, b] means sqrt(a^2 + b^2 x minutes of running): small errors
    // on each stretch add up like that, so it widens fast at first and then slowly.
    // live = timed with a live reading, usual = without; the last two for a bus that hasn't left its first stop.
    range: { live: { early: [0.3, 0.8], late: [1.1, 0.95] }, usual: { early: [0.3, 0.85], late: [0.3, 1.5] }, notLeftLive: { early: [1.1, 0.85], late: [2.8, 1.6] }, notLeftUsual: { early: [1.1, 1.1], late: [2.8, 1.9] } },
    // Chance a start is run at all: its own bus is standing there / is on its way in / isn't seen but another bus is waiting / nobody.
    // The last two: [in the last 5 minutes, 20 minutes or more before].
    ran: { waiting: 0.98, coming: 0.98, another: [0.68, 0.8], nobody: [0.65, 0.92] },
    // A bus's first trip of the day while that bus isn't in the feed (31 Dec 2026, 27 first trips from 5:05 am on). Most were in the feed 5 to 30 minutes
    // before their time, the latest 8 minutes after it, standing at their first stop; 3 never came. Not in it at their time, half still came: but the
    // chance counted here stays at 0.7 until 8 minutes after. Waiting for one that doesn't come costs those minutes, missing it half an hour.
    first: [[-9, 0.2], [-8, 0.7], [5, 0.7], [10, 0.8], [20, 0.88]],
    // A change: spread of the minutes to spare, sqrt(a^2 + b^2 x minutes until it); never = the second bus doesn't run at all;
    // usual = the spread is this much wider when the buses are timed without a live reading
    miss: { going: [0, 1], notLeft: [3, 0.4], never: 0.037, usual: 1.2 }
  };

  function wide(L, m) { return Math.sqrt(L[0] * L[0] + L[1] * L[1] * Math.max(0, m)); }
  function clampAt(P, x) {                          // P = [[x, y], ...]
    if (x <= P[0][0]) return P[0][1];
    for (var i = 1; i < P.length; i++) if (x <= P[i][0]) return P[i - 1][1] + (P[i][1] - P[i - 1][1]) * (x - P[i - 1][0]) / Math.max(1e-9, P[i][0] - P[i - 1][0]);
    return P[P.length - 1][1];
  }
  // The middle value of [[value, weight], ...]
  function middle(Z) {
    var s = Z.slice().sort(function (a, b) { return a[0] - b[0]; }), W = 0, c = 0, i;
    for (i = 0; i < s.length; i++) W += s[i][1];
    for (i = 0; i < s.length; i++) { c += s[i][1]; if (c >= W / 2) return s[i][0]; }
    return null;
  }
  // Seconds over equal-length sections -> minutes between two points of a road L metres long.
  function drive(sec, L, from, to) {
    var n = sec.length, w = L / n, s = 0;
    for (var k = Math.max(0, Math.floor(from / w)); k < n && k * w < to; k++) { var a = Math.max(from, k * w), b = Math.min(to, (k + 1) * w); if (b > a) s += sec[k] * (b - a) / w; }
    return s / 60;
  }

  // Pair timetable starts with buses in order of time, at least total cost. A bus leaves about `lag` after its start; early costs three
  // times what late does; the bus the timetable names is preferred, but not at any price: when one bus drops out the rest move up.
  function pair(starts, buses, lag) {
    var n = starts.length, m = buses.length, C = [], B = [], i, j, l, w, c;
    for (i = 0; i <= n; i++) { C.push([]); B.push([]); for (j = 0; j <= m; j++) { C[i].push(1e9); B[i].push(0); } }
    C[0][0] = 0;
    for (i = 0; i <= n; i++) for (j = 0; j <= m; j++) {
      if (i && C[i - 1][j] + 8 < C[i][j]) { C[i][j] = C[i - 1][j] + 8; B[i][j] = 1; }
      if (j && C[i][j - 1] + 12 < C[i][j]) { C[i][j] = C[i][j - 1] + 12; B[i][j] = 2; }
      if (!i || !j) continue;
      w = buses[j - 1].soft; l = (buses[j - 1].left - starts[i - 1].t) / MIN - lag;
      if (l < -8 * w || l > 50) continue;
      c = C[i - 1][j - 1] + (l < 0 ? -1.5 * l : 0.5 * l) / w - (buses[j - 1].plate === starts[i - 1].plate ? 6 : 0);
      if (c < C[i][j]) { C[i][j] = c; B[i][j] = 3; }
    }
    var out = []; i = n; j = m;
    while (i || j) { if (B[i][j] === 3) out.push([starts[--i], buses[--j]]); else if (B[i][j] === 1) i--; else j--; }
    return out;
  }

  function make(tables) {
    var T = tables || {}, N = {}, k;
    for (k in NUMBERS) N[k] = NUMBERS[k];
    for (k in T.numbers || {}) N[k] = T.numbers[k];
    var roads = T.roads || {};                      // { key: { L: metres, at: [metres of each stop] } }

    function stops(key, from, to) { var at = roads[key].at, n = 0; for (var i = 0; i < at.length; i++) if (at[i] > from + 15 && at[i] < to - 15) n++; return n; }

    // The usual bus minutes over a stretch (stops and getting going included), for a bus at `from` at that hour; each section at the hour
    // it gets there. still: every section as it is at that one hour, to set beside a reading of the traffic at one moment.
    // T.usual = { hours: [5, 6, ...], key: [[seconds per section] per hour] }. Not in the tables: plain kilometres.
    function usual(key, from, to, hour, still) {
      var u = T.usual && T.usual[key];
      if (!u) return (to - from) / 1000 * N.kmMins;
      var H = T.usual.hours, n = u[0].length, w = roads[key].L / n, m = 0;
      for (var s = Math.max(0, Math.floor(from / w)); s < n && s * w < to; s++) {
        var h = still ? hour : hour + m / 60, i = 1, f, a = Math.max(from, s * w), b = Math.min(to, (s + 1) * w);
        while (i < H.length - 1 && h > H[i]) i++;
        f = H.length > 1 ? Math.max(0, Math.min(1, (h - H[i - 1]) / (H[i] - H[i - 1]))) : 0;
        if (b > a) m += (u[i - 1][s] * (1 - f) + (H.length > 1 ? u[i][s] * f : 0)) * (b - a) / w / 60;
      }
      return m;
    }
    // The same to each of the places `at` (in order along the road) in one pass, instead of from the start again for each.
    function usualTo(key, from, at, hour) {
      var u = T.usual && T.usual[key];
      if (!u) return at.map(function (to) { return Math.max(0, to - from) / 1000 * N.kmMins; });
      var H = T.usual.hours, n = u[0].length, w = roads[key].L / n, m = 0, out = [], k = 0;
      while (k < at.length && at[k] <= from) { out.push(0); k++; }
      for (var s = Math.max(0, Math.floor(from / w)); s < n && k < at.length; s++) {
        var h = hour + m / 60, i = 1, f, a = Math.max(from, s * w), sec;
        while (i < H.length - 1 && h > H[i]) i++;
        f = H.length > 1 ? Math.max(0, Math.min(1, (h - H[i - 1]) / (H[i] - H[i - 1]))) : 0;
        sec = u[i - 1][s] * (1 - f) + (H.length > 1 ? u[i][s] * f : 0);
        for (; k < at.length && at[k] <= (s + 1) * w; k++) out.push(m + sec * (at[k] - a) / w / 60);
        m += sec * ((s + 1) * w - a) / w / 60;
      }
      while (out.length < at.length) out.push(m);
      return out;
    }
    function read(live, key) { return !!(live && live[key] && roads[key]); }
    // Google minutes now for each usual bus minute, on the roads with a live reading: puts the other roads on the same scale.
    function scale(hour, live) {
      var a = 0, b = 0; for (var k in live || {}) if (roads[k] && live[k]) { a += drive(live[k], roads[k].L, 0, roads[k].L); b += usual(k, 0, roads[k].L, hour, true); }
      return b ? a / b : 1;
    }
    // Minutes for a stretch before the pace, for a bus at `from` at that hour, and the fixed ones that go with them. The usual bus times have
    // the stops and getting going in them; Google's reading doesn't. And that is the traffic at `now`: it's made slower or faster by as much as
    // that road usually is by the time the bus gets there, because the rush builds up while you ride.
    function road(key, from, to, hour, live, by, now) {
      if (!read(live, key)) return { m: usual(key, from, to, hour) * by, stops: 0 };
      var at = usual(key, from, to, now, true);
      return { m: drive(live[key], roads[key].L, from, to) * (at ? usual(key, from, to, hour) / at : 1), stops: stops(key, from, to) * N.stop + (from > 0 ? 0 : N.start) };
    }
    // The pace before looking at the buses: against usual bus times it is 1 by definition.
    function usualPace(live) { for (var k in live || {}) if (read(live, k)) return N.pace; return 1; }

    // How slow buses are now. buses: from match(), so each has .since = minutes from the timetable start it is running.
    function pace(buses, hour, live) {
      var Z = [], W = 0, by = scale(hour, live), p0 = usualPace(live);
      (buses || []).forEach(function (b) {
        if (b.since == null || !roads[b.key]) return;
        var gone = b.since - N.leaves; if (gone > N.outFor) return;
        var d = road(b.key, 0, b.along, hour - gone / 60, live, by, hour); if (d.m < N.least) return;
        var r = (gone - d.stops) / d.m;
        if (r > N.odd[0] && r < N.odd[1]) { var w = d.m * (by === 1 || read(live, b.key) ? 1 : N.trust); Z.push([r, w]); W += w; }
      });
      return Z.length ? (middle(Z) * W + p0 * N.pull) / (W + N.pull) : p0;
    }

    // Which start is each bus on the road running? buses: [{ key, along, plate, t: when it was there (ms), now if left out }], starts: { key: [{ t (ms), plate }] }.
    // Returns copies with .start (or null) and .since. The pace is found on the way: guess, pair, correct, pair again.
    function match(buses, starts, now, hour, live) {
      var by = scale(hour, live), p0 = usualPace(live), out = buses.map(function (b) {
        var c = {}, d; for (var k in b) c[k] = b[k];
        c.run = null; c.start = null; c.since = null;
        if (roads[b.key]) { d = road(b.key, 0, b.along, hour - usual(b.key, 0, b.along, hour) / 60, live, by, hour); c.run = p0 * d.m + d.stops; }
        return c;
      }), level = 1;
      for (var round = 0; round < 3; round++) {
        Object.keys(starts).forEach(function (key) {
          var B = out.filter(function (b) { return b.key === key && b.run != null; });
          if (!B.length) return;
          B.forEach(function (b) { b.start = null; b.since = null; b.left = (b.t != null ? b.t : now) - b.run * level * MIN; b.soft = 1 + b.run / 15; });
          B.sort(function (a, b) { return a.left - b.left; });
          pair(starts[key].filter(function (s) { return s.t > B[0].left - 45 * MIN && s.t < now; }), B, N.leaves).forEach(function (p) { p[1].start = p[0]; p[1].since = ((p[1].t != null ? p[1].t : now) - p[0].t) / MIN; });
        });
        var Z = out.filter(function (b) { return b.start && b.run > 10; }).map(function (b) { return [(b.since - N.leaves) / b.run, b.run]; });
        if (Z.length < 5) break;
        level = Math.max(0.7, Math.min(1.5, middle(Z)));
      }
      return out;
    }

    // Minutes for a bus at `from` to reach `to`. q.leaves = minutes until it sets off, when it hasn't yet (then from = 0).
    // q.pace saves working the pace out again for each stop: P.pace(on, hour, live). q.now: the hour of the live reading, when q.hour is later.
    function minutes(q) {
      var p = q.pace != null ? q.pace : pace(q.buses, q.hour, q.live), here = read(q.live, q.key), wait = q.leaves != null ? q.leaves : 0;
      var d = road(q.key, q.from, q.to, q.hour + wait / 60, q.live, here ? 1 : q.scale != null ? q.scale : scale(q.hour, q.live), q.now != null ? q.now : q.hour), run = p * d.m + d.stops, R = here ? N.range.live : N.range.usual;
      if (q.leaves != null) { R = here ? N.range.notLeftLive : N.range.notLeftUsual; run = q.to > q.from ? run : 0; }
      var mid = wait + run;
      return { mid: mid, early: Math.max(0, mid - wide(R.early, run)), late: mid + wide(R.late, run), pace: p, live: here };
    }

    // minutes().mid from one place to each of several, in order along the road. Same numbers, a tenth of the work.
    function along(q) {
      if (read(q.live, q.key)) return q.at.map(function (to) { return minutes({ key: q.key, from: q.from, to: Math.max(q.from, to), hour: q.hour, now: q.now, pace: q.pace, live: q.live, scale: q.scale }).mid; });
      return usualTo(q.key, q.from, q.at, q.hour).map(function (m) { return q.pace * (m * q.scale); });
    }

    // The next buses to leave a first stop, in order. starts: [{ t, plate }] for this direction, sorted.
    // waiting: plates standing there now; coming: { plate: minutes until it gets in }; taken: starts already run (from match()).
    // Times go by the start, not by the bus: when the named bus isn't there, the next one in the queue may go in its place.
    function nextStarts(q) {
      var used = {}, named = {}, out = [], waiting = (q.waiting || []).slice(), coming = q.coming || {}, R = N.range.notLeftUsual;
      q.starts.forEach(function (s) { if (s.t > q.now - 20 * MIN) named[s.plate] = Math.min(named[s.plate] || Infinity, s.t); });
      q.starts.forEach(function (s) {
        // Its own bus is standing there, or, for the day's last departure, on its way back to it: late, but it will go (30 Dec 2026: the last CM05 left
        // Ekala 57 minutes late).
        // Its bus's first trip of the day: it comes from the depot, and may only come up in the feed on its way. Board.js times it by the timetable.
        var fresh = !!(q.fresh && q.fresh(s));
        var due = (s.t - q.now) / MIN, back = coming[s.plate] != null && !used[s.plate] && s === q.starts[q.starts.length - 1];          // the day's last only: any other may have been run by another bus
        var there = due >= -90 && (waiting.indexOf(s.plate) >= 0 || back || (fresh && due >= -10));
        if ((q.taken || []).indexOf(s) >= 0 || (due < -20 && !there) || due > (q.within || 180)) return;
        var here = waiting.indexOf(s.plate) >= 0 && !used[s.plate], on = coming[s.plate] != null && !used[s.plate], bus = null, how, chance, leaves = Math.max(due + N.leaves, 0.5);
        // the queue: buses standing here whose own start is later
        var queue = waiting.filter(function (p) { return !used[p] && p !== s.plate && (named[p] || Infinity) > s.t; }).sort(function (a, b) { return (named[a] || Infinity) - (named[b] || Infinity); });
        if (on && queue.length && coming[s.plate] + N.turn > due + 15) on = false;       // too late: the next in the queue goes instead
        if (here) { bus = s.plate; how = 'waiting'; chance = N.ran.waiting; }
        else if (on) { bus = s.plate; how = 'coming'; chance = N.ran.coming; leaves = Math.max(leaves, coming[s.plate] + N.turn); }
        else {
          if (fresh && due < -3) queue = [];                 // it may be on its way unseen: no reason for another to go in its place
          if (due < (fresh ? -10 : -3) && !queue.length) return;            // overdue and nobody there: it isn't going to run
          how = queue.length ? 'another' : 'nobody';
          chance = fresh && !queue.length ? clampAt(N.first, due) : clampAt([[5, N.ran[how][0]], [20, N.ran[how][1]]], due);
          if (due <= 5 && queue.length) bus = queue[0];     // before that its own bus may still turn up
        }
        if (bus) used[bus] = true;
        out.push({ start: s, due: due, leaves: leaves, early: Math.max(0, Math.max(leaves - R.early[0], Math.min(due, leaves))), late: leaves + R.late[0], bus: bus, how: how, chance: chance });
      });
      return out;
    }

    // Chance of missing a change with `spare` minutes to spare (the walk already taken off), `ahead` minutes from now.
    // notLeft: the bus you change to hasn't left its first stop; how far off the change is then matters less, as it goes by its start.
    // noLive: the buses were timed without a live traffic reading.
    function missed(spare, ahead, notLeft, noLive) {
      var z = spare / Math.max(0.5, wide(notLeft ? N.miss.notLeft : N.miss.going, Math.max(1, ahead)) * (noLive ? N.miss.usual : 1)), t = 1 / (1 + 0.2316419 * Math.abs(z));
      var tail = 0.3989423 * Math.exp(-z * z / 2) * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
      var p = z >= 0 ? tail : 1 - tail;
      return notLeft ? N.miss.never + (1 - N.miss.never) * p : Math.max(0.01, p);
    }

    return { minutes: minutes, along: along, pace: pace, match: match, starts: nextStarts, missed: missed, usual: usual, scale: scale, stops: stops, numbers: N, roads: roads };
  }

  var api = { make: make, drive: drive, NUMBERS: NUMBERS };
  root.Predict = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
