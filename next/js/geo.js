/* Distances, road lines and the network by id. Pure functions, no Google. */
(function () {
  'use strict';
  var WALK_FACTOR = 1.3;          // straight line to street distance, until Google's own is in

  function haversine(a, b) {
    var R = 6371000, toRad = Math.PI / 180;
    var dLat = (b.lat - a.lat) * toRad, dLng = (b.lng - a.lng) * toRad;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function estimateWalk(a, b) { return Math.round(haversine(a, b) * WALK_FACTOR); }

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

  function index(data) {
    var stops = {}, routes = {};
    data.stops.forEach(function (s) { stops[s.id] = s; });
    data.routes.forEach(function (r) { routes[r.id] = r; });
    return { stops: stops, routes: routes };
  }

  window.Geo = { haversine: haversine, estimateWalk: estimateWalk, decodePolyline: decodePolyline, index: index };
})();
