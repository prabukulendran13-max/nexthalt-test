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
  var JUST = 0.25;                       // minutes: a bus due within this may have just gone
  var FINAL = 0.2;                       // chance that a line's last departure of the day isn't run (30 Dec 2026: 4 of 16 weren't, of the others 1 in 12)
  // Chance a departure isn't run when no bus has been put on it yet, by its minute of the day: of 1,564 on settled days this many never got one.
  function unset(min) { return min < 1020 ? 0.03 : min < 1110 ? 0.1 : min < 1200 ? 0.32 : 0.48; }

  function make(net, P) {
    var N = P.numbers;
    function wide(L, m) { return Math.sqrt(L[0] * L[0] + L[1] * L[1] * Math.max(0, m)); }

    /* x: { now, day (both ms), starts: { key: [{ t (ms), plate }] }, traffic: { key: [seconds per equal section] },
     *      usual: { key: true } for lines whose departure times are a usual day's, not today's,
     *      loose: { key: true } for lines whose buses for that day aren't settled yet (some of those trips won't run),
     *      live: [{ reg, key, along, atStart, leaving (it has moved off but is still by its first stop), t (ms, when it was there), still (minutes), stuck (minutes in one spot part-way) }] or null when there are no live buses } */
    function build(x) {
      var hour = (x.now - x.day) / 3600000, now = (x.now - x.day) / MIN, traffic = x.traffic || {}, out = [], prof = {};
      var live = x.live || [], road = live.filter(function (b) { return !b.atStart; });
      var on = x.live ? P.match(road.map(function (b) { return { key: b.key, along: b.along, plate: b.reg, t: b.t, b: b }; }), x.starts, x.now, hour, traffic) : [];
      var pace = P.pace(on, hour, traffic), scale = P.scale(hour, traffic);
      function run(key, from, to, at) { return P.minutes({ key: key, from: from, to: to, hour: at, pace: pace, live: traffic, scale: scale }).mid; }
      // While the evening rush builds, a long ride takes more than its pieces' typical times added up: 5 in 100 beyond the first ten minutes. At every other hour
      // it doesn't: with it, rides of 30 to 100 minutes were said a minute too long (700 rides not learnt from, 30-31 Dec 2026). To be looked at again after
      // more ordinary evenings: it rests on one.
      function long(m, h) { return h >= 15.75 && h < 18.75 ? m + 0.05 * Math.max(0, m - 10) : m; }
      // Minutes from the first stop to each stop, for a bus leaving about then (worked out once per quarter of an hour).
      function profile(key, leaves) {
        var q = Math.round((leaves - now) / 15), k = key + q, L = net.lines[key], p = pace, by = scale, here = traffic;
        // The traffic and pace of now say less and less about later.
        // Handed over bit by bit: up to 30 minutes ahead all of what's known now, at two hours all of what's usual.
        var f = Math.max(0, Math.min(1, (q * 15 - 30) / 90)), what = { key: key, from: 0, at: L.at, hour: hour + q / 4, now: hour };
        if (prof[k]) return prof[k];
        var a = f < 1 ? P.along(Object.assign({ pace: p, live: here, scale: by }, what)) : null, b = f > 0 ? P.along(Object.assign({ pace: 1, live: null, scale: 1 }, what)) : null;
        return prof[k] = L.at.map(function (m, i) { return i ? long(a ? a[i] * (1 - f) + (b ? b[i] * f : 0) : b[i] * f, hour + q / 4) : 0; });
      }

      // A bus at `along` metres at minute `seen`: the first stop still ahead, and when it passes each. Until it has passed a stop
      // it's still to come there, however late: never a time gone by.
      // ahead: just come into sight where the road goes out and back, it may be there as well. The stops beyond are timed from that: too early costs a
      // few minutes' wait, too late the bus (CM03 at Apeksha Hospital: 5 minutes).
      function from(key, along, seen, ahead) {
        var at = net.lines[key].at, i = 0;
        while (i < at.length && at[i] < along - 40) i++;
        function ride(x) { return P.along({ key: key, from: x, at: at, hour: hour, pace: pace, live: traffic, scale: scale }); }
        var far = ride(along), near = ahead > along ? ride(ahead) : null, t = [];
        at.forEach(function (m, n) { t.push(n < i ? null : Math.max(now + 0.05, t[n - 1] || 0, seen + long(near && m > ahead ? near[n] : far[n], hour))); });
        return { from: i, seen: seen, t: t };
      }

      // On the road.
      var gone = {}, coming = {}, waiting = {};
      live.forEach(function (b) { if (b.atStart) (waiting[b.key] = waiting[b.key] || []).push(b.reg); });
      on.forEach(function (o) {
        var b = o.b, L = net.lines[b.key], seen = (b.t - x.day) / MIN, left = L.length - b.along;
        if (o.start) (gone[b.key] = gone[b.key] || []).push(o.start);
        coming[b.reg] = { route: L.route, key: b.key, min: left < END ? -(b.still || 0) : seen - now + run(b.key, Math.max(b.along, b.ahead || 0), L.length - END / 2, hour) };          // (ahead: see from(); its next trip isn't to be said late either)
        if (left < END || stuck(b.stuck) === 1) return;                            // it has arrived; or it's parked
        var r = from(b.key, b.along, seen, b.ahead);
        // Moved off, but still within 350 m of its first stop: buses circle in the terminal, stop at the exit or settle down again (22 of 248 were still there
        // 3 minutes later, 30-31 Dec 2026). It's due there now and may have just gone; it has gone once it's out.
        if (b.leaving) for (; r.from > 0;) r.t[--r.from] = now + 0.05;
        out.push(Object.assign({ id: o.start ? id(b.key, o.start, x.day) : b.key + '@' + b.reg, key: b.key, reg: b.reg, live: true, source: 'live', timed: !!traffic[b.key], ghost: stuck(b.stuck), why: stuck(b.stuck) ? 'stuck' : null, stuck: b.stuck || 0, along: b.along, still: b.still || 0, leaving: !!b.leaving }, r));
      });

      // A bus's first trip of the day, as long as that bus isn't in sight anywhere. (Once it is, it has left or it's standing somewhere: no longer unknown.)
      var born = {}, seen = {};
      live.forEach(function (b) { seen[b.reg] = true; });
      Object.keys(x.starts).forEach(function (k) { (x.starts[k] || []).forEach(function (s) { if (s.plate && !(born[s.plate] <= s.t)) born[s.plate] = s.t; }); });
      function fresh(s) { return !!s.plate && born[s.plate] === s.t && !seen[s.plate]; }

      // Yet to leave. With no live buses, those that should be out already as well.
      Object.keys(net.lines).forEach(function (key) {
        var L = net.lines[key], c = {}, all = x.starts[key] || [], end = all[all.length - 1];
        // Why a departure may not run, and the chance of it.
        function doubt(s, ghost) {
          var free = x.loose && x.loose[key] ? unset((s.t - x.day) / MIN) : 0, out = { ghost: ghost };
          if (s === end && FINAL > out.ghost) out = { ghost: FINAL, why: 'final' };
          if (free > out.ghost) out = { ghost: free, why: 'loose' };
          return out;
        }
        if (!x.live) return (x.starts[key] || []).forEach(function (s) {
          var leaves = (s.t - x.day) / MIN + N.leaves, m = profile(key, leaves), from = 0;
          if (leaves + m[m.length - 1] < now) return;
          while (leaves + m[from] < now) from++;
          out.push(Object.assign({ id: id(key, s, x.day), key: key, reg: null, from: from, live: false, source: x.usual && x.usual[key] ? 'usual' : 'timetable', due: (s.t - x.day) / MIN, how: 'timetable', t: m.map(function (r, i) { return i || (s.t - x.day) / MIN < now ? leaves + r : (s.t - x.day) / MIN; }) }, doubt(s, N.miss.never)));
        });
        Object.keys(coming).forEach(function (reg) { if (coming[reg].route === L.route && coming[reg].key !== key) c[reg] = coming[reg].min; });
        P.starts({ key: key, now: x.now, starts: x.starts[key] || [], waiting: waiting[key] || [], coming: c, taken: gone[key] || [], within: 24 * 60, fresh: fresh }).forEach(function (s) {
          var out0 = (N.out || {})[key] || 0, leaves = now + (s.how === 'waiting' ? Math.max(s.leaves, still(-s.due - out0)) : s.leaves), unseen = s.how === 'nobody' && s.due < 0 && fresh(s.start), from = 0;
          // Not in the feed yet, so it hasn't left: they come up in it standing at their first stop, 3 to 6 minutes before they go.
          if (unseen) leaves = Math.max(leaves, now + 2);
          var m = profile(key, leaves);
          // The ride has getting out of the terminal in it (five minutes at Pettah and Fort). Standing there past its time, a bus has usually had part of that already.
          var had = s.how === 'waiting' ? Math.max(0, Math.min(out0, leaves - (s.start.t - x.day) / MIN - N.leaves)) : 0;
          if (had) m = m.map(function (r, i) { return i ? Math.max(r - had, 0.5) : 0; });
          out.push(Object.assign({ id: id(key, s.start, x.day), key: key, reg: s.bus, from: from, unseen: unseen, live: false, source: x.usual && x.usual[key] ? 'usual' : 'timetable', timed: !!traffic[key], due: (s.start.t - x.day) / MIN, how: s.how, t: m.map(function (r, i) { return i || s.due <= 0 || leaves > now + s.due + N.leaves + 0.1 ? leaves + r : now + s.due; }) }, doubt(s.start, 1 - (s.due < -10 ? Math.min(s.chance, 0.85) : s.chance))));
        });
      });
      out.pace = pace; out.now = now; out.blind = !x.live; out.at = from;
      return out;
    }
    // The chance that a bus which has stood `m` minutes in one spot part-way won't come: of 9 that had stood 8 minutes, away from the ends of the line,
    // 6 went on, mostly within 2 more (29-30 Dec 2026). After half an hour it's parked.
    function stuck(m) { return !m || m < 8 ? 0 : m >= 30 ? 1 : Math.min(0.9, 0.25 + (m - 8) * 0.05); }
    // A bus still standing at its first stop `over` minutes after its time (and what getting out of there takes): how much longer it typically stays (120 departures, 29-30 Dec 2026).
    function still(over) { return over < 1 ? 0 : over < 7 ? 2 : over < 12 ? 4 : 8; }
    function id(key, start, day) { return key + '@' + Math.round((start.t - day) / MIN); }

    // The chance a bus has gone when you reach its stop with `slack` minutes to spare. first: you get there on foot, so only the
    // bus can be off its time; at a change both can. Never coming at all is counted apart (bus.ghost).
    // Gone from its first stop by so many minutes after its time: 253 departures, 30-31 Dec 2026. One in 250 left before it, half stay two minutes more.
    var OFF = [[-1, 0.004], [0, 0.006], [0.5, 0.03], [1, 0.12], [1.5, 0.3], [2, 0.48], [2.5, 0.62], [3, 0.73], [4, 0.83], [5, 0.89], [7, 0.94], [10, 0.97], [20, 0.99]];
    function off(x) {
      if (x <= OFF[0][0]) return x < -2 ? 0 : OFF[0][1];
      for (var k = 1; k < OFF.length; k++) if (x < OFF[k][0]) return OFF[k - 1][1] + (OFF[k][1] - OFF[k - 1][1]) * (x - OFF[k - 1][0]) / (OFF[k][0] - OFF[k - 1][0]);
      return 0.99;
    }
    function starts(bus, i) { return i === 0 && bus.due != null && !bus.live; }          // it's yet to leave, from the very stop where you get on
    // You're there `slack` minutes before its time. Standing there now, it hasn't left yet, however late; not back from its last trip, it leaves so much later.
    function missStart(slack, ahead, bus) {
      var due = bus.how === 'coming' || bus.how === 'nobody' ? Math.max(bus.due, bus.t[0]) : bus.due, now = bus.t[0] - ahead, base = bus.how === 'waiting' ? off(now - due) : 0;
      return Math.max(0, Math.min(1, (off(bus.t[0] - slack - due) - base) / (1 - base)));
    }
    function miss(slack, ahead, bus, i, first) {
      var r = N.range, sd;
      if (first && starts(bus, i)) return missStart(slack, ahead, bus);
      if (!first && starts(bus, i)) slack += 2;             // half the buses stand at their first stop for two minutes past their time (OFF)
      if (first) sd = (bus.live ? wide(bus.timed ? r.live.early : r.usual.early, ahead) : wide(bus.timed ? r.notLeftLive.early : r.notLeftUsual.early, bus.t[i] - bus.t[0])) / 1.2816;
      else sd = wide(bus.live ? N.miss.going : N.miss.notLeft, bus.live ? Math.max(1, ahead) : Math.max(1, Math.min(45, ahead))) * (bus.timed ? 1 : N.miss.usual);
      if (bus.how === 'timetable') sd *= 1.2;             // no live buses at all: about that much wider
      // Due this very moment: it stays that until it's seen beyond the stop, and by then it has usually gone (57 to 59% of 2,090 times on 30-31 Dec 2026;
      // of those due in a quarter to half a minute, 1 in 60; further off, none).
      if (first && bus.live && ahead < JUST) return Math.max(0.58, root.Engine.above(slack / Math.max(0.4, sd)));
      return root.Engine.above(slack / Math.max(0.4, sd));
    }
    // How early to be at your first stop so as never to miss the bus: earlier the further away it still is. Of the buses that really
    // came on 30 Dec 2026, 1 in 500 came before this (15,000 predictions, up to 20 minutes ahead); no more than TOP, or the wait would
    // be long. Beyond that the time to leave moves later as the bus gets nearer.
    function safe(bus, i, ahead) {
      if (bus.due != null && i === 0) return Math.min(TOP, Math.max(2, bus.t[0] - (bus.due - 1)));      // it can leave from a minute before its time
      var fresh = !bus.live && i > 0 && bus.t[i] - bus.t[0] < 6 ? 1 : 0;                    // just after the first stop: it may have left a minute early as well
      return Math.max(2.5, Math.min(TOP, 2.2 * Math.sqrt(over(bus, i, ahead)) - 1.3 + fresh + anyMinute(bus, i, ahead)));
    }
    function over(bus, i, ahead) { return Math.max(0, bus.live ? ahead : Math.max(3, bus.t[i] - bus.t[0])); }     // minutes of driving in which it can gain time
    // A bus still standing at its first stop past its time can set off any minute, so it can be that much sooner everywhere.
    function anyMinute(bus, i, ahead) { var now = bus.t[i] - ahead; return bus.due != null && bus.due < now - 2 ? Math.max(0, bus.t[0] - now) : 0; }
    // calm: with less than this in hand (1 in 100 came before it) you may just miss it, and that's said. run: with less than this it isn't suggested at all,
    // only mentioned. At the stop or near it there's no such limit: going costs nothing, and being told to wait half an hour as your bus pulls in is the
    // worst that can happen. From three minutes' walk to eight, more and more is asked.
    function need(bus, i, ahead, walk) {
      if (!(walk > 0)) return { calm: 0, run: 0 };
      // At a first stop the bus doesn't leave before its time, and hardly ever within half a minute of it: 3 in 100.
      if (starts(bus, i) && !(bus.how === 'waiting' && bus.due < bus.t[i] - ahead)) return { calm: 1, run: -0.5 };
      var calm = bus.due != null && i === 0 ? Math.max(1, bus.t[0] - (bus.due - 1)) : Math.max(2, Math.min(TOP - 2, 1.87 * Math.sqrt(over(bus, i, ahead)) - 1.25 + anyMinute(bus, i, ahead)));
      return { calm: calm, run: calm * Math.min(1, Math.max(0, (walk - 3) / 5)) };
    }
    // How far out a bus's time at a stop may be, on the late side: it grows with the minutes it still has to run.
    function spread(bus, i, now) {
      var r = N.range, L = bus.live ? (bus.timed ? r.live : r.usual) : (bus.timed ? r.notLeftLive : r.notLeftUsual);
      return Math.max(1, wide(L.late, bus.t[i] - (bus.live ? now : bus.t[0])) / 1.2816);
    }
    // How far past its time it's still worth a try: half are gone 2 minutes after it, 3 in 4 after 3.
    function grace(bus, i) { return starts(bus, i) ? 3 : 0; }
    return { build: build, spread: spread, miss: miss, safe: safe, need: need, grace: grace };
  }

  var api = { make: make };
  root.Board = api;
  if (typeof module !== 'undefined' && module.exports) { root.Engine = root.Engine || require('./engine.js'); module.exports = api; }
})(typeof window !== 'undefined' ? window : globalThis);
