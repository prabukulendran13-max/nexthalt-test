/* NextHalt's trip engine. Pure logic: no page, no network calls, no clock of its own.
 *
 * Given every bus still to come today, with the time it should pass each stop (board.js), it finds the trips with
 * the least total cost. Every minute and rupee counts through one set of weights (W), and a change that may be
 * missed counts as the chance of missing it times what missing it costs. The same cost picks the buses, the place
 * to change, when to leave and the order of the list, so nothing is chosen by one measure and judged by another.
 *
 *   search()  All the trips worth considering. A connection scan, as in published journey planners: walk through
 *             every "bus calls at stop" from the last to the first. By the time one is reached, everything that
 *             could happen after it is known, so each decision is made once and is final.
 *   again()   One trip already on the screen: same stops, its buses chosen afresh, for every first bus it can
 *             still be done with.
 *   write()   A trip written out: legs, times, fare, and what happens if a change is missed.
 *   choose()  The few worth showing, best first, each better than those above it at something you'd feel.
 *
 * All times are minutes after midnight (service day, Colombo time). */
(function (root) {
  'use strict';

  /* What things are worth, in minutes on a bus. From published studies of what travellers choose (NextHalt-tests/rebuild,
   * report "choosing"). Moving any one of them across its likely range changes the buses suggested in 1 to 7% of trips. */
  var W = {
    ride: 1,
    early: 1.5,         // standing at the first stop, there early for the bus
    wait: 0.98,         // waiting at a change: it's time in hand, so it never counts against a trip. A hair less than riding, or
                        // trips would ride on past the change and come back to wait less for the same bus
    walk: 2,
    tired: 0.6,         // more for each minute of a walk beyond the fifth: ten minutes on foot is worse than twice five
    home: 0.8,          // waiting before you set off, wherever you are: whoever asks now wants to go about now
    near: 3,            // within this many minutes' walk of the stop that changes: see setOff()
    before: 0.5,        // each minute early when you have to be there by a time: it's yours to spend, so less than travelling
    overdue: 8,         // each minute after the time you had to be there by (studies: 2 to 3.5; more here, as nobody should be late by our doing)
    change: 8,          // the bother of a change, besides its walk and wait
    late: 2.5,          // each minute later you'd get there if you miss a bus: worse than a wait you planned
    tuk: 5,             // the bother of finding a tuk
    rupees: 8,          // Rs 8 = 1 minute
    speed: 80,          // metres walked a minute
    risky: 0.05,        // a change more likely than this to be missed isn't planned on: the next bus is, if there is one. (330 trips on the buses of
                        // 30 Dec 2026: with 0.4, 12 changes in 100 were missed; with 0.05, 5, and people were there one minute later on average)
    stranded: 60,       // on top of a tuk the rest of the way when there's no bus left: at night, that's a bad place to be
    stay: 15,           // how much better another bus must be before a trip on the screen changes the one it shows
    maxRides: 4,
    keep: 4,            // different continuations kept at each point
    look: 7             // buses ahead considered at each stop
  };

  function haversine(a, b) {
    var R = 6371000, k = Math.PI / 180, x = Math.sin((b.lat - a.lat) * k / 2), y = Math.sin((b.lng - a.lng) * k / 2);
    var h = x * x + Math.cos(a.lat * k) * Math.cos(b.lat * k) * y * y;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  /* ---------- the network ---------- */

  // measure(key), optional: metres along the line at each of its stops. near: metres between stops you can walk between.
  function network(D, measure) {
    var stops = {}, lines = {}, at = {}, near = {}, count = 0;
    D.stops.forEach(function (s) { stops[s.id] = s; at[s.id] = []; });
    D.routes.forEach(function (r, bit) {
      Object.keys(r.dirs).forEach(function (k) {
        var d = r.dirs[k], key = r.id + ':' + k, m = measure && measure(r.id, k);
        if (!m) { m = [0]; d.m.forEach(function (x) { m.push(m[m.length - 1] + x); }); }
        var l = lines[key] = { key: key, route: r.id, dir: k, stops: d.stops, at: m, length: m[m.length - 1], fares: d.fares, seq: d.seq, to: d.to, no: count++, bit: 1 << bit };
        l.price = d.stops.map(function (x, i) { return d.stops.map(function (y, j) { return j > i ? fare(l, i, j) : 0; }); });
        d.stops.forEach(function (id, i) { at[id].push({ key: key, i: i }); });
      });
    });
    D.stops.forEach(function (a) {
      near[a.id] = [{ id: a.id, m: 0 }];
      D.stops.forEach(function (b) {
        if (a === b) return;
        var m = a.halt && a.halt === b.halt ? 0 : Math.round(haversine(a, b) * 1.3);
        if (m <= 1000) near[a.id].push({ id: b.id, m: m });
      });
    });
    return { stops: stops, lines: lines, at: at, near: near, sigs: [''], next: new Map() };
  }
  function between(net, a, b) {
    for (var k = 0, l = net.near[a]; k < l.length; k++) if (l[k].id === b) return l[k].m;
    return null;
  }

  function fare(line, i, j) {
    if (!line.fares) return 0;
    var a = Math.min(line.seq[i], line.seq[j]), b = Math.max(line.seq[i], line.seq[j]), row = line.fares[a - 1];
    return row && row[b - a - 1] != null ? row[b - a - 1] : 0;
  }

  /* ---------- the two ends: a walk, or a tuk to a far stop ---------- */

  function endMin(e, w) { return e.min != null ? e.min : e.m / w.speed; }
  function walking(min, w) { return w.walk * min + (w.tired || 0) * Math.max(0, min - 5); }
  function endCost(e, w) {
    return e.mode === 'tuk' ? w.ride * endMin(e, w) + (e.rupees || 0) / w.rupees + w.tuk : walking(endMin(e, w), w);
  }

  /* ---------- chance ---------- */

  // The chance that a normal variable is above x standard deviations (Abramowitz and Stegun 26.2.17).
  function above(x) {
    var z = Math.abs(x), t = 1 / (1 + 0.2316419 * z);
    var q = 0.3989423 * Math.exp(-z * z / 2) * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return x >= 0 ? q : 1 - q;
  }
  // You reach a stop with `slack` minutes to spare for a bus due `ahead` minutes from now: the chance it has gone.
  // The spread of what's to spare grows with the square root of the time ahead (measured, see board.js).
  function missChance(slack, ahead) { return above(slack / (1.05 * Math.sqrt(Math.max(1, ahead)))); }
  // ... or it never comes at all (bus.ghost, the chance of that).
  function gone(bus, p) { return bus.ghost ? 1 - (1 - p) * (1 - bus.ghost) : p; }
  // The part of it that's about time alone: a later bus of the same line is no surer to run, so not running is no reason to plan on that one.
  function byTime(p, bus) { return bus.ghost ? 1 - (1 - p) / (1 - bus.ghost) : p; }
  function chance(q, slack, call, first) { return gone(call.b, (q.miss || missChance)(slack, call.t - q.now, call.b, call.i, first)); }

  // To be there by a set time, with `left` minutes to spare if the bus is on time; sd: how far out that bus's time may be. Early minutes are
  // yours to spend; the ones you may be late cost most.
  function due(left, sd, w) {
    var z = left / sd, over = sd * (0.3989423 * Math.exp(-z * z / 2) - z * above(z));      // minutes late, on average
    return w.before * (left + over) + w.overdue * over;
  }
  // Getting off for good: the way to the door, and what arriving then is worth if there's a time to be there by.
  function ending(q, w, b, i, end) {
    var c = endCost(end, w);
    return q.by == null ? c : c + due(q.by - b.t[i] - endMin(end, w), q.spread ? q.spread(b, i) : 1.2 * Math.sqrt(Math.max(1, b.t[i] - q.now)), w);
  }

  /* ---------- the search ----------
   * buses: [{ id, key, from, t: [minutes at each stop], ghost }], stops before `from` are past.
   * q: { now, access: [{ id, m, min, mode, rupees }], egress: [same], home(stop) -> { min, rupees } by tuk,
   *      miss(slack, ahead, bus, stop number, first) -> chance, aboard: { bus: id, i: the next stop's number },
   *      by: be there by this minute, instead of leaving as soon as you can after now,
   *      safe(bus, stop number, ahead) -> minutes early to be at the first stop, at least, if there's time for it,
   *      need(bus, stop number, ahead, walk) -> { run: with fewer minutes than this to spare it's never planned on, only mentioned (rush); calm: with fewer than this it's said that it's tight } }.
   *
   *   leave(bus, stop)  the best ways on from there: go to the destination, or walk to a stop and take another bus
   *   ride(bus, stop)   the best ways if you get on there: ride to any later stop, pay the fare, then leave()
   * Up to W.keep ways are kept at each point, one per sequence of routes, so that alternatives survive. */

  // Only the calls you could really be there for: a first pass forwards finds the soonest you could be at each stop.
  function reachable(net, events, q, w) {
    var soon = {}, on = {}, out = [], n, k, near, t, still = {}, mixed = false;
    // You could be at that stop at t. A bus stands at its first stop a little past its time (q.grace): then you may get there just after that.
    function at(stop, t) {
      if (soon[stop] != null && t >= soon[stop]) return;
      soon[stop] = t;
      (still[stop] || []).forEach(function (s) {
        if (s.got || t > s.e.t + s.grace) return;
        s.got = on[s.e.b.id] = mixed = true;
        out.push({ t: s.e.t, b: s.e.b, i: s.e.i, line: s.e.line, stop: stop, get: true, off: false });
      });
    }
    if (q.aboard) on[q.aboard.bus] = true;
    q.access.forEach(function (a) { at(a.id, q.now + endMin(a, w)); });
    for (n = events.length - 1; n >= 0; n--) {
      var e = events[n], stop = e.stop, aboard = on[e.b.id], grace = q.grace ? q.grace(e.b, e.i) : 0, get = soon[stop] != null && soon[stop] <= e.t + grace;
      if (!get && grace) (still[stop] = still[stop] || []).push({ grace: grace, e: e });
      if (!aboard && !get) continue;
      on[e.b.id] = true;
      out.push({ t: e.t, b: e.b, i: e.i, line: e.line, stop: stop, get: get, off: !!aboard });     // get: you could get on here. off: you could be on it, and get off
      if (!aboard) continue;
      near = net.near[stop];
      for (k = 0; k < near.length; k++) at(near[k].id, e.t + near[k].m / w.speed);
    }
    if (mixed) out.sort(function (x, y) { return x.t - y.t || x.i - y.i; });
    return out.reverse();
  }

  // If you just miss the bus at time t: the best of the buses after it (list is latest first, `from` = the next one),
  // or a tuk if there's none. last = no bus after it, by any route.
  // by: there's a time to be there by, and being late is counted at the end; then this is only the wait.
  function afterMiss(list, from, t, home, w, by) {
    var m = { cost: home, last: true };
    for (var k = from, x = 0; k >= 0 && x < w.look; k--, x++) {
      var c = list[k], cost = (by != null ? w.early : w.late) * (c.t - t) + c.ways[0].cost;
      if (m.last || cost < m.next) { m.last = false; m.next = cost; m.call = c; }
    }
    if (m.call) m.cost = Math.min(m.cost, m.next);
    return m;
  }

  // A sequence of lines as a number, so that two are compared at once. 0 is "you're there".
  function sigOf(net, line, rest) {
    var k = rest * 64 + line.no, n = net.next.get(k);
    if (n == null) { net.next.set(k, n = net.sigs.length); net.sigs.push(line.key + (rest ? '>' + net.sigs[rest] : '')); }
    return n;
  }

  // Every call of every bus, the last first: once for each timetable.
  var CALLS = new WeakMap();
  function callsOf(net, buses) {
    var all = CALLS.get(buses);
    if (all && all.of === buses.length) return all;
    all = [];
    buses.forEach(function (b) { var l = net.lines[b.key]; for (var i = b.from; i < b.t.length; i++) if (!b.out || !b.out[i]) all.push({ t: b.t[i], b: b, i: i, line: l, stop: l.stops[i] }); });      // out: stops it leaves out
    all.sort(function (x, y) { return y.t - x.t || y.i - x.i; });
    all.of = buses.length;
    CALLS.set(buses, all);
    return all;
  }

  // What the chance p of missing a bus costs. Never less than nothing: if a tuk home, or the bus after it, comes out cheaper than this way,
  // that doesn't make a likely miss a good thing. (It did, and sent people off hours early onto two-minute changes.)
  function lost(call, way, p) { return p * Math.max(0, call.missed.cost - way.cost); }

  // How likely a change may be to fail and still be planned on: w.risky, 5 in 100, when the next bus is 20 minutes away. The longer the wait for that one, the
  // more: up to 1 in 4 from well over an hour on, as an hour's wait is no plan. The day's last bus: 1 in 3. And waiting for a next one that may well not run
  // (the last of the day, or none seen for it yet) isn't safer: then up to half the chance of that.
  var MOST = 0.75;        // likelier to fail than this it's no way to go, whatever else there is
  function allowed(c, w) {
    if (c.missed.last) return Math.min(MOST, 7 * w.risky);
    return Math.min(MOST, Math.max(w.risky * (1 + 4 * Math.max(0, Math.min(1, (c.missed.cost - c.ways[0].cost - 50) / 150))), 0.5 * (c.missed.call.b.ghost || 0)));
  }
  // An earlier bus at a change that can't be planned on is still a chance. What that's worth counts in the choice of when to set off and which way to go,
  // never in the time that's promised. (Without it people were sent off a bus later, for the same safe arrival, and lost a likely hour.)
  // tries: the buses passed over, soonest first, each { p: the chance of missing it, cost: with it }.
  function hoping(tries, cost) {
    for (var n = tries.length - 1; n >= 0; n--) cost = tries[n].p * cost + (1 - tries[n].p) * Math.min(tries[n].cost, cost);
    return cost;
  }
  function refused(c, w, slack, p) { return (slack < 30 || c.missed.last) && byTime(p, c.b) > allowed(c, w); }
  // At its first stop a bus hardly ever leaves on the minute: a change a little too short isn't hopeless there.
  function graceOf(q, c) { return q.grace ? q.grace(c.b, c.i) : 0; }

  var READY = new WeakMap();   // a question's events, for asking it again with other weights

  function search(net, buses, q, w) {
    w = Object.assign({}, W, w || {});
    var end = q.now + (q.horizon || 300), kept = READY.get(q), egress = {}, calls = {}, me = null;
    q.egress.forEach(function (e) { (egress[e.id] = egress[e.id] || []).push({ cost: endCost(e, w), end: e, min: endMin(e, w) }); });
    // The best way on from there for good, of those still in time: a walk may be too slow where a tuk isn't.
    function leaving(stop, b, i, t, limit) {
      var best = null;
      (egress[stop] || []).forEach(function (g) {
        if (limit != null && t + g.min > limit) return;
        var c = q.by == null ? g.cost : ending(q, w, b, i, g.end);
        if (!best || c < best.cost) best = { cost: c, id: 0, sig: '', rides: 0, on: 0, walk: { to: null, end: g.end } };
      });
      return best;
    }
    buses.forEach(function (b) {
      b._leave = [];
      if (q.aboard && b.id === q.aboard.bus) me = b;
    });
    if (!kept || kept.of !== buses) {                         // the same for every weighting of the same question
      kept = { of: buses, home: {}, events: reachable(net, callsOf(net, buses).filter(function (e) { return e.t >= q.now - 0.001 && e.t <= end; }), q, w) };
      READY.set(q, kept);
    }
    var events = kept.events, homes = {}, begin = {};
    if (q.grace) events.forEach(function (e) { if (e.get && q.grace(e.b, e.i)) (begin[e.stop] = begin[e.stop] || []).unshift(e); });      // buses at their first stop, soonest first
    function home(stop) {                                     // by tuk from there: what it comes to when there's no bus left
      if (homes[stop] == null) { var h = kept.home[stop] || (kept.home[stop] = q.home(stop)); homes[stop] = w.stranded + h.min + h.rupees / w.rupees; }
      return homes[stop];
    }

    // A list holds the w.keep cheapest ways, cheapest first, one for each sequence of lines.
    function room(list, id, cost) {                           // would a way at this cost get in?
      var n = list.length;
      if (n === w.keep && cost >= list[n - 1].cost) return false;
      for (var k = 0; k < n; k++) if (list[k].id === id) return cost < list[k].cost;
      return true;
    }
    function keep(list, x) {
      var k = 0, n = list.length;
      while (k < n && list[k].id !== x.id) k++;
      if (k === n && n === w.keep) k--;
      for (; k > 0 && list[k - 1].cost > x.cost; k--) list[k] = list[k - 1];
      list[k] = x;
    }
    // The buses calling at a stop from `ready` on: the ways to take one of them, risk included.
    // Never the same route twice in one trip, in either direction: that's riding past, or back again.
    // t: when you get off. Events are gone through latest first, so a bus due out just before that hasn't had its turn yet; if it may still be standing there
    // (its first stop) it's worked out on the spot, with what's known of its later stops.
    function catching(near, ready, bit, base, out, t) {
      var list = calls[near.id] || [], passed = null;         // passed: buses not to be planned on, by the way they'd go on
      if (begin[near.id]) begin[near.id].filter(function (e) { return e.t < t && e.t >= ready - graceOf(q, e); }).reverse().forEach(function (e) {
        var ways = riding(e.b, e.i, e.t);
        if (ways.length) list = list.concat({ t: e.t, b: e.b, i: e.i, bit: e.line.bit, ways: ways, missed: afterMiss(list, list.length - 1, e.t, home(near.id), w, q.by) });
      });
      for (var k = list.length - 1, seen = 0; k >= 0 && seen < w.look; k--) {
        var c = list[k], slack = c.t - ready;
        if (slack < -graceOf(q, c) || c.bit === bit) continue;
        seen++;
        var p = -1, wait = base + w.wait * Math.max(0, slack);
        if (!passed && out.length === w.keep && wait + c.ways[0].cost >= out[w.keep - 1].cost) continue;
        for (var n = 0; n < c.ways.length; n++) {
          var y = c.ways[n], tries = passed && passed[y.id];
          // Even if you're sure to catch it, would it get in? Most are out before the odds need working out.
          if (y.rides >= w.maxRides || y.on & bit || (!tries && !room(out, y.id, wait + y.cost))) continue;
          if (p < 0) p = chance(q, slack, c, false);
          if (refused(c, w, slack, p)) { passed = passed || {}; (passed[y.id] = tries || []).push({ p: p, cost: wait + y.cost }); continue; }
          var cost = wait + y.cost + lost(c, y, p);
          if (tries) cost = hoping(tries, cost);
          if (room(out, y.id, cost)) keep(out, { cost: cost, id: y.id, sig: y.sig, rides: y.rides, on: y.on, walk: { to: near.id, m: near.m }, call: c, way: y, slack: slack, p: p });
        }
      }
    }
    function riding(b, i, t, on) {                            // the best ways if you're on b as it leaves stop i at t (on: already, fare paid)
      var ways = [], line = net.lines[b.key], price = on ? null : line.price[i];
      for (var j = i + 1; j < b.t.length; j++) {
        var off = b._leave[j];
        if (!off) continue;
        var ride = w.ride * (b.t[j] - t) + (on ? 0 : price[j] / w.rupees);
        for (var k = 0; k < off.length; k++) {
          var x = off[k], cost = ride + x.cost;
          if (room(ways, x.id, cost)) keep(ways, { cost: cost, id: x.id, sig: '', rides: x.rides + 1, on: x.on | line.bit, b: b, i: i, j: j, off: x });
        }
      }
      ways.forEach(function (y) { y.id = sigOf(net, line, y.id); y.sig = net.sigs[y.id]; });
      return ways;
    }

    // limit: only trips that are there by then. What missing a bus would mean comes from the scan without it.
    function scan(limit) { for (var x = 0; x < events.length; x++) {
      var e = events[x], b = e.b, i = e.i, stop = e.stop, out = [], k;
      if (e.off) {                                            // get off here
        var done = egress[stop] && leaving(stop, b, i, e.t, limit);
        if (done) out.push(done);
        for (k = 0; k < net.near[stop].length; k++) {
          var near = net.near[stop][k], min = near.m / w.speed;
          catching(near, e.t + min, e.line.bit, w.change + walking(min, w), out, e.t);
        }
        if (out.length) b._leave[i] = out;
      }
      if (!e.get) continue;                                   // get on here
      var list = calls[stop] || (calls[stop] = []);
      if (limit == null) e.missed = afterMiss(list, list.length - 1, e.t, home(stop), w, q.by);
      var ways = riding(b, i, e.t);
      if (ways.length) list.push({ t: e.t, b: b, i: i, bit: e.line.bit, ways: ways, odds: e.odds || (e.odds = []), missed: e.missed });
    } }
    scan(null);
    var every = calls;
    if (q.by != null) { calls = {}; buses.forEach(function (b) { b._leave = []; }); scan(q.by); }

    var R = { net: net, buses: buses, q: q, w: w, calls: calls, every: every, trips: [], home: home }, rushed = [];
    if (me) {                                                 // already on a bus
      riding(me, q.aboard.i - 1, q.now, true).forEach(function (y) {
        y.aboard = true;
        R.trips.push({ cost: y.cost, leave: q.now, early: 0, p: 0, access: null, call: { t: q.now, b: me, i: y.i, ways: [y], missed: null }, way: y, sig: y.sig });
      });
    }
    // How close you are to a stop now, whichever one you then go to. A minute before you set off costs the same for all of them; if it cost less for
    // the further ones, a long wait would send you walking to another stop of the very same bus.
    R.close = q.by == null && w.near ? q.access.reduce(function (m, a) { return a.mode === 'tuk' ? m : Math.max(m, 1 - endMin(a, w) / w.near); }, 0) : 0;
    // Setting off: every bus you could get to, and how early to be there for it.
    q.access.forEach(function (a) { (calls[a.id] || []).forEach(function (c) { c.ways.forEach(function (y) { var x = setOff(R, a, c, y); if (x) (x.rush ? rushed : R.trips).push(x); }); }); });
    if (!R.trips.length) R.trips = rushed;                    // running for it is the only way left: then it's worth saying
    R.trips.sort(function (x, y) { return x.cost - y.cost; });
    return R;
  }

  // Being m minutes early costs waiting, and saves the chance of missing it. Take the cheapest m.
  // To be there by a set time, what counts isn't the wait before you leave but when you'd arrive: ending() has that.
  function setOff(R, a, c, y) {
    var w = R.w, min = endMin(a, w), spare = c.t - R.q.now - min, best = null, by = R.q.by, left = by != null ? by - arrival(y, w) : 0;
    if (spare < -(R.q.grace ? R.q.grace(c.b, c.i) : 0) || left < 0) return null;          // grace: a bus that hardly ever leaves on the minute can be tried for a little later
    // At the stop there's no cheaper place to wait, and nothing to lose by trying for the bus that's due: missing it then costs what waiting for the next
    // one would, not more. So the next bus never ranks behind the one after it.
    var near = by == null && w.near ? Math.max(0, 1 - min / w.near) : 0, home = w.home + Math.max(R.close, near) * Math.max(0, w.wait - w.home), after = c.missed.cost;
    if (near) {
      var list = R.every[a.id] || [], rate = w.late - near * Math.max(0, w.late - home), n = 0;
      after = R.home(a.id);
      while (n < list.length && list[n].t > c.t) n++;            // latest first: the buses after this one
      for (var seen = 0; --n >= 0 && seen < w.look; seen++) after = Math.min(after, rate * (list[n].t - c.t) + list[n].ways[0].cost);
    }
    var odds = c.odds || (c.odds = []);                       // the chance of missing it, by minutes early: the same whichever way you go on
    if (c.safe == null) c.safe = R.q.safe ? Math.max(2, Math.ceil(2 * R.q.safe(c.b, c.i, c.t - R.q.now))) : 2;
    for (var k = c.safe, m = 0; k <= Math.max(20, c.safe) && m >= (k === c.safe ? 0 : (k - 1) / 2); k++) {      // from what's safe (at least a minute) to 10, by halves, or as much as there is
      m = Math.min(spare, k / 2);
      var p = m < k / 2 ? chance(R.q, m, c, true) : odds[k] != null ? odds[k] : (odds[k] = chance(R.q, m, c, true));
      var cost = (by != null ? 0 : home * (spare - m)) + endCost(a, w) + w.early * Math.max(0, m) + y.cost + p * Math.max(0, after - y.cost);
      if (!best || cost < best.cost) best = { cost: cost, m: m, p: p };
    }
    var need = R.q.need ? R.q.need(c.b, c.i, c.t - R.q.now, min) : { run: 0, calm: 0 };
    return { cost: best.cost, leave: c.t - min - best.m, early: best.m, p: best.p, access: a, call: c, way: y, sig: y.sig, rush: spare < need.run, tight: min > 0.5 && spare < need.calm };
  }

  // When a way gets you there.
  function arrival(y, w) { while (y.off.way) y = y.off.way; return y.b.t[y.j] + endMin(y.off.walk.end, w); }

  /* ---------- the same trip, its buses chosen again ----------
   * shape: { access, legs: [{ key, i, j }], egress }, from write(). on: the bus you're on, for the first of the legs.
   * stay(leg, bus) -> is this the bus the screen already shows for that leg? It's kept while it can still be made, unless another
   * is clearly better, so that what was said stands.
   * One trip for each first bus, soonest first. What missing a bus would mean comes from the search, by any route. */
  function again(R, shape, on, stay) {
    var net = R.net, q = R.q, w = R.w, L = shape.legs, next = null, from;
    for (var n = L.length - 1; n >= 0; n--) {
      var s = L[n], line = net.lines[s.key], stop = line.stops[s.i], list = [], all = R.every[stop] || [];
      R.buses.forEach(function (b) {
        var mine = n === 0 && on;
        if (b.key !== s.key || b.t[s.j] == null || (b.out && (b.out[s.j] || (!mine && b.out[s.i]))) || (mine ? b.id !== on : s.i < b.from || b.t[s.i] == null || b.t[s.i] < q.now)) return;
        var off = null, arr = b.t[s.j];
        if (!next && q.by != null && arr + endMin(shape.egress, w) > q.by) return;
        if (!next) off = { cost: ending(q, w, b, s.j, shape.egress), sig: '', rides: 0, walk: { to: null, end: shape.egress } };
        else {
          var to = net.lines[L[n + 1].key].stops[L[n + 1].i], m = between(net, line.stops[s.j], to) || 0, ready = arr + m / w.speed;
          for (var k = 0, seen = 0, tries = []; k < next.length && seen < w.look; k++) {
            var c = next[k], slack = c.t - ready, held = !!stay && slack >= -Math.max(2, 0.08 * (c.t - q.now)) && stay(n + 1, c.b);    // a little short is well within the error, the more so the further off
            if (slack < -graceOf(q, c) && !held) continue;
            if (slack < 0 && c.ways[0].b.t[c.ways[0].j] < arr) continue;          // it's past where you'd get off before you're there
            seen++;
            if (c.t < arr) c = Object.assign({}, c, { missed: afterMiss(from = R.every[to] || [], from.filter(function (z) { return z.t >= arr; }).length - 1, c.t, R.home(to), w, q.by) });
            var p = chance(q, slack, c, false), y = c.ways[0];
            if (held && byTime(p, c.b) > (c.missed.last ? 0.75 : 0.35)) held = false;
            var cost = w.change + walking(m / w.speed, w) + w.wait * Math.max(0, slack) + y.cost;
            if (!held && slack < -graceOf(q, c)) continue;
            if (!held && refused(c, w, slack, p)) { tries.push({ p: p, cost: cost }); continue; }
            cost = hoping(tries, cost + lost(c, y, p));
            var rank = cost - (held ? w.stay : 0);
            if (!off || rank < off.rank) off = { cost: cost, rank: rank, sig: y.sig, rides: y.rides, walk: { to: to, m: m }, call: c, way: y, slack: slack, p: p };
          }
        }
        if (!off) return;
        var t = mine ? q.now : b.t[s.i], f = 0;
        while (f < all.length && all[f].t > t) f++;            // latest first: the calls after this one
        list.push({ t: t, b: b, i: s.i, missed: mine ? null : afterMiss(all, f - 1, t, R.home(stop), w, q.by),
          ways: [{ cost: w.ride * (arr - t) + (mine ? 0 : fare(line, s.i, s.j) / w.rupees) + off.cost, sig: s.key + (off.sig ? '>' + off.sig : ''), rides: off.rides + 1,
            b: b, i: s.i, j: s.j, off: off, aboard: !!mine }] });
      });
      next = list.sort(function (a, b) { return a.t - b.t; });
      if (!next.length) return [];
    }
    return next.map(function (c) {
      var y = c.ways[0];
      return on ? { cost: y.cost, leave: q.now, early: 0, p: 0, access: null, call: c, way: y, sig: y.sig } : setOff(R, shape.access, c, y);
    }).filter(Boolean);
  }

  /* ---------- a trip written out ---------- */

  function follow(net, call, way, w, legs, changes) {
    var line = net.lines[way.b.key], off = way.off, arr = way.b.t[way.j], i = Math.max(0, way.i);
    legs.push({ type: 'bus', bus: way.b, key: way.b.key, route: line.route, dir: line.dir, i: i, j: way.j, board: line.stops[i], alight: line.stops[way.j],
      dep: way.aboard ? null : way.b.t[way.i], arr: arr, fare: way.aboard ? 0 : fare(line, way.i, way.j), on: !!way.aboard });
    if (off.walk.to == null) { endLeg(off.walk.end, line.stops[way.j], null, arr, w, legs); return; }
    if (off.walk.m > 0) legs.push({ type: 'walk', from: line.stops[way.j], to: off.walk.to, m: off.walk.m, min: off.walk.m / w.speed, dep: arr, arr: arr + off.walk.m / w.speed });
    changes.push({ after: legs.length, stop: off.walk.to, slack: off.slack, p: off.p, call: off.call });
    follow(net, off.call, off.way, w, legs, changes);
  }
  // A walk or tuk between a place and a stop; none when the place is the stop.
  function endLeg(e, from, to, dep, w, legs) {
    if (!(e.m > 0) && !(e.min > 0)) return;
    legs.push({ type: e.mode === 'tuk' ? 'tuk' : 'walk', from: from, to: to, m: e.m, min: endMin(e, w), rupees: e.rupees || 0, dep: dep, arr: dep + endMin(e, w), end: e });
  }

  function write(R, x) {
    var net = R.net, w = R.w, legs = [], changes = [];
    if (x.access) endLeg(x.access, null, x.access.id, x.leave, w, legs);
    follow(net, x.call, x.way, w, legs, changes);
    var last = legs[legs.length - 1], buses = legs.filter(function (l) { return l.type === 'bus'; }), off = x.way.off;
    while (off.way) off = off.way.off;
    function sum(type, what) { return legs.reduce(function (a, l) { return a + (l.type === type ? l[what] : 0); }, 0); }
    var trip = { sig: x.sig, cost: x.cost, leave: x.leave, early: x.early, firstMiss: x.p, arrive: last.arr, legs: legs, changes: buses.length - 1,
      walkM: sum('walk', 'm'), fare: sum('bus', 'fare'), tukM: sum('tuk', 'm'), tukFare: sum('tuk', 'rupees'),
      waitMin: x.early + changes.reduce(function (a, c) { return a + c.slack; }, 0), first: x.call.b,
      shape: { access: x.access, legs: buses.map(function (l) { return { key: l.key, i: l.i, j: l.j }; }), egress: off.walk.end } };
    // The chance that every bus is caught, and what happens if a change is missed: when you'd get there by the best way on from there.
    trip.sure = changes.reduce(function (a, c) { return a * (1 - c.p); }, 1 - x.p);
    trip.risks = changes.map(function (c) {
      return Object.assign({ leg: c.after, stop: c.stop, slack: c.slack, p: c.p, ghost: c.call.b.ghost || 0, why: c.call.b.why, stuck: c.call.b.stuck || 0, route: net.lines[c.call.b.key].route }, instead(R, c.call.missed));
    });
    if (x.access && x.call.missed) trip.start = Object.assign({ p: x.p, ghost: x.call.b.ghost || 0, why: x.call.b.why, stuck: x.call.b.stuck || 0 }, instead(R, x.call.missed));
    return trip;
  }
  // What you'd do if you missed it: the best way on from there.
  function instead(R, m) {
    var r = { last: m.last }, legs = [];
    if (m.call) { follow(R.net, m.call, m.call.ways[0], R.w, legs, []); r.arrive = legs[legs.length - 1].arr; r.next = { route: R.net.lines[m.call.b.key].route, t: m.call.t, bus: m.call.b }; }
    return r;
  }

  /* ---------- the few worth showing ----------
   * The best trip for most people. Then the best one for somebody who cares most about arriving sooner, fewer changes, less
   * walking, a lower price or a safer change: each its own search, with that one thing weighed heavily. It's shown if it beats
   * the first at that thing by an amount you'd feel, for a price somebody would pay. So every line after the first is the best
   * there is at something, and can say what. */
  var LEVEL = 3;          // costs this close count as the same
  function money(t) { return t.fare + t.tukFare; }
  function risk(t) { return t.risks.reduce(function (a, r) { return Math.max(a, r.p); }, 0); }
  function buses(t) { return t.legs.filter(function (l) { return l.type === 'bus'; }).map(function (l) { return l.bus.id; }).join('>'); }
  // When it gets there: with the earlier bus at a change if that's the likelier (likely, see choose() and trips.js), as the screen says.
  function there(t) { return t.likely != null ? t.likely : t.arrive; }
  // The chance that every change works out, the first bus left aside: that one is the same for all that start with it.
  function caught(t) { return t.risks.reduce(function (a, r) { return a * (1 - r.p); }, 1); }
  var TASTES = [          // of: smaller is better; felt: the difference you'd notice; worth: how much more it may cost, all things counted
    { what: 'sooner', of: there, felt: 8, w: { home: 1, early: 1, walk: 1.2, change: 3, rupees: 60, late: 1, risky: 0.2 }, when: function (t, q) { return q.by == null; } },      // with a change that may fail, 1 in 5: said on its line
    { what: 'later', of: function (t) { return -t.leave; }, felt: 10, w: { before: 1, overdue: 2, early: 1, walk: 1.2, change: 3, rupees: 60, late: 1 }, when: function (t, q) { return q.by != null; } },
    { what: 'changes', of: function (t) { return t.changes; }, felt: 1, worth: 45, w: { change: 45 }, when: function (t) { return t.changes > 0; } },
    { what: 'walk', of: function (t) { return t.walkM; }, felt: 300, worth: 25, w: { walk: 10 }, when: function (t) { return t.walkM > 300; } },
    { what: 'cheaper', of: money, felt: 50, w: { rupees: 4 }, when: function (t) { return money(t) > 150; },
      // The very same buses with a long walk more to save a few rupees: nobody's idea of cheaper.
      // And a kilometre more for fifty rupees isn't either.
      ok: function (t, top) { var more = t.walkM - top.walkM; return more <= 300 || (buses(t) !== buses(top) && more <= 300 + 5 * (money(top) - money(t) - 50)); } },
    { what: 'safer', of: risk, felt: 0.2, worth: 30, w: { late: 10, stranded: 200, risky: 0.03 }, when: function (t) { return risk(t) >= 0.2; },
      // Only if it gets you there well before the first trip would after a missed change: else the first is no gamble.
      ok: function (t, top, q) { return top.risks.some(function (r) { return r.p >= 0.2 && (r.last || r.arrive > (q && q.by != null ? q.by : t.arrive + 8)); }); } }
  ];

  // How much better t is than top at one of these things now; 0 when it isn't by enough to say so.
  function gain(what, t, top) {
    var k = TASTES.filter(function (x) { return x.what === what; })[0], by = k.of(top) - k.of(t);
    return by >= k.felt * 0.6 && (!k.ok || k.ok(t, top)) ? by : 0;
  }

  // quick: the best trip only, for a first look.
  function choose(R, most, quick) {
    var seen = {}, all = [], out = [];
    R.trips.forEach(function (x) { if (seen[x.sig] === undefined) { seen[x.sig] = all.length; all.push(write(R, x)); } });   // the best of each set of buses, cheapest first
    if (!all.length) { out.rest = []; return out; }
    // Of those level with the best: fewer changes, then the surer change, then less walking, then the soonest, then the earlier start
    // (on real buses it gets there sooner more often than promised; see add() in trips.js), then the cheaper.
    var by = R.q.by != null, level = R.trips.filter(function (x) { return x.cost <= R.trips[0].cost + LEVEL; }).map(function (x) { return write(R, x); });
    // (To be there by a set time: the one that leaves latest.)
    var top = level.sort(function (a, b) { return (by ? Math.round((b.leave - a.leave) / 5) : 0) || a.changes - b.changes || Math.round((risk(a) - risk(b)) * 10) || Math.round((a.walkM - b.walkM) / 200) || Math.round(a.arrive - b.arrive) || Math.round((by ? b.leave - a.leave : a.leave - b.leave) / 5) || money(a) - money(b) || a.cost - b.cost; })[0];
    top.why = []; out.push(top); out.rest = [];
    if (quick) return out;
    // The first trip's own "maybe": when it gets there if an earlier bus at a change, one that can't be counted on, is caught after all.
    var hope = top.changes ? again(riskier(0.6), top.shape).filter(function (z) { return z.call.b === top.first; }).map(function (z) { return write(R, z); })[0] : null;
    if (hope && !by && hope.arrive <= top.arrive - 8 && caught(hope) >= 0.5) top.likely = hope.arrive;
    function riskier(p) { return Object.assign({}, R, { w: Object.assign({}, R.w, { risky: p }) }); }
    TASTES.forEach(function (k) {
      if (!k.when(top, R.q)) return;
      var S = search(R.net, R.buses, R.q, Object.assign({}, R.w, k.w)), t = null, tried = {}, n = 0;
      // Any departure of these buses at these stops, in everybody's weights: better at it by enough, for a price somebody would pay (time: about
      // what it saves; money: the same again, to those who count it double; walking: no more than a short tuk would cost; one change fewer isn't
      // worth as much as none at all).
      var bold = k.w.risky > R.w.risky ? riskier(k.w.risky) : R;
      function consider(shape) {
        again(bold, shape).forEach(function (z) {
          if (z.rush || (t && z.cost >= t.cost)) return;          // one you'd have to run for is only mentioned
          var y = write(R, z), better = k.of(top) - k.of(y);
          if (bold !== R) {
            // Riskier than would be planned on: only if it's there before the first trip's own "maybe", or a good deal surer than that; and never as the first.
            if ((y.sig === top.sig && y.first === top.first) || (hope && y.arrive >= hope.arrive - 1 && caught(y) < caught(hope) + 0.1)) return;
            y.bold = !again(R, shape).some(function (q) { return q.call.b === y.first && buses(write(R, q)) === buses(y); });
          }
          var worth = k.what === 'cheaper' ? better / R.w.rupees : k.what === 'changes' && y.changes ? 25 : k.worth || Math.min(40, 10 + better);
          if (better >= k.felt && y.cost <= top.cost + worth && (!k.ok || k.ok(y, top, R.q))) t = y;
        });
      }
      S.trips.some(function (x) {
        if (tried[x.sig]) return false;
        tried[x.sig] = true;
        consider(write(S, x).shape);
        if (seen[x.sig] !== undefined) consider(all[seen[x.sig]].shape);
        return ++n >= 6;
      });
      if (!t) return;
      // One already on the list may be about as good at it: then that one gets the credit.
      var has = out.slice(1).filter(function (o) { return k.of(top) - k.of(o) >= k.felt && k.of(o) - k.of(t) <= k.felt * 0.7 && (!k.ok || k.ok(o, top, R.q)); })[0];
      if (has) t = has;
      else {
        // The very same buses caught at another stop aren't safer or sooner, only cheaper or less of a walk.
        if (out.length >= (most || 4) || (k.what !== 'walk' && k.what !== 'cheaper' && out.some(function (o) { return buses(o) === buses(t); }))) return;
        t.why = []; out.push(t);
      }
      t.why.push({ what: k.what, by: k.of(top) - k.of(t) });
    });
    // One of them may be plainly better than the first after all: it leaves no earlier, gets you there 10 minutes sooner or more, and even after a missed
    // change no later than the first, for about what that time is worth. Then it is the first.
    var win = by ? null : out.slice(1).filter(function (t) {
      var worst = t.risks.reduce(function (m, r) { return r.last || r.arrive == null ? Infinity : Math.max(m, r.arrive); }, t.arrive);
      var saved = there(top) - t.arrive;                      // an hour sooner is worth a longer walk than ten minutes
      return !t.bold && t.leave >= top.leave - 1 && saved >= 10 && worst <= top.arrive + 1 && money(t) - money(top) <= saved * R.w.rupees && t.walkM <= top.walkM + 300 + 15 * (saved - 10);
    }).sort(function (a, b) { return a.arrive - b.arrive; })[0];
    if (win) {
      var was = top;
      out.splice(out.indexOf(win), 1); out[0] = win;
      win.why = []; win.clear = true; top = win;
      was.why = TASTES.map(function (k) { return { what: k.what, by: k.when(win, R.q) ? gain(k.what, was, win) : 0 }; });
      out.splice(1, 0, was);
      out.slice(1).forEach(function (o) { o.why = o.why.filter(function (y) { return y.by > 0 && gain(y.what, o, win) > 0; }); if (!o.why.length) out.splice(out.indexOf(o), 1); });
    }
    // One that another line beats at everything goes, and leaves its reason to the better one.
    out.slice(1).forEach(function (o) {
      var by = out.slice(1).filter(function (p) {
        return p !== o && p.leave >= o.leave - 1 && p.arrive <= o.arrive + 1 && p.changes <= o.changes && p.walkM <= o.walkM + 50 && money(p) <= money(o) && risk(p) <= risk(o) + 0.05;
      })[0];
      if (!by) return;
      o.why.forEach(function (y) { if (!by.why.some(function (z) { return z.what === y.what; })) by.why.push(y); });
      out.splice(out.indexOf(o), 1);
    });
    // For those who want to compare: the next best, leaving out those that are one already listed with an extra bus put in.
    all.forEach(function (t) {
      var lines = t.sig.split('>');
      if (t.changes > top.changes && t.arrive >= top.arrive - 1 && t.walkM >= top.walkM - 300 && money(t) >= money(top)) return;      // one more bus, for nothing
      if (out.rest.length < 3 && t.cost <= top.cost + Math.min(90, 15 + 0.6 * top.cost) && !out.concat(out.rest).some(function (o) { return o.sig.split('>').every(function (l) { return lines.indexOf(l) >= 0; }); })) out.rest.push(t);
    });
    return out;
  }

  var api = { W: W, network: network, search: search, again: again, write: write, choose: choose, gain: gain, risk: risk, caught: caught, fare: fare, between: between, missChance: missChance, haversine: haversine, above: above, endCost: endCost, walking: walking };
  root.Engine = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
