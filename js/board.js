/* The predicted timetable: every bus still to come today, and when it should pass each stop. Made from where the
 * buses are now and the day's departure times; every number comes from predict.js. Pure logic, no clock of its own.
 *
 *   On the road.   Where it was last seen, plus the time buses take from there.
 *   Yet to leave.  Buses fill the departure TIMES in order. The timetable names a bus for each, but when one is
 *                  missing the names shift (judged by name 1 in 10 looked 13 minutes early on 30 Dec 2026; judged by
 *                  time, none), so a departure is followed by its time and the bus is whichever will run it.
 *
 * A bus keeps the same id from before it leaves until it arrives ("CM03:fwd@1054": the 17:34 from the first stop),
 * so a trip on the screen can follow it. Times are minutes after midnight, in Colombo. */
(function (root) {
  'use strict';
  var MIN = 60000, END = 120;            // this close to the last stop, a bus is there
  var TOP = 10;                          // the most minutes early we'd ask anyone to be
  var LOOSE = 0.15;                      // chance a trip isn't run when no bus has been put on it yet (30-31 Dec 2026: 1 in 7 never got one)

  function make(net, P) {
    var N = P.numbers;
    function wide(L, m) { return Math.sqrt(L[0] * L[0] + L[1] * L[1] * Math.max(0, m)); }

    /* x: { now, day (both ms), starts: { key: [{ t (ms), plate }] }, traffic: { key: [seconds per equal section] },
     *      usual: { key: true } for lines whose departure times are a usual day's, not today's,
     *      loose: { key: true } for lines whose buses for that day aren't settled yet (some of those trips won't run),
     *      live: [{ reg, key, along, atStart, t (ms, when it was there), still (minutes) }] or null when there are no live buses } */
    function build(x) {
      var hour = (x.now - x.day) / 3600000, now = (x.now - x.day) / MIN, traffic = x.traffic || {}, out = [], prof = {};
      var live = x.live || [], road = live.filter(function (b) { return !b.atStart; });
      var on = x.live ? P.match(road.map(function (b) { return { key: b.key, along: b.along, plate: b.reg, b: b }; }), x.starts, x.now, hour, traffic) : [];
      var pace = P.pace(on, hour, traffic), scale = P.scale(hour, traffic);
      function run(key, from, to, at) { return P.minutes({ key: key, from: from, to: to, hour: at, pace: pace, live: traffic, scale: scale }).mid; }
      // Minutes from the first stop to each stop, for a bus leaving about then (worked out once per quarter of an hour).
      function profile(key, leaves) {
        var q = Math.max(0, Math.round((leaves - now) / 15)), k = key + q, L = net.lines[key], p = pace, by = scale, here = traffic;
        // The traffic now says less and less about later. From 45 minutes on: the usual bus times for that hour, slower or
        // faster by as much as buses are running now, fading to no difference two hours from now.
        if (q > 2) { p = pace * scale; p += (1 - p) * Math.min(1, (q * 15 - 30) / 90); by = 1; here = null; }
        return prof[k] || (prof[k] = L.at.map(function (m, i) { return i ? P.minutes({ key: key, from: 0, to: m, hour: hour + q / 4, now: hour, pace: p, live: here, scale: by }).mid : 0; }));
      }

      // A bus at `along` metres at minute `seen`: the first stop still ahead, and when it passes each. Until it has passed a stop
      // it's still to come there, however late: never a time gone by.
      function from(key, along, seen) {
        var at = net.lines[key].at, i = 0;
        while (i < at.length && at[i] < along - 40) i++;
        return { from: i, seen: seen, t: at.map(function (m, n) { return n < i ? null : Math.max(now + 0.05, seen + run(key, along, Math.max(along, m), hour)); }) };
      }

      // On the road.
      var gone = {}, coming = {}, waiting = {};
      live.forEach(function (b) { if (b.atStart) (waiting[b.key] = waiting[b.key] || []).push(b.reg); });
      on.forEach(function (o) {
        var b = o.b, L = net.lines[b.key], seen = (b.t - x.day) / MIN, left = L.length - b.along;
        if (o.start) (gone[b.key] = gone[b.key] || []).push(o.start);
        coming[b.reg] = { route: L.route, key: b.key, min: left < END ? -(b.still || 0) : seen - now + run(b.key, b.along, L.length - END / 2, hour) };
        if (left < END) return;                                                    // it has arrived
        out.push(Object.assign({ id: o.start ? id(b.key, o.start, x.day) : b.key + '@' + b.reg, key: b.key, reg: b.reg, live: true, source: 'live', timed: !!traffic[b.key], ghost: 0, along: b.along, still: b.still || 0 }, from(b.key, b.along, seen)));
      });

      // Yet to leave. With no live buses, those that should be out already as well.
      Object.keys(net.lines).forEach(function (key) {
        var L = net.lines[key], c = {};
        if (!x.live) return (x.starts[key] || []).forEach(function (s) {
          var leaves = (s.t - x.day) / MIN + N.leaves, m = profile(key, Math.max(now, leaves)), from = 0;
          if (leaves + m[m.length - 1] < now) return;
          while (leaves + m[from] < now) from++;
          out.push({ id: id(key, s, x.day), key: key, reg: null, from: from, live: false, source: x.usual && x.usual[key] ? 'usual' : 'timetable', due: (s.t - x.day) / MIN, how: 'timetable', ghost: x.loose && x.loose[key] ? LOOSE : N.miss.never, t: m.map(function (r) { return leaves + r; }) });
        });
        Object.keys(coming).forEach(function (reg) { if (coming[reg].route === L.route && coming[reg].key !== key) c[reg] = coming[reg].min; });
        P.starts({ key: key, now: x.now, starts: x.starts[key] || [], waiting: waiting[key] || [], coming: c, taken: gone[key] || [], within: 24 * 60 }).forEach(function (s) {
          var leaves = now + (s.how === 'waiting' ? Math.max(s.leaves, still(-s.due)) : s.leaves), m = profile(key, leaves);
          out.push({ id: id(key, s.start, x.day), key: key, reg: s.bus, from: 0, live: false, source: x.usual && x.usual[key] ? 'usual' : 'timetable', timed: !!traffic[key], due: (s.start.t - x.day) / MIN, how: s.how, ghost: 1 - (s.due < -10 ? Math.min(s.chance, 0.85) : s.chance), t: m.map(function (r) { return leaves + r; }) });
        });
      });
      out.pace = pace; out.now = now; out.blind = !x.live; out.at = from;
      return out;
    }
    // A bus still standing at its first stop `over` minutes after its time: how much longer it typically stays (120 departures, 29-30 Dec 2026).
    function still(over) { return over < 1 ? 0 : over < 7 ? 2 : over < 12 ? 4 : 8; }
    function id(key, start, day) { return key + '@' + Math.round((start.t - day) / MIN); }

    // The chance a bus has gone when you reach its stop with `slack` minutes to spare. first: you get there on foot, so only the
    // bus can be off its time; at a change both can. Never coming at all is counted apart (bus.ghost).
    function miss(slack, ahead, bus, i, first) {
      var r = N.range, sd;
      if (first) sd = (bus.live ? wide(bus.timed ? r.live.early : r.usual.early, ahead) : wide(bus.timed ? r.notLeftLive.early : r.notLeftUsual.early, bus.t[i] - bus.t[0])) / 1.2816;
      else sd = wide(bus.live ? N.miss.going : N.miss.notLeft, Math.max(1, ahead)) * (bus.timed ? 1 : N.miss.usual);
      if (bus.how === 'timetable') sd *= 1.2;             // no live buses at all: about that much wider
      return root.Engine.above(slack / Math.max(0.4, sd));
    }
    // How early to be at your first stop so as never to miss the bus: earlier the further away it still is. Of the buses that really
    // came on 30 Dec 2026, 1 in 500 came before this (15,000 predictions, up to 20 minutes ahead); no more than TOP, or the wait would
    // be long. Beyond that the time to leave moves later as the bus gets nearer.
    function safe(bus, i, ahead) {
      if (bus.due != null && i === 0) return Math.min(TOP, Math.max(2, bus.t[0] - (bus.due - 1)));      // it can leave from a minute before its time
      return Math.max(2.5, Math.min(TOP, 2.2 * Math.sqrt(over(bus, i, ahead)) - 1.3 + anyMinute(bus, i, ahead)));
    }
    function over(bus, i, ahead) { return Math.max(0, bus.live ? ahead : Math.max(3, bus.t[i] - bus.t[0])); }     // minutes of driving in which it can gain time
    // A bus still standing at its first stop past its time can set off any minute, so it can be that much sooner everywhere.
    function anyMinute(bus, i, ahead) { var now = bus.t[i] - ahead; return bus.due != null && bus.due < now - 2 ? Math.max(0, bus.t[0] - now) : 0; }
    // With less than this in hand (1 in 100 came before it) you'd have to run. At the stop already: only that it isn't passing right now.
    function need(bus, i, ahead, walk) {
      if (!(walk > 0)) return bus.due != null && i === 0 ? 0 : 1;
      if (bus.due != null && i === 0) return Math.max(1, bus.t[0] - (bus.due - 1));
      return Math.max(2, Math.min(TOP - 2, 1.87 * Math.sqrt(over(bus, i, ahead)) - 1.25 + anyMinute(bus, i, ahead)));
    }
    return { build: build, miss: miss, safe: safe, need: need };
  }

  var api = { make: make };
  root.Board = api;
  if (typeof module !== 'undefined' && module.exports) { root.Engine = root.Engine || require('./engine.js'); module.exports = api; }
})(typeof window !== 'undefined' ? window : globalThis);
