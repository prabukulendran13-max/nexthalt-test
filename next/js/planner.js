/*
 * Lanka Metro journey planner — pure logic, no Google dependency.
 *
 * Round-based search, the method behind Google Maps' transit directions and OpenTripPlanner:
 * round 1 finds everywhere you can reach with one bus, round 2 with two, and so on, walking
 * between stops after each round. Each stop keeps a small "bag" of the best ways to reach it,
 * one per route sequence, so different routes survive as alternatives.
 *
 * One goal: the least distance outside the Metro. That is getting to the first stop, walking
 * between buses and getting from the last stop to the destination, added up (walking and tuk
 * alike). Options are listed by it, least first; ties go to fewer changes, then a shorter bus
 * ride. A longer ride has to earn its place: every extra km on the bus must save at least 120 m
 * of walking (RIDE_COST), so nobody is sent 30 km around to save a few steps. One option per
 * number of buses: the best by that measure. A trip with more buses is only shown if it also
 * walks at least EXTRA_BUS_M (300 m) less than every trip with fewer, so the list runs from the
 * least walking (most buses) to the fewest buses, and the rider weighs the two. A Metro option is
 * only shown if it saves at least MIN_SAVING_M (100 m) on going directly. Going directly is only
 * listed when it's a walk (1 km or less), never as a tuk or taxi the whole way. Any stop can be the
 * first or the last; an end leg over 1 km is a tuk or taxi.
 */
(function (root) {
  'use strict';

  var WALK_FACTOR = 1.3;          // straight-line → street distance estimate
  var MIN_RIDE_WALK = 300;        // never ride between stops you could walk between in ≤ 300 m
  var EXTRA_BUS_M = 300;          // an extra bus must save at least this much walking (about 4 minutes)
  var MIN_SAVING_M = 100;         // taking a bus at all must save at least this much on going directly
  var RIDE_COST = 0.12;           // metres of walking one more metre on the bus must save: 120 m per km
  var DEFAULTS = {
    maxWalk: 1000,                // an end leg longer than this is a tuk or taxi
    maxTransferWalk: 1000,        // walking between stops when changing buses (no tuks mid-trip)
    maxTransfers: 5,              // changes of bus (rounds stop earlier once nothing improves)
    maxResults: 8,                // Metro options shown, plus walking the whole way
    bagSize: 6                    // ways kept per stop per round
  };

  function haversine(a, b) {
    var R = 6371000, toRad = Math.PI / 180;
    var dLat = (b.lat - a.lat) * toRad, dLng = (b.lng - a.lng) * toRad;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  function estimateWalk(a, b) {
    return Math.round(haversine(a, b) * WALK_FACTOR);
  }

  function decodePolyline(str) {
    var pts = [], i = 0, lat = 0, lng = 0;
    while (i < str.length) {
      var shift = 0, result = 0, b;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lat += (result & 1) ? ~(result >> 1) : (result >> 1);
      shift = 0; result = 0;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lng += (result & 1) ? ~(result >> 1) : (result >> 1);
      pts.push({ lat: lat / 1e5, lng: lng / 1e5 });
    }
    return pts;
  }

  /* ---------- network ---------- */

  function buildNetwork(data, options) {
    var opts = Object.assign({}, DEFAULTS, options || {});
    var stops = {};
    data.stops.forEach(function (s) { stops[s.id] = s; });
    var routes = {};
    data.routes.forEach(function (r) { routes[r.id] = r; });

    // One pattern per route direction. Each direction has its own stop list: every stop code is
    // one side of the road, so the stops are the poles the bus really uses that way.
    var patterns = [], byKey = {};
    data.routes.forEach(function (r) {
      Object.keys(r.dirs).forEach(function (dir) {
        var d = r.dirs[dir], cum = [0];
        d.m.forEach(function (m) { cum.push(cum[cum.length - 1] + m); });
        var p = {
          key: r.id + ':' + dir, route: r, dir: dir, loop: false,
          stops: d.stops, legM: d.m, cum: cum, legPoly: d.poly, headsign: d.to
        };
        patterns.push(p);
        byKey[p.key] = p;
      });
    });

    // Stops within walking distance of each other (itself at 0 m). Poles of one halt (a shared
    // shelter where each route has its own pole) are 0 m apart: you wait, not walk.
    var near = {};
    data.stops.forEach(function (a) {
      near[a.id] = [];
      data.stops.forEach(function (b) {
        var sameHalt = a.id === b.id || (a.halt && a.halt === b.halt);
        var m = sameHalt ? 0 : estimateWalk(a, b);
        if (m <= opts.maxTransferWalk) near[a.id].push({ id: b.id, m: m });
      });
    });

    return { stops: stops, routes: routes, patterns: patterns, byKey: byKey, near: near, opts: opts, version: data.version };
  }


  /* ---------- the stops at each end ---------- */

  // Every stop with its distance from a point, nearest first. `real` optionally maps
  // stopId → measured distance (Google's walking distance for the nearest few).
  function candidateStops(net, point, real) {
    return Object.keys(net.stops).map(function (id) {
      var has = real && real[id] != null;
      return { id: id, m: has ? real[id] : estimateWalk(point, net.stops[id]), estimated: !has };
    }).sort(function (a, b) { return a.m - b.m; });
  }

  // Distance outside the Metro plus what the ride has to be worth.
  function weighed(x) { return x.off + RIDE_COST * x.ride; }

  /* ---------- the round-based search ---------- */

  function search(net, origin, dest, extra) {
    var opts = net.opts;
    var egrMap = {};
    candidateStops(net, dest, extra.egressWalk).forEach(function (c) { egrMap[c.id] = c; });

    // Which way to keep: least distance outside the Metro, counting a longer ride against it.
    function better(a, b) { return weighed(a) < weighed(b); }
    function mk(prev, info, off, ride, sig, key) {
      return { prev: prev, info: info, off: off, ride: ride, sig: sig, key: key };
    }
    // One way per route sequence per stop, at most bagSize ways.
    function add(bags, sid, L) {
      var bag = bags[sid] || (bags[sid] = []);
      for (var k = 0; k < bag.length; k++) {
        if (bag[k].key === L.key) { if (better(L, bag[k])) bag[k] = L; return; }
      }
      bag.push(L);
      if (bag.length > opts.bagSize) {
        bag.sort(function (a, b) { return better(a, b) ? -1 : better(b, a) ? 1 : 0; });
        bag.length = opts.bagSize;
      }
    }

    var best = {};   // route sequence → its best complete trip
    var boardable = {};
    candidateStops(net, origin, extra.accessWalk).forEach(function (c) {
      add(boardable, c.id, mk(null, { kind: 'access', stop: c.id, m: c.m, estimated: c.estimated }, c.m, 0, [], ''));
    });

    for (var round = 1; round <= opts.maxTransfers + 1; round++) {
      var arrived = {}, any = false;
      net.patterns.forEach(function (p) {
        p.stops.forEach(function (sid, i) {
          var labels = boardable[sid];
          if (!labels) return;
          labels.forEach(function (L) {
            if (L.sig.indexOf(p.route.id) !== -1) return;             // never the same route twice
            var from = net.stops[sid];
            for (var j = i + 1; j < p.stops.length; j++) {
              if (estimateWalk(from, net.stops[p.stops[j]]) <= MIN_RIDE_WALK) continue;   // just walk instead
              var rideM = p.cum[j] - p.cum[i];
              add(arrived, p.stops[j], mk(L, { kind: 'ride', pattern: p, from: i, to: j, m: rideM },
                L.off, L.ride + rideM, L.sig.concat(p.route.id), L.key + '>' + p.key));
              any = true;
            }
          });
        });
      });
      if (!any) break;

      // Get off here and go to the destination: keep the best trip per route sequence.
      Object.keys(arrived).forEach(function (sid) {
        var e = egrMap[sid];
        arrived[sid].forEach(function (L) {
          var T = mk(L, { kind: 'egress', stop: sid, m: e.m, estimated: e.estimated }, L.off + e.m, L.ride, L.sig, L.key);
          if (!best[L.key] || better(T, best[L.key])) best[L.key] = T;
        });
      });

      // Change: wait at the same halt, or walk up to maxTransferWalk to another stop.
      var next = {};
      Object.keys(arrived).forEach(function (sid) {
        net.near[sid].forEach(function (nb) {
          arrived[sid].forEach(function (L) {
            add(next, nb.id, nb.id === sid ? L : mk(L, { kind: 'transfer', from: sid, to: nb.id, m: nb.m },
              L.off + nb.m, L.ride, L.sig, L.key));
          });
        });
      });
      boardable = next;
    }
    return Object.keys(best).map(function (k) { return best[k]; });
  }

  /* ---------- turning search results into journeys ---------- */

  function endpoint(pt, role) {
    return { lat: pt.lat, lng: pt.lng, name: pt.name || (role === 'origin' ? 'Start' : 'Destination'), role: role };
  }

  function stopPoint(net, id) {
    var s = net.stops[id];
    return { lat: s.lat, lng: s.lng, name: s.name, stopId: id };
  }

  // A leg at either end: a walk, or a tuk or taxi when it's longer than maxWalk.
  function endLeg(net, from, to, m, estimated) {
    return { type: m > net.opts.maxWalk ? 'tuk' : 'walk', from: from, to: to, m: m, estimated: estimated };
  }

  function busLeg(p, from, to, m) {
    return {
      type: 'bus', routeId: p.route.id, routeName: p.route.name, color: p.route.color,
      headsign: p.headsign, loop: false, patternKey: p.key,
      board: p.stops[from], alight: p.stops[to],
      stopIds: p.stops.slice(from, to + 1),
      polylines: p.legPoly.slice(from, to), m: m
    };
  }

  function toJourney(net, last, origin, dest) {
    var chain = [];
    for (var l = last; l; l = l.prev) chain.unshift(l.info);
    var legs = [];
    chain.forEach(function (info) {
      if (info.kind === 'access') {
        if (info.m >= 5) legs.push(endLeg(net, endpoint(origin, 'origin'), stopPoint(net, info.stop), info.m, info.estimated));
      } else if (info.kind === 'ride') {
        legs.push(busLeg(info.pattern, info.from, info.to, info.m));
      } else if (info.kind === 'transfer') {
        // Poles under 5 m apart (two codes for one pole) need no walk.
        if (info.from !== info.to && info.m >= 5) {
          legs.push({ type: 'walk', from: stopPoint(net, info.from), to: stopPoint(net, info.to), m: info.m, estimated: true, transfer: true });
        }
      } else if (info.kind === 'egress') {
        if (info.m >= 5) legs.push(endLeg(net, stopPoint(net, info.stop), endpoint(dest, 'destination'), info.m, info.estimated));
      }
    });
    return journeyOf(legs, last.off, last.ride);
  }

  function journeyOf(legs, off, ride) {
    var buses = legs.filter(function (x) { return x.type === 'bus'; });
    var sum = function (type) { return legs.reduce(function (a, x) { return a + (x.type === type ? x.m : 0); }, 0); };
    return {
      id: buses.length ? buses.map(function (b) { return b.patternKey + '@' + b.board + '>' + b.alight; }).join('|') : 'direct',
      sig: buses.length ? buses.map(function (b) { return b.patternKey; }).join('>') : 'direct',
      legs: legs,
      off: off,                // distance outside the Metro: the goal
      walk: sum('walk'),
      tuk: sum('tuk'),
      ride: ride,
      transfers: Math.max(0, buses.length - 1),
      routes: buses.map(function (b) { return b.routeId; }),
      direct: !buses.length
    };
  }

  function byOff(a, b) {
    var oa = Math.round(a.off / 10), ob = Math.round(b.off / 10);
    if (oa !== ob) return oa - ob;
    if (a.transfers !== b.transfers) return a.transfers - b.transfers;
    return a.ride - b.ride;
  }

  // The best trip for each combination of buses (route sequence), then the best for each number of
  // buses; one with more buses has to walk at least EXTRA_BUS_M less than every trip with fewer to
  // earn its extra bus, and RIDE_COST less for each extra metre it rides.
  function prune(list) {
    var bySig = {};
    list.forEach(function (j) { if (!bySig[j.sig] || weighed(j) < weighed(bySig[j.sig])) bySig[j.sig] = j; });
    var uniq = Object.keys(bySig).map(function (k) { return bySig[k]; });
    return uniq.filter(function (b) {
      return !uniq.some(function (a) {
        if (a === b || a.transfers > b.transfers) return false;
        if (a.transfers < b.transfers) return b.off > a.off - Math.max(EXTRA_BUS_M, RIDE_COST * (b.ride - a.ride));
        var c = weighed(a) - weighed(b);
        return c < 0 || (c === 0 && a.id < b.id);
      });
    });
  }

  // plan(): the Metro options with the least distance outside the Metro, plus walking the whole way if
  // it's near enough. A Metro option must save at least MIN_SAVING_M on going directly. Can be empty.
  function plan(net, origin, dest, extra) {
    extra = extra || {};
    var opts = net.opts;
    var direct = estimateWalk(origin, dest);
    var directJ = journeyOf([endLeg(net, endpoint(origin, 'origin'), endpoint(dest, 'destination'), direct, true)], direct, 0);
    var all = search(net, origin, dest, extra).map(function (l) { return toJourney(net, l, origin, dest); })
      .filter(function (j) { return j.off <= direct - MIN_SAVING_M; });
    var metro = prune(all).sort(byOff).slice(0, opts.maxResults);
    return { journeys: (directJ.legs[0].type === 'walk' ? metro.concat([directJ]) : metro).sort(byOff), direct: direct, all: all };
  }

  /* ---------- the same buses, changing somewhere else ----------
   * The search picks each change by walking. Routes often share a road for many stops, and where you
   * change decides which bus you catch, so choose.js tries the others against the times. */

  function ridesOf(net, j) {
    return j.legs.filter(function (l) { return l.type === 'bus'; }).map(function (l) {
      var p = net.byKey[l.patternKey], from = p.stops.indexOf(l.board);
      return { p: p, from: from, to: p.stops.indexOf(l.alight, from + 1) };
    });
  }
  // The places to change between bus k and bus k + 1: [{ off, on, m }] as stop numbers on each route.
  // The least walk, the first and last chance, and a few between, all within CHANGE_EXTRA of the least walk.
  var CHANGE_EXTRA = 350, CHANGE_TRIES = 7;
  function changesOf(net, j, k) {
    var r = ridesOf(net, j), a = r[k], b = r[k + 1], all = [], i;
    for (i = a.from + 1; i < a.p.stops.length; i++) {
      net.near[a.p.stops[i]].forEach(function (n) {
        for (var on = b.p.stops.indexOf(n.id); on !== -1 && on < b.to; on = b.p.stops.indexOf(n.id, on + 1)) all.push({ off: i, on: on, m: n.m });
      });
    }
    if (!all.length) return [];
    var least = Math.min.apply(null, all.map(function (c) { return c.m; })), byOffStop = {};
    all.forEach(function (c) {
      if (c.m <= least + CHANGE_EXTRA && (!byOffStop[c.off] || c.m < byOffStop[c.off].m)) byOffStop[c.off] = c;
    });
    var list = Object.keys(byOffStop).map(Number).sort(function (p, q) { return p - q; }).map(function (o) { return byOffStop[o]; });
    // Those with hardly any more walking, and separately those with a short walk between two stops.
    function spread(l) {
      if (l.length <= CHANGE_TRIES) return l;
      for (var out = [], n = 0; n < CHANGE_TRIES; n++) out.push(l[Math.round(n * (l.length - 1) / (CHANGE_TRIES - 1))]);
      return out;
    }
    return spread(list.filter(function (c) { return c.m <= least + 60; })).concat(spread(list.filter(function (c) { return c.m > least + 60; })));
  }
  function changeAt(net, j, k, c) {
    var rides = ridesOf(net, j), legs = [], off = 0, ride = 0, first = j.legs[0], last = j.legs[j.legs.length - 1];
    var walks = rides.map(function (r, n) {
      if (n === k) return c.m;
      var nx = rides[n + 1];
      return nx ? (net.near[r.p.stops[r.to]].filter(function (x) { return x.id === nx.p.stops[nx.from]; })[0] || { m: 0 }).m : 0;
    });
    rides[k].to = c.off; rides[k + 1].from = c.on;
    if (first.type !== 'bus') { legs.push(first); off += first.m; }
    rides.forEach(function (r, n) {
      var m = r.p.cum[r.to] - r.p.cum[r.from];
      legs.push(busLeg(r.p, r.from, r.to, m)); ride += m;
      if (n < rides.length - 1 && walks[n] >= 5) {
        legs.push({ type: 'walk', from: stopPoint(net, r.p.stops[r.to]), to: stopPoint(net, rides[n + 1].p.stops[rides[n + 1].from]), m: walks[n], estimated: true, transfer: true });
        off += walks[n];
      }
    });
    if (last.type !== 'bus') { legs.push(last); off += last.m; }
    return journeyOf(legs, off, ride);
  }

  var api = {
    DEFAULTS: DEFAULTS,
    changesOf: changesOf,
    changeAt: changeAt,
    WALK_FACTOR: WALK_FACTOR,
    buildNetwork: buildNetwork,
    plan: plan,
    candidateStops: candidateStops,
    estimateWalk: estimateWalk,
    haversine: haversine,
    decodePolyline: decodePolyline
  };
  root.MetroPlanner = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
