/* Which ways to go are shown, and in what order. Pure logic, so it can be tested against the timetable.
 *
 * The planner finds every combination of buses, each with the least walking. Here they're compared by
 * time: each is tried with other places to change (routes often share a road, and where you change
 * decides which bus you catch), then the list is, without repeats:
 *   the best by rate(), the soonest, the planner's least walking, then the next best with
 *   no more changes, up to MIN_OPTIONS; and last, the planner's trips with a tuk.
 * One more change has to get you there CLEARLY_SOONER than a trip with fewer. The list isn't filled up with
 * trips that get you there MUCH_LATER.
 * Those keep to EXTRA_WALK more walking than the least. The best with a longer walk is added when it gets
 * you there WALK_SOONER than all of them, or with fewer changes and no later (Wellawatta to Alfred Place: 840 m of walking saves an hour).
 *
 * `how` says how each option does right now:
 *   timed(j)  its best way, { arrive, wait } in minutes from now, or null if it can't all be timed
 *   rate(j)   for the order: arrival plus a share of the trip's length, waiting, walking and fare; estimated
 *             where it can't be timed
 *   over(j)   true if its last bus has gone
 *   blind     true when no bus is tracked, so only walking can be compared */
(function (root) {
  'use strict';
  var MP = root.MetroPlanner || (typeof require !== 'undefined' && require('./planner.js'));
  var MIN_OPTIONS = 3, EXTRA_WALK = 600, EXTRA_CHANGES = 2, CLEARLY_SOONER = 5, WALK_SOONER = 10, MUCH_LATER = 30, JUST_MADE = 4, COMPARED = 24, PAIRED = 8;
  function usesTuk(j) { return j.legs.some(function (l) { return l.type === 'tuk'; }); }
  function sameRoutes(a, b) { return a.routes.join('>') === b.routes.join('>'); }
  function weighed(j) { return j.off + 0.12 * j.ride; }
  function least(list, f) { return Math.min.apply(null, list.map(f)); }

  // Where to change between the same buses: whichever gets you there soonest, then less walking and less
  // riding to and fro. Waiting doesn't count here: riding past a stop and back to wait less for the same bus
  // gains nothing, and neither does a change you'd only just make.
  function placeCost(how, j) {
    var w = how.timed(j);
    return (w ? w.arrive + (w.tight ? JUST_MADE : 0) : how.rate(j)) + j.off / 80 + j.ride / 3000;
  }
  // The same buses, changing wherever works out best now.
  function bestChanges(net, j, how) {
    var best = j, score = placeCost(how, j);
    for (var round = 0; round < (j.transfers > 1 ? 2 : 1); round++) {
      var before = best;
      for (var k = 0; k < j.transfers; k++) {
        MP.changesOf(net, best, k).forEach(function (c) {
          var x = MP.changeAt(net, best, k, c), s = placeCost(how, x);
          if (s < score - 0.5) { best = x; score = s; }
        });
      }
      if (best === before) break;
    }
    return best;
  }

  // With two changes, the best pair of places can be worse one at a time (you'd miss a bus either way),
  // so the likeliest few are also tried in pairs.
  function bestPairs(net, j, how) {
    if (j.transfers !== 2) return j;
    var best = j, score = placeCost(how, j);
    MP.changesOf(net, j, 0).forEach(function (c) {
      var half = MP.changeAt(net, j, 0, c);
      MP.changesOf(net, half, 1).forEach(function (d) {
        var x = MP.changeAt(net, half, 1, d), s = placeCost(how, x);
        if (s < score - 0.5) { best = x; score = s; }
      });
    });
    return best;
  }

  // r = the planner's result. Sets r.journeys to the options to show; returns those that need their
  // walks looked up.
  function options(net, r, how) {
    var base = r.base = r.base || r.journeys, tuks = base.filter(function (j) { return j.direct || usesTuk(j); });
    var all = r.all.filter(function (j) { return !usesTuk(j); });
    r.journeys = base;
    if (!all.length) return [];
    var changes = least(all, function (j) { return j.transfers; }), off = least(all, function (j) { return j.off; });
    var few = all.filter(function (j) { return j.transfers <= changes + EXTRA_CHANGES; }).sort(function (a, b) { return a.transfers - b.transfers || weighed(a) - weighed(b); });
    var once = function (list) {
      return list.reduce(function (kept, j) { if (!kept.some(function (x) { return sameRoutes(x, j); })) kept.push(j); return kept; }, []);
    };
    var pool = once(few.filter(function (j) { return j.off <= off + EXTRA_WALK; }));
    var walkBest = base.filter(function (j) { return !j.direct && !usesTuk(j); })[0] || pool[0];
    if (how.blind) {
      r.journeys = [walkBest].concat(pool.filter(function (j) { return !sameRoutes(j, walkBest) && j.transfers === changes; })).slice(0, MIN_OPTIONS).concat(tuks);
      return r.journeys;
    }
    // Compare the likeliest as they are, then the best of those with other places to change.
    var rows = pool.map(function (j) { return { j: j, at: how.rate(j) }; }).sort(function (a, b) { return a.at - b.at; }).slice(0, COMPARED)
      .map(function (x) { var j = bestChanges(net, x.j, how); return { j: j, at: how.rate(j) }; })
      .sort(function (a, b) { return a.at - b.at; });
    var pairs = 0;
    rows = rows.map(function (x) {
      var j = x.j.transfers === 2 && pairs++ < PAIRED ? bestPairs(net, x.j, how) : x.j;
      return { j: j, w: how.timed(j), at: how.rate(j) };
    }).sort(function (a, b) { return a.at - b.at; });
    var arrive = function (x) { return x.w ? x.w.arrive : Infinity; };
    var worthChanging = function (list) {
      return list.filter(function (x) {
        return !list.some(function (y) { return y.j.transfers < x.j.transfers && y.w && arrive(y) <= arrive(x) + CLEARLY_SOONER; });
      });
    };
    rows = worthChanging(rows);
    var live = rows.filter(function (x) { return !how.over(x.j); }), out = [];
    var add = function (x) { if (x && !out.some(function (y) { return sameRoutes(y.j, x.j); })) out.push(x); };
    add(live[0]);
    add(live.filter(function (x) { return x.w; }).sort(function (a, b) { return arrive(a) - arrive(b); })[0]);
    add(live.filter(function (x) { return sameRoutes(x.j, walkBest); })[0]);
    var soonest = least(live.concat({}), arrive), simplest = live.length ? least(live, function (x) { return x.j.transfers; }) : 0;
    var far = worthChanging(once(few.filter(function (j) { return j.off > off + EXTRA_WALK; })).map(function (j) { return { j: j, w: how.timed(j), at: how.rate(j) }; })
      .filter(function (x) { return x.w && !how.over(x.j) && (arrive(x) <= soonest - WALK_SOONER || simplest > x.j.transfers && arrive(x) <= soonest); }))
      .sort(function (a, b) { return a.at - b.at; }).slice(0, 5)
      .map(function (x) { var j = bestChanges(net, x.j, how); return { j: j, w: how.timed(j), at: how.rate(j) }; })
      .sort(function (a, b) { return a.at - b.at; })[0];
    var near = out[0];
    add(far);
    // Beside a quick longer walk, only the best with less walking: not more that change more and arrive later.
    live.forEach(function (x) {
      if (far && far.j.transfers < x.j.transfers && arrive(far) <= arrive(x) + CLEARLY_SOONER) return;
      if (x.w && x.j.transfers >= near.j.transfers && arrive(x) > soonest + MUCH_LATER) return;   // no simpler, and far later
      if (out.length < MIN_OPTIONS && x.j.transfers <= near.j.transfers) add(x);
    });
    // The last bus has gone on all of them: the plainest two, so it's clear which.
    if (!out.length) pool.slice(0, 2).forEach(function (j) { add({ j: j }); });
    r.journeys = out.map(function (x) { return x.j; }).concat(tuks);
    return r.journeys;
  }

  // The order to list them in, as indexes: best first by rate(); least walking when nothing is tracked.
  // Trips with a tuk after those without; any whose last bus has gone at the very end. off(j) = metres walked or by tuk.
  function order(r, how, off) {
    var key = r.journeys.map(function (j) { return { over: !how.blind && how.over(j) ? 1 : 0, tuk: usesTuk(j) ? 1 : 0, at: how.blind ? 0 : Math.round(how.rate(j)), off: Math.round(off(j) / 10) }; });
    return r.journeys.map(function (_, i) { return i; }).sort(function (a, b) {
      var A = key[a], B = key[b], ja = r.journeys[a], jb = r.journeys[b];
      return A.over - B.over || A.tuk - B.tuk || A.at - B.at || A.off - B.off || ja.transfers - jb.transfers || ja.ride - jb.ride || a - b;
    });
  }

  var api = { options: options, order: order, usesTuk: usesTuk };
  root.Choose = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
