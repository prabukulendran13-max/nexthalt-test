/* NextHalt's planning: from two places to the few trips worth taking, and their times kept up to date.
 *
 *   plan(from, to, when) Waits for the buses, the timetable and the real walks, then answers once. when: null for now, or
 *                        { day (ms, that day's midnight), min (minutes after it), by: true to be there by then, first: true for
 *                        the day's first buses }. Nothing left that day: it answers with the next day's first buses.
 *   retime(result, at)   The same trips timed again. at: how far you've got on the open one, known from a tap or your
 *                        location and never guessed from a bus going by (see app.js, progress).
 *
 * What the screen says about a trip is read from the one object made here (view), so no two places can disagree. The rules
 * a trip on the screen keeps to:
 *   - The list keeps its order and each trip its stops. It keeps its buses until they can't be caught, or another is much better.
 *   - A bus "has gone" when it has passed the stop, and not before. Once you've set off for it, you're on your way.
 *   - "No more" and "last" are only said after a search to the end of the day found nothing else.
 *   - A warning is worth its place by the chance of a miss times what it costs you, and stays until that's clearly less.
 *   - Every connection works in the minutes shown.
 *
 * Times are minutes after midnight in Colombo. board.js predicts the buses, engine.js finds and chooses the trips. */
(function () {
  'use strict';
  var MIN = 60000, E = window.Engine;
  var WALK = 1000,                        // no walk longer than this
    STROLL = 2500,                        // walking the whole way is mentioned up to this far, when it's quicker
    DAY = 330,                            // minutes ahead searched; to the end of service when that's near
    KNOWN = 10 * MIN;                     // how long a bus out of sight is still counted on (feed.js)
  var WORRY = 5, CALM = 3, LOST = 60;     // chance x minutes later that's worth a warning, and that ends one; what no way on counts as
  var GAMBLE = 0.4;                               // nothing to count on any more: a change this likely to fail is then still worth knowing (engine.js: allowed)
  var PLANNED = { home: 0.6, near: 0 };            // leaving at a time to come, or the day's first buses: a minute at home before you go (studies: 0.54 to 0.68)
  // Rs for the first km and each after (set rate, March 2026), metres a minute. Only for the choice between ways, and for what being stranded costs; the page never says a price.
  var TUK = { first: 110, km: 90, speed: 300 };

  window.Trips = function (env) {
    // env: D (network data), geom(route, dir) -> { stopAt }, live() -> { buses, off }, ready() -> promise, stations, tables, GR, TT, MP
    var D = env.D, GR = env.GR, TT = env.TT, MP = env.MP;
    var routes = {}; D.routes.forEach(function (r) { routes[r.id] = r; });
    var net = E.network(D, function (r, k) { return env.geom(r, k).stopAt; });
    var board = window.Board.make(net, window.Predict.make(env.tables));

    /* ---------- the buses, as things stand ---------- */

    // The departure times of a usual day, for when today's can't be had. Its buses say so.
    // A usual day's departures, for when that day's own aren't in. until: the last day a line is known to run (data.js), however usual it was.
    function usual(key, day, even) {
      var r = D.routes.filter(function (x) { return x.id === net.lines[key].route; })[0];
      if (r.until && !even && TT.dayName(day) > r.until) return [];
      return (env.tables.starts && env.tables.starts[key] || []).map(function (m) { return { t: day + m * MIN, plate: '' }; });
    }

    // How many days ahead of today's service a day is. Today's runs to 3 in the morning.
    function daysTo(when) { return when ? Math.round((when.day - TT.dayStart(Date.now())) / TT.DAY) : 0; }
    var dayKept = null;
    // The buses of a day to come, all of them: its departure times and the usual bus times. Whatever is asked, a bus has the same time.
    // even: lines to run as on a usual day although nothing is listed for them.
    function dayAhead(when, ahead, even) {
      var starts = {}, guess = {}, loose = {}, known = false, any = false;
      Object.keys(net.lines).forEach(function (key) {
        var l = net.lines[key];
        starts[key] = even && even[key] ? usual(key, when.day, true) : TT.starts(l.route, l.dir, ahead);
        if (TT.loose(l.route, ahead)) loose[key] = any = true;
        if (starts[key]) known = true; else { starts[key] = usual(key, when.day); guess[key] = true; }
      });
      var from = 180, id = [when.day, Object.keys(even || {}), Object.keys(guess), Object.keys(loose), D.routes.map(function (r) { return TT.read(r.id, ahead); })].join();
      if (dayKept && dayKept.id === id) return dayKept.w;           // the same question a moment later: nothing about that day has changed
      var w = board.build({ now: when.day + from * MIN, day: when.day, starts: starts, usual: guess, loose: loose, traffic: {}, live: null });
      dayKept = { id: id, w: leaveOut(w, when.day) };
      w.usual = !known; w.loose = any ? loose : null; w.ahead = ahead;
      w.end = w.reduce(function (a, b) { return Math.max(a, b.t[b.t.length - 1] || 0); }, 0);
      return w;
    }

    // Stops a line leaves out for some hours, for closed roads (data.js, notices): its buses can't be got on or off there then.
    function leaveOut(w, day) {
      (D.notices || []).forEach(function (n) { (n.skip || []).forEach(function (id) { n.keys.forEach(function (key) {
        var i = net.lines[key] ? net.lines[key].stops.indexOf(id) : -1;
        if (i >= 0) w.forEach(function (b) { var ms = day + b.t[i] * MIN; if (b.key === key && b.t[i] != null && ms >= n.from && ms < n.to) (b.out = b.out || {})[i] = true; });
      }); }); });
      // And what the way round costs: so many minutes more from that stop on, for buses that still have it before them.
      (D.notices || []).forEach(function (n) { if (n.slow) w.forEach(function (b) {
        var i = n.slow.at, ms = day + b.t[i] * MIN;
        if (n.keys.indexOf(b.key) >= 0 && b.from <= i && b.t[i] != null && ms >= n.from && ms < n.to) for (; i < b.t.length; i++) b.t[i] += n.slow.min;
      }); });
      return w;
    }

    var last = null;       // the buses as the screen now shows them
    // at: you're on a bus. If it isn't one of the tracked ones, your own place on its road stands for it.
    // roads: the directions whose live traffic may be used (all that's in, if not given). when: as in plan().
    function world(at, roads, when) {
      if (daysTo(when) > 0) return dayAhead(when, daysTo(when));
      var now = Date.now(), day = TT.dayStart(now), L = env.live(), starts = {}, guess = {}, traffic = {}, live = null, known = false, loose = null;
      Object.keys(net.lines).forEach(function (key) {
        var l = net.lines[key], t = GR.sections(key);
        starts[key] = TT.starts(l.route, l.dir);
        if (TT.loose(l.route, 0)) (loose = loose || {})[key] = true;
        if (starts[key]) known = true; else { starts[key] = usual(key, day); guess[key] = true; }
        if (t && (!roads || roads[key])) traffic[key] = t;
      });
      if (L.buses && L.buses.length) {
        // place: where it is on its road, or was when last seen there (feed.js). Older than KNOWN isn't knowledge any more.
        live = [];
        L.buses.forEach(function (b) {
          var p = b.place !== undefined ? b.place : b.dir && !b.wrongWay && (b.off <= 150 || b.atStart) && b.state !== 'depot' ? { along: b.along, t: b.heard, stuck: 0 } : null;
          if (p && now - p.t < KNOWN) live.push({ reg: b.registration_number, key: b.dir.route.id + ':' + b.dir.key, along: p.along, ahead: p.ahead, atStart: b.atStart, leaving: b.leaving, t: p.t, still: b.stillFor / MIN, stuck: p.stuck });
        });
        if (!live.length && !L.buses.some(function (b) { return now - b.heard < KNOWN; })) live = null;
      }
      var w = board.build({ now: now, day: day, starts: starts, usual: guess, loose: loose, traffic: traffic, live: live });
      if (at && at.along != null && !at.bus) w.push(Object.assign({ id: 'you', key: at.key, reg: null, live: true, source: 'live', ghost: 0 }, w.at(at.key, at.along, at.seen ? (at.seen - day) / MIN : w.now)));
      leaveOut(w, day);
      w.usual = !known && !live; w.loose = loose;
      w.forEach(function (b) { b.now = w.now; });
      w.end = w.reduce(function (a, b) { return Math.max(a, b.t[b.t.length - 1] || 0); }, 0);   // when the last bus gets in
      return w;
    }

    /* ---------- the two ends ---------- */

    function km(a, b) { return MP.haversine(a, b) * 1.35 / 1000; }
    function tukFor(m) { return { mode: 'tuk', m: m, min: m / TUK.speed, rupees: Math.round((TUK.first + TUK.km * Math.max(0, m / 1000 - 1)) / 5) * 5 }; }
    // Real walking distance once Google has given it, else the straight line x 1.3. A place that is a stop has no walk to its own poles.
    function walkTo(p, s, back) {
      var st = p.station && env.stations[p.station];
      if (st && st.codes.indexOf(s) >= 0 && MP.haversine(p, s) <= 300) return 0;
      var w = back ? GR.walkNow(s, p, 'walk') : GR.walkNow(p, s, 'walk');
      return w ? w.m : MP.estimateWalk(p, s) + (p.via ? p.via.walk || 0 : 0);
    }
    function ends(p, back) {
      // A built-in place is known by its nearest stop and the walk from there (up to 1.1 km, to the zoo): that walk always counts.
      var out = [], more = p.via ? p.via.walk || 0 : 0, most = more ? Math.max(WALK, more + 300) : WALK;
      D.stops.forEach(function (s) {
        var d = MP.haversine(p, s);
        if (d > WALK) return;
        var m = d <= 50 ? more : walkTo(p, s, back);        // within 50 m you're at it
        if (m <= most) out.push({ id: s.id, m: m });
      });
      return out;
    }
    // No stop within a walk: directions all the same (the owner's wish, 1 Jan 2027). As close as the buses get, and a tuk from there or to there: the nearest stop
    // of each line, up to `wide` times as far as the nearest of all. How far that is, is said; what it costs only counts in the choice.
    function byTuk(p, back, wide) {
      var out = [], L = Object.keys(net.lines).map(function (key) {
        var best = null;
        net.lines[key].stops.forEach(function (id) { var d = MP.haversine(p, net.stops[id]); if (!best || d < best.d) best = { id: id, d: d }; });
        return best;
      }).sort(function (a, b) { return a.d - b.d; });
      L.forEach(function (b) {
        if (b.d > L[0].d * wide + 400 || out.some(function (e) { return e.id === b.id; })) return;
        var q = net.stops[b.id], g = back ? GR.walkNow(q, p, 'tuk') : GR.walkNow(p, q, 'tuk'), e = tukFor(g ? g.m : km(p, q) * 1000);      // along the road, once Google has said
        if (g && g.sec) e.min = g.sec / 60;
        if (back) { e.rupees += e.min * E.W.rupees; e.min = 0; }        // the trip's times end where the last bus does
        e.id = b.id;
        out.push(e);
      });
      return out;
    }
    // also: even with a stop within a walk, because no bus goes the right way from there (the one for the other direction may be just too far).
    function near(p, back, wide, also) { var e = ends(p, back); return e.length && !also ? e : e.concat(byTuk(p, back, wide).filter(function (x) { return !e.some(function (y) { return y.id === x.id; }); })); }
    function tukPart(x) { var z = lastOff(x).walk.end; return (x.access && x.access.mode === 'tuk' ? x.access.m : 0) + (z.mode === 'tuk' ? z.m : 0); }

    /* ---------- one search ---------- */

    // The stretch of the day to search: from when you could leave, as far as needed. full: right up to the end of service.
    function span(w, when) {
      var by = when && when.by ? when.min : null, from = !when || when.first ? w.now : Math.max(w.now, by != null ? by - DAY : when.min);
      return upTo(w, from, by, by != null ? by - from + DAY : DAY);      // to be there by a time: on past it, to know what a missed bus would mean
    }
    function upTo(w, from, by, far) {
      var left = w.end - from + 1, all = left < far + 90;
      return { now: from, by: by, horizon: all ? left : far, full: all };
    }
    function ask(to, w, access, egress, extra) {
      var s = span(w);
      return Object.assign({ now: s.now, horizon: s.horizon, full: s.full, by: null, miss: board.miss, spread: function (b, i) { return board.spread(b, i, w.now); }, safe: board.safe, need: board.need, grace: board.grace, access: access, egress: egress,
        home: function (id) { var t = tukFor(km(net.stops[id], to) * 1000); return { min: t.min, rupees: t.rupees }; } }, extra);
    }
    // Every trip there is. Where a tuk is needed at one end: by the closest stops first, then by those further off. When it would be most of the way, a bus is no help.
    function find(from, to, w, kind, when, also) {
      var wide = [1.3, 2, 4], direct = km(from, to) * 1000, R = null, n = 0;
      do {
        R = seek(from, to, near(from, false, wide[n], also), near(to, true, wide[n], also), w, when);
        if (R.trips.some(tukPart)) R.trips = R.trips.filter(function (x) { return tukPart(x) <= direct * 0.8; });
      } while (!R.trips.length && ++n < wide.length && (also || !ends(from, false).length || !ends(to, true).length));
      return R;
    }
    // By these stops. Nothing in those hours: looks at the whole day before saying so.
    function seek(from, to, a, b, w, when) {
      var s = span(w, when);
      var plan = when && !when.by ? PLANNED : null, R = E.search(net, w, ask(to, w, a, b, s), plan);
      if ((!s.full || (s.by != null && s.now > w.now)) && !R.trips.length && a.length && b.length) R = E.search(net, w, ask(to, w, a, b, upTo(w, s.by != null ? w.now : s.now, s.by, Infinity)), plan);
      // The day's first buses: counted from just before the first one, not from the middle of the night.
      if (when && when.first && R.trips.length && s.now === w.now) {
        var dawn = Math.floor(R.trips.reduce(function (m, x) { return Math.min(m, x.leave); }, Infinity)) - 1;
        if (dawn > s.now) R = E.search(net, w, ask(to, w, a, b, upTo(w, dawn, null, DAY)), plan);
      }
      // Nothing you can count on any more: then the gamble is worth knowing, with its warning.
      if (!R.trips.length && a.length && b.length) {
        var G = E.search(net, w, ask(to, w, a, b, s), Object.assign({}, plan, { risky: GAMBLE }));
        if (G.trips.length) R = G;
      }
      return R;
    }
    // quick: only the best way, for finding out which walks and roads to look up.
    function solve(from, to, w, quick, when, also) {
      var R = find(from, to, w, 'bus', when, also), bus = E.choose(R, 4, quick);
      var d = MP.haversine(from, to), g = d <= WALK ? GR.walkNow(from, to, 'walk') : null, all = d <= STROLL ? g ? g.m : MP.estimateWalk(from, to) + (from.via ? from.via.walk || 0 : 0) + (to.via ? to.via.walk || 0 : 0) : null;
      // A trip that walks about as far as walking all the way is no help.
      // Nor is any bus when you can walk it in five minutes.
      function helps(t) { return all == null || (all > 400 && t.walkM < all * 0.8); }
      var good = bus.filter(helps); good.rest = (bus.rest || []).filter(helps);
      // Asked for the day's first buses: the way that gets there first of all is on the list whatever else it costs. An early shift hangs on it.
      if (when && when.first && !quick && good.length) {
        var first = null;
        R.trips.forEach(function (x) { if (!x.rush && (!first || end(x) < end(first) - 0.5 || (end(x) < end(first) + 0.5 && x.leave > first.leave))) first = x; });
        if (first && end(first) <= good[0].arrive - 10 && !good.some(function (t) { return t.arrive <= end(first) + 5; })) {
          var dawn = E.write(R, first);
          if (helps(dawn)) { dawn.why = [{ what: 'first', by: 1 }]; good.splice(1, 0, dawn); good.rest = good.rest.filter(function (t) { return t.sig !== dawn.sig || t.first !== dawn.first; }); }
        }
      }
      return { R: R, bus: good, walk: all };
    }
    // The buses of a trip you're on, timed again. When none of its changes can be counted on any more, the gamble is still better than "no more buses",
    // unless there's another way that is.
    function onwards(R, shape, on, stay) {
      var l = E.again(R, shape, on, stay);
      return l.length ? l : E.again(Object.assign({}, R, { w: Object.assign({}, R.w, { risky: 1 }) }), shape, on, stay).filter(function (a) { return !R.trips.length || a.cost <= R.trips[0].cost + R.w.stay; });
    }
    function lastOff(x) { var off = x.way.off; while (off.way) off = off.way.off; return off; }
    function end(x) { var c = x.way; while (c.off.way) c = c.off.way; var w = c.off.walk.end; return c.b.t[c.j] + (w.min != null ? w.min : w.m / E.W.speed); }
    function same(b, want) { return !!b && !!want && (b.id === want.id || (!!b.reg && b.reg === want.reg)); }

    /* ---------- a trip as the screen shows it ----------
     * Minutes are rounded once, here, always down until the last arrival, so that every connection works in the minutes shown
     * and the sums add up. was: the same trip as last shown, so that a warning doesn't come and go. */
    function place(p) { return { lat: p.lat, lng: p.lng, name: p.name, via: p.via ? true : undefined }; }
    function pole(id) { var s = net.stops[id]; return { lat: s.lat, lng: s.lng, name: s.name, stopId: id }; }
    function busLegs(legs) { return legs.filter(function (l) { return l.type === 'bus'; }); }
    // Two different worries: that you'll miss a bus (time is short), and that it won't run at all (it should have been seen by now).
    function later(r, t) { return r.last ? LOST : r.arrive - t.arrive; }
    function missing(r) { return 1 - (1 - r.p) / (1 - (r.ghost || 0)); }
    function worry(r, t, on) { var p = missing(r), l = later(r, t); return l >= 5 && p >= 0.05 && p * l >= (on ? CALM : WORRY); }
    // A change is tight when it's short and missing it hurts: under 10 minutes with 10 or more to lose, or under 15 with the odds
    // against you (20 for the last bus). Of 755 changes on 30 Dec 2026 those were missed 1 time in 4; the longer ones 1 in 50, whatever the sums say.
    function tight(r, t, on) {
      var l = later(r, t), more = on ? 2 : 0;
      return r.slack < 10 + more && l >= 10 - more || r.slack < (r.last ? 20 : 15) + more && worry(r, t, on);
    }
    function unseen(r, t, on) { return later(r, t) >= 5 && r.ghost >= (on ? 0.12 : 0.18); }

    function view(R, x, from, to, kind, was, setOff) {
      // Before saying there's no other way that day: other stops nearby may still have one, and the search only looked at that pole.
      function other(stop, t, bus) {
        var kept = R.buses.other || (R.buses.other = {}), k = [stop, Math.floor(t), bus.id, to.lat, to.lng].join();
        if (kept[k] === undefined) {
          var y = E.search(net, R.buses, Object.assign({}, R.q, { now: t + 0.5, by: null, aboard: null, horizon: R.q.now + R.q.horizon - t, access: net.near[stop].map(function (n) { return { id: n.id, m: n.m }; }) }))
            .trips.filter(function (z) { return z.call.b !== bus; })[0];
          kept[k] = y ? end(y) : null;
        }
        return kept[k];
      }
      var t = E.write(R, x), now = Math.floor(R.q.now), at = setOff != null ? setOff : Math.max(now, Math.floor(t.leave)), leave = at, legs = [], n = t.legs.length;
      var old = was ? busLegs(was.legs) : [], count = 0;
      t.legs.forEach(function (l, i) {
        var next = t.legs[i + 1];
        if (l.type !== 'bus') {
          var mins = l.type === 'tuk' && !next ? 0 : Math.max(1, Math.round(l.min));
          if (next) mins = Math.max(1, Math.min(mins, Math.floor(next.dep) - at));
          legs.push({ type: l.type, from: l.from ? pole(l.from) : place(from), to: l.to ? pole(l.to) : place(to), m: l.m, mins: mins, rupees: l.rupees || 0, dep: at, arr: at + mins });
          at += mins;
          return;
        }
        var line = net.lines[l.key], r = routes[l.route], dep = l.on ? null : Math.max(Math.floor(l.dep), now), prev = legs[legs.length - 1];
        // A connection kept though it may just be missed, by two minutes at most: said in its warning. The times on the screen still never run backwards.
        if (dep != null && at > dep) { for (var q = legs.length - 1; q >= 0 && legs[q].arr > dep; q--) { legs[q].arr = dep; if (legs[q].type !== 'bus') legs[q].dep = Math.min(legs[q].dep, dep); } at = dep; }
        var arr = Math.max(i === n - 1 ? Math.round(l.arr) : Math.floor(l.arr), (dep || 0) + 1);
        legs.push({ type: 'bus', routeId: l.route, patternKey: l.key, color: r.color, loop: false, board: l.board, alight: l.alight, i: l.i, j: l.j,
          stopIds: line.stops.slice(l.i, l.j + 1).filter(function (id, n) { return !(l.bus.out && l.bus.out[l.i + n]); }), polylines: r.dirs[l.dir].poly.slice(l.i, l.j), m: line.at[l.j] - line.at[l.i], fare: l.fare,
          dep: dep, arr: arr, wait: dep == null ? 0 : dep - at, on: l.on, source: l.bus.source, how: l.bus.how || null, due: l.bus.due != null ? l.bus.due : null, bus: { id: l.bus.id, reg: l.bus.reg } });
        at = arr; count++;
      });
      var buses = busLegs(legs), sameBuses = function (k) { return old.length === buses.length && same(buses[k].bus, old[k].bus); };
      t.risks.concat(t.start ? [t.start] : []).forEach(function (k) {
        if (!k.last || !R.q.full) return;
        var l = k === t.start ? t.legs.filter(function (z) { return z.type === 'bus'; })[0] : t.legs[k.leg], a = other(l.board, l.dep != null ? l.dep : R.q.now, l.bus);
        if (a != null) { k.last = false; k.arrive = a; }
      });
      // Which changes could be missed, and what that would mean.
      t.risks.forEach(function (k) {
        var leg = legs[k.leg], b = buses.indexOf(leg), before = sameBuses(b) && old[b].risk;
        // Short of time, and nobody has seen the bus either: what's said is the likelier trouble of the two.
        var un = unseen(k, t, before && before.unseen), short = tight(k, t, before && before.tight) && !(un && k.ghost > missing(k));
        leg.risk = { p: k.p, tight: short, unseen: un, why: k.why, stuck: k.stuck, last: k.last && R.q.full, arrive: k.arrive != null ? Math.round(k.arrive) : null, next: k.next ? { route: k.next.route, dep: Math.floor(k.next.t) } : null };
      });
      var st = t.start, doubt = null, held = was && was.doubt && sameBuses(0);
      // On your way or at the stop, one warning still counts: its time has come and nobody has seen it.
      var due = setOff != null && buses[0].due != null && buses[0].due < now && st && unseen(st, t, held && was.doubt.unseen);
      // At the stop, and the bus is due this moment: it may just have gone. What to take then is worth knowing, even if it gets you there as soon.
      var here = x.access && !(x.access.min != null ? x.access.min : x.access.m), just = !!(st && here && x.call.b.live && st.p >= 0.5);
      // At its first stop and late: it can go at any moment. Due there about now: it leaves a minute or two after its time.
      var first = buses[0].i === 0 && buses[0].due != null && buses[0].source !== 'live' && !here ? buses[0].how === 'waiting' && buses[0].due < now ? 'any' : x.early < 1 ? 'due' : null : null;
      if (st && (setOff == null || due || just || first === 'any') && (just || first === 'any' || unseen(st, t, held && was.doubt.unseen) || x.tight || (x.early < 6 && worry(st, t, held && !was.doubt.unseen)))) {
        // What to take then: the best way from here without this bus, from this stop or another.
        var can = just ? R.trips.filter(function (y) { return y.call.b !== x.call.b && !y.rush; }) : [], alt = can.filter(function (y) { return y.cost <= can[0].cost + 25; }).sort(function (a, b) { return end(a) - end(b) || a.cost - b.cost; })[0] || null;
        doubt = { just: just ? { route: alt ? net.lines[alt.call.b.key].route : null, dep: alt ? Math.floor(alt.call.t) : null, stop: alt && alt.access && alt.access.id !== x.access.id ? alt.access.id : null, arrive: alt ? Math.round(end(alt)) : null, x: alt, R: R, kind: kind } : null, unseen: unseen(st, t, held && was.doubt.unseen), why: st.why, stuck: st.stuck, spare: Math.max(0, Math.floor(x.early)), last: st.last && R.q.full, arrive: st.arrive != null ? Math.round(st.arrive) : null, first: first };
      }
      return { kind: kind, sig: t.sig, trip: t, shape: t.shape, from: from, to: to, legs: legs, direct: false, transfers: buses.length - 1, routes: buses.map(function (l) { return l.routeId; }),
        leave: leave, leaveAt: setOff != null && was ? was.leaveAt : t.leave, arrive: at, mins: at - leave, dep: buses[0].dep, first: buses[0].bus, source: buses[0].source, fare: t.fare, tukFare: t.tukFare, tukM: t.tukM,
        walkM: t.walkM, doubt: doubt, going: setOff != null, gone: false };
    }
    function walkView(m, from, to, now, by) {
      var mins = Math.max(1, Math.round(m / 80)), leave = Math.floor(by != null ? Math.max(now, by - mins) : now);
      return { kind: 'walk', sig: 'walk', from: from, to: to, direct: true, transfers: 0, routes: [], leave: leave, arrive: leave + mins, mins: mins, fare: 0, tukFare: 0, walkM: m, gone: false, later: [], why: [],
        legs: [{ type: 'walk', from: place(from), to: place(to), m: m, mins: mins, dep: leave, arr: leave + mins }] };
    }

    // An earlier bus at a change that may just work. It isn't planned on, as it could well have gone; but whoever catches it is there sooner.
    function bonusOf(R, shape, x, on) {
      if (!shape || shape.legs.length < 2) return null;
      var y = E.again(Object.assign({}, R, { w: Object.assign({}, R.w, { risky: 0.6 }) }), shape, on).filter(function (a) { return a.call.b === x.call.b; })[0];
      if (!y || end(y) > end(x) - 5) return null;
      var a = busLegs(E.write(R, x).legs), b = busLegs(E.write(R, y).legs), n = 0;
      while (n < b.length && a[n] && a[n].bus === b[n].bus) n++;
      return n && b[n] ? { n: n, route: b[n].route, stop: b[n].board, dep: Math.floor(b[n].dep), arrive: Math.round(end(y)), p: E.caught(E.write(R, y)) } : null;
    }
    // was: as last shown, so that it doesn't come and go.
    function likely(b, o, was) { if (b) b.likely = o.arrive - b.arrive >= 8 && b.p >= (was && was.bonus && was.bonus.likely ? 0.42 : 0.5); return b; }
    // A warning about a change you only come to if the likely earlier bus is missed: with both chances under 8 in 100 it isn't worth a third time on the card.
    function hush(o) {
      if (o.bonus && o.bonus.likely) busLegs(o.legs).forEach(function (l, i) { if (i >= o.bonus.n && l.risk && (1 - o.bonus.p) * l.risk.p < 0.08) l.risk.tight = l.risk.unseen = false; });
    }
    function ahead_(b, n) { return b ? Object.assign(b, { n: b.n + n }) : null; }          // counted from the first bus of the whole trip
    // The trip with its other departures: later ones worth waiting for (nothing leaving later gets there as soon), a safer one
    // before it if this one has a change you could miss, and whether anything later gets you there today at all.
    function dress(R, x, list, from, to, kind, was, setOff) {
      var o = view(R, x, from, to, kind, was, setOff);
      // One you'd have to run for is only mentioned; and so is an earlier one that gets you there sooner, when the trip has moved on from it.
      var hurry = list.filter(function (a) { return a.call.t < x.call.t - 0.5 && (a.rush || end(a) < end(x) - 5); }).pop();
      list = list.filter(function (a) { return !a.rush || a === x; });
      var good = list.filter(function (a) { return !list.some(function (b) { return b.leave > a.leave + 0.5 && end(b) <= end(a) + 0.5; }); });
      function brief(a) { return { id: a.call.b.id, leave: Math.floor(a.leave), dep: Math.floor(a.call.t), arrive: Math.round(end(a)) }; }
      // The next buses this trip also works with: of the same line and, when there's no change to make, of any line from that stop to that stop.
      var more = list.map(function (a) { return { t: a.call.t, route: o.routes[0] }; });
      if (!o.transfers) {
        var place = function (id) { return net.stops[id].place || net.stops[id].name; }, L = net.lines[x.call.b.key], on = place(L.stops[x.call.i]), to_ = place(L.stops[x.way.j]);
        R.trips.forEach(function (y) {
          var M = net.lines[y.call.b.key];
          if (!y.rush && !y.way.off.way && M.route !== L.route && place(M.stops[y.call.i]) === on && place(M.stops[y.way.j]) === to_) more.push({ t: y.call.t, route: M.route });
        });
      }
      o.next = more.filter(function (a) { return a.t > x.call.t + 1; }).sort(function (a, b) { return a.t - b.t; })
        .filter(function (a, i, l) { return !i || Math.floor(a.t) !== Math.floor(l[i - 1].t) || a.route !== l[i - 1].route; }).slice(0, 2).map(function (a) { return { dep: Math.floor(a.t), route: a.route }; });
      o.later = good.filter(function (a) { return a.call.t > x.call.t + 0.5; }).slice(0, 3).map(brief);
      // To be there by a time, a missed change doesn't matter as long as the next bus still makes it.
      var fine = function (t) { return R.q.by != null && t.risks.every(function (r) { return !r.last && r.arrive != null && r.arrive <= R.q.by; }); };
      if (o.legs.some(function (l) { return l.risk && l.risk.tight; }) && !fine(E.write(R, x))) {
        var calm = list.filter(function (a) { if (a.leave > x.leave - 2) return false; var t = E.write(R, a); return fine(t) || !t.risks.some(function (r) { return tight(r, t, true); }); });
        if (calm.length) o.safer = brief(calm[calm.length - 1]);
      }
      o.hurry = hurry ? Object.assign(brief(hurry), { rush: !!hurry.rush }) : null;
      // Likelier than not, both times are said (3:32 to 4:04); else the earlier one is only a maybe. To be there by a set time, being early is no use.
      o.bonus = o.transfers && R.q.by == null ? likely(bonusOf(R, o.shape, x), o, was) : null;
      o.trip.likely = o.bonus && o.bonus.likely ? o.bonus.arrive : null;
      hush(o);
      // There by the time you gave, but not by much: a bus running late, as they do now and then, would make you late too.
      var z = x.way, left = R.q.by != null ? R.q.by - o.arrive : 99;
      while (z.off.way) z = z.off.way;
      o.close = R.q.by != null && E.above(left / board.spread(z.b, z.j, R.buses.now)) >= 0.2 ? Math.max(0, Math.floor(left)) : null;
      o.last = R.q.full && R.q.by == null && !R.trips.some(function (y) { return y.call.b !== x.call.b && y.leave > x.leave + 0.5; });     // (the same bus from another stop isn't another chance)
      return o;
    }

    // What each later line on the list is better at than the first, from the two as they stand now.
    function reasons(res) {
      var top = res.all[0];
      res.all.forEach(function (o, i) {
        o.why = !i || !o.trip || !top.trip || o.gone || top.gone ? [] : (o.kinds || []).map(function (k) { return { what: k, by: k === 'first' ? top.arrive - o.arrive : E.gain(k, o.trip, top.trip) }; })
          .filter(function (y) { return y.by > 0 && !(y.what === 'cheaper' && (o.tukFare || top.tukFare)); });      // what a tuk costs isn't said
      });
    }

    /* ---------- plan ---------- */

    function sleep(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }
    // A measured walk between two stops, for this search and all later ones.
    function learn(a, b, m) {
      var near = net.near[a], x = near.filter(function (n) { return n.id === b; })[0];
      if (!x) return;
      if (m > WALK) near.splice(near.indexOf(x), 1); else x.m = m;
    }

    // First by the usual bus times for every road alike. Then with the real walks of the way found and live traffic on its roads,
    // and on those only, so that the same question on the same facts gives the same answer, whatever was looked up before.
    // how.quiet: no questions to Google, for something only mentioned in passing.
    async function plan(from, to, when, how) {
      var stop = Date.now() + 4500, asked = {}, roads = {}, s, jobs, k = 0, then = when || null;
      if (then && then.by && then.min < 180) then = { day: then.day - TT.DAY, min: then.min + 1440, by: true };          // by half past midnight: that's still the evening before
      // Traffic now says nothing about a trip more than an hour off.
      function soon() { return !then || (daysTo(then) <= 0 && then.min - (Date.now() - then.day) / MIN < (then.by ? 150 : 60)); }
      function days(n) { return n > 0 ? Promise.race([Promise.all(D.routes.map(function (r) { return TT.load(r, n); })), sleep(4000)]) : null; }
      var also = false;        // see near()
      function look(quick) {
        var w = world(null, roads, then);
        if (how && how.sure) for (var i = w.length - 1; i >= 0; i--) if (w[i].why === 'final') w.splice(i, 1);          // without the lines' last departures, which don't always run
        return solve(from, to, w, quick, then, also);
      }
      function need() {                                             // what the trips found still guess at
        var out = [];
        if (how && how.quiet) return out;
        function walk(a, b, mode) {
          var id = [a.lat, a.lng, b.lat, b.lng, mode].join();
          if (GR.walkNow(a, b, mode) || asked[id]) return;
          asked[id] = true;
          out.push(GR.walk(a, b, mode).then(function (w) { if (w && a.stopId && b.stopId && mode === 'walk') learn(a.stopId, b.stopId, w.m); }));
        }
        s.bus.forEach(function (t) {
          t.legs.forEach(function (l) {
            if (l.type === 'bus') { if (!roads[l.key] && soon()) { roads[l.key] = true; out.push(GR.loadTraffic(l.key, env.geom(l.route, l.dir))); } }
            else if (!(from.via && !l.from) && !(to.via && !l.to)) walk(l.from ? pole(l.from) : from, l.to ? pole(l.to) : to, l.type);
          });
        });
        if (s.walk != null && s.walk <= WALK && !from.via && !to.via) walk(from, to, 'walk');
        return out;
      }
      function wait() { return Promise.race([Promise.all(jobs), sleep(Math.max(200, stop - Date.now()))]); }
      await Promise.race([Promise.all([env.ready(), days(daysTo(then))]), sleep(daysTo(then) > 0 ? 4000 : 3000)]);
      s = look(true);
      // Nothing then, and it's too far to walk. There by a time no bus can make: today, the soonest there is now; another day, its first
      // buses. Too late in the day: the next day's first buses.
      var over = null;
      async function instead(next, what) {
        await days(daysTo(next));
        var was = then, t = (then = next, look(true));
        if (t.bus.length) { s = t; over = what; stop = Date.now() + 4500; return true; }
        then = was;
        return false;
      }
      async function another() {
        var day = then ? then.day : TT.dayStart(Date.now()), by = then && then.by && !then.first;
        if (!(by && await (daysTo(then) > 0 ? instead({ day: day, min: 180, first: true }, 'early') : instead(null, 'soon')))) await instead({ day: day + TT.DAY, min: 180, first: true }, 'late');
      }
      if (!s.bus.length && !(s.walk != null && s.walk <= WALK)) {
        await another();
        // No bus goes there from here at all, not tomorrow either: as close as they get, and a tuk.
        if (!s.bus.length) { also = true; s = look(true); if (!s.bus.length) await another(); }
      }
      jobs = need();
      while (jobs.length && k++ < 3 && Date.now() < stop) { await wait(); s = look(true); jobs = need(); }
      s = look(); jobs = need();
      if (jobs.length) { await wait(); s = look(); }

      var B = s.R.buses;
      if (!(how && how.quiet)) { last = B; lastRoads = roads; }        // asked in passing: the screen goes on showing the trip it had
      // when: the moment these trips are for (null: now). over: why it isn't the one asked for. ahead: days from today.
      var res = { from: from, to: to, also: also, roads: roads, all: [], now: B.now, start: s.R.q.now, when: then, asked: when || null, over: over, ahead: daysTo(then), loose: null, blind: !then && B.blind, usual: B.usual, buses: B, madeOn: TT.dayStart(Date.now()) };
      function add(R, trips, kind, extra) {
        trips.forEach(function (t) {
          var ids = t.legs.filter(function (l) { return l.type === 'bus'; }).map(function (l) { return l.bus.id; });      // the very buses it was chosen with
          var list = E.again(R, t.shape, null, function (n, b) { return b.id === ids[n]; }), x = list.filter(function (a) { return a.call.b === t.first; })[0] || list[0];
          // (The one to leave with is the engine's, even if a later one promises the same arrival: of 789 such pairs on real buses the later start got there
          // 5 minutes later or more in 17%, by 45 minutes on average. An early start catches connections nobody could promise.)
          if (x) res.all.push(Object.assign(dress(R, x, list, from, to, kind), { extra: !!extra, clear: !!t.clear, kinds: (t.why || []).map(function (y) { return y.what; }) }));
        });
      }
      add(s.R, s.bus, 'bus');
      if (s.walk != null) {
        var best = res.all[0], w = walkView(s.walk, from, to, res.ahead > 0 ? res.start : Math.max(res.start, B.now), s.R.q.by);
        if (s.walk > WALK) { if (!best || (over === 'late' || (then ? w.mins + 5 <= best.mins : w.arrive + 5 <= best.arrive))) res.stroll = w.mins; }       // over the limit: only mentioned
        else if (!best || 2 * s.walk / E.W.speed <= best.trip.cost) res.all.unshift(w); else res.all.push(w);
      }
      add(s.R, s.bus.rest, 'bus', true);
      if (!s.bus.length && why(from, to).what === 'none') {
        var d0 = then ? then.day : TT.dayStart(Date.now());
        res.needs = unlisted(from, to, { day: d0 }) || (over ? null : unlisted(from, to, { day: d0 + TT.DAY }));
      }
      reasons(res);
      res.all.forEach(function (o, i) { o.id = i; if (!B.blind) o.known = true; });
      // Still a usual day's times, because Lanka Metro hasn't answered yet: worth asking again.
      res.guess = res.all.some(function (o) { return busLegs(o.legs).some(function (l) { return l.source === 'usual' && !TT.known(l.routeId, Math.max(0, res.ahead)); }); }) || (!res.all.length && D.routes.some(function (r) { return !TT.known(r.id, Math.max(0, res.ahead)); }));
      res.knew = D.routes.filter(function (r) { return TT.known(r.id, Math.max(0, res.ahead)); }).length;
      if (B.loose && res.all.some(function (o) { return !o.extra && busLegs(o.legs).some(function (l) { return B.loose[l.patternKey]; }); })) res.loose = true;
      reasons(res);
      return res;
    }

    /* ---------- the same trips, timed again ---------- */

    // Is this the bus the screen shows for leg n (counting from leg `from`)?
    function shownIn(o, from) { var l = busLegs(o.legs); return function (n, b) { var x = l[n + (from || 0)]; return !!x && same(b, x.bus); }; }
    function keepOf(o) { return { id: o.id, kinds: o.kinds, extra: o.extra, opened: o.opened, pick: o.pick, moved: o.moved }; }

    // This bus isn't coming to that stop any more.
    function passed(w, leg) { return !!leg && !w.some(function (b) { return b.key === leg.patternKey && same(b, leg.bus) && b.from <= leg.i && b.t[leg.i] != null; }); }
    // only: the number of one trip whose bus you've just changed.
    // open: the number of the trip on the screen, null for the list.
    function retime(res, at, only, open) {
      res.ahead = daysTo(res.when);
      if (res.ahead > 0 && only == null) return res;                // a day to come: its times are the timetable's, and stay
      var w = world(at, res.roads, res.when), found = {};
      last = w; res.buses = w;
      if (res.ahead > 0) {
        var o = res.all[only];
        if (o && o.kind !== 'walk') { again(o, picked(o, w, res) || find(res.from, res.to, w, o.kind, res.when, res.also), w, res, null); reasons(res); }
        return res;
      }
      // The time chosen has come, or you've had to set off to be there by it: from here on it's now.
      if (res.when && (w.now >= res.when.min || (res.when.by && res.all.some(function (o) { return (open === undefined ? o.opened : o.id === open) && !o.gone && o.leaveAt != null && w.now >= o.leaveAt - 0.5; })))) { if (res.when.by) res.due = res.when.min; res.when = null; res.over = null; }
      function S(kind, from) { return from ? find(from, res.to, w, kind, res.when, res.also) : found[kind] || (found[kind] = find(res.from, res.to, w, kind, res.when, res.also)); }
      res.now = w.now; res.start = span(w, res.when).now; res.blind = !res.when && !!w.blind; res.usual = w.usual;
      res.all.forEach(function (o) {
        if (o.kind === 'walk') { Object.assign(o, walkView(o.walkM, res.from, res.to, res.start, res.when && res.when.by ? res.when.min : null), { id: o.id }); return; }
        // Getting on this very moment: the bus that's just beyond the stop hasn't "gone", you're on it. That's known in a reading or two; 3 minutes at most.
        if (at && at.trip === o.id && at.boarding && (at.leg == null || at.waiting) && passed(w, busLegs(o.legs)[at.leg || 0])) {
          if (o.heldAt == null) o.heldAt = w.now;
          if (w.now - o.heldAt < 3) return;
        } else o.heldAt = null;
        if (at && at.trip === o.id && at.leg != null) {
          if (at.finished) { o.done = true; o.legs = behind(o.legs); } else if (at.waiting) resume(o, w, at); else onward(o, w, at);
          return;
        }
        if (!o.shape.access) { o.hidden = o.gone = true; return; }            // a trip that began on a bus you're not on any more
        // Nothing heard for ten minutes, as in a pocket: no news isn't news. The bus you're going for and its last known time stay until its time comes.
        if (w.blind && o.known && (o.opened || o.going) && !res.when && !o.gone && o.riding == null && o.waiting == null && o.dep != null && w.now < o.dep) {
          if (o.leaveAt != null && w.now >= o.leaveAt + 0.5) o.going = true;
          return;
        }
        if (!w.blind) o.known = true;
        // No live buses, and the time shown for the trip you've opened has come: nobody can see whether the bus has been. 9 in 10 come within 5 minutes
        // after it, 10 minutes far down the line (30 Dec 2026), so it isn't given up before that.
        var leg = busLegs(o.legs)[0], far = w.blind && leg && o.dep != null ? profileOf(leg) : 0;
        var quiet = w.blind || w.some(function (b) { return b.unseen && b.from > (leg ? leg.i : 0) && leg && b.key === leg.patternKey && same(b, leg.bus); });
        if (quiet && !w.blind && leg && o.dep != null) far = profileOf(leg);
        o.overdue = !!(quiet && (o.opened || o.going) && !res.when && !o.gone && o.riding == null && o.waiting == null && o.dep != null && w.now >= o.dep && w.now < o.dep + (far < 40 ? 5 : 10));
        o.unseen = o.overdue && !w.blind;
        if (o.overdue) return;
        again(o, picked(o, w, res) || S(o.kind), w, res, at && at.trip === o.id ? at.away : null, at && at.trip === o.id ? at.here : null);
      });
      better(res, S, open);
      // One that's over, with others still there, only confuses: it leaves the list (and says so if it's open).
      var left = res.all.some(function (o) { return !o.gone && !o.extra && !o.direct; });
      res.all.forEach(function (o) { o.hidden = !!o.gone && left; });
      // Two that have become the same trip, with the same buses between the same stops, are one line.
      var seen = {};
      res.all.forEach(function (o) {
        if (o.direct || o.hidden || o.gone) return;
        var k = o.kind + busLegs(o.legs).map(function (l) { return [l.bus.id, l.board, l.alight].join(); }).join('|');
        if (seen[k] && o.id !== open) o.hidden = true; else seen[k] = true;
      });
      reasons(res);
      return res;
    }

    // A bus missed, or times that have moved: by now another way can be clearly better than what's on the screen. On the open trip it's offered, once its bus
    // is gone or it gets you there 8 minutes later than when you opened it: until then you chose it knowing the others. A list is stale: made again.
    function better(res, S, open) {
      res.stale = false;
      var shown = res.all.filter(function (o) { return o.kind === 'bus' && !o.gone && !o.extra; }), o = open != null ? res.all[open] : null;
      if (res.when || !shown.length) return;
      if (o) {
        if (o.kind !== 'bus' || o.gone || o.overdue || o.riding != null || o.waiting != null || o.pick) return;
        if (o.came == null) o.came = o.arrive;
        if (!o.moved && o.arrive - o.came < 8) return;
      }
      var from = o && o.spot, R = S('bus', from), best = R.trips[0];
      if (!best) return;
      function beats(o) { return best.sig !== o.sig && o.trip.cost - best.cost >= 5 && o.arrive - end(best) >= 5; }
      if (!o) {
        var low = Math.min.apply(null, shown.map(function (y) { return y.trip.cost; }));
        // Its first way missed: other ways may be worth showing now that weren't before.
        res.stale = beats(shown[0]) || (!shown[0].clear && shown[0].trip.cost - low >= 5) || !!(shown[0].moved && res.now - shown[0].moved.at < 1);
      } else if (beats(o)) o.offer = Object.assign(view(R, best, from || res.from, res.to, 'bus'), { x: best, R: R });
    }
    // You're on another bus than the trip's. on: the best way on from it, as a trip of its own; back: getting off at its next stop instead, { stop, arrive }.
    function aboard(res, key, reg) {
      var w = world(null, res.roads, null), b = w.filter(function (x) { return x.live && x.reg === reg && x.key === key; })[0], line = net.lines[key];
      if (!b) return null;
      var home = ends(res.to, true, false), now = Math.floor(w.now), out = { on: null, back: null };
      var R = E.search(net, w, ask(res.to, w, [], home, { aboard: { bus: b.id, i: b.from } })), x = R.trips[0];
      if (x) {
        var v = view(R, x, res.from, res.to, 'bus'), leg = v.legs[0], fare = line.price[leg.i][leg.j] || 0;
        v.legs[0] = Object.assign({}, leg, { on: true, dep: now, bus: { id: b.id, reg: reg }, fare: fare });
        out.on = Object.assign(v, { whole: v.shape, riding: 0, waiting: null, done: false, leave: now, mins: v.arrive - now, fare: v.fare - (leg.fare || 0) + fare, later: [], next: [], why: [], kinds: [], opened: true, known: true, doubt: null, moved: null });
      }
      var stop = line.stops[b.from], till = Math.max(0, (b.t[b.from] || w.now) - w.now);
      if (b.from < line.stops.length - 1) {
        var B = E.search(net, w, ask(res.to, w, [{ id: stop, m: 0, min: till }].concat(net.near[stop].map(function (n) { return { id: n.id, m: n.m, min: till + n.m / E.W.speed }; })), home)), y = B.trips[0];
        if (y) out.back = { stop: stop, arrive: Math.round(end(y)) };
      }
      return out;
    }
    // Take a way that was offered ({ x, R, kind }): it joins the list as a trip of its own, or is the one that's there already. What you had stays.
    function join(res, f) {
      var t = E.write(f.R, f.x), o = res.all.filter(function (y) { return y.kind === f.kind && y.sig === t.sig && !y.gone; })[0];
      if (o) { o.hidden = o.extra = false; return o; }
      var d = dress(f.R, f.x, E.again(f.R, t.shape), res.from, res.to, f.kind);
      res.all.push(Object.assign(d, { id: res.all.length, known: true, why: [], kinds: [] }));
      return d;
    }

    // A bus picked by hand is a new question, for shortly before it: what missing it would mean isn't known that far ahead in the first
    // search, and it may be later than the time you had to be there by.
    function picked(o, w, res) {
      var s = (o.whole || o.shape).legs[0], b = o.pick && w.filter(function (x) { return same(x, o.pick); })[0], t = b && b.t[s.i];
      return t == null || (!(res.when && res.when.by) && t - res.start < 90) ? null : find(res.from, res.to, w, o.kind, { min: t - 60 }, res.also);
    }

    // Minutes a leg's bus takes from its first stop to where you get on, usually.
    function profileOf(leg) { var L = net.lines[leg.patternKey]; return leg.i ? (L.at[leg.i] / 1000) * 3 : 0; }

    // Before you're on a bus. away: metres you still have to walk to the first stop, if your location is known.
    function again(o, R, w, res, away, here) {
      if (o.whole) { o.shape = o.whole; o.whole = null; }
      o.riding = o.waiting = null; o.done = false; o.offer = null;
      // Your place is known: the walk is what's left of it. Another bus picked: its own connections, not those of the one before.
      var whole = o.shape, walk = whole.access.min != null ? whole.access.min : whole.access.m / E.W.speed, open = (o.opened || o.going) && !res.when && whole.access.mode !== 'tuk';
      // Too far off to be on your way: this trip starts somewhere you aren't. If it was to start where you were, you've gone another way (astray: since when).
      var far = away != null && (!!res.when || away * 1.3 > Math.max(1200, 1.5 * (whole.access.m || 0)));
      o.astray = far && open && res.from.me ? o.astray || w.now : null;
      if (far) away = null;
      if (away != null && away <= 50) away = 0;                      // within 50 m you're at it
      // told: when it was time to leave. Without your location you're taken to have left then, and to be at the stop once the walk is over, for this bus
      // and for those after it.
      var told = !open ? null : o.told != null ? o.told : o.leave != null && o.leave <= w.now ? o.leave : null;
      var reckon = away == null && !far && told != null && walk > 0 && w.now < told + 90 && (o.there || w.now >= told + walk);
      if (reckon) away = Math.max(0, walk - (w.now - told)) * E.W.speed / 1.3;
      var s = away != null ? { access: Object.assign({}, whole.access, { min: away * 1.3 / E.W.speed, m: Math.round(away * 1.3) }), legs: whole.legs, egress: whole.egress } : whole;
      var first = s.legs[0], want = o.pick || o.first, stay = o.pick && !same(o.pick, o.first) ? null : shownIn(o), list = E.again(R, s, null, stay), keep = keepOf(o), x = null, setOff = null;
      function its(l) { return l.filter(function (a) { return same(a.call.b, want); })[0]; }
      if (o.moved && (w.now - o.moved.at > 10 || (o.moved.why === 'past' && !w.blind))) keep.moved = null;    // old news; or "it may have come", and now it can be seen
      var mine = o.gone ? null : its(list), there = reckon;
      var bus = w.filter(function (b) { return b.key === first.key && same(b, want); })[0], coming = bus && bus.from <= first.i && bus.t[first.i] != null;
      function best(l) { return l.slice().sort(function (a, b) { return a.rush - b.rush || a.cost - b.cost; })[0]; }
      var low = best(list);
      // The time to leave has come and the trip is open: you're taken to be on your way, and the bus stays until it has passed the stop. Without your
      // location that goes too for a bus you could hardly reach any more if you were still at home: you were told to go, and in time.
      var gone_ = mine && away == null && told != null && walk > 0 && !o.pick && mine.cost > low.cost + R.w.stay;
      if ((!mine || gone_) && !o.gone && coming && open) {
        var left = away != null ? away * 1.3 / E.W.speed : Math.max(0, walk - Math.max(0, w.now - (told != null ? Math.min(told, o.leaveAt) : o.leaveAt))), time = bus.t[first.i] - w.now;
        // Moving off this minute, and you're nearly there: half are out of the terminal a minute later, 1 in 10 not for 3 minutes or more. Said as it is.
        var off = bus.leaving && first.i === 0 && left <= 3;
        if (away == null || reckon || off || left <= time + 1) {
          var then = E.again(R, { access: Object.assign({}, s.access, { min: off ? 0 : Math.min(left, Math.max(0, time - 0.01)) }), legs: s.legs, egress: s.egress }, null, stay), it = its(then);
          if (it && (!mine || it.cost <= best(then).cost + R.w.stay)) { mine = it; setOff = Math.min(o.leave, Math.floor(w.now)); there = away == null || reckon; }
        }
      }
      x = mine && (setOff != null || o.pick || mine.cost <= low.cost + R.w.stay) ? mine : low;
      if (mine && x !== mine) keep.moved = null;
      // The one that was given up is in sight again, and you can still catch it: it's yours again.
      var back = keep.moved && keep.moved.bus && !o.pick && !(keep.moved.due != null && w.now > keep.moved.due + 10) && list.filter(function (a) { return same(a.call.b, keep.moved.bus) && a.rush <= x.rush && a.call.t <= x.call.t; })[0];
      if (back) { x = back; keep.moved = null; setOff = null; }
      if (!mine && !o.gone && want && !res.when) {                  // (no bus wanted: you asked for the suggested one back)
        // Why it isn't the bus that was shown: it has passed, you can't get there in time, or it never came.
        // Followed on the road and now beyond the stop: it has gone. Never seen, or lost, and its time isn't here yet: it isn't running. Without
        // live buses nobody knows whether it came.
        var past = o.dep <= w.now + 1, why = coming ? 'late' : w.blind ? past ? 'past' : 'off' : bus && bus.unseen ? 'noshow' : bus && (past || o.source === 'live' || (want.reg && bus.reg === want.reg && o.dep <= w.now + 8)) ? 'gone' : !past ? 'off' : o.source === 'live' ? 'gone' : 'noshow';
        // One that comes at about the same time is the same bus to you, whichever departure it turns out to be.
        // Named by the timetable's minute at its first stop. due: a departure whose bus was never in sight, given up for good 10 minutes after its time.
        var its_ = busLegs(o.legs)[0], due = its_ && its_.due != null ? its_.due : null;
        keep.moved = x && Math.abs(x.call.t - o.dep) < 5 ? null : { why: why, route: o.routes[0], dep: due != null && its_.i === 0 ? due : o.dep, due: its_ && !(its_.bus && its_.bus.reg) ? due : null, bus: o.first, at: w.now };
        keep.pick = null;
      }
      if (!x) {
        // These buses are over for today. The next way worth offering that isn't on the list takes its place; only if there's none is it over.
        var shown = res.all.filter(function (y) { return y !== o && !y.gone && y.kind === o.kind; }).map(function (y) { return y.sig; });
        var other = E.choose(R, 4).filter(function (t) { return shown.indexOf(t.sig) < 0; })[0];
        if (!other) { o.gone = true; o.later = []; o.last = false; o.doubt = null; if (keep.moved) o.moved = keep.moved; o.pick = null; return; }
        var shape = other.shape;
        list = E.again(R, shape); x = list.filter(function (a) { return a.call.b === other.first; })[0] || list[0];
        keep.moved = { why: 'over', route: o.routes[0], at: w.now }; keep.kinds = []; keep.pick = null;
      }
      // On your way there, or there already: no more "leave by", only when the bus comes.
      if (setOff == null && away != null && !res.when && (away < 80 || away * 1.3 / E.W.speed < walk - 2)) setOff = Math.min(o.leave, Math.floor(w.now));
      var d = dress(R, x, E.again(R, shape || s), res.from, res.to, o.kind, o, setOff);
      if (!shape) d.shape = whole;
      if (setOff != null && d.legs[0].type !== 'bus') {             // on your way: what's left of the walk; without your location the whole of it, until you must be there
        var w0 = d.legs[0], here_ = away != null && !reckon;
        if (!here_) w0.m = whole.access.m;
        w0.mins = Math.max(1, Math.round(here_ ? away * 1.3 / E.W.speed : walk)); w0.arr = Math.min(d.dep, (here_ ? Math.floor(w.now) : w0.dep) + w0.mins);
      }
      var still = o.first && same(d.first, o.first);
      Object.assign(o, { safer: null, hurry: null, bonus: null }, d, keep);
      o.there = there && told != null; o.told = still || o.there ? told : null;
      // Where another way would start from: where you are now.
      o.spot = away == null ? null : !reckon ? here || null : away ? null : pole(net.lines[whole.legs[0].key].stops[whole.legs[0].i]);
      if (res.when && res.when.by) o.later = o.later.filter(function (l) { return l.arrive <= res.when.min; });      // none that's too late
    }

    function behind(legs) { return legs.map(function (l) { return l.on ? Object.assign({}, l, { on: false }) : l; }); }
    // The rest of a trip you're part-way through; what's behind you stays as it was.
    function rest(o, R, x, was) {
      var v = view(R, x, o.from, o.to, o.kind, was), at = o.legs.length - v.legs.length;
      return { v: v, at: at, legs: behind(o.legs.slice(0, at)) };
    }
    function worst(t) { return t.risks.reduce(function (a, r) { return Math.max(a, r.p * Math.max(0, later(r, t))); }, 0); }

    function aboardIt(o, at) {
      if (o.done || o.riding !== at.leg) { o.done = false; o.riding = at.leg; o.waiting = null; o.legs = behind(o.legs); busLegs(o.legs)[at.leg].on = true; }
    }
    // On a bus: the rest of the trip, planned from that bus.
    function onward(o, w, at) {
      var L = o.whole || o.shape, b = w.filter(function (x) { return at.bus ? x.reg === at.bus && x.key === at.key : x.id === 'you'; })[0];
      if (!b || b.t[L.legs[at.leg].j] == null) {                   // beyond your stop: no times any more, but you're on it
        aboardIt(o, at);
        return;
      }
      var R = E.search(net, w, ask(o.to, w, [], near(o.to, true, 2), { aboard: { bus: b.id, i: b.from } }));
      var x = onwards(R, { access: null, legs: L.legs.slice(at.leg), egress: L.egress }, b.id, shownIn(o, at.leg))[0], best = R.trips[0];
      // No way on from it that can be counted on any more (the next bus has just left): you're still on it. Without this a page loaded again said "Be at the stop now".
      if (!x) { aboardIt(o, at); return; }
      var r = rest(o, R, x, { legs: o.legs.slice(o.legs.indexOf(busLegs(o.legs)[at.leg])) }), v = r.v;
      v.legs[0] = Object.assign({}, o.legs[r.at], { arr: v.legs[0].arr, dep: Math.min(o.legs[r.at].dep, Math.floor(w.now)), on: true, source: b.source, bus: v.legs[0].bus });
      Object.assign(o, { whole: L, riding: at.leg, waiting: null, legs: r.legs.concat(v.legs), arrive: v.arrive, mins: v.arrive - o.leave, done: false, gone: false, going: false, moved: null, last: false, later: [], safer: null, hurry: null, doubt: null, offer: null, bonus: ahead_(likely(bonusOf(R, { access: null, legs: L.legs.slice(at.leg), egress: L.egress }, x, b.id), v, o), at.leg) });
      hush(o);
      // A clearly better way on from this bus, if there is one now, and no more of a gamble. Offered, never imposed.
      if (best && best.sig !== x.sig && x.cost - best.cost >= 5 && end(x) - end(best) >= 5 && worst(E.write(R, best)) <= Math.max(CALM, worst(E.write(R, x)))) o.offer = view(R, best, o.from, o.to, o.kind);
    }

    // Off one bus and waiting for the next: the rest of the trip from that stop.
    function resume(o, w, at) {
      var L = o.whole || o.shape, s = L.legs[at.leg], stop = net.lines[s.key].stops[s.i], prev = L.legs[at.leg - 1], off = prev && net.lines[prev.key].stops[prev.j];
      // Another stop to walk to: what's left of it, by where you are if that's known, else by how long ago you got off.
      // (After a reload too: the moment you got off is kept, else you'd be back at the last stop with the walk still to do.)
      if (o.waiting !== at.leg) o.offAt = at.off != null ? w.now - Math.max(0, Date.now() - at.off) / 60000 : w.now;
      var m = off && off !== stop ? E.between(net, off, stop) || 0 : 0, left = at.away != null ? (at.away <= 40 ? 0 : at.away * 1.3 / E.W.speed) : Math.max(0, m / E.W.speed - (w.now - o.offAt));
      var here = m && left > 0.5 ? { id: stop, m: Math.round(left * E.W.speed), min: left } : { id: stop, m: 0 };
      var R = E.search(net, w, ask(o.to, w, [here], near(o.to, true, 2))), list = onwards(R, { access: here, legs: L.legs.slice(at.leg), egress: L.egress }, null, shownIn(o, at.leg));
      var next = busLegs(o.legs)[at.leg], x = list.filter(function (a) { return same(a.call.b, next.bus); })[0];
      if (w.blind && o.known && o.waiting === at.leg && !o.gone && next.dep != null && w.now < next.dep) return;          // no news isn't news
      // No live buses, or its first trip of the day and not in sight yet, and its time has come: it's given a few minutes here too.
      var due = w.filter(function (b) { return b.key === s.key && same(b, next.bus); })[0], quiet = w.blind || !!(due && due.unseen && due.from > s.i);
      o.overdue = !!(quiet && o.waiting === at.leg && !o.gone && next.dep != null && w.now >= next.dep && w.now < next.dep + (profileOf(next) < 40 ? 5 : 10));
      o.unseen = o.overdue && !w.blind;
      if (o.overdue) return;
      // The one you were changing to isn't the one any more: say why, in case you're on it. For ten minutes: then it's old news.
      var was = w.filter(function (b) { return b.key === s.key && same(b, next.bus); })[0], coming = was && was.from <= s.i && was.t[s.i] != null;
      var moved = x ? o.waiting === at.leg && o.moved && w.now - o.moved.at <= 10 ? o.moved : null
        : next.dep == null || (list[0] && Math.abs(list[0].call.t - next.dep) < 5) ? null : { why: coming ? 'late' : next.dep > w.now + 1 ? 'off' : w.blind ? 'past' : 'gone', route: next.routeId, dep: next.dep, bus: next.bus, at: w.now };
      // The bus planned on was one to count on; standing here now, an earlier one that still comes is better.
      var early = x && list.filter(function (a) { return !a.rush && a.call.t < x.call.t - 0.5 && end(a) <= end(x) + 1; })[0];
      if (early) x = early;
      x = x || list[0];
      if (!x) { if (!o.gone) o.moved = moved; o.gone = true; o.doubt = null; return; }
      var r = rest(o, R, x, { legs: o.legs.slice(o.legs.indexOf(next)) });
      Object.assign(o, { whole: L, riding: null, waiting: at.leg, offer: null, legs: r.legs.concat(r.v.legs), arrive: r.v.arrive, mins: r.v.arrive - o.leave, gone: false, going: false, moved: moved, last: false, later: [], safer: null, hurry: null, doubt: r.v.doubt && (here.min || r.v.doubt.unseen) ? r.v.doubt : null, bonus: ahead_(likely(bonusOf(R, { access: here, legs: L.legs.slice(at.leg), egress: L.egress }, x), r.v, o), at.leg) });
      hush(o);
    }

    // Take the better way on: the trip becomes that one from this bus.
    function switchTo(o) {
      var f = o.offer, L = o.whole, n = o.riding;
      if (!f || !L || n == null) return;
      var at = o.legs.map(function (l) { return !!l.on; }).indexOf(true), here = o.legs[at], go = f.legs[0], line = net.lines[go.patternKey];
      f.legs[0] = Object.assign({}, here, { j: go.j, alight: go.alight, arr: go.arr, m: line.at[go.j] - line.at[here.i], stopIds: line.stops.slice(here.i, go.j + 1), polylines: routes[go.routeId].dirs[line.dir].poly.slice(here.i, go.j) });
      o.whole = { access: L.access, legs: L.legs.slice(0, n).concat([{ key: L.legs[n].key, i: L.legs[n].i, j: go.j }], f.shape.legs.slice(1)), egress: f.shape.egress };
      o.legs = o.legs.slice(0, at).concat(f.legs);
      o.routes = busLegs(o.legs).map(function (l) { return l.routeId; });
      o.transfers = o.routes.length - 1;
      o.fare = busLegs(o.legs).reduce(function (a, l) { return a + l.fare; }, 0);
      o.arrive = f.arrive; o.mins = f.arrive - o.leave; o.offer = null;
    }

    /* ---------- odds and ends the screen asks for ---------- */

    // The buses of one line still to call at one of its stops, soonest first: the same ones the trips go by. day: another day's, all of them.
    function calls(key, i, day, res) {
      return (day != null ? allOf(day) : (res && res.buses) || last || world()).filter(function (b) { return b.key === key && b.t[i] != null && b.from <= i && b.ghost < 0.5 && !(b.out && b.out[i]); })
        .map(function (b) { return { id: b.id, reg: b.reg, dep: b.t[i], source: b.source, any: i === 0 && b.how === 'waiting' && b.due < b.now ? b.due : null }; }).sort(function (a, b) { return a.dep - b.dep; })
        .filter(function (b, n, all) { var p = all[n - 1]; return !p || b.source === 'live' || p.source === 'live' || Math.floor(b.dep) !== Math.floor(p.dep); });      // two in the same minute read as one
    }

    // No way there only because a line lists no buses that day: which line. (On a usual day there would be one.)
    function unlisted(from, to, when) {
      var ahead = daysTo(when), off = {};
      Object.keys(net.lines).forEach(function (key) { var l = net.lines[key], s = TT.starts(l.route, l.dir, ahead); if ((s ? !s.length : !usual(key, when.day).length) && usual(key, when.day, true).length) off[key] = true; });
      if (!Object.keys(off).length) return null;
      var w = dayAhead({ day: when.day, min: 180, first: true }, ahead, off), R = E.search(net, w, ask(to, w, ends(from, false, false), ends(to, true, false), { now: 180, horizon: w.end - 180 + 1 })), names = [];
      dayKept = null;
      if (R.trips.length) E.write(R, R.trips[0]).shape.legs.forEach(function (l) { var id = net.lines[l.key].route; if (off[l.key] && names.indexOf(id) < 0) names.push(id); });
      return names.length ? { routes: names, day: when.day } : null;
    }

    // The first buses a trip works with: near enough to reach, and there in time if you asked for that. Only these are offered.
    function firsts(res, o) {
      var ids = {};
      if (o.trip && res.buses) E.again(find(res.from, res.to, res.buses, o.kind, res.when, res.also), o.shape).forEach(function (a) { ids[a.call.b.id] = true; });
      return ids;
    }

    var days = {}, today = null, lastRoads = {};
    // Every bus of a day: today's still to come, or all of a coming day's, from its timetable once that's in.
    function allOf(day) {
      var n = daysTo({ day: day });
      if (n <= 0) return (today && Date.now() - today.at < 5000 ? today : today = { at: Date.now(), w: world(null, lastRoads) }).w;         // by the same traffic as the last trip looked up
      var in_ = D.routes.filter(function (r) { return TT.starts(r.id, 'fwd', n); }).length, k = days[day];
      if (!k || k.in_ !== in_) k = days[day] = { in_: in_, w: dayAhead({ day: day, min: 180, first: true }, n) };
      return k.w;
    }

    // Why there's nothing to offer: no stop within a walk of one end, or no way by bus.
    function why(from, to) {
      var out = null;
      [['from', from], ['to', to]].forEach(function (e) {
        if (out || ends(e[1], e[0] === 'to').length) return;
        var best = null;
        D.stops.forEach(function (s) { var d = MP.haversine(e[1], s); if (!best || d < best.d) best = { d: d, id: s.id }; });
        out = { what: 'far', end: e[0], stop: best.id, m: km(e[1], net.stops[best.id]) * 1000 };
      });
      return out || { what: 'none' };
    }

    // A trip kept from before the page was reloaded: put back in the list if it isn't there (you may be half-way through it).
    function keep(res, o, shape, sig) {
      if (o && JSON.stringify(o.shape.legs) === JSON.stringify(shape.legs)) return o;
      var w = world(null, res.roads, res.when), kind = sig.split(' ')[0], R = find(res.from, res.to, w, kind, res.when, res.also), list = E.again(R, shape);
      if (!list.length) return null;
      var x = dress(R, list.slice().sort(function (a, b) { return a.cost - b.cost; })[0], list, res.from, res.to, kind);
      x.id = o ? o.id : res.all.length; x.why = []; x.kinds = [];
      res.all[x.id] = x;
      return x;
    }

    return { net: net, board: board, ready: env.ready, plan: plan, retime: retime, join: join, aboard: aboard, switchTo: switchTo, calls: calls, firsts: firsts, why: why, daysTo: daysTo, allOf: allOf, keep: keep, solve: solve, world: world, shown: function () { return last; } };
  };
})();
