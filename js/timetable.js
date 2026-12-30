/* Lanka Metro's public timetable: when buses set off from their first stops, and which bus runs each trip.
 *
 * Only the departure times are used: by later stops buses run about 14 minutes behind the timetable (29 Dec 2026), so
 * from the first stop on, times come from where the buses are and how long they take (board.js).
 * Trips with no bus assigned are left out, as LMT GO does: with those gone, all 54 CM03 trips at Delkanda
 * Junction on 29 Dec 2026 matched LMT GO's own schedule screen, to the minute and the bus.
 * A route whose buses for a day aren't settled yet (not published, or most trips have none) keeps them all, and says so: loose().
 * A route that lists no trips at all while others do isn't running that day (the Christmas Express from 1 January 2027). */
(function () {
  'use strict';
  var URL = 'https://metrobusapiprod.eimsky.com/fare-service/api/v1/public/timetable';
  var KEEP = 10 * 60 * 1000, RETRY = 2 * 60 * 1000, MIN = 60000, DAY = 24 * 60 * MIN;
  var got = {};                  // 'CM01|2026-12-30' -> { at, tried, loading, dirs: { fwd: [{ t, plate }], rev: [...] } }

  // Lanka Metro's service day, in Colombo time whatever the phone is set to. Before 3 am it's still yesterday's.
  function dayStart(now) {
    var local = new Date(now + 330 * MIN - 180 * MIN);
    return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - 330 * MIN;
  }
  // A request the network has forgotten: given up, so that it's asked again.
  function within(ms, p) { return Promise.race([p, new Promise(function (ok, no) { setTimeout(function () { no(new Error('no answer in time')); }, ms); })]); }
  function dayName(start) { return new Date(start + 330 * MIN).toISOString().slice(0, 10); }
  function key(id, days) { return id + '|' + dayName(dayStart(Date.now()) + (days || 0) * DAY); }

  // Each route is listed as up to four directions (the extra two are for buses that start their day at
  // the other end). Put each with ours: by id, else by its first stop, else by the stops they share.
  function dirOf(route, d) {
    var keys = Object.keys(route.dirs), codes = d.stops.map(function (s) { return s.code; });
    var share = function (k) { return codes.filter(function (c) { return route.dirs[k].stops.indexOf(c) >= 0; }).length; };
    return keys.filter(function (k) { return route.dirs[k].id === d.direction_id; })[0] ||
      keys.filter(function (k) { return route.dirs[k].stops[0] === codes[0]; })[0] ||
      keys.sort(function (a, b) { return share(b) - share(a); })[0];
  }

  // days: 0 = today, 1 = tomorrow, up to a week. Resolves to true when something new came.
  function load(route, days) {
    var k = key(route.id, days), g = got[k] || (got[k] = {}), now = Date.now(), start = dayStart(now) + (days || 0) * DAY;
    if (g.loading || (g.at && now - g.at < KEEP) || now - g.tried < (g.failed > 2 ? RETRY : 20 * 1000)) return g.loading || Promise.resolve(false);
    g.tried = now;
    return (g.loading = within(12000, fetch(URL + '?route=' + encodeURIComponent(route.id) + '&date=' + dayName(start)).then(function (r) {
      if (!r.ok) throw new Error('timetable ' + r.status);
      return r.json();
    })).then(function (j) {
      var dirs = {}, all = 0, set = 0;
      Object.keys(route.dirs).forEach(function (d) { dirs[d] = []; });
      j.data.directions.forEach(function (d) {
        var to = dirOf(route, d);
        d.trips.forEach(function (x) {
          var p = /^(\d+):(\d+)$/.exec(x.times[0] || '');
          if (!p) return;
          all++; if (x.bus && x.bus.plate) set++;
          dirs[to].push({ t: start + (p[1] * 60 + +p[2]) * MIN, plate: x.bus && x.bus.plate || '' });
        });
      });
      g.loose = !j.data.roster_published || (all > 0 && set < all / 2);
      Object.keys(dirs).forEach(function (d) { dirs[d] = dirs[d].filter(function (s) { return g.loose || s.plate; }).sort(function (a, b) { return a.t - b.t || (a.plate ? 0 : 1) - (b.plate ? 0 : 1); })
        .filter(function (s, i, l) { return s.plate || !i || l[i - 1].t !== s.t; }); });      // a trip is often listed twice, once without a bus
      g.none = !all; g.dirs = dirs; g.at = Date.now(); g.failed = 0; g.loading = null;
      return true;
    }).catch(function (e) { console.warn(e); g.failed = (g.failed || 0) + 1; g.loading = null; return false; }));
  }

  // Nothing listed for that day on any line: it isn't out yet, which is not the same as no buses.
  function blank(days) {
    var end = key('', days), all = Object.keys(got).filter(function (k) { return k.slice(-end.length) === end && got[k].dirs; });
    return all.length > 1 && all.every(function (k) { return got[k].none; });
  }
  // The day's departures on a route and direction, in order: [{ t (ms), plate }]; null when they aren't in.
  function starts(routeId, dir, days) {
    var g = got[key(routeId, days)];
    return g && g.dirs && !(g.none && blank(days)) ? g.dirs[dir] : null;
  }

  // Are that day's buses for the route still to be settled?
  function loose(routeId, days) { var g = got[key(routeId, days)]; return !!(g && g.loose && (!g.none || blank(days))); }
  // Has Lanka Metro answered about that day at all?
  function known(routeId, days) { var g = got[key(routeId, days)]; return !!(g && g.at); }

  // How many departures it lists that day, both ways; 0 when it isn't in.
  function count(routeId, days) { var g = got[key(routeId, days)]; return g && g.dirs ? Object.keys(g.dirs).reduce(function (n, d) { return n + g.dirs[d].length; }, 0) : 0; }
  // When that answer came: a later one may hold other times.
  function read(routeId, days) { var g = got[key(routeId, days)]; return g && g.at || 0; }

  window.Timetable = { count: count, read: read, load: load, starts: starts, loose: loose, known: known, dayStart: dayStart, dayName: dayName, DAY: DAY };
})();
