/* NextHalt's planning: from two places to the few trips worth taking, and their times kept up to date.
 *
 *   plan(from, to)       Waits for the buses, the timetable and the real walks, then answers once.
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
    TUK_FAR = 25000,                      // no tuk longer than this
    STROLL = 2500,                        // walking the whole way is mentioned up to this far, when it's quicker
    DAY = 330;                            // minutes ahead searched; to the end of service when that's near
  var WORRY = 5, CALM = 3, LOST = 60;     // chance x minutes later that's worth a warning, and that ends one; what no way on counts as
  var TUK = { first: 110, km: 90, speed: 300 };   // Rs for the first km and each after (set rate, March 2026); metres a minute

  window.Trips = function (env) {
    // env: D (network data), geom(route, dir) -> { stopAt }, live() -> { buses, off }, ready() -> promise, stations, tables, GR, TT, MP
    var D = env.D, GR = env.GR, TT = env.TT, MP = env.MP;
    var routes = {}; D.routes.forEach(function (r) { routes[r.id] = r; });
    var net = E.network(D, function (r, k) { return env.geom(r, k).stopAt; });
    var board = window.Board.make(net, window.Predict.make(env.tables));

    /* ---------- the buses, as things stand ---------- */

    // The departure times of a usual day, for when today's can't be had. Its buses say so.
    function usual(key, day) { return (env.tables.starts && env.tables.starts[key] || []).map(function (m) { return { t: day + m * MIN, plate: '' }; }); }

    var last = null;       // the buses as the screen now shows them
    // at: you're on a bus. If it isn't one of the tracked ones, your own place on its road stands for it.
    // roads: the directions whose live traffic may be used (all that's in, if not given).
    function world(at, roads) {
      var now = Date.now(), day = TT.dayStart(now), L = env.live(), starts = {}, guess = {}, traffic = {}, live = null, known = false;
      Object.keys(net.lines).forEach(function (key) {
        var l = net.lines[key], t = GR.sections(key);
        starts[key] = TT.starts(l.route, l.dir);
        if (starts[key]) known = true; else { starts[key] = usual(key, day); guess[key] = true; }
        if (t && (!roads || roads[key])) traffic[key] = t;
      });
      if (L.buses && L.buses.length) {
        live = L.buses.filter(function (b) { return b.dir && !b.wrongWay && (b.off <= 150 || b.atStart) && b.state !== 'depot'; }).map(function (b) {
          return { reg: b.registration_number, key: b.dir.route.id + ':' + b.dir.key, along: b.along, atStart: b.atStart, t: b.heard, still: b.stillFor / MIN };
        });
      }
      var w = board.build({ now: now, day: day, starts: starts, usual: guess, traffic: traffic, live: live });
      if (at && at.along != null && !at.bus) w.push(Object.assign({ id: 'you', key: at.key, reg: null, live: true, source: 'live', ghost: 0 }, w.at(at.key, at.along, at.seen ? (at.seen - day) / MIN : w.now)));
      w.usual = !known && !live;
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
    function ends(p, back, tuk) {
      var out = [];
      D.stops.forEach(function (s) {
        if (MP.haversine(p, s) > WALK) return;
        var m = walkTo(p, s, back);
        if (m <= WALK) out.push({ id: s.id, m: m });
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
    function ask(to, w, access, egress, extra) {
      return Object.assign({ now: w.now, horizon: full(w) ? w.end - w.now + 1 : DAY, miss: board.miss, access: access, egress: egress,
        home: function (id) { var t = tukFor(km(net.stops[id], to) * 1000); return { min: t.min, rupees: t.rupees }; } }, extra);
    }
    // Every trip there is, without a tuk (R) and with one (T). Nothing in the next few hours: looks to the end of the day before saying so.
    function find(from, to, w, kind) {
      var tuk = kind === 'tuk', a = ends(from, false, tuk), b = ends(to, true, tuk), R = E.search(net, w, ask(to, w, a, b)), all = full(w);
      if (!all && !R.trips.length && a.length && b.length) { R = E.search(net, w, ask(to, w, a, b, { horizon: w.end - w.now + 1 })); all = true; }
      // With a tuk, that is: but for the smaller part of the way. Further than that, you'd simply take one all the way.
      if (tuk) {
        var most = km(from, to) * 1000 * 0.5;
        R.trips = R.trips.filter(function (x) { var z = lastOff(x).walk.end, m = (x.access.mode === 'tuk' ? x.access.m : 0) + (z.mode === 'tuk' ? z.m : 0); return m > 0 && m <= most; });
      }
      R.full = all;                                                 // it ran to the end of service, so "no more" and "last" can be said
      return R;
    }
    // quick: only the best way, for finding out which walks and roads to look up.
    function solve(from, to, w, quick) {
      var R = find(from, to, w, 'bus'), bus = E.choose(R, 4, quick), T = quick && bus.length ? null : find(from, to, w, 'tuk');
      // A tuk trip is shown if it beats every trip without one, or there is none.
      var tuk = T ? E.choose(T, 1, true).filter(function (t) { return !bus.length || t.cost < bus[0].cost; }) : [];
      var d = MP.haversine(from, to), g = d <= WALK ? GR.walkNow(from, to, 'walk') : null;
      return { R: R, T: T, bus: bus, tuk: tuk, walk: d <= STROLL ? g ? g.m : MP.estimateWalk(from, to) : null };
    }
    function lastOff(x) { var off = x.way.off; while (off.way) off = off.way.off; return off; }
    function end(x) { var c = x.way; while (c.off.way) c = c.off.way; var w = c.off.walk.end; return c.b.t[c.j] + (w.min != null ? w.min : w.m / E.W.speed); }
    function same(b, want) { return !!b && !!want && (b.id === want.id || (!!b.reg && b.reg === want.reg)); }

    /* ---------- a trip as the screen shows it ----------
     * Minutes are rounded once, here, always down until the last arrival, so that every connection works in the minutes shown
     * and the sums add up. was: the same trip as last shown, so that a warning doesn't come and go. */
    function place(p) { return { lat: p.lat, lng: p.lng, name: p.name }; }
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
      var t = E.write(R, x), now = Math.floor(R.q.now), at = setOff != null ? setOff : Math.max(now, Math.floor(t.leave)), leave = at, legs = [], n = t.legs.length;
      var old = was ? busLegs(was.legs) : [], count = 0;
      t.legs.forEach(function (l, i) {
        var next = t.legs[i + 1];
        if (l.type !== 'bus') {
          var mins = Math.max(1, Math.round(l.min));
          if (next) mins = Math.max(1, Math.min(mins, Math.floor(next.dep) - at));
          legs.push({ type: l.type, from: l.from ? pole(l.from) : place(from), to: l.to ? pole(l.to) : place(to), m: l.m, mins: mins, rupees: l.rupees || 0, dep: at, arr: at + mins });
          at += mins;
          return;
        }
        var line = net.lines[l.key], r = routes[l.route], dep = l.on ? null : Math.max(Math.floor(l.dep), now), prev = legs[legs.length - 1];
        if (dep != null && at > dep) { if (prev) prev.arr = dep; at = dep; }       // a connection kept though it may just be missed: said in its warning
        var arr = Math.max(i === n - 1 ? Math.round(l.arr) : Math.floor(l.arr), (dep || 0) + 1);
        legs.push({ type: 'bus', routeId: l.route, patternKey: l.key, color: r.color, loop: false, board: l.board, alight: l.alight, i: l.i, j: l.j,
          stopIds: line.stops.slice(l.i, l.j + 1), polylines: r.dirs[l.dir].poly.slice(l.i, l.j), m: line.at[l.j] - line.at[l.i], fare: l.fare,
          dep: dep, arr: arr, wait: dep == null ? 0 : dep - at, on: l.on, source: l.bus.source, how: l.bus.how || null, due: l.bus.due != null ? l.bus.due : null, bus: { id: l.bus.id, reg: l.bus.reg } });
        at = arr; count++;
      });
      var buses = busLegs(legs), sameBuses = function (k) { return old.length === buses.length && same(buses[k].bus, old[k].bus); };
      // Which changes could be missed, and what that would mean.
      t.risks.forEach(function (k) {
        var leg = legs[k.leg], b = buses.indexOf(leg), before = sameBuses(b) && old[b].risk;
        leg.risk = { p: k.p, tight: tight(k, t, before && before.tight), unseen: unseen(k, t, before && before.unseen), last: k.last, arrive: k.arrive != null ? Math.round(k.arrive) : null, next: k.next ? { route: k.next.route, dep: Math.floor(k.next.t) } : null };
      });
      var st = t.start, doubt = null, held = was && was.doubt && sameBuses(0);
      if (st && setOff == null && (unseen(st, t, held && was.doubt.unseen) || worry(st, t, held && !was.doubt.unseen))) {
        doubt = { unseen: unseen(st, t, held && was.doubt.unseen), spare: Math.max(0, Math.floor(x.early)), last: st.last, arrive: st.arrive != null ? Math.round(st.arrive) : null };
      }
      return { kind: kind, sig: t.sig, trip: t, shape: t.shape, from: from, to: to, legs: legs, direct: false, transfers: buses.length - 1, routes: buses.map(function (l) { return l.routeId; }),
        leave: leave, leaveAt: setOff != null && was ? was.leaveAt : t.leave, arrive: at, mins: at - leave, dep: buses[0].dep, first: buses[0].bus, source: buses[0].source, fare: t.fare, tukFare: t.tukFare, tukM: t.tukM,
        walkM: t.walkM, doubt: doubt, going: setOff != null, gone: false };
    }
    function walkView(m, from, to, now) {
      var mins = Math.max(1, Math.round(m / 80)), leave = Math.floor(now);
      return { kind: 'walk', sig: 'walk', from: from, to: to, direct: true, transfers: 0, routes: [], leave: leave, arrive: leave + mins, mins: mins, fare: 0, tukFare: 0, walkM: m, gone: false, later: [], why: [],
        legs: [{ type: 'walk', from: place(from), to: place(to), m: m, mins: mins, dep: leave, arr: leave + mins }] };
    }

    // The trip with its other departures: later ones worth waiting for (nothing leaving later gets there as soon), a safer one
    // before it if this one has a change you could miss, and whether anything later gets you there today at all.
    function dress(R, x, list, from, to, kind, was, setOff) {
      var o = view(R, x, from, to, kind, was, setOff);
      var good = list.filter(function (a) { return !list.some(function (b) { return b.leave > a.leave + 0.5 && end(b) <= end(a) + 0.5; }); });
      function brief(a) { return { id: a.call.b.id, leave: Math.floor(a.leave), dep: Math.floor(a.call.t), arrive: Math.round(end(a)) }; }
      o.later = good.filter(function (a) { return a.call.t > x.call.t + 0.5; }).slice(0, 3).map(brief);
      if (o.legs.some(function (l) { return l.risk && l.risk.tight; })) {
        var calm = list.filter(function (a) { if (a.leave > x.leave - 2) return false; var t = E.write(R, a); return !t.risks.some(function (r) { return tight(r, t, true); }); });
        if (calm.length) o.safer = brief(calm[calm.length - 1]);
      }
      o.last = !!R.full && !R.trips.some(function (y) { return y.leave > x.leave + 0.5; });
      return o;
    }

    // What each later line on the list is better at than the first, from the two as they stand now.
    function reasons(res) {
      var top = res.all[0];
      res.all.forEach(function (o, i) {
        o.why = !i || !o.trip || !top.trip || o.gone || top.gone ? [] : (o.kinds || []).map(function (k) { return { what: k, by: E.gain(k, o.trip, top.trip) }; }).filter(function (y) { return y.by > 0; });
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
    async function plan(from, to) {
      var stop = Date.now() + 4500, asked = {}, roads = {}, s, jobs, k = 0;
      function need() {                                             // what the trips found still guess at
        var out = [];
        function walk(a, b, mode) {
          var id = [a.lat, a.lng, b.lat, b.lng, mode].join();
          if (GR.walkNow(a, b, mode) || asked[id]) return;
          asked[id] = true;
          out.push(GR.walk(a, b, mode).then(function (w) { if (w && a.stopId && b.stopId && mode === 'walk') learn(a.stopId, b.stopId, w.m); }));
        }
        s.bus.concat(s.tuk).forEach(function (t) {
          t.legs.forEach(function (l) {
            if (l.type === 'bus') { if (!roads[l.key]) { roads[l.key] = true; out.push(GR.loadTraffic(l.key, env.geom(l.route, l.dir))); } }
            else if (!(from.via && !l.from) && !(to.via && !l.to)) walk(l.from ? pole(l.from) : from, l.to ? pole(l.to) : to, l.type);
          });
        });
        if (s.walk != null && s.walk <= WALK) walk(from, to, 'walk');
        return out;
      }
      function wait() { return Promise.race([Promise.all(jobs), sleep(Math.max(200, stop - Date.now()))]); }
      await Promise.race([env.ready(), sleep(3000)]);
      s = solve(from, to, world(null, roads), true); jobs = need();
      while (jobs.length && k++ < 3 && Date.now() < stop) { await wait(); s = solve(from, to, world(null, roads), true); jobs = need(); }
      s = solve(from, to, world(null, roads)); jobs = need();
      if (jobs.length) { await wait(); s = solve(from, to, world(null, roads)); }

      last = s.R.buses;
      var res = { from: from, to: to, roads: roads, all: [], now: last.now, blind: last.blind, usual: last.usual };
      function add(R, trips, kind, extra) {
        trips.forEach(function (t) {
          var list = E.again(R, t.shape), x = list.filter(function (a) { return a.call.b === t.first; })[0] || list[0];
          if (x) res.all.push(Object.assign(dress(R, x, list, from, to, kind), { extra: !!extra, kinds: kind === 'tuk' ? ['sooner'] : (t.why || []).map(function (y) { return y.what; }) }));
        });
      }
      add(s.R, s.bus, 'bus');
      if (s.walk != null) {
        var best = res.all[0], w = walkView(s.walk, from, to, last.now);
        if (s.walk > WALK) { if (!best || w.arrive + 5 <= best.arrive) res.stroll = w.mins; }       // over the limit: only mentioned
        else if (!best || 2 * s.walk / E.W.speed <= best.trip.cost) res.all.unshift(w); else res.all.push(w);
      }
      add(s.T, s.tuk, 'tuk');
      add(s.R, s.bus.rest, 'bus', true);
      res.all.forEach(function (o, i) { o.id = i; });
      reasons(res);
      return res;
    }

    /* ---------- the same trips, timed again ---------- */

    // Is this the bus the screen shows for leg n (counting from leg `from`)?
    function shownIn(o, from) { var l = busLegs(o.legs); return function (n, b) { var x = l[n + (from || 0)]; return !!x && same(b, x.bus); }; }
    function keepOf(o) { return { id: o.id, kinds: o.kinds, extra: o.extra, opened: o.opened, pick: o.pick, moved: o.moved }; }

    function retime(res, at) {
      var w = world(at, res.roads), found = {};
      function S(kind) { return found[kind] || (found[kind] = find(res.from, res.to, w, kind)); }
      last = w;
      res.now = w.now; res.blind = !!w.blind; res.usual = w.usual;
      res.all.forEach(function (o) {
        if (o.kind === 'walk') { Object.assign(o, walkView(o.walkM, res.from, res.to, w.now), { id: o.id }); return; }
        if (at && at.trip === o.id && at.leg != null) {
          if (at.finished) o.done = true; else if (at.waiting) resume(o, w, at); else onward(o, w, at);
          return;
        }
        again(o, S(o.kind), w, res, at && at.trip === o.id ? at.away : null);
      });
      // One that's over, with others still there, only confuses: it leaves the list (and says so if it's open).
      var left = res.all.some(function (o) { return !o.gone && !o.extra && !o.direct; });
      res.all.forEach(function (o) { o.hidden = !!o.gone && left; });
      reasons(res);
      return res;
    }

    // Before you're on a bus. away: metres you still have to walk to the first stop, if your location is known.
    function again(o, R, w, res, away) {
      if (o.whole) { o.shape = o.whole; o.whole = null; }
      o.riding = o.waiting = null; o.done = false; o.offer = null;
      var s = o.shape, first = s.legs[0], want = o.pick || o.first, stay = shownIn(o), list = E.again(R, s, null, stay), keep = keepOf(o), x = null, setOff = null;
      function its(l) { return l.filter(function (a) { return same(a.call.b, want); })[0]; }
      var mine = o.gone ? null : its(list), walk = s.access.min != null ? s.access.min : s.access.m / E.W.speed;
      var bus = w.filter(function (b) { return b.key === first.key && same(b, want); })[0], coming = bus && bus.from <= first.i && bus.t[first.i] != null;
      // The time to leave has come and the trip is open: you're taken to be on your way, and the bus stays until it has passed the stop.
      if (!mine && !o.gone && coming && o.opened && s.access.mode !== 'tuk') {
        var left = away != null ? away * 1.3 / E.W.speed : Math.max(0, walk - Math.max(0, w.now - o.leaveAt)), time = bus.t[first.i] - w.now;
        if (away == null || left <= time + 1) {
          mine = its(E.again(R, { access: Object.assign({}, s.access, { min: Math.min(left, Math.max(0, time - 0.01)) }), legs: s.legs, egress: s.egress }, null, stay));
          if (mine) setOff = o.leave;
        }
      }
      var low = list.slice().sort(function (a, b) { return a.cost - b.cost; })[0];
      x = mine && (setOff != null || o.pick || mine.cost <= low.cost + R.w.stay) ? mine : low;
      if (mine && x !== mine) keep.moved = null;
      if (!mine && !o.gone && want) {                               // (no bus wanted: you asked for the suggested one back)
        // Why it isn't the bus that was shown: it has passed, you can't get there in time, or it never came.
        var why = coming ? 'late' : bus || o.source === 'live' ? 'gone' : 'noshow';
        keep.moved = { why: why, route: o.routes[0], dep: o.dep, bus: o.first };
        keep.pick = null;
      }
      if (!x) {
        // These buses are over for today. The next best way that isn't on the list takes its place; only if there's none is it over.
        var shown = res.all.filter(function (y) { return y !== o && !y.gone && y.kind === o.kind; }).map(function (y) { return y.sig; });
        var other = R.trips.filter(function (t) { return shown.indexOf(t.sig) < 0; })[0];
        if (!other) { o.gone = true; o.later = []; o.last = false; o.doubt = null; return; }
        var shape = E.write(R, other).shape;
        list = E.again(R, shape); x = list.filter(function (a) { return a.call.b === other.call.b; })[0] || list[0];
        keep.moved = { why: 'over', route: o.routes[0] }; keep.kinds = []; keep.pick = null;
      }
      var d = dress(R, x, list, res.from, res.to, o.kind, o, setOff);
      if (setOff != null) {                                         // the walk is still told as the whole of it
        d.shape = s;
        if (o.legs[0].type !== 'bus') { d.legs[0].mins = o.legs[0].mins; d.legs[0].arr = Math.min(d.dep, d.legs[0].dep + d.legs[0].mins); }
      }
      Object.assign(o, { safer: null }, d, keep);
    }

    function behind(legs) { return legs.map(function (l) { return l.on ? Object.assign({}, l, { on: false }) : l; }); }
    // The rest of a trip you're part-way through; what's behind you stays as it was.
    function rest(o, R, x, was) {
      var v = view(R, x, o.from, o.to, o.kind, was), at = o.legs.length - v.legs.length;
      return { v: v, at: at, legs: behind(o.legs.slice(0, at)) };
    }
    function worst(t) { return t.risks.reduce(function (a, r) { return Math.max(a, r.p * Math.max(0, later(r, t))); }, 0); }

    // On a bus: the rest of the trip, planned from that bus.
    function onward(o, w, at) {
      var L = o.whole || o.shape, tuk = o.kind === 'tuk', b = w.filter(function (x) { return at.bus ? x.reg === at.bus && x.key === at.key : x.id === 'you'; })[0];
      if (!b || b.t[L.legs[at.leg].j] == null) return;
      var R = E.search(net, w, ask(o.to, w, [], ends(o.to, true, tuk), { aboard: { bus: b.id, i: b.from } }));
      var x = E.again(R, { access: null, legs: L.legs.slice(at.leg), egress: L.egress }, b.id, shownIn(o, at.leg))[0], best = R.trips[0];
      if (!x) return;
      var r = rest(o, R, x, { legs: o.legs.slice(o.legs.indexOf(busLegs(o.legs)[at.leg])) }), v = r.v;
      v.legs[0] = Object.assign({}, o.legs[r.at], { arr: v.legs[0].arr, on: true, source: b.source, bus: v.legs[0].bus });
      Object.assign(o, { whole: L, riding: at.leg, waiting: null, legs: r.legs.concat(v.legs), arrive: v.arrive, mins: v.arrive - o.leave, gone: false, going: false, moved: null, last: false, later: [], safer: null, doubt: null, offer: null });
      // A clearly better way on from this bus, if there is one now, and no more of a gamble. Offered, never imposed.
      if (best && best.sig !== x.sig && x.cost - best.cost >= 5 && end(x) - end(best) >= 5 && worst(E.write(R, best)) <= Math.max(CALM, worst(E.write(R, x)))) o.offer = view(R, best, o.from, o.to, o.kind);
    }

    // Off one bus and waiting for the next: the rest of the trip from that stop.
    function resume(o, w, at) {
      var L = o.whole || o.shape, s = L.legs[at.leg], stop = net.lines[s.key].stops[s.i], here = { id: stop, m: 0 };
      var R = E.search(net, w, ask(o.to, w, [here], ends(o.to, true, o.kind === 'tuk'))), list = E.again(R, { access: here, legs: L.legs.slice(at.leg), egress: L.egress }, null, shownIn(o, at.leg));
      var next = busLegs(o.legs)[at.leg], x = list.filter(function (a) { return same(a.call.b, next.bus); })[0];
      // The one you were changing to has gone by: say so, in case you're on it.
      var moved = x ? o.waiting === at.leg ? o.moved : null : next.dep != null ? { why: 'gone', route: next.routeId, dep: next.dep, bus: next.bus } : null;
      x = x || list[0];
      if (!x) { o.gone = true; return; }
      var r = rest(o, R, x, { legs: o.legs.slice(o.legs.indexOf(next)) });
      Object.assign(o, { whole: L, riding: null, waiting: at.leg, offer: null, legs: r.legs.concat(r.v.legs), arrive: r.v.arrive, mins: r.v.arrive - o.leave, gone: false, going: false, moved: moved, last: false, later: [], safer: null, doubt: null });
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

    // The buses of one line still to call at one of its stops, soonest first: the same ones the trips go by.
    function calls(key, i) {
      return (last || world()).filter(function (b) { return b.key === key && b.t[i] != null && b.from <= i && b.ghost < 0.5; })
        .map(function (b) { return { id: b.id, reg: b.reg, dep: b.t[i], source: b.source }; }).sort(function (a, b) { return a.dep - b.dep; });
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

    // The next morning's first way there, from that day's departure times (or a usual day's, if they aren't out yet).
    function tomorrow(from, to) {
      var day = TT.dayStart(Date.now()) + TT.DAY, starts = {};
      Object.keys(net.lines).forEach(function (key) { var l = net.lines[key]; starts[key] = TT.starts(l.route, l.dir, 1) || usual(key, day); });
      var w = board.build({ now: day + 180 * MIN, day: day, starts: starts, traffic: {}, live: null });
      var R = E.search(net, w, ask(to, w, ends(from), ends(to, true), { horizon: 1200 })), first = R.trips.slice().sort(function (a, b) { return end(a) - end(b); })[0];
      return first ? view(R, first, from, to, 'bus') : null;
    }

    // A trip kept from before the page was reloaded: put back in the list if it isn't there (you may be half-way through it).
    function keep(res, o, shape, sig) {
      if (o && JSON.stringify(o.shape.legs) === JSON.stringify(shape.legs)) return o;
      var w = world(null, res.roads), kind = sig.split(' ')[0], R = find(res.from, res.to, w, kind), list = E.again(R, shape);
      if (!list.length) return null;
      var x = dress(R, list.slice().sort(function (a, b) { return a.cost - b.cost; })[0], list, res.from, res.to, kind);
      x.id = o ? o.id : res.all.length; x.why = []; x.kinds = [];
      res.all[x.id] = x;
      return x;
    }

    return { net: net, board: board, ready: env.ready, plan: plan, retime: retime, switchTo: switchTo, calls: calls, why: why, tomorrow: tomorrow, keep: keep, solve: solve, world: world, shown: function () { return last; } };
  };
})();
