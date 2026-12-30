/* When to leave, and which buses to take. Pure logic: no page, no Google.
 *
 * A trip is a list of steps, in minutes from now:
 *   { type: 'move', min }                                   a walk or tuk
 *   { type: 'bus', ride, buses: [{ id, eta }], notLeft }    buses still to come to your stop, soonest
 *                                                           first; notLeft = one is waiting to start,
 *                                                           and nothing says when it goes
 * Every bus you could still catch first is tried; at each change you take the first bus that comes
 * after you get there. Of these, the best is the one that gets you there soonest, with every minute
 * spent waiting at a change counted twice (so waiting less wins unless it costs you more time). */
(function (root) {
  'use strict';
  var DEFAULTS = {
    buffer: 2,        // be at the first stop at least this long before the bus, and more the further away it is:
    early: [1.2, 0.13, 5],   // 1.2 min + 13% of the minutes it's away, up to 5. Against real buses you'd miss about
                             // 1 in 10 by leaving then; with 2 min always, up to 3 in 10
    change: 1,        // at a change, a bus due sooner than this after you arrive isn't counted on
    tight: [2.5, 0.1, 5.5],  // a change with less than this to spare is called tight: 2.5 min + a tenth of the minutes
                             // until it, up to 5.5. By real buses (29 Dec 2026) you'd miss at least 1 in 5 of those
    veryTight: 2,            // and with less than this, about 4 in 10
    boardWithin: 270  // how far ahead a bus can be timed at your stop (Panadura to Makumbura takes three hours)
  };

  // b.spare = how early to be at the first stop for this bus, if it isn't tracked and so is less certain.
  // A bus's own time on the road if it has one (b.ride), else the step's.
  function ride(s, b) { return b.ride != null ? b.ride : s.ride; }

  function follow(steps, from, t, o) {
    var r = { waits: [], boards: [], wait: 0, complete: true, tight: false, tights: [] };
    for (var n = from; n < steps.length; n++) {
      var s = steps[n];
      if (s.type === 'move') { t += s.min; r.boards[n] = null; continue; }
      var ready = t, next = s.buses.filter(function (b) { return b.eta >= ready + o.change; })[0];
      if (!next || next.eta > o.boardWithin) {
        r.complete = false; r.stop = n; r.reach = t;
        r.why = next ? 'far' : s.notLeft ? 'notLeft' : 'none';
        return r;
      }
      var w = next.eta - t;
      r.waits[n] = w; r.wait += w;
      if (w < Math.min(o.tight[2], o.tight[0] + o.tight[1] * next.eta)) { r.tight = true; r.tights.push(n); r.tightAt = r.tights[0]; }
      r.boards[n] = { id: next.id, at: next.eta, off: next.eta + ride(s, next), ready: t, bus: next };
      t = next.eta + ride(s, next);
    }
    r.arrive = t;
    return r;
  }

  // All the ways to go, best first. [] when no bus can be timed at the first stop.
  function plan(steps, options) {
    var o = Object.assign({}, DEFAULTS, options || {}), access = 0, i = 0;
    while (i < steps.length && steps[i].type === 'move') access += steps[i++].min;
    if (i === steps.length) return [{ complete: true, leave: 0, arrive: access, wait: 0, boards: [], waits: [] }];
    var first = steps[i], ways = [];
    first.buses.forEach(function (b) {
      var spare = b.eta - access;
      if (spare < 0 || b.eta > o.boardWithin) return;
      var r = follow(steps, i + 1, b.eta + ride(first, b), o);
      r.boards[i] = { id: b.id, at: b.eta, off: b.eta + ride(first, b), bus: b };
      r.firstId = b.id;
      r.leave = Math.max(0, spare - (b.spare != null ? b.spare : Math.max(o.buffer, Math.min(o.early[2], o.early[0] + o.early[1] * b.eta))));
      r.rush = spare < o.buffer;
      ways.push(r);
    });
    ways.forEach(function (w) { w.cost = w.complete ? w.arrive + w.wait : 1e6 + w.boards[i].at; });
    ways.sort(function (a, b) { return a.cost - b.cost || b.leave - a.leave; });
    // Drop a way that leaves no later than another and gets there no sooner, unless that one has a tight
    // change and this one has time to spare.
    return ways.filter(function (a) {
      return !a.complete || !ways.some(function (b) {
        return b !== a && b.complete && !(b.tight && !a.tight) && b.leave >= a.leave && b.arrive <= a.arrive && (b.leave > a.leave || b.arrive < a.arrive);
      });
    });
  }

  // Already on a bus: the rest of the trip from the moment it reaches your stop.
  function onward(steps, at, off, options) {
    var o = Object.assign({}, DEFAULTS, options || {}), r = follow(steps, at + 1, off, o);
    r.boards[at] = { off: off };
    return r;
  }

  var api = { plan: plan, onward: onward, DEFAULTS: DEFAULTS };
  root.Timing = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
