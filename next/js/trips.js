/* NextHalt's planning: from two places to the few trips worth taking, and their times kept up to date.
 *
 *   plan(from, to)        Waits for the buses, the timetable and the real walks, then answers once.
 *   retime(result, at)    The same trips timed again. The list keeps its order, each trip its stops, and its bus while
 *                         that bus can still be caught. at: how far you've got on one of them, known from a tap or your
 *                         location and never guessed from a bus going by: { trip, leg, key, bus or along } on a bus, or
 *                         { trip, leg, waiting: true } at the stop for the next one.
 *
 * Everything on the screen about a trip is read from the one object made here (view), so no two places can disagree.
 * Times are minutes after midnight in Colombo. board.js predicts the buses, engine.js finds and chooses the trips. */
(function () {
  'use strict';
  var MIN = 60000, E = window.Engine;
  var WALK = 1000,                        // no walk longer than this
    TUK_FAR = 25000,                      // no tuk longer than this
    TIGHT = 0.2, MATTERS = 5,             // a bus missed more often than this is warned about, if missing it makes you this much later
    DAY = 330;                            // minutes ahead searched; to the end of service when that's near
  var TUK = { first: 110, km: 90, speed: 300 };   // Rs for the first km and each after (set rate, March 2026); metres a minute

  window.Trips = function (env) {
    // env: D (network data), geom(route, dir) -> { stopAt }, live() -> { buses, off }, stations, tables, GR, TT, MP
    var D = env.D, GR = env.GR, TT = env.TT, MP = env.MP;
    var routes = {}; D.routes.forEach(function (r) { routes[r.id] = r; });
    var net = E.network(D, function (r, k) { return env.geom(r, k).stopAt; });
    var board = window.Board.make(net, window.Predict.make(env.tables));

    /* ---------- the buses, as things stand ---------- */

    // The departure times of a usual day, for when today's can't be had. The screen says so when that's all there is.
    function usual(key, day) { return (env.tables.starts && env.tables.starts[key] || []).map(function (m) { return { t: day + m * MIN, plate: '' }; }); }

    // ride: you're on a bus. If it isn't one of the tracked ones, your own place on its road stands for it.
    // only: the directions whose live traffic may be used (all that's in, if not given).
    var last = null;       // the buses as the screen now shows them
    function world(ride, only) {
      var now = Date.now(), day = TT.dayStart(now), L = env.live(), starts = {}, traffic = {}, live = null, known = false;
      Object.keys(net.lines).forEach(function (key) {
        var l = net.lines[key], t = GR.sections(key);
        starts[key] = TT.starts(l.route, l.dir);
        if (starts[key]) known = true; else starts[key] = usual(key, day);      // a route whose timetable didn't come: its usual departures
        if (t && (!only || only[key])) traffic[key] = t;
      });
      if (L.buses && L.buses.length) {
        live = L.buses.filter(function (b) { return b.dir && !b.wrongWay && (b.off <= 150 || b.atStart) && b.state !== 'depot'; }).map(function (b) {
          return { reg: b.registration_number, key: b.dir.route.id + ':' + b.dir.key, along: b.along, atStart: b.atStart, t: b.heard, still: b.stillFor / MIN };
        });
      }
      var w = board.build({ now: now, day: day, starts: starts, traffic: traffic, live: live });
      if (ride && !ride.waiting && !ride.bus) w.push(Object.assign({ id: 'you', key: ride.key, reg: null, live: true, ghost: 0 }, w.at(ride.key, ride.along, w.now)));
      w.day = day; w.usual = !known && !live;
      w.end = w.reduce(function (a, b) { return Math.max(a, b.t[b.t.length - 1] || 0); }, 0);   // when the last bus gets in
      return w;
    }

    /* ---------- the two ends ---------- */

    function km(a, b) { return MP.haversine(a, b) * 1.35 / 1000; }
    function tukFor(m) { return { mode: 'tuk', m: m, min: m / TUK.speed, rupees: Math.round((TUK.first + TUK.km * Math.max(0, m / 1000 - 1)) / 5) * 5 }; }
    // Real walking distance once Google has given it, else the straight line x 1.3. A place that is a stop has no walk to its own poles.
    function walkTo(p, s, back) {
      var st = p.station && env.stations[p.station];
      if (st && st.codes.indexOf(s) >= 0 && MP.haversine(p, s) <= 300) return { m: 0, known: true };
      var w = back ? GR.walkNow(s, p, 'walk') : GR.walkNow(p, s, 'walk');
      return w ? { m: w.m, known: true } : { m: MP.estimateWalk(p, s) + (p.via ? p.via.walk || 0 : 0), known: !!p.via };
    }
    function ends(p, back, tuk) {
      var out = [];
      D.stops.forEach(function (s) {
        if (MP.haversine(p, s) > WALK) return;
        var w = walkTo(p, s, back);
        if (w.m <= WALK) out.push({ id: s.id, m: w.m });
      });
      if (!tuk) return out;
      // By tuk: the nearest stop on each line, when it's too far to walk to.
      Object.keys(net.lines).forEach(function (key) {
        var best = null;
        net.lines[key].stops.forEach(function (id) { var d = MP.haversine(p, net.stops[id]); if (!best || d < best.d) best = { id: id, d: d }; });
        if (best.d * 1.3 <= WALK || best.d > TUK_FAR || out.some(function (e) { return e.id === best.id; })) return;
        var s = net.stops[best.id], g = back ? GR.walkNow(s, p, 'tuk') : GR.walkNow(p, s, 'tuk'), e = tukFor(g ? g.m : km(p, s) * 1000);
        if (g && g.sec) e.min = g.sec / 60;
        e.id = best.id;
        out.push(e);
      });
      return out;
    }

    /* ---------- one search ---------- */

    function full(w) { return w.end - w.now < DAY + 90; }          // near enough to the end of service to search right up to it
    function ask(from, to, w, extra) {
      return Object.assign({ now: w.now, horizon: full(w) ? w.end - w.now + 1 : DAY, miss: board.miss,
        home: function (id) { var t = tukFor(km(net.stops[id], to) * 1000); return { min: t.min, rupees: t.rupees }; } }, extra);
    }
    function solve(from, to, w) {
      var a = ends(from), b = ends(to, true), R = E.search(net, w, ask(from, to, w, { access: a, egress: b }));
      // Nothing in the next few hours: look to the end of the day before saying there's nothing.
      if (!R.trips.length && a.length && b.length && !full(w)) R = E.search(net, w, ask(from, to, w, { access: a, egress: b, horizon: w.end - w.now + 1 }));
      var bus = E.choose(R), T = E.search(net, w, ask(from, to, w, { access: ends(from, false, true), egress: ends(to, true, true) }));
      T.trips = T.trips.filter(function (x) { return x.access.mode === 'tuk' || lastOff(x).walk.end.mode === 'tuk'; });
      // A tuk trip is shown if it beats every trip without one, or there is none.
      var tuk = E.choose(T, bus.length ? 1 : 2).filter(function (t) { return !bus.length || t.cost < bus[0].cost; });
      var d = MP.haversine(from, to), walk = d <= WALK ? GR.walkNow(from, to, 'walk') : null, m = walk ? walk.m : MP.estimateWalk(from, to);
      R.full = T.full = full(w);       // the search ran to the end of service, so "last bus" can be said
      return { R: R, T: T, bus: bus, tuk: tuk, walk: d <= WALK && m <= WALK ? m : null };
    }
    function lastOff(x) { var off = x.way.off; while (off.way) off = off.way.off; return off; }

    /* ---------- a trip as the screen shows it ----------
     * Minutes are rounded once, here: down for leaving and for a bus coming, to the nearest for arriving. Waits and totals are
     * worked out from the rounded ones, so the sums on the screen add up. */
    function place(p) { return { lat: p.lat, lng: p.lng, name: p.name }; }
    function pole(id) { var s = net.stops[id]; return { lat: s.lat, lng: s.lng, name: s.name, stopId: id }; }

    function view(R, x, from, to, kind) {
      var t = E.write(R, x), now = R.q.now, legs = [], at = Math.floor(Math.max(t.leave, now)), leave = at;
      t.legs.forEach(function (l) {
        if (l.type !== 'bus') {
          var mins = Math.max(1, Math.round(l.min));
          legs.push({ type: l.type, from: l.from ? pole(l.from) : place(from), to: l.to ? pole(l.to) : place(to), m: l.m, mins: mins, rupees: l.rupees || 0, dep: at, arr: at + mins });
          at += mins;
          return;
        }
        var line = net.lines[l.key], r = routes[l.route], dep = l.on ? null : Math.max(Math.floor(l.dep), Math.floor(now)), arr = Math.max(Math.round(l.arr), (dep || 0) + 1);
        legs.push({ type: 'bus', routeId: l.route, patternKey: l.key, color: r.color, loop: false, board: l.board, alight: l.alight, i: l.i, j: l.j,
          stopIds: line.stops.slice(l.i, l.j + 1), polylines: r.dirs[l.dir].poly.slice(l.i, l.j), m: line.at[l.j] - line.at[l.i], fare: l.fare,
          dep: dep, arr: arr, wait: dep == null ? 0 : Math.max(0, dep - at), on: l.on, live: l.bus.live, how: l.bus.how || null, due: l.bus.due != null ? l.bus.due : null, bus: { id: l.bus.id, reg: l.bus.reg } });
        at = arr;
      });
      // Which changes could be missed, and what that would mean. Said only when it matters.
      function matters(r) { return r.p >= TIGHT && (r.last || r.arrive - t.arrive >= MATTERS); }
      t.risks.forEach(function (k) {
        legs[k.leg].risk = { p: k.p, tight: matters(k), spare: Math.max(0, Math.floor(k.slack)), last: k.last, arrive: k.arrive != null ? Math.round(k.arrive) : null, next: k.next ? { route: k.next.route, dep: Math.floor(k.next.t) } : null };
      });
      var buses = legs.filter(function (l) { return l.type === 'bus'; }), st = t.start, doubt = null;
      if (st && matters(st)) doubt = { unseen: st.ghost >= st.p / 2, spare: Math.max(0, Math.floor(x.early)), last: st.last, arrive: st.arrive != null ? Math.round(st.arrive) : null };
      return { doubt: doubt, kind: kind, sig: t.sig, trip: t, shape: t.shape, from: from, to: to, legs: legs, direct: false, transfers: buses.length - 1, routes: buses.map(function (l) { return l.routeId; }),
        leave: leave, arrive: at, mins: at - leave, atStop: legs[0].type === 'bus' ? leave : legs[0].arr, dep: buses[0].dep, first: buses[0].bus, fare: t.fare, tukFare: t.tukFare, tukM: t.tukM,
        walkM: t.walkM, live: buses[0].live || buses[0].how === 'waiting', risky: t.risks.some(matters), blind: !!R.buses.blind };
    }
    function walkView(m, from, to, now) {
      var mins = Math.max(1, Math.round(m / 80)), leave = Math.floor(now);
      return { kind: 'walk', sig: 'walk', from: from, to: to, direct: true, transfers: 0, routes: [], leave: leave, arrive: leave + mins, mins: mins, fare: 0, tukFare: 0, walkM: m, gone: false, later: [],
        legs: [{ type: 'walk', from: place(from), to: place(to), m: m, mins: mins, dep: leave, arr: leave + mins }] };
    }

    function whyTuk(t, top) { return top && top.arrive - t.arrive >= 5 ? [{ what: 'sooner', by: top.arrive - t.arrive }] : []; }

    // The other departures of the same trip: those worth waiting for (nothing leaving later gets there as soon), and whether one is the last.
    function others(R, list, x, from, to, kind) {
      var good = list.filter(function (a) { return !list.some(function (b) { return b.leave > a.leave + 0.5 && end(b) <= end(a) + 0.5; }); });
      return good.filter(function (a) { return a.call.t > x.call.t + 0.5; }).slice(0, 3).map(function (a) {
        return { id: a.call.b.id, leave: Math.floor(a.leave), dep: Math.floor(a.call.t), arrive: Math.round(end(a)) };
      });
    }
    function end(x) { var c = x.way, w = null; while (c.off.way) c = c.off.way; w = c.off.walk.end; return c.b.t[c.j] + (w.min != null ? w.min : w.m / E.W.speed); }
    // Nothing later gets you there today, by any buses. Only said when the search ran to the end of service.
    function isLast(R, x) { return !!R.full && !R.trips.some(function (y) { return y.leave > x.leave + 0.5; }); }

    function dress(R, x, list, from, to, kind) {
      var o = view(R, x, from, to, kind);
      o.later = others(R, list, x, from, to, kind);
      o.last = isLast(R, x);
      return o;
    }

    /* ---------- plan ---------- */

    function sleep(ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); }
    // The real walks the trips found still need.
    function walksFor(s, from, to, asked) {
      var jobs = [];
      function walk(a, b, mode) {
        var k = [a.lat, a.lng, b.lat, b.lng, mode].join();
        if (GR.walkNow(a, b, mode) || asked[k]) return;
        asked[k] = true;
        jobs.push(GR.walk(a, b, mode).then(function (w) { if (w && a.stopId && b.stopId && mode === 'walk') learn(a.stopId, b.stopId, w.m); }));
      }
      s.bus.concat(s.tuk).forEach(function (t) {
        t.legs.forEach(function (l) {
          if (l.type === 'bus' || (from.via && !l.from) || (to.via && !l.to)) return;
          walk(l.from ? pole(l.from) : from, l.to ? pole(l.to) : to, l.type);
        });
      });
      if (s.walk != null) walk(from, to, 'walk');
      return jobs;
    }
    // A measured walk between two stops, for this search and all later ones.
    function learn(a, b, m) {
      var near = net.near[a], x = near.filter(function (n) { return n.id === b; })[0];
      if (!x) return;
      if (m > WALK) near.splice(near.indexOf(x), 1); else x.m = m;
    }

    // First by the usual bus times for every road alike. Then live traffic for the roads of the trips found, and those only, so
    // that the same question on the same facts gives the same answer, whatever else has been looked up before.
    async function plan(from, to) {
      var stop = Date.now() + 4500, asked = {}, roads = {}, s, jobs;
      await Promise.race([env.ready(), sleep(3000)]);
      s = solve(from, to, world(null, roads));
      jobs = walksFor(s, from, to, asked);
      s.bus.concat(s.tuk).forEach(function (t) { t.legs.forEach(function (l) { if (l.type === 'bus' && !roads[l.key]) { roads[l.key] = true; jobs.push(GR.loadTraffic(l.key, env.geom(l.route, l.dir))); } }); });
      for (var k = 0; k < 4 && jobs.length; k++) {
        await Promise.race([Promise.all(jobs), sleep(Math.max(200, stop - Date.now()))]);
        s = solve(from, to, world(null, roads));
        jobs = Date.now() < stop ? walksFor(s, from, to, asked) : [];
      }
      last = s.R.buses;
      var res = { from: from, to: to, at: Date.now(), roads: roads, all: [], now: s.R.q.now, blind: !!s.R.buses.blind, usual: s.R.buses.usual };
      function add(R, trips, kind) {
        trips.forEach(function (t) {
          var list = E.again(R, t.shape), x = list.filter(function (a) { return a.call.b === t.first; })[0] || list[0];
          if (x) res.all.push(Object.assign(dress(R, x, list, from, to, kind), { why: kind === 'tuk' ? whyTuk(t, s.bus[0]) : t.why }));
        });
      }
      add(s.R, s.bus, 'bus');
      if (s.walk != null) {
        var w = walkView(s.walk, from, to, s.R.q.now), best = s.bus[0];
        if (!best || 2 * s.walk / E.W.speed <= best.cost) res.all.unshift(w); else res.all.push(w);
      }
      add(s.T, s.tuk, 'tuk');
      var shown = res.all.length;
      (s.bus.rest || []).forEach(function (t) { t.why = []; });
      if (s.bus.rest) add(s.R, s.bus.rest, 'bus');
      res.all.slice(shown).forEach(function (o) { o.extra = true; });
      res.all.forEach(function (o, i) { o.id = i; });
      return res;
    }

    /* ---------- the same trips, timed again ---------- */

    function shownIn(o, from) { var l = o.legs.filter(function (x) { return x.type === 'bus'; }); return function (n, b) { return same(b, l[n + (from || 0)] && l[n + (from || 0)].bus); }; }
    function same(b, want) { return !!want && (b.id === want.id || (!!b.reg && b.reg === want.reg)); }

    function retime(res, ride) {
      var from = res.from, to = res.to, w = world(ride, res.roads), R, T, need = {};
      last = w;
      res.all.forEach(function (o) { need[o.kind] = true; });
      if (need.bus) R = E.search(net, w, ask(from, to, w, { access: ends(from), egress: ends(to, true) }));
      if (need.tuk) T = E.search(net, w, ask(from, to, w, { access: ends(from, false, true), egress: ends(to, true, true) }));
      [R, T].forEach(function (S) { if (S) S.full = full(w); });
      res.now = w.now; res.at = Date.now(); res.blind = !!w.blind; res.usual = w.usual;
      res.all.forEach(function (o) {
        if (o.kind === 'walk') { Object.assign(o, walkView(o.walkM, from, to, w.now), { id: o.id, why: o.why }); return; }
        if (ride && ride.trip === o.id) { (ride.waiting ? resume : onward)(o, w, ride); return; }
        if (o.whole) { o.shape = o.whole; o.whole = null; }
        var S = o.kind === 'tuk' ? T : R, list = E.again(S, o.shape, null, shownIn(o)), x;
        o.riding = o.waiting = null;
        if (!list.length) { o.gone = true; return; }
        var low = list.slice().sort(function (a, b) { return a.cost - b.cost; })[0], mine = list.filter(function (a) { return same(a.call.b, o.pick || o.first); })[0];
        x = o.pick && mine ? mine : mine && mine.cost <= low.cost + S.w.stay ? mine : low;
        var was = o.gone ? null : { first: o.first, dep: o.dep }, keep = { id: o.id, why: o.why, extra: o.extra, pick: o.pick && mine ? o.pick : null, moved: o.moved };
        // The bus shown has gone, or can't be caught any more: say so, for as long as this trip shows the next one.
        if (was && !mine) keep.moved = { route: o.routes[0], dep: was.dep, bus: was.first };
        else if (was && x !== mine) keep.moved = null;
        Object.assign(o, dress(S, x, list, from, to, o.kind), keep, { gone: false });
      });
      return res;
    }

    function behind(legs) { return legs.map(function (l) { return l.on ? Object.assign({}, l, { on: false }) : l; }); }

    // On a bus: the rest of the trip, planned from that bus. What's behind you stays as it was.
    function onward(o, w, ride) {
      var L = o.whole || o.shape, b = w.filter(function (x) { return ride.bus ? x.reg === ride.bus && x.key === ride.key : x.id === 'you'; })[0], tuk = o.kind === 'tuk';
      if (!b || b.t[L.legs[ride.leg].j] == null) return;
      var R = E.search(net, w, ask(o.from, o.to, w, { access: [], egress: ends(o.to, true, tuk), aboard: { bus: b.id, i: b.from } }));
      var x = E.again(R, { access: null, legs: L.legs.slice(ride.leg), egress: L.egress }, b.id, shownIn(o, ride.leg))[0], best = R.trips[0];
      if (!x) return;
      var v = view(R, x, o.from, o.to, o.kind), at = o.legs.length - v.legs.length;
      v.legs[0] = Object.assign({}, o.legs[at], { arr: v.legs[0].arr, on: true, live: b.live, bus: v.legs[0].bus });
      Object.assign(o, { whole: L, riding: ride.leg, waiting: null, legs: behind(o.legs.slice(0, at)).concat(v.legs), arrive: v.arrive, mins: v.arrive - o.leave, risky: v.risky, gone: false, moved: null, last: false, later: [] });
      // A clearly better way on from this bus, if there is one now: offered, never imposed.
      o.offer = best && best.sig !== x.sig && x.cost - best.cost >= 5 && end(x) - end(best) >= 5 ? view(R, best, o.from, o.to, o.kind) : null;
    }

    // Off one bus and waiting for the next: the rest of the trip from that stop.
    function resume(o, w, ride) {
      var L = o.whole || o.shape, s = L.legs[ride.leg], stop = net.lines[s.key].stops[s.i], tuk = o.kind === 'tuk';
      var R = E.search(net, w, ask(o.from, o.to, w, { access: [{ id: stop, m: 0 }], egress: ends(o.to, true, tuk) })), shape = { access: { id: stop, m: 0 }, legs: L.legs.slice(ride.leg), egress: L.egress };
      var list = E.again(R, shape, null, shownIn(o, ride.leg)), next = o.legs.filter(function (l) { return l.type === 'bus'; })[ride.leg], x = list.filter(function (a) { return same(a.call.b, next && next.bus); })[0];
      // The one you were changing to has gone by: say so, in case you're on it.
      var moved = x ? o.waiting === ride.leg ? o.moved : null : next && next.dep != null ? { route: next.routeId, dep: next.dep, bus: next.bus } : null;
      x = x || list[0];
      R.full = full(w);
      if (!x) { o.gone = true; return; }
      var v = view(R, x, o.from, o.to, o.kind), at = o.legs.length - v.legs.length;
      Object.assign(o, { whole: L, riding: null, waiting: ride.leg, offer: null, legs: behind(o.legs.slice(0, at)).concat(v.legs), arrive: v.arrive, mins: v.arrive - o.leave, risky: v.risky, gone: false, moved: moved, last: false, later: [] });
    }

    // Take the better way on: the trip becomes that one from this bus.
    function switchTo(o) {
      var f = o.offer, L = o.whole, n = o.riding;
      if (!f) return;
      var at = o.legs.length - L.legs.length + n;       // unused legs are replaced from the bus you're on
      o.legs.some(function (l, i) { if (l.on) { at = i; return true; } return false; });
      f.legs[0] = Object.assign({}, o.legs[at], { j: f.legs[0].j, alight: f.legs[0].alight, arr: f.legs[0].arr, m: f.legs[0].m, on: true,
        stopIds: net.lines[f.legs[0].patternKey].stops.slice(o.legs[at].i, f.legs[0].j + 1), polylines: routes[f.legs[0].routeId].dirs[f.legs[0].patternKey.split(':')[1]].poly.slice(o.legs[at].i, f.legs[0].j) });
      o.whole = { access: L.access, legs: L.legs.slice(0, n).concat([{ key: L.legs[n].key, i: L.legs[n].i, j: f.legs[0].j }], f.shape.legs.slice(1)), egress: f.shape.egress };
      o.legs = o.legs.slice(0, at).concat(f.legs);
      o.routes = o.legs.filter(function (l) { return l.type === 'bus'; }).map(function (l) { return l.routeId; });
      o.transfers = o.routes.length - 1;
      o.fare = o.legs.reduce(function (a, l) { return a + (l.type === 'bus' ? l.fare : 0); }, 0);
      o.arrive = f.arrive; o.offer = null;
    }

    /* ---------- odds and ends the screen asks for ---------- */

    // The buses of one line still to call at one of its stops, soonest first.
    function calls(key, i) {
      return (last || world()).filter(function (b) { return b.key === key && b.t[i] != null && b.from <= i && b.ghost < 0.5; })
        .map(function (b) { return { id: b.id, reg: b.reg, dep: b.t[i], live: b.live, how: b.how || null }; }).sort(function (a, b) { return a.dep - b.dep; });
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

    // Tomorrow's first way there, from tomorrow's departure times (or a usual day's, if they aren't out yet).
    function tomorrow(from, to) {
      var day = TT.dayStart(Date.now()) + TT.DAY, starts = {}, found;
      Object.keys(net.lines).forEach(function (key) {
        var l = net.lines[key];
        starts[key] = TT.starts(l.route, l.dir, 1) || usual(key, day);
      });
      var w = board.build({ now: day + 180 * MIN, day: day, starts: starts, traffic: {}, live: null });
      var R = E.search(net, w, { now: w.now, horizon: 1200, access: ends(from), egress: ends(to, true), miss: board.miss, home: function (id) { var t = tukFor(km(net.stops[id], to) * 1000); return { min: t.min, rupees: t.rupees }; } });
      found = R.trips.slice().sort(function (a, b) { return end(a) - end(b); })[0];
      return found ? view(R, found, from, to, 'bus') : null;
    }

    // A trip kept from before the page was reloaded: put back in the list if it isn't there (you may be half-way through it).
    function keep(res, o, shape, sig) {
      if (o && JSON.stringify(o.shape.legs) === JSON.stringify(shape.legs)) return o;
      var w = world(), kind = sig.split(' ')[0], q = ask(res.from, res.to, w, { access: ends(res.from, false, kind === 'tuk'), egress: ends(res.to, true, kind === 'tuk') }), R = E.search(net, w, q), list = E.again(R, shape);
      R.full = full(w);
      if (!list.length) return null;
      var x = dress(R, list.slice().sort(function (a, b) { return a.cost - b.cost; })[0], list, res.from, res.to, kind);
      x.id = o ? o.id : res.all.length; x.why = [];
      res.all[x.id] = x;
      return x;
    }

    return { net: net, board: board, ready: env.ready, plan: plan, shown: function () { return last; }, retime: retime, switchTo: switchTo, calls: calls, why: why, tomorrow: tomorrow, keep: keep, solve: solve, world: world, view: view };
  };
})();
