/*
 * NextHalt — UI: Google map, search, results and step-by-step directions, saved routes, menu,
 * sign-in and feedback dialogs. Planning itself lives in planner.js and never needs Google; Google
 * only adds the map and address search (Places API New). Walking and tuk directions are links that
 * open Google Maps, which costs nothing.
 * Text comes from i18n.js (English, Sinhala, Tamil); accounts and feedback from account.js.
 */
(function () {
  'use strict';

  var cfg = window.APP_CONFIG || {};
  var KEY = String(cfg.GOOGLE_MAPS_API_KEY || '').trim();
  var PLACES_KEY = String(cfg.GOOGLE_PLACES_API_KEY || '').trim() || KEY;
  var MP = window.MetroPlanner;
  var GR = window.GRoutes;   // Google's walking routes and traffic
  var TT = window.Timetable;  // Lanka Metro's timetable, for buses that haven't set off
  var I = window.I18N, t = I.t;
  var ACC = window.MetroAccount;
  var net = MP.buildNetwork(window.METRO_DATA);
  var COLOMBO = { lat: 6.905, lng: 79.895 };
  var mobileMQ = window.matchMedia('(max-width: 760px)');

  /* ---------- usage counts ----------
   * Actions counted in Umami (see index.html): what kind of place, which route, how many buses, never
   * an address, a position or an email. Does nothing if Umami didn't load (or isn't counting here). */
  function track(name, data) {
    try { if (window.umami && typeof window.umami.track === 'function') window.umami.track(name, data); } catch (e) {}
  }
  function pointKind(p) {
    if (!p) return 'none';
    if (p.station) return 'stop';
    if (p.via) return 'landmark';
    if (p.name === t('search.yourLocation')) return 'my-location';
    if (p.name === t('pop.droppedPin')) return 'map-pin';
    return 'address';
  }

  /* ---------- tiny DOM helpers ---------- */

  function $(sel) { return document.querySelector(sel); }
  function h(tag, props) {
    var el = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'style') el.setAttribute('style', v);
      else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2).toLowerCase(), v);
      else el.setAttribute(k, v === true ? '' : v);
    });
    for (var i = 2; i < arguments.length; i++) append(el, arguments[i]);
    return el;
  }
  function append(el, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { append(el, x); }); return; }
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
  function icon(name, cls) { return h('span', { class: 'ms' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true', text: name }); }

  function fmtDist(m) {
    if (m < 1000) return t('unit.m', { n: Math.max(10, Math.round(m / 10) * 10) });
    return t('unit.km', { n: (m / 1000).toFixed(m < 10000 ? 1 : 0) });
  }
  function textOn(hex) {
    var c = parseInt(hex.slice(1), 16), r = c >> 16, g = (c >> 8) & 255, b = c & 255;
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.62 ? '#1e2633' : '#ffffff';
  }
  function badge(routeId, opts) {
    opts = opts || {};
    var r = net.routes[routeId];
    return h('span', {
      class: 'badge' + (opts.lg ? ' lg' : opts.sm ? ' sm' : ''), title: r.id + ' ' + routeName(r.id),
      style: '--c:' + r.color + ';color:' + textOn(r.color)
    }, opts.bus ? icon('directions_bus') : null, h('span', { class: 'lbl', text: r.id }));
  }

  // Names in the chosen language: stops from Lanka Metro's own Sinhala and Tamil names (English
  // where it has none), routes from the translations (Lanka Metro's own are mixed up).
  function localName(s) { return (I.lang !== 'en' && s[I.lang]) || s.name; }
  function stopName(id) { return localName(net.stops[id]); }
  function routeName(id) { return I.has('route.' + id) ? t('route.' + id) : net.routes[id].name; }
  function dirTo(routeId, dir) { var st = net.routes[routeId].dirs[dir].stops; return stopName(st[st.length - 1]); }
  function dirFrom(routeId, dir) { return stopName(net.routes[routeId].dirs[dir].stops[0]); }
  function legTo(leg) { var k = leg.patternKey.split(':'); return dirTo(k[0], k[1]); }
  // A chosen place: a Metro station follows the language, other places keep the name they came with.
  function pointName(p) { return p.station && stations[p.station] ? stationName(stations[p.station]) : p.name; }

  // "Routes as at 17 Oct 2026", from the data's build date, with the official map link.
  var OFFICIAL_MAP = 'https://lankametro.lk/en/smartmetro';
  function fmtDate(v) {
    var d = new Date(v + 'T00:00:00');
    return isNaN(d) ? v : d.toLocaleDateString(I.locale(), { day: 'numeric', month: 'short', year: 'numeric' });
  }
  function asAt() { return fmtDate(window.METRO_DATA.version); }
  function asAtLine(lead) {
    return h('div', { class: 'footnote' }, lead ? lead + ' ' : '', t('foot.asat', { date: asAt() }), ' ',
      h('a', { href: OFFICIAL_MAP, target: '_blank', rel: 'noopener' }, t('foot.officialMap')));
  }
  function syncAsAt() { document.querySelectorAll('[data-asat]').forEach(function (el) { el.textContent = asAt(); }); }
  syncAsAt();

  /* ---------- fares: Lanka Metro's published fare table ----------
   * Each direction carries rows[a-1][b-a-1] = full fare (LKR) from its stop number a to b, in
   * Lanka Metro's own stop numbering (dirs[x].seq). Each bus is a separate fare. */
  function legFare(leg) {
    var k = leg.patternKey.split(':'), d = net.routes[k[0]].dirs[k[1]];
    if (!d.fares) return null;
    var i = d.stops.indexOf(leg.board), j = d.stops.indexOf(leg.alight);
    if (i < 0 || j < 0) return null;
    var a = Math.min(d.seq[i], d.seq[j]), b = Math.max(d.seq[i], d.seq[j]);
    var row = d.fares[a - 1];
    return row && row[b - a - 1] != null ? row[b - a - 1] : null;
  }
  function journeyFare(j) {
    var total = 0, ok = true;
    j.legs.forEach(function (l) {
      if (l.type !== 'bus') return;
      var f = legFare(l);
      if (f == null) ok = false; else total += f;
    });
    return ok ? total : null;
  }
  function fmtFare(n) { return t('fare', { n: n.toLocaleString('en-LK') }); }

  /* ---------- stop indexes ----------
   * Every stop code is one pole on one side of the road. "Stations" group codes that share a
   * name (ignoring trailing numbers such as "Nugegoda 1"), for search. "Dots" merge codes within
   * 25 m into one map marker (some shelters carry a separate code per route). */

  var servesAt = {};   // code -> [{ route, dir, to }]
  window.METRO_DATA.routes.forEach(function (r) {
    Object.keys(r.dirs).forEach(function (dir) {
      r.dirs[dir].stops.forEach(function (id) {
        (servesAt[id] = servesAt[id] || []).push({ route: r.id, dir: dir, to: r.dirs[dir].to });
      });
    });
  });

  // Route directions served within `radius` metres of a point (both sides of the road).
  function servedNear(p, radius) {
    var seen = {}, out = [];
    window.METRO_DATA.stops.forEach(function (s) {
      if (MP.haversine(p, s) > radius) return;
      servesAt[s.id].forEach(function (x) {
        var k = x.route + ':' + x.dir;
        if (!seen[k]) { seen[k] = true; out.push(x); }
      });
    });
    return out.sort(function (a, b) { return a.route < b.route ? -1 : a.route > b.route ? 1 : 0; });
  }
  function uniqueRoutes(list) {
    return list.map(function (x) { return x.route; }).filter(function (r, i, a) { return a.indexOf(r) === i; });
  }

  function baseName(name) { return name.replace(/\s+0?\d+$/, '').trim(); }
  // One station per stop as Lanka Metro groups its poles (s.place), so Nugegoda and Nugegoda 2 stay apart.
  // Two places far apart can share a name: "Nugegoda 2" is a CM09 stop and, 900 m away, a CM03 and CM08 stop.
  // Each is its own station (their routes tell them apart in the list), not one with a pin between them.
  var stations = {}, stationOf = {}, SAME_PLACE = 600;
  function placeName(s) { return s.place || baseName(s.name); }
  window.METRO_DATA.stops.forEach(function (s) {
    var name = placeName(s).toLowerCase(), k = name, n = 1;
    while (stations[k] && MP.haversine(stations[k].codes[0], s) > SAME_PLACE) k = name + ' #' + (++n);
    (stations[k] = stations[k] || { key: k, name: placeName(s), codes: [] }).codes.push(s);
    stationOf[s.id] = k;
  });
  Object.keys(stations).forEach(function (k) {
    var st = stations[k], n = st.codes.length;
    st.lat = st.codes.reduce(function (a, s) { return a + s.lat; }, 0) / n;
    st.lng = st.codes.reduce(function (a, s) { return a + s.lng; }, 0) / n;
    st.routes = uniqueRoutes([].concat.apply([], st.codes.map(function (s) { return servesAt[s.id]; })));
    // Sinhala and Tamil names from the first pole that has them, so people can search in either.
    ['si', 'ta'].forEach(function (l) {
      var named = st.codes.filter(function (s) { return s[l]; })[0];
      if (named) st[l] = /\d$/.test(st.name) ? named[l] : baseName(named[l]);
    });
  });
  function stationName(st) { return (I.lang !== 'en' && st[I.lang]) || st.name; }

  // One map dot per halt (a shared shelter where each route has its own pole), else per pole.
  var dots = [], dotOf = {};
  window.METRO_DATA.stops.forEach(function (s) {
    var k = s.halt || s.id;
    if (!dotOf[k]) { dotOf[k] = { lat: s.lat, lng: s.lng, name: s.name, codes: [] }; dots.push(dotOf[k]); }
    dotOf[k].codes.push(s.id);
  });
  function haltCodes(id) { var s = net.stops[id]; return dotOf[s.halt || s.id].codes; }

  /* ---------- state ---------- */

  var S = {
    from: null, to: null,         // { lat, lng, name, stopId? }
    result: null, sel: -1,        // planner output, selected option index
    view: 'home',                 // home | loading | results | detail | route | saved
    route: null, routeDir: 'fwd',
    active: null,                 // which input is being edited
    order: null,                  // option order shown, fixed until a new search or sort change
    follow: null,                 // directions: the bus you tapped to follow on the map
    open: {},                     // which expandable lists are open in the directions
    watch: {}, ride: {}, notOn: {}, // per bus leg: the bus coming to your stop, the bus you're on, one you said you're not on
    me: {},                       // per bus leg: you on it, from your own location (see Your location)
    depLeg: null                  // directions: leg index whose next buses are open
  };
  var G = { ok: false, map: null, placesOk: true, net: null, layer: [], token: null, iw: null, shown: null };
  var planSeq = 0;
  try { localStorage.removeItem('metroRoutes.home'); } catch (e) { }   // saved by an earlier version

  var fromInput = $('#from-input'), toInput = $('#to-input');
  var suggestEl = $('#suggest'), body = $('#sheet-body');

  /* ---------- toast ---------- */

  var toastTimer;
  function toast(msg, ms) {
    var t = $('#toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, ms || 4000);
  }

  /* =====================================================================
   * Google Maps
   * =================================================================== */

  var HtmlMarker;

  function loadGoogle() {
    return new Promise(function (resolve, reject) {
      window.__metroMapsReady = resolve;
      window.gm_authFailure = function () { onGoogleFailure('rejected'); };
      var s = document.createElement('script');
      // Map labels in the language chosen when the page loaded (Google can't switch them later).
      s.src = 'https://maps.googleapis.com/maps/api/js?key=' + encodeURIComponent(KEY) +
        '&v=weekly&loading=async&callback=__metroMapsReady&region=LK&language=' + I.lang;
      s.async = true;
      s.onerror = function () { reject(new Error('Could not load Google Maps')); };
      document.head.appendChild(s);
    });
  }

  function onGoogleFailure(kind) {
    G.ok = false;
    // Address search keeps working on its own key; only turn it off if it shares this one.
    if (PLACES_KEY === KEY) G.placesOk = false;
    var ph = $('#map-placeholder');
    ph.hidden = false;
    G.failure = kind;
    syncPlaceholder();
  }
  function syncPlaceholder() {
    if (!G.failure) return;
    $('#ph-title').textContent = t(G.failure === 'rejected' ? 'map.rejected.title' : 'map.offline.title');
    $('#ph-text').textContent = t(G.failure === 'rejected' ? 'map.rejected.text' : 'map.offline.text');
  }

  // A quiet, grey map, so the Metro's own route colours are what stands out.
  var MAP_STYLE = [
    { elementType: 'geometry', stylers: [{ saturation: -70 }, { lightness: 6 }] },
    { elementType: 'labels.text.fill', stylers: [{ color: '#5a6577' }] },
    { elementType: 'labels.text.stroke', stylers: [{ color: '#ffffff' }, { weight: 3 }] },
    { featureType: 'poi', elementType: 'labels.icon', stylers: [{ saturation: -100 }, { lightness: 25 }] },
    { featureType: 'poi.business', stylers: [{ visibility: 'off' }] },
    { featureType: 'poi.park', elementType: 'geometry', stylers: [{ color: '#e1e8df' }] },
    { featureType: 'road', elementType: 'geometry', stylers: [{ saturation: -100 }, { lightness: 12 }] },
    { featureType: 'road', elementType: 'labels.icon', stylers: [{ visibility: 'off' }] },
    { featureType: 'road.arterial', elementType: 'labels', stylers: [{ visibility: 'simplified' }] },
    { featureType: 'transit', stylers: [{ visibility: 'off' }] },
    { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#cdd8e1' }] },
    { featureType: 'water', elementType: 'labels.text.fill', stylers: [{ color: '#7d8a99' }] }
  ];

  async function initGoogle() {
    if (!KEY) { $('#map-placeholder').hidden = false; return; }
    try {
      await loadGoogle();
      await google.maps.importLibrary('maps');
    } catch (e) {
      console.warn(e); onGoogleFailure('network'); return;
    }
    defineHtmlMarker();
    G.map = new google.maps.Map($('#map'), {
      center: COLOMBO, zoom: 11, minZoom: 9,
      disableDefaultUI: true, zoomControl: !mobileMQ.matches, clickableIcons: false,
      gestureHandling: 'greedy',
      zoomControlOptions: { position: google.maps.ControlPosition.RIGHT_BOTTOM },
      styles: MAP_STYLE
    });
    G.iw = new google.maps.InfoWindow();
    G.ok = true;
    drawNetwork();
    G.map.addListener('zoom_changed', syncZoomClass);
    syncZoomClass();
    G.map.addListener('contextmenu', function (e) { openPointPopup({ lat: e.latLng.lat(), lng: e.latLng.lng(), name: t('pop.droppedPin') }); });
    G.map.addListener('click', function () { G.iw.close(); });
    fitToNetwork();
    refreshMap();
    drawMe();
    syncLocateBtn();
  }

  // HTML markers drawn through OverlayView: no Map ID needed, fully styled with CSS.
  // Like Google Maps: no stop dots when zoomed far out, small dots in between.
  function syncZoomClass() {
    var z = G.map.getZoom(), el = $('#map');
    el.classList.toggle('z-far', z < 12);
    el.classList.toggle('z-low', z >= 12 && z < 14);
  }

  function defineHtmlMarker() {
    HtmlMarker = class extends google.maps.OverlayView {
      constructor(opts) {
        super();
        this.pos = new google.maps.LatLng(opts.lat, opts.lng);
        this.div = h('div', { class: 'hm' + (opts.pin ? ' pin' : ''), title: opts.title || null });
        if (opts.zIndex) this.div.style.zIndex = opts.zIndex;
        append(this.div, opts.content);
        this.clickable = !!opts.onClick;
        if (opts.onClick) {
          this.div.addEventListener('click', function (e) { e.stopPropagation(); opts.onClick(); });
          google.maps.OverlayView.preventMapHitsAndGesturesFrom(this.div);
        }
        this.setMap(opts.map || G.map);
      }
      onAdd() {
        this.getPanes()[this.clickable ? 'overlayMouseTarget' : 'overlayLayer'].appendChild(this.div);
      }
      draw() {
        var proj = this.getProjection();
        var p = proj && proj.fromLatLngToDivPixel(this.pos);
        if (p) { this.div.style.left = p.x + 'px'; this.div.style.top = p.y + 'px'; }
      }
      onRemove() { this.div.remove(); }
      show(on) { this.div.style.display = on ? '' : 'none'; }
    };
  }

  function decodeAll(polys) {
    var out = [];
    polys.forEach(function (p) {
      var pts = MP.decodePolyline(p);
      if (out.length) pts.shift();
      out = out.concat(pts);
    });
    return out;
  }

  function drawNetwork() {
    G.net = { lines: {}, dots: [] };
    window.METRO_DATA.routes.forEach(function (r) {
      // Both directions: on one-way streets they take different roads.
      G.net.lines[r.id] = Object.keys(r.dirs).map(function (dir) {
        var line = new google.maps.Polyline({
          path: decodeAll(r.dirs[dir].poly), map: G.map, strokeColor: r.color, strokeOpacity: 0.85,
          strokeWeight: 4, zIndex: 5, clickable: true
        });
        line.addListener('click', function () { openRoute(r.id, dir); });
        return line;
      });
    });
    dots.forEach(function (d) {
      var shared = uniqueRoutes(servedNear(d, 60)).length > 1;
      G.net.dots.push(new HtmlMarker({
        lat: d.lat, lng: d.lng, title: stopName(d.codes[0]), zIndex: shared ? 3 : 2,
        content: h('div', { class: 'stop-dot' + (shared ? ' shared' : '') }),
        onClick: function () { openStopPopup(d.codes[0]); }
      }));
    });
  }

  function networkMode(mode, focusRoute) {
    if (!G.ok) return;
    Object.keys(G.net.lines).forEach(function (id) {
      var op = mode === 'all' ? 0.85 : (id === focusRoute ? 0.9 : 0.14);
      G.net.lines[id].forEach(function (line) {
        line.setOptions({ strokeOpacity: op, strokeWeight: id === focusRoute ? 6 : 4, zIndex: id === focusRoute ? 8 : 5 });
      });
    });
    G.net.dots.forEach(function (d) { d.show(mode === 'all' || mode === 'route'); });
  }

  function clearLayer() {
    G.layer.forEach(function (o) { o.setMap(null); });
    G.layer = [];
  }

  function polyline(path, opts) {
    var l = new google.maps.Polyline(Object.assign({ path: path, map: G.map, clickable: false }, opts));
    G.layer.push(l);
    return l;
  }
  function walkLine(path, color) {
    return polyline(path, {
      strokeOpacity: 0, zIndex: 30,
      icons: [{
        icon: { path: google.maps.SymbolPath.CIRCLE, fillColor: color, fillOpacity: 1, strokeOpacity: 0, scale: 2.6 },
        offset: '0', repeat: '9px'
      }]
    });
  }
  function tukLine(path) {
    return polyline(path, {
      strokeOpacity: 0, zIndex: 30,
      icons: [{ icon: { path: 'M 0,-1 0,1', strokeColor: '#5a6577', strokeOpacity: 1, strokeWeight: 3, scale: 3 }, offset: '0', repeat: '12px' }]
    });
  }
  function marker(opts) { var m = new HtmlMarker(opts); G.layer.push(m); return m; }

  // The destination: an ink pin with a square head, matching the square end of the route strip.
  var PIN_SVG = '<svg class="dest-pin" viewBox="0 0 27 40" aria-hidden="true"><path fill="#1e2633" d="M3 1h21a2 2 0 0 1 2 2v19a2 2 0 0 1-2 2h-7l-3.5 15L10 24H3a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2z"/><rect x="9" y="8" width="9" height="9" rx="1.5" fill="#fff"/></svg>';
  function destPin() { var d = h('div'); d.innerHTML = PIN_SVG; return d.firstChild; }

  function endpointMarkers(from, to) {
    if (from) marker({ lat: from.lat, lng: from.lng, zIndex: 50, content: h('div', { class: 'origin-dot' }), title: pointName(from) });
    if (to) marker({ lat: to.lat, lng: to.lng, zIndex: 51, pin: true, content: destPin(), title: pointName(to) });
  }

  function stopLabel(id, color, withLabel) {
    var s = net.stops[id];
    var wrap = h('div', null,
      h('div', { class: 'stop-dot key', style: 'border-color:' + color }),
      withLabel ? h('div', { class: 'map-label', text: stopName(id) }) : null);
    wrap.style.position = 'relative';
    return marker({ lat: s.lat, lng: s.lng, zIndex: 40, content: wrap, title: stopName(id), onClick: function () { openStopPopup(id); } });
  }

  function tripDot(id, color) {
    var s = net.stops[id];
    return marker({ lat: s.lat, lng: s.lng, zIndex: 35, title: stopName(id), onClick: function () { openStopPopup(id); },
      content: h('div', { class: 'stop-dot trip', style: 'border-color:' + color }) });
  }

  function fitTo(points) {
    if (!G.ok || !points.length) return;
    var b = new google.maps.LatLngBounds();
    points.forEach(function (p) { b.extend(p); });
    var pad;
    if (mobileMQ.matches) {
      var top = $('#search').getBoundingClientRect().bottom + 16;
      var bottom = $('#sheet').getBoundingClientRect().height + 16;
      pad = { top: top, bottom: bottom, left: 24, right: 24 };
    } else {
      pad = { top: 48, bottom: 48, left: $('#sidebar').getBoundingClientRect().width + 48, right: 64 };
    }
    G.map.fitBounds(b, pad);
  }

  // Laptop: the whole network. Phone: central Colombo (stops within ~10 km of Borella),
  // otherwise the long arms to Ekala and Panadura zoom the map out to the whole province.
  var BORELLA = { lat: 6.9147, lng: 79.8778 };
  function fitToNetwork() {
    var hub = BORELLA;
    var pts = window.METRO_DATA.stops.filter(function (s) {
      return !mobileMQ.matches || MP.haversine(hub, s) < 10000;
    }).map(function (s) { return { lat: s.lat, lng: s.lng }; });
    fitTo(pts);
  }

  // Draw whatever the panel is showing.
  function refreshMap(opts) {
    if (!G.ok) return;
    opts = opts || {};
    clearLayer();
    G.iw.close();
    var j = currentJourney(opts.preview);
    G.shown = S.view === 'route' ? null : j;
    showBusesFor();
    if (S.view === 'route' && S.route) {
      networkMode('route', S.route);
      var r = net.routes[S.route];
      var dir = r.dirs[S.routeDir] ? S.routeDir : 'fwd';
      var path = decodeAll(r.dirs[dir].poly);
      polyline(path, { strokeColor: '#ffffff', strokeWeight: 10, strokeOpacity: 1, zIndex: 20 });
      polyline(path, { strokeColor: r.color, strokeWeight: 6, strokeOpacity: 1, zIndex: 21 });
      var ids = r.dirs[dir].stops;
      ids.forEach(function (id, i) { stopLabel(id, r.color, i === 0 || i === ids.length - 1); });
      if (!opts.keepView) fitTo(path);
    } else if (j) {
      networkMode('journey');
      drawJourney(j, !opts.keepView);
    } else {
      networkMode('all');
      endpointMarkers(S.from, S.to);
      var pts = [S.from, S.to].filter(Boolean);
      if (!opts.keepView && pts.length === 1) { G.map.panTo(pts[0]); if (G.map.getZoom() < 14) G.map.setZoom(14); }
    }
  }

  function drawJourney(j, fit) {
    var all = [];
    j.legs.forEach(function (leg, i) {
      if (leg.type === 'bus') {
        var path = decodeAll(leg.polylines);
        polyline(path, { strokeColor: '#ffffff', strokeWeight: 10, strokeOpacity: 1, zIndex: 20 });
        polyline(path, { strokeColor: leg.color, strokeWeight: 6, strokeOpacity: 1, zIndex: 21 });
        all = all.concat(path);
      } else {
        // Google's street-by-street path; a straight line until it's in.
        var path2 = legWalk(leg).path || [leg.from, leg.to];
        if (leg.type === 'tuk') tukLine(path2); else walkLine(path2, '#1e2633');
        all = all.concat(path2);
      }
    });
    var buses = j.legs.filter(function (l) { return l.type === 'bus'; });
    buses.forEach(function (b, k) {
      // The halts in between, in the route's colour (where you get on and off are drawn bigger, named).
      b.stopIds.slice(1, -1).forEach(function (id) { tripDot(id, b.color); });
      stopLabel(b.board, b.color, true);
      stopLabel(b.alight, b.color, k === buses.length - 1 || b.alight !== buses[k + 1].board);
    });
    endpointMarkers(S.result.from, S.result.to);
    if (fit) fitTo(all.concat([S.result.from, S.result.to]));
  }

  /* ---------- popups ---------- */

  function popupActions(point) {
    return h('div', { class: 'acts' },
      h('button', { class: 'chip-btn', type: 'button', onClick: function () { setPoint('from', point); G.iw.close(); } }, icon('trip_origin'), t('pop.fromHere')),
      h('button', { class: 'chip-btn', type: 'button', onClick: function () { setPoint('to', point); G.iw.close(); } }, icon('location_on'), t('pop.toHere')));
  }

  // Buses at this pole ("CM03 → Kadawatha"), then those stopping across the road.
  function openStopPopup(id) {
    if (!G.ok) return;
    var s = net.stops[id];
    var here = [];
    haltCodes(id).forEach(function (c) {
      servesAt[c].forEach(function (x) {
        if (!here.some(function (y) { return y.route === x.route && y.dir === x.dir; })) here.push(x);
      });
    });
    var all = servedNear(s, 80);
    var across = all.filter(function (x) {
      return !here.some(function (y) { return y.route === x.route && y.dir === x.dir; });
    });
    function rows(list) {
      return list.map(function (x) {
        return h('button', {
          type: 'button', class: 'pop-row', 'aria-label': t('pop.showRoute', { route: x.route, to: dirTo(x.route, x.dir) }),
          onClick: function () { G.iw.close(); openRoute(x.route, x.dir); }
        }, badge(x.route), h('span', { text: t('towards', { to: dirTo(x.route, x.dir) }) }));
      });
    }
    var st = stations[stationOf[id]];
    var node = h('div', { class: 'stop-pop' },
      h('h3', { text: stopName(id) }),
      h('div', { class: 'pop-rows' }, rows(here)),
      across.length ? h('div', { class: 'pop-sub', text: t('pop.across') }) : null,
      across.length ? h('div', { class: 'pop-rows' }, rows(across)) : null,
      popupActions({ lat: s.lat, lng: s.lng, name: stopName(id), stopId: id, station: st ? st.key : null }));
    G.iw.setOptions({ content: node, position: { lat: s.lat, lng: s.lng }, pixelOffset: new google.maps.Size(0, -6) });
    G.iw.open({ map: G.map });
  }

  function openPointPopup(p) {
    var node = h('div', { class: 'stop-pop' },
      h('h3', { text: t('pop.droppedPin') }),
      h('div', { class: 'muted', style: 'font-size:12px;margin-bottom:10px', text: p.lat.toFixed(5) + ', ' + p.lng.toFixed(5) }),
      popupActions(p));
    G.iw.setOptions({ content: node, position: p, pixelOffset: new google.maps.Size(0, 0) });
    G.iw.open({ map: G.map });
  }

  // A walk or tuk leg: Google's real route (distance, time and path) once it's in, else the planner's
  // estimate (straight line × 1.3).
  function legWalk(leg) {
    var w = GR.walkNow(leg.from, leg.to, leg.type);
    return w ? { m: w.m, sec: w.sec, path: w.path, estimated: false } : { m: leg.m, sec: 0, path: null, estimated: true };
  }
  function legMins(leg) {
    var w = legWalk(leg);
    return w.sec ? w.sec / 60 : leg.type === 'tuk' ? w.m / 300 : w.m / 80;   // 18 km/h, 4.8 km/h
  }

  // Plan with estimates, get Google's real route for every walk in the options, and plan again with
  // those, until no new walk turns up (3 rounds or 3 seconds at most).
  async function planMeasured(from, to) {
    // A stop picked by name means you're at it: no walk to any of its poles.
    var extra = { accessWalk: atStop(from), egressWalk: atStop(to) }, stop = Date.now() + 3000, r = MP.plan(net, from, to, extra);
    for (var round = 0; round < 3 && Date.now() < stop; round++) {
      var changed = false, jobs = [];
      r.journeys.forEach(function (j) {
        j.legs.forEach(function (leg) {
          if (leg.type === 'bus') return;
          jobs.push(GR.walk(leg.from, leg.to, leg.type).then(function (w) { if (w && learnWalk(leg, w, extra)) changed = true; }));
        });
      });
      await Promise.race([Promise.all(jobs), new Promise(function (ok) { setTimeout(ok, stop - Date.now()); })]);
      if (!changed) break;
      r = MP.plan(net, from, to, extra);
    }
    r.extra = extra;
    return r;
  }
  function atStop(p) {
    var st = p.station && stations[p.station], out = {};
    (st ? st.codes : []).forEach(function (s) { if (MP.haversine(p, s) <= 300) out[s.id] = 0; });
    return out;
  }
  // Hand one measured walk to the planner. True if it's news.
  function learnWalk(leg, w, extra) {
    var a = leg.from.stopId, b = leg.to.stopId, m = leg.type === 'tuk' ? Math.max(net.opts.maxWalk + 1, w.m) : w.m;
    if (a && b) {
      var near = net.near[a], x = near.filter(function (n) { return n.id === b; })[0];
      if (!x || x.m === m) return false;
      if (m > net.opts.maxTransferWalk) near.splice(near.indexOf(x), 1); else x.m = m;
      return true;
    }
    if (!a && !b) return false;                       // walking the whole way
    var map = a ? extra.egressWalk : extra.accessWalk, id = a || b;
    if (map[id] === m) return false;
    map[id] = m;
    return true;
  }

  /* =====================================================================
   * Search box + suggestions
   * =================================================================== */

  var sugItems = [], sugIndex = -1, sugTimer = null, sugSeq = 0;

  function inputFor(which) { return which === 'from' ? fromInput : toInput; }

  function localStopMatches(q) {
    q = q.trim().toLowerCase();
    if (!q) return [];
    var scored = [];
    function score(text, extra) {
      var k = text.toLowerCase(), i = k.indexOf(q);
      if (i === -1) return null;
      var wordStart = i === 0 || /[\s(\-\/]/.test(k[i - 1]);
      return { score: (i === 0 ? 0 : wordStart ? 1 : 2) * 100 + k.length + extra, at: i };
    }
    // Stations match in any of the three languages; the name shown is in the chosen one.
    Object.keys(stations).forEach(function (k) {
      var st = stations[k], shown = stationName(st), best = null;
      [shown, st.name, st.si, st.ta].forEach(function (name, n) {
        if (!name) return;
        var m = score(name, 0);
        if (m && (!best || m.score < best.score)) best = { score: m.score, at: n === 0 || name === shown ? m.at : -1 };
      });
      if (best) scored.push({ st: st, score: best.score, at: best.at });
    });
    (window.METRO_DATA.places || []).forEach(function (pl) {
      var m = score(pl.name, 1);
      if (m) scored.push({ pl: pl, score: m.score, at: m.at });
    });
    scored.sort(function (a, b) { return a.score - b.score; });
    // A station is the stop on both sides of the road; the planner walks you to the right pole.
    // A landmark is Lanka Metro's own: tied to its nearest stop, with their walking distance.
    return scored.slice(0, 6).map(function (x) {
      var match = x.at >= 0 ? [x.at, x.at + q.length] : null;
      if (x.pl) return { kind: 'landmark', place: x.pl, main: x.pl.name, match: match };
      return { kind: 'stop', station: x.st, main: stationName(x.st), match: match, routes: x.st.routes };
    });
  }

  // Places API (New) over plain HTTPS, so it can use its own key (the map's library would use the map's).
  async function placesFetch(url, fieldMask, payload) {
    var headers = { 'Content-Type': 'application/json', 'X-Goog-Api-Key': PLACES_KEY };
    if (fieldMask) headers['X-Goog-FieldMask'] = fieldMask;
    var res = await fetch(url, payload
      ? { method: 'POST', headers: headers, body: JSON.stringify(payload) }
      : { headers: headers });
    if (!res.ok) throw new Error('Places API ' + res.status);
    return res.json();
  }

  // Groups the typing and the final lookup into one billed session.
  function newSessionToken() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return (Date.now().toString(36) + Math.random().toString(36).slice(2)).slice(0, 36);
  }

  async function googleMatches(q, seq) {
    if (!PLACES_KEY || !G.placesOk || q.trim().length < 3) return [];
    try {
      if (!G.token) G.token = newSessionToken();
      var res = await placesFetch('https://places.googleapis.com/v1/places:autocomplete', null, {
        input: q, sessionToken: G.token, includedRegionCodes: ['lk'], languageCode: I.lang,
        locationBias: { circle: { center: { latitude: COLOMBO.lat, longitude: COLOMBO.lng }, radius: 35000 } }
      });
      if (seq !== sugSeq) return null;
      return (res.suggestions || []).filter(function (s) { return s.placePrediction; }).slice(0, 5).map(function (s) {
        var p = s.placePrediction;
        var sf = p.structuredFormat || {};
        var main = sf.mainText || p.text;
        var m = main.matches && main.matches[0];
        return {
          kind: 'place', placeId: p.placeId,
          main: main.text,
          sub: sf.secondaryText ? sf.secondaryText.text : '',
          match: m ? [m.startOffset || 0, m.endOffset] : null
        };
      });
    } catch (e) {
      console.warn(e);
      if (G.placesOk) toast(t('toast.placesOff'), 6000);
      G.placesOk = false;
      return [];
    }
  }

  function openSuggest(which) {
    S.active = which;
    var q = inputFor(which).value;
    var seq = ++sugSeq;
    var base = [];
    if (!q.trim() && 'geolocation' in navigator) base.push({ kind: 'me', main: t('search.yourLocation') });
    var local = localStopMatches(q);
    renderSuggest(base.concat(local), q, true);
    clearTimeout(sugTimer);
    // Google counts every request against the daily limit, so ask only once typing pauses for 0.6 s.
    if (q.trim().length >= 3 && PLACES_KEY && G.placesOk) {
      sugTimer = setTimeout(async function () {
        var remote = await googleMatches(q, seq);
        if (remote === null || seq !== sugSeq || S.active !== which) return;
        renderSuggest(base.concat(local.slice(0, remote.length ? 3 : 5), remote), q, false);
      }, 600);
    }
  }

  function boldMatch(text, match) {
    if (!match) return [text];
    return [text.slice(0, match[0]), h('b', { text: text.slice(match[0], match[1]) }), text.slice(match[1])];
  }

  function renderSuggest(items, q, pending) {
    sugItems = items; sugIndex = -1;
    suggestEl.textContent = '';
    items.forEach(function (it, i) {
      var ico, sub;
      if (it.kind === 'me') { ico = h('span', { class: 'sug-ico me' }, icon('my_location')); sub = null; }
      else if (it.kind === 'landmark') {
        ico = h('span', { class: 'sug-ico' }, icon('location_on'));
        sub = h('div', { class: 'sug-sub', text: t('sug.landmark', { dist: fmtDist(it.place.walk), stop: stopName(it.place.stop) }) });
      } else if (it.kind === 'stop') {
        ico = h('span', { class: 'sug-ico' }, icon('directions_bus'));
        sub = h('div', { class: 'sug-sub' }, h('span', { text: t('sug.metroStop') }), it.routes.map(function (r) { return badge(r, { sm: true }); }));
      } else {
        ico = h('span', { class: 'sug-ico' }, icon('location_on'));
        sub = h('div', { class: 'sug-sub', text: it.sub });
      }
      suggestEl.appendChild(h('button', {
        class: 'sug', type: 'button', role: 'option', id: 'sug-' + i, tabindex: '-1',
        onMousedown: function (e) { e.preventDefault(); },
        onClick: function () { chooseSuggestion(it); }
      }, ico, h('div', { class: 'sug-text' }, h('div', { class: 'sug-main' }, boldMatch(it.main, it.match)), sub)));
    });
    if (!items.length && q.trim()) {
      var note = !PLACES_KEY || !G.placesOk ? t('sug.noMatch')
        : (pending && q.trim().length >= 3 ? t('sug.searching') : t('sug.keepTyping'));
      suggestEl.appendChild(h('div', { class: 'sug-note', text: note }));
    }
    suggestEl.hidden = !suggestEl.childNodes.length;
    inputFor(S.active).setAttribute('aria-expanded', String(!suggestEl.hidden));
  }

  function closeSuggest() {
    suggestEl.hidden = true;
    fromInput.setAttribute('aria-expanded', 'false');
    toInput.setAttribute('aria-expanded', 'false');
  }

  function moveSuggest(delta) {
    var btns = suggestEl.querySelectorAll('.sug');
    if (!btns.length) return;
    sugIndex = (sugIndex + delta + btns.length) % btns.length;
    btns.forEach(function (b, i) { b.classList.toggle('active', i === sugIndex); });
    inputFor(S.active).setAttribute('aria-activedescendant', 'sug-' + sugIndex);
    btns[sugIndex].scrollIntoView({ block: 'nearest' });
  }

  async function chooseSuggestion(it) {
    var which = S.active;
    closeSuggest();
    function put(p) { setPoint(which, p); }
    if (it.kind === 'landmark') {
      var ps = net.stops[it.place.stop];
      put({ lat: ps.lat, lng: ps.lng, name: it.place.name, via: { stop: ps.id, walk: it.place.walk } });
    } else if (it.kind === 'stop') {
      put({ lat: it.station.lat, lng: it.station.lng, name: stationName(it.station), station: it.station.key });
    } else if (it.kind === 'me') {
      useMyLocation(which, put);
    } else if (it.kind === 'place') {
      try {
        // Only 'location' (Essentials tier). The name comes free from the suggestion text;
        // asking for displayName would bill this lookup at the pricier Pro tier.
        var place = await placesFetch('https://places.googleapis.com/v1/places/' + encodeURIComponent(it.placeId) +
          (G.token ? '?sessionToken=' + encodeURIComponent(G.token) : ''), 'location');
        G.token = null;   // the session ends with the details request
        put({ lat: place.location.latitude, lng: place.location.longitude, name: it.main });
      } catch (e) {
        console.warn(e);
        toast(t('toast.placeLookup'));
      }
    }
  }

  function setPoint(which, p) {
    S[which] = p;
    inputFor(which).value = p ? pointName(p) : '';
    syncClearButtons();
    if (S.from && S.to) { runPlan(); return; }
    if (p && !S[which === 'from' ? 'to' : 'from']) {
      var other = inputFor(which === 'from' ? 'to' : 'from');
      if (!mobileMQ.matches) other.focus();
    }
    if (S.view !== 'route') { S.view = 'home'; S.result = null; S.sel = -1; renderPanel(); }
    refreshMap();
  }

  function syncClearButtons() {
    document.querySelectorAll('.clear-btn').forEach(function (b) {
      b.hidden = !inputFor(b.getAttribute('data-for')).value;
    });
  }

  function bindInput(which) {
    var input = inputFor(which);
    input.addEventListener('focus', function () { input.select(); openSuggest(which); });
    input.addEventListener('input', function () {
      syncClearButtons();
      if (S[which] && input.value !== pointName(S[which])) S[which] = null;
      openSuggest(which);
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveSuggest(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); moveSuggest(-1); }
      else if (e.key === 'Enter') {
        e.preventDefault();
        var it = sugItems[sugIndex >= 0 ? sugIndex : 0];
        if (it) chooseSuggestion(it);
      } else if (e.key === 'Escape') { closeSuggest(); input.blur(); }
    });
    input.addEventListener('blur', function () {
      setTimeout(function () {
        if (document.activeElement === fromInput || document.activeElement === toInput) return;
        closeSuggest();
        if (S[which]) input.value = pointName(S[which]);   // restore the chosen name if the user wandered off
        syncClearButtons();
      }, 150);
    });
  }

  /* =====================================================================
   * Planning
   * =================================================================== */

  async function runPlan() {
    if (!S.from || !S.to) return;
    var seq = ++planSeq;
    S.view = 'loading'; S.sel = -1; S.result = null; S.editing = false;
    renderPanel();
    var planned = await planMeasured(S.from, S.to);
    if (seq !== planSeq || !S.from || !S.to) return;
    S.result = planned;
    addAlternatives(S.result);
    // The trip on screen keeps its own two ends: typing in a box clears S.from or S.to until a place is
    // picked, and the panel can be redrawn meanwhile (live refresh, a tapped option, a new language).
    S.result.from = S.from; S.result.to = S.to;
    track('trip-planned', { from: pointKind(S.from), to: pointKind(S.to), options: S.result.journeys.filter(function (j) { return !j.direct; }).length });
    S.view = 'results';
    S.sel = S.result.journeys.length ? 0 : -1;
    S.follow = null; S.open = {}; S.depLeg = null; S.watch = {}; S.ride = {}; S.notOn = {}; S.me = {};
    renderPanel();
    setSheet('peek');
    refreshMap();
    pollLive();
    needTraffic();
  }

  /* ---------- other ways to go: chosen and ordered in choose.js ---------- */
  var usesTuk = window.Choose.usesTuk;
  function how() { return { timed: timed, rate: rate, over: overBy, blind: noTimes() }; }
  // The best way to go now, if the whole trip can be timed; else null.
  function timed(j) {
    if (j.direct) return { arrive: legMins(j.legs[0]), wait: 0 };
    var w = waysFor(j)[0];
    return w && w.complete ? w : null;
  }
  // A bus that hasn't set off can't reach your stop sooner than the run there from the first stop.
  function fromStart(leg) { var R = legRange(leg); return busMins(R.route, R.dir, 0, R.boardAt); }
  function spreadMins(leg) {
    var R = legRange(leg), n = (live.buses || []).filter(function (b) { return b.dir && b.dir.route.id === R.route && b.dir.key === R.dir && b.off <= 150; }).length;
    return busMins(R.route, R.dir, 0, R.g.stopAt[R.g.stopAt.length - 1]) / Math.max(1, n);
  }
  // How good an option is, for the order only (never shown): when you'd get there, in minutes from now,
  // plus a share of what the trip costs you: a quarter of its minutes (so of two that arrive together, the
  // one that leaves later wins), another quarter of those spent waiting, half of those walked, and its fare
  // at Rs 10 a minute. A bus that can't be
  // timed yet is taken to come after half the usual gap: measured where three or more are running, else
  // the time the route takes shared between the buses on it (few buses, long wait).
  function rate(j) {
    var w = timed(j);
    var costs = j.off / 160 + (usesTuk(j) ? 0 : (journeyFare(j) || 0) / 10);   // walked at 80 m a minute
    if (w) return w.arrive + (w.arrive - (w.leave || 0)) / 4 + w.wait / 4 + costs + (w.tight ? 4 : 0);   // 4: a change you may well miss
    var at = 0, waited = 0, onBus = false;
    stepsOf(j).forEach(function (s, n) {
      if (s.type === 'move') { at += s.min; return; }
      var next = s.buses.filter(function (b) { return b.eta >= at; })[0];
      if (!next && s.over) { at += 24 * 60; return; }   // no more today: last in the list
      var wait = next ? next.eta - at : Math.max(fromStart(j.legs[n]) - at, (gapMins(j.legs[n]) || spreadMins(j.legs[n])) / 2);
      if (onBus) waited += wait;
      onBus = true;
      at += wait + s.ride;
    });
    return at * 1.25 + waited / 4 + costs;
  }
  function addAlternatives(r) {
    var more = window.Choose.options(net, r, how());
    // Their walks were only estimated: get Google's.
    var legs = [].concat.apply([], more.map(function (j) {
      return j.legs.filter(function (l) { return l.type === 'walk' && !GR.walkNow(l.from, l.to, 'walk'); });
    }));
    Promise.all(legs.map(function (l) { return GR.walk(l.from, l.to, 'walk'); })).then(function (got) {
      if (!got.some(Boolean) || S.result !== r) return;
      // Plan with the real walks, so that the place to change isn't chosen by a wrong guess at one.
      var news = legs.filter(function (l, i) { return got[i] && learnWalk(l, got[i], r.extra) && Math.abs(got[i].m - l.m) > 60; });
      if (news.length) { var again = MP.plan(net, r.from, r.to, r.extra); r.all = again.all; r.base = again.journeys; r.rewalked = true; }
      if (settle(r, true)) needTraffic();   // a longer walk than thought can miss a bus
      updateLiveLines();
    });
  }
  function orderOptions(r) { S.order = window.Choose.order(r, how(), journeyOff); S.orderOf = r; }
  // Once buses and traffic are in for a new search, choose and order the options again. After
  // that the list doesn't move under you.
  function settle(r, walksIn) {
    if (S.result !== r || S.view !== 'results' || noTimes()) return false;
    // The options chosen can use routes whose traffic and timetable weren't in yet, so once those arrive
    // it's done again: soon after the search only, and at most six times in all.
    var known = Object.keys(GR._traffic).filter(function (k) { return GR._traffic[k].sec; }).length;
    if (walksIn) {   // only if a real walk is much longer or shorter than thought, or makes one of the options miss a bus
      walksIn = r.settled && (r.rewalked || r.journeys.some(function (j, i) { var w = timed(j), was = r.arrives[i]; return was != null && (!w || w.arrive > was + 2); }));
      r.rewalked = false;
      if (!walksIn) return false;
    }
    if (r.settled && (known === r.settledWith && !walksIn || r.settled >= 6 || Date.now() - r.settledAt > 6000)) return false;
    r.settled = (r.settled || 0) + 1;
    r.settledWith = known;
    r.settledAt = r.settledAt || Date.now();
    addAlternatives(r); orderOptions(r);
    r.arrives = r.journeys.map(function (j) { var w = timed(j); return w ? w.arrive : null; });
    S.sel = S.order.length ? S.order[0] : -1;
    refreshMap({ keepView: true });
    return true;
  }
  // What each option is best at, among those without a tuk: { index: [labels] }.
  function tagsFor(r) {
    var list = r.journeys.map(function (j, i) { return { i: i, j: j, w: timed(j) }; }).filter(function (x) { return !x.j.direct && !usesTuk(x.j) && !overBy(x.j); }), out = {};
    if (list.length < 2) return out;
    var best = function (rows, f, label) {
      if (!rows.length) return;
      var x = rows.reduce(function (a, b) { return f(b) < f(a) ? b : a; });
      (out[x.i] = out[x.i] || []).push(t(label));
    };
    var ok = list.filter(function (x) { return x.w; });
    best(ok, function (x) { return x.w.arrive; }, 'tag.soonest');
    if (ok.length > 1 && ok.some(function (x) { return x.j.transfers; })) best(ok, function (x) { return x.w.wait; }, 'tag.wait');
    best(list, function (x) { return journeyOff(x.j) + x.i / 100; }, 'tag.walk');
    return out;
  }

  function currentJourney(preview) {
    if (!S.result) return null;
    var i = preview != null ? preview : S.sel;
    if ((S.view === 'results' || S.view === 'detail') && i >= 0) return S.result.journeys[i] || null;
    return null;
  }

  /* =====================================================================
   * Panel rendering
   * =================================================================== */

  function renderPanel() {
    body.textContent = '';
    syncCompact();
    if (S.view === 'loading') return renderLoading();
    if (S.view === 'results') renderResults();
    else if (S.view === 'detail') renderDetail();
    else if (S.view === 'route') renderRoute();
    else if (S.view === 'saved') renderSaved();
    else renderHome();
    if (savedBtn) renderSavedBtn();
    saveTrip();
  }

  /* ---------- the open trip survives a refresh ----------
   * Kept in this tab only (sessionStorage: gone when the tab closes), for 3 hours: where from and to,
   * which option, and whether you're on a bus. Per-leg state is keyed "option:leg", so it's stored
   * by leg alone and re-keyed to the option's new number when the trip is planned again. */
  var TRIP_KEY = 'nexthalt.trip', TRIP_TTL = 3 * 60 * 60 * 1000;
  function saveTrip() {
    try {
      if (!S.from || !S.to) { sessionStorage.removeItem(TRIP_KEY); return; }
      if ((S.view !== 'results' && S.view !== 'detail') || !S.result) return;   // a route page or saved list on top keeps it
      var j = S.result.journeys[S.sel], pre = S.sel + ':';
      var mine = function (o) {
        var out = {};
        Object.keys(o).forEach(function (k) { if (k.indexOf(pre) === 0) out[k.slice(pre.length)] = o[k]; });
        return out;
      };
      sessionStorage.setItem(TRIP_KEY, JSON.stringify({
        t: Date.now(), from: S.from, to: S.to, view: S.view, id: j ? j.id : null,
        ride: mine(S.ride), notOn: mine(S.notOn), me: mine(S.me)
      }));
    } catch (e) {}
  }
  function restoreTrip() {
    var saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(TRIP_KEY) || 'null'); } catch (e) {}
    if (!saved || !saved.from || !saved.to || Date.now() - saved.t > TRIP_TTL) return false;
    S.from = saved.from; S.to = saved.to;
    fromInput.value = pointName(S.from); toInput.value = pointName(S.to);
    syncClearButtons();
    Promise.resolve(runPlan()).then(function () {
      var i = S.result ? S.result.journeys.map(function (j) { return j.id; }).indexOf(saved.id) : -1;
      // It may have been one of the other ways to go: put it back in the list.
      var was = i < 0 && S.result && saved.id && S.result.all.filter(function (j) { return j.id === saved.id; })[0];
      if (was) { i = S.result.journeys.push(was) - 1; S.orderOf = null; }
      if (i < 0) return;
      S.sel = i;
      var back = function (o, into) { Object.keys(o || {}).forEach(function (leg) { into[i + ':' + leg] = o[leg]; }); };
      back(saved.ride, S.ride); back(saved.notOn, S.notOn); back(saved.me, S.me);
      if (saved.view === 'detail') S.view = 'detail';
      track('trip-restored', { riding: Object.keys(saved.ride || {}).length + Object.keys(saved.me || {}).length > 0 });
      renderPanel(); refreshMap(); setSheet('peek');
    });
    return true;
  }

  // "Powered by Verité Intelligence" in About, linking to Verité Intelligence (the header has its own line).
  var MAKER = 'Verité Intelligence', MAKER_URL = 'https://veriteintelligence.veriteresearch.org/';
  function fillCredit(el) {
    var parts = t('credit').split('{name}');
    el.textContent = '';
    append(el, [parts[0], h('a', { href: MAKER_URL, target: '_blank', rel: 'noopener' }, h('strong', { text: MAKER })), parts[1] || '']);
    return el;
  }
  function syncCredit() { document.querySelectorAll('[data-credit]').forEach(fillCredit); }
  syncCredit();

  // Text naming Verité Research, with the name as a link: the translation has {org} where it goes.
  var ORG = 'Verité Research', ORG_URL = 'https://www.veriteresearch.org/';
  function syncOrgLinks() {
    document.querySelectorAll('[data-org-link]').forEach(function (el) {
      var parts = t(el.getAttribute('data-org-link')).split('{org}');
      el.textContent = '';
      append(el, [parts[0], h('a', { href: ORG_URL, target: '_blank', rel: 'noopener', text: ORG }), parts[1] || '']);
    });
  }
  syncOrgLinks();

  function liveDot() { return h('span', { class: 'live-dot', 'aria-hidden': 'true' }); }
  function liveLine(lv, extra, pulse) {
    return h('span', { class: 'live ' + lv.cls + (pulse ? ' pulse' : '') }, liveDot(), h('span', { text: lv.text }), extra || null);
  }
  function failToast(e) { console.warn(e); toast(t('toast.failed')); }

  /* ---------- home ---------- */

  // A one-line beta note on the home page until it's closed (remembered on this device).
  var BETA_KEY = 'nexthalt.betaNoteClosed';
  function betaNote() {
    try { if (localStorage.getItem(BETA_KEY) === '1') return null; } catch (e) {}
    return h('div', { class: 'beta-note' },
      h('span', { class: 'beta' , text: t('app.beta') }),
      h('span', { class: 'beta-text' }, t('home.beta'), ' ',
        h('a', { href: '#', onClick: function (e) { e.preventDefault(); openAbout(); } }, t('home.betaMore')), ' · ',
        h('a', { href: '#', onClick: function (e) { e.preventDefault(); openFeedback(); } }, t('menu.feedback'))),
      h('button', { class: 'icon-btn sm', type: 'button', 'aria-label': t('common.close'), onClick: function () {
        try { localStorage.setItem(BETA_KEY, '1'); } catch (e) {}
        track('beta-note-closed');
        renderPanel();
      } }, icon('close')));
  }

  function renderHome() {
    append(body, freeCard());
    append(body, betaNote());
    var saved = ACC.state().routes;
    if (saved.length) {
      append(body, [
        h('div', { class: 'section-head' }, h('h2', { text: t('home.saved') }),
          saved.length > 3 ? h('button', { class: 'text-link', type: 'button', onClick: openSaved }, t('home.seeAll', { n: saved.length })) : null),
        savedList(saved.slice(0, 3))
      ]);
    }
    append(body, [
      h('div', { class: 'section-head' }, h('h2', { text: t('home.routes') }),
        h('span', { class: 'muted', text: t('home.routeCount', { n: window.METRO_DATA.routes.length }) })),
      h('ul', { class: 'route-list' }, window.METRO_DATA.routes.map(function (r) {
        var m = r.dirs.fwd.m.reduce(function (a, b) { return a + b; }, 0);
        return h('li', null, h('button', { class: 'route-item', type: 'button', onClick: function () { openRoute(r.id); } },
          badge(r.id, { lg: true }),
          h('div', { class: 'ri-text' },
            h('div', { class: 'ri-name', text: routeName(r.id) }),
            h('div', { class: 'ri-sub', text: t('home.routeFacts', { stops: t('stops', { n: r.dirs.fwd.stops.length }), dist: fmtDist(m) }) })),
          fillLiveCount(h('span', { class: 'ri-live', 'data-live-route': r.id }))));
      }), (window.METRO_DATA.suspended || []).map(function (r) {
        // Suspended by Lanka Metro: named here so people know, but not in trips, search or the map.
        return h('li', { class: 'route-item off' }, h('span', { class: 'badge lg', text: r.id }),
          h('div', { class: 'ri-text' },
            h('div', { class: 'ri-name', text: I.has('route.' + r.id) ? t('route.' + r.id) : r.name }),
            h('div', { class: 'ri-sub', text: t('home.suspended', { date: fmtDate(r.since) }) })));
      })),
      h('p', { class: 'lead-note' }, h('strong', { text: t('home.noTimes') }), ' ', h('span', { class: 'live-status', text: liveStatusText() })),
      asAtLine()
    ]);
  }

  // A route's buses on the road now: reporting live and on its path (not parked at a depot).
  function fillLiveCount(el) {
    el.textContent = '';
    if (live.count == null) return el;
    var n = live.byRoute[el.getAttribute('data-live-route')] || 0;   // every tracked bus, depot ones too
    el.className = 'ri-live ' + (n ? 'ok' : 'none');
    append(el, [liveDot(), t('home.live', { n: n })]);
    return el;
  }

  /* ---------- saved routes ---------- */

  function savedList(items) {
    return h('ul', { class: 'saved-list' }, items.map(function (r) {
      var routes = (r.routes || []).filter(function (id) { return net.routes[id]; });
      return h('li', { class: 'saved-item' },
        h('button', { class: 'saved-open', type: 'button', onClick: function () { openSavedRoute(r); } },
          h('div', { class: 'saved-ends' }, h('span', { text: pointName(r.from) }), icon('arrow_forward'), h('span', { text: pointName(r.to) })),
          routes.length ? h('div', { class: 'saved-routes' }, routes.map(function (id) { return badge(id, { sm: true }); })) : null),
        h('button', {
          class: 'icon-btn', type: 'button', 'aria-label': t('saved.remove', { from: pointName(r.from), to: pointName(r.to) }),
          onClick: function () { ACC.remove(r.id).then(function () { toast(t('toast.removed')); }, failToast); }
        }, icon('close')));
    }));
  }
  function openSavedRoute(r) {
    S.from = r.from; S.to = r.to;
    fromInput.value = pointName(r.from); toInput.value = pointName(r.to);
    syncClearButtons();
    runPlan();
  }
  function openSaved() {
    if (S.view !== 'saved') S.prevView = S.view;
    S.view = 'saved';
    renderPanel(); setSheet('peek'); body.scrollTop = 0;
  }
  function renderSaved() {
    var st = ACC.state();
    append(body, h('div', { class: 'detail-head' },
      backBtn(t('common.back'), function () {
        S.view = S.result && (S.prevView === 'results' || S.prevView === 'detail') ? S.prevView : 'home';
        renderPanel(); refreshMap();
      }),
      h('div', { class: 'dh-text' }, h('div', { class: 'dh-title', text: t('saved.title') }),
        h('div', { class: 'dh-sub', text: t(st.user ? 'saved.inAccount' : 'saved.onDevice') }))));
    if (st.routes.length) append(body, savedList(st.routes));
    else append(body, h('div', { class: 'empty' }, icon('bookmark'), h('p', { text: t('saved.empty') })));
    if (!st.user && st.configured) {
      append(body, h('div', { class: 'empty' }, h('p', { text: t('saved.signInHint') }),
        h('button', { class: 'btn primary', type: 'button', onClick: function () { openSignIn(); } }, t('signin.button'))));
    }
  }

  // Save the from/to pair (with the routes of the option on screen, to show in the list).
  function saveButton(j) {
    var from = S.result.from, to = S.result.to, id = ACC.savedId(from, to);
    return h('button', {
      class: 'btn' + (id ? ' saved' : ''), type: 'button', 'aria-pressed': String(!!id),
      onClick: function () {
        if (id) { ACC.remove(id).then(function () { toast(t('toast.removed')); }, failToast); return; }
        var st = ACC.state();
        track('route-saved');
        ACC.save(from, to, j && !j.direct ? j.routes : []).then(function () {
          toast(t(!st.user && st.configured ? 'toast.savedDevice' : 'toast.saved'), 5000);
        }, failToast);
      }
    }, icon('bookmark'), t(id ? 'save.saved' : 'save.save'));
  }

  // Home button: clear both places and any trip, back to the start page.
  function goHomePage() {
    planSeq++;   // drop a search still in progress
    try { sessionStorage.removeItem(TRIP_KEY); } catch (e) {}
    S.from = S.to = null; S.result = null; S.sel = -1; S.view = 'home'; S.route = null;
    S.follow = null; S.open = {}; S.depLeg = null; S.editing = false; S.watch = {}; S.ride = {}; S.notOn = {}; S.me = {};
    fromInput.value = ''; toInput.value = '';
    closeSuggest(); syncClearButtons();
    live.highlight = null; highlightBus();
    renderPanel(); refreshMap(); setSheet('peek'); body.scrollTop = 0;
    if (G.ok) fitToNetwork();
  }

  function useMyLocation(which, done) {
    done = done || function (p) { setPoint(which, p); };
    if (!('geolocation' in navigator)) { inputFor(which).focus(); return; }
    inputFor(which).value = t('search.finding');
    navigator.geolocation.getCurrentPosition(function (pos) {
      done({ lat: pos.coords.latitude, lng: pos.coords.longitude, name: t('search.yourLocation') });
      startMe(false, 'search');
      onFix(pos);
    }, function () {
      inputFor(which).value = '';
      toast(t('toast.noLocation'));
      inputFor(which).focus();
    }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
  }

  function renderLoading() {
    append(body, h('div', { class: 'list-head' }, h('div', { class: 'lh-text' }, h('div', { class: 'lh-title', text: t('results.finding') }))));
    for (var i = 0; i < 3; i++) append(body, h('div', { class: 'skel' }, h('i'), h('i'), h('i')));
  }

  /* ---------- the route strip ----------
   * The trip as one band in the routes' own colours, like the route band on a bus: walks dotted,
   * tuks dashed, each bus as long as its ride, a notch where you change. */
  function stripLegs(j) {
    return j.legs.filter(function (leg) { return leg.type === 'bus' || j.direct || legWalk(leg).m >= 20; });
  }
  function stripLabel(j) {
    return stripLegs(j).map(function (leg) {
      if (leg.type === 'bus') return t('strip.bus', { route: leg.routeId, stops: t('stops', { n: leg.stopIds.length - 1 }) });
      return t(leg.type === 'tuk' ? 'strip.tuk' : 'strip.walk', { dist: fmtDist(legWalk(leg).m) });
    }).join(', ');
  }
  // way = its timing now: a change that could be missed is marked where it comes.
  function routeStrip(j, way) {
    var tights = way && way.complete ? way.tights : [];
    var parts = [].concat.apply([], stripLegs(j).map(function (leg) {
      if (leg.type !== 'bus') return h('span', { class: 'strip-' + leg.type });
      var r = net.routes[leg.routeId];
      var bus = h('span', {
        class: 'strip-bus',
        style: 'flex-grow:' + Math.max(1, leg.m / 1000).toFixed(2) + ';--c:' + r.color + ';color:' + textOn(r.color)
      }, h('span', { class: 'lbl', text: r.id }));
      return tights.indexOf(j.legs.indexOf(leg)) >= 0 ? [icon('warning', 'strip-tight'), bus] : bus;
    }));
    return h('div', { class: 'strip' + (j.direct ? ' direct' : ''), role: 'img', 'aria-label': stripLabel(j) },
      h('span', { class: 'strip-end from' }), parts, h('span', { class: 'strip-end to' }));
  }

  function legsDist(j, type) { return j.legs.reduce(function (a, l) { return a + (l.type === type ? legWalk(l).m : 0); }, 0); }
  function estimatedAny(j, type) { return j.legs.some(function (l) { return l.type === type && legWalk(l).estimated; }); }
  // The goal: distance outside the Metro (walking and tuk), Google-measured where known.
  function journeyOff(j) { return legsDist(j, 'walk') + legsDist(j, 'tuk'); }

  // Fare first (the number people compare), then changes and walking, each its own item.
  function facts(j) {
    var walk = legsDist(j, 'walk'), tuk = legsDist(j, 'tuk');
    var walkT = (estimatedAny(j, 'walk') ? '~' : '') + fmtDist(walk), tukT = (estimatedAny(j, 'tuk') ? '~' : '') + fmtDist(tuk);
    var out = [];
    if (j.direct) return h('div', { class: 'facts' }, h('span', { class: 'fact strong', text: t('facts.walkWhole', { dist: walkT }) }));
    var fare = journeyFare(j);
    if (fare != null) out.push(h('span', { class: 'fare', text: fmtFare(fare) }));
    out.push(h('span', { class: 'fact', text: j.transfers ? t('facts.changes', { n: j.transfers }) : t('facts.noChange') }));
    if (walk >= 5) out.push(h('span', { class: 'fact', text: t('facts.walk', { dist: walkT }) }));
    if (tuk) out.push(h('span', { class: 'fact', text: t('facts.tuk', { dist: tukT }) }));
    return h('div', { class: 'facts' }, out);
  }
  function factsText(j) { return [].map.call(facts(j).children, function (c) { return c.textContent; }).join(', '); }

  function firstBusLeg(j) { return j.legs.filter(function (l) { return l.type === 'bus'; })[0] || null; }

  /* What's shown here is measured: how far the tracked buses
   * heading your way are from your stop, along their route, from their latest reported positions
   * (read every 20 s). A bus that has stopped for 5 minutes isn't the "next bus". */
  function nextBuses(leg, want) {
    var k = leg.patternKey.split(':'), d = net.routes[k[0]].dirs[k[1]];
    var list = busesTo(k[0], k[1], d.stops.indexOf(leg.board));
    var moving = list.filter(function (x) { return !x.waiting && !x.stopped; });
    return {
      list: list, from: stopName(d.stops[0]),
      moving: moving.filter(function (x) { return x.bus.bus_id === want; })[0] || moving[0] || null,
      stopped: list.filter(function (x) { return x.stopped; })[0] || null,
      waiting: list.filter(function (x) { return x.waiting; })[0] || null
    };
  }

  // No bus tracked anywhere: none reporting, or no live feed. Said once (liveNote), not on every bus.
  function noBuses() { return !live.count || !live.buses; }
  // Then times come from the timetable, once it's in; without that either, there are none.
  function fromTimetable() { return noBuses() && (!!live.off || live.count === 0) && TT.ready(); }
  function noTimes() { return noBuses() && !fromTimetable(); }
  function liveNote() {
    if (!live.off && live.count !== 0) return null;   // buses are tracked, or the first read isn't in yet
    return h('div', { class: 'live-note' }, icon('cloud_off'), t((fromTimetable() ? 'live.timetable.' : 'live.status.') + (live.off === 'error' ? 'off' : 'none')));
  }

  // Is a tracked bus heading to the stop where you'd get on (moving, stopped or waiting at the first
  // stop)? null when no bus is tracked anywhere.
  function legTracked(leg) {
    if (noBuses()) return null;
    return nextBuses(leg).list.length > 0;
  }

  // One bus leg's live line (null when no bus is tracked anywhere). cls 'ok' = from a tracked bus,
  // 'none' = none of them is coming.
  // reach = when you'd be at this stop, if none of the buses coming to it can be caught.
  function legLive(leg, want, board, reach) {
    if (noBuses()) return null;
    if (reach != null) {
      var gone = nextBuses(leg).moving, R = legRange(leg);
      return { cls: 'none', text: gone ? t('live.before', { route: leg.routeId, time: clock(busMins(R.route, R.dir, Math.max(0, gone.bus.along), R.boardAt)), you: clock(reach) })
        : t(stepsOf({ legs: [leg] })[0].over ? 'leave.over' : 'live.noneComing', { route: leg.routeId }) };
    }
    // Your bus hasn't set off: say when it's due to.
    if (board && board.bus && board.bus.leaves != null) {
      var from = stopName(net.routes[leg.routeId].dirs[leg.patternKey.split(':')[1]].stops[0]);
      return { cls: 'none', text: t('live.leaves', { stop: from, time: clock(board.bus.leaves) }) };
    }
    var nb = nextBuses(leg, want), b = nb.moving, yours = b && want && b.bus.bus_id === want;
    if (b && b.gap <= 30) return { cls: 'ok', text: t(yours ? 'live.yoursAtStop' : 'live.atStop') };
    if (b) {
      return { cls: 'ok', text: t(yours ? 'live.yoursAway' : 'live.away', { dist: fmtDist(b.gap), stops: t('stops', { n: b.stops }) }) };
    }
    if (nb.stopped) return { cls: 'none', text: tidy(t('live.stopped', { time: stillFor(nb.stopped.bus), dist: fmtDist(nb.stopped.gap) })) };
    if (nb.waiting) return { cls: 'none', text: tidy(t('live.waiting', { stop: nb.from, time: stillFor(nb.waiting.bus), dist: fmtDist(nb.waiting.gap) })) };
    return { cls: 'none', text: t('live.noneComing') };
  }

  /* ---------- when to leave ----------
   * Where each bus is comes from Lanka Metro; how fast the road is moving comes from Google. A bus is
   * slower than the cars around it, so its time is Google's driving time × pace(), plus BUS.stop
   * seconds for each stop on the way. Both were fitted to real buses. The choosing
   * is in timing.js. */
  // Measured against real buses. Evening rush (29 Dec 2026, 6:25-7:55 pm, 79 buses): 1.3 leans neither early
  // nor late. Afternoon (30 Dec, 2:38-2:57 pm, 48 buses): 1.3 has them a minute late 5-10 minutes away, and
  // 1.18 fits. Mornings and weekends aren't measured: they get 1.18, as a bus that comes before its time is
  // missed, and one that comes after is only waited for. Between the two the change is gradual.
  var BUS = { drive: [[0, 1.18], [16, 1.18], [18, 1.3], [20, 1.3], [21, 1.18], [24, 1.18]], stop: 2 };
  function pace() {
    var h = (Date.now() / 3600000 + 5.5) % 24, d = BUS.drive, i = 1;   // the hour in Colombo
    while (h > d[i][0]) i++;
    return d[i - 1][1] + (d[i][1] - d[i - 1][1]) * (h - d[i - 1][0]) / (d[i][0] - d[i - 1][0]);
  }
  // Until a route's traffic is in: between its speeds on the afternoon of 30 Dec and the evening of 29 Dec 2026.
  var ROUTE_KMH = { CM01: 14.6, CM02: 14.1, CM03: 15.9, CM04: 17.2, CM05: 16.4, CM08: 17.5, CM09: 16.6, SPR1: 21 }, ANY_KMH = 16;

  function busMins(routeId, dir, from, to) {
    var g = dirGeom(routeId, dir), sec = GR.driveSecs(routeId + ':' + dir, from, to);
    if (sec == null) return (to - from) / 1000 / (ROUTE_KMH[routeId] || ANY_KMH) * 60;
    var stops = g.stopAt.filter(function (a) { return a > from + 15 && a < to - 15; }).length;
    return (sec * pace() + stops * BUS.stop) / 60;
  }

  // Buses that haven't left the first stop yet, by the timetable: { id, eta at your stop, leaves }.
  // null when the timetable isn't in.
  function yetToLeave(R) {
    var now = Date.now(), run = busMins(R.route, R.dir, 0, R.boardAt);
    var list = TT.toLeave(R.route, R.dir, live.buses || [], function (b) {
      var g = dirGeom(b.dir.route.id, b.dir.key);
      return busMins(b.dir.route.id, b.dir.key, Math.max(0, b.along), g.stopAt[g.stopAt.length - 1]);
    }, now);
    return list && list.map(function (x) {
      return { id: x.bus ? x.bus.bus_id : 'due:' + x.due + x.plate, eta: (x.leaves - now) / 60000 + run, leaves: (x.leaves - now) / 60000, due: x.due };
    });
  }

  // The trip as steps for timing.js.
  function stepsOf(j) {
    return j.legs.map(function (leg) {
      if (leg.type !== 'bus') return { type: 'move', min: legMins(leg) };
      var R = legRange(leg), first = R.board === 0, notLeft = false;
      if (fromTimetable()) {
        var now = Date.now(), run = busMins(R.route, R.dir, 0, R.boardAt), all = TT.byStart(R.route, R.dir, run, now);
        // Being this early catches about 9 in 10 of them.
        return { type: 'bus', ride: busMins(R.route, R.dir, R.boardAt, R.alightAt), notLeft: false, over: !!all && !TT.anyLeft(R.route, R.dir), buses: (all || []).map(function (x) {
          return { id: 'due:' + x.due + x.plate, eta: (x.at - now) / 60000, spare: Math.min(11, 2 + 0.16 * run) };
        }) };
      }
      // At the first stop of a route, or waiting there: when it sets off isn't published.
      var buses = nextBuses(leg).list.filter(function (x) {
        var idle = x.waiting || (first && x.bus.atStart);
        if (idle) notLeft = true;
        return !idle && !x.stopped;
      }).map(function (x) { return { id: x.bus.bus_id, eta: busMins(R.route, R.dir, Math.max(0, x.bus.along), R.boardAt) }; });
      var due = yetToLeave(R);
      if (due) { buses = buses.concat(due).sort(function (a, b) { return a.eta - b.eta; }); notLeft = false; }
      return { type: 'bus', ride: busMins(R.route, R.dir, R.boardAt, R.alightAt), buses: buses, notLeft: notLeft, over: !!due && !TT.anyLeft(R.route, R.dir) };
    });
  }
  // By the timetable a change needs more to spare before it's safe.
  function spare() { return fromTimetable() ? { tight: [4, 0.1, 8] } : null; }
  function waysFor(j) { return !j || j.direct || noTimes() ? [] : window.Timing.plan(stepsOf(j), spare()); }
  // The way shown: around the bus you picked if you can still catch it, else the best.
  function wayFor(j, ways) {
    ways = ways || waysFor(j);
    return ways.filter(function (w) { return w.firstId === S.follow; })[0] || ways[0] || null;
  }
  // "6:12": no am or pm, since everything shown is within the next hour or two.
  function clock(mins) {
    var d = new Date(Date.now() + mins * 60000);
    return (d.getHours() % 12 || 12) + ':' + ('0' + d.getMinutes()).slice(-2);
  }
  function mins(n) { return t('time.min', { n: Math.max(1, Math.round(n)) }); }

  // Is traffic still being fetched for a bus in this trip? Then its times wait, so they don't jump.
  function trafficPending(j) {
    return j.legs.some(function (l) { return l.type === 'bus' && (GR.trafficPending(l.patternKey) || TT.pending(l.routeId)); });
  }
  // Traffic for the buses in the options on screen (the first four), or in the open trip.
  function needTraffic() {
    var r = S.result;
    if (!r || document.visibilityState !== 'visible') return;
    var js = S.view === 'detail' ? [S.result.journeys[S.sel]] : S.view === 'results' && S.order ? S.order.slice(0, 5).map(function (i) { return S.result.journeys[i]; }) : [];
    var asked = {}, jobs = [];
    js.forEach(function (j) {
      (j ? j.legs : []).forEach(function (l) {
        if (l.type !== 'bus' || asked[l.patternKey]) return;
        asked[l.patternKey] = true;
        var k = l.patternKey.split(':');
        jobs.push(GR.loadTraffic(l.patternKey, dirGeom(k[0], k[1])), TT.load(net.routes[k[0]]));
      });
    });
    // Every route's timetable, to compare the trips by: buses yet to set off, or all of them if none is live.
    if (js.length) window.METRO_DATA.routes.forEach(function (x) { jobs.push(TT.load(x)); });
    var had = js.some(function (j) { return j && trafficPending(j); });
    Promise.all(jobs).then(function (got) {
      if (settle(r)) { updateLiveLines(); needTraffic(); }   // the new options may use other routes
      else if (had || got.some(Boolean)) updateLiveLines();
    });
  }

  // How far apart a route's buses are running now, in minutes: the average gap between the tracked
  // buses moving along it your way (at least three). null if there are too few to say.
  function gapMins(leg) {
    var R = legRange(leg), at = (live.buses || []).filter(function (b) {
      return b.dir && b.dir.route.id === R.route && b.dir.key === R.dir && b.off <= 150 && !b.wrongWay && b.state === 'moving';
    }).map(function (b) { return busMins(R.route, R.dir, 0, b.along); }).sort(function (a, b) { return a - b; });
    return at.length >= 3 ? (at[at.length - 1] - at[0]) / (at.length - 1) : null;
  }

  // The route whose last bus for this trip has gone, by the timetable; '' if the trip can still be done.
  function overBy(j) {
    if (j.direct || noTimes() || trafficPending(j)) return '';
    var steps = stepsOf(j), w = waysFor(j)[0], first = j.legs.indexOf(firstBusLeg(j)), n = w ? w.stop : first;
    if (w && (w.complete || w.why === 'far')) return '';
    return steps[n].over ? j.legs[n].routeId : '';
  }

  // One line for an option: when to leave and when you'd get there, or how far it can be timed.
  function leaveText(j, w) {
    var leave = w.leave < 1 ? t('leave.now') : t('leave.at', { time: clock(w.leave) });
    if (w.complete) return t('leave.arrive', { leave: leave, time: clock(w.arrive) });
    var first = firstBusLeg(j);
    return t('leave.catch', { leave: leave, route: first.routeId, time: clock(w.boards[j.legs.indexOf(first)].at) });
  }
  // A change you could miss: where, what missing it means, and (in the open trip) a safer time to leave.
  function tightNote(j, w, ways) {
    if (!w || !w.complete || !w.tight) return null;
    var n = w.tightAt, stop = stopName(j.legs[n].board), wait = whole(mins(w.waits[n]));
    var head = w.tights.length > 1 ? t('tight.two', { a: stop, b: stopName(j.legs[w.tights[1]].board) })
      : t(w.waits[n] < window.Timing.DEFAULTS.veryTight ? 'tight.very' : 'leave.tight', { stop: stop, wait: wait });
    var safer = (ways || []).filter(function (x) { return x.complete && !x.tight && x.leave < w.leave - 1; }).sort(function (a, b) { return b.leave - a.leave; })[0];
    return { head: head, missed: ifMissed(j, w), safer: safer ? t(safer.leave < 1 ? 'tight.saferNow' : 'tight.safer', { time: clock(safer.leave) }) : '' };
  }
  function whole(s) { return s.replace(/ /g, '\u00a0'); }   // "1 min" stays on one line
  function ifMissed(j, w) {
    var steps = stepsOf(j), n = w.tightAt, s = steps[n], route = j.legs[n].routeId;
    var next = s.buses.filter(function (b) { return b.eta > w.boards[n].at + 0.5; })[0];
    if (!next) return s.over ? t('tight.last', { route: route }) : '';
    var r = window.Timing.onward(steps, n, next.eta + (next.ride != null ? next.ride : s.ride), spare());
    if (r.complete) return t('tight.missed', { time: clock(r.arrive), late: whole(mins(Math.max(1, r.arrive - w.arrive))) });
    return r.why === 'none' && steps[r.stop].over ? t('tight.lost', { route: j.legs[r.stop].routeId }) : t('tight.next', { route: route, time: clock(next.eta) });
  }
  function tightBox(x, withSafer) {
    return x && h('div', { class: 'tight' }, icon('warning'), h('div', { class: 'tight-text' },
      h('div', { class: 'tight-head', text: x.head }), x.missed ? h('div', { text: x.missed }) : null, withSafer && x.safer ? h('div', { text: x.safer }) : null));
  }
  // The change it turns on: how long you'd wait there, or why that can't be said yet.
  function changeText(j, w) {
    if (!j.transfers) return '';
    if (!w.complete) {
      var next = j.legs[w.stop], gap = gapMins(next), soonest = w.why === 'far' ? 0 : fromStart(next);
      if (soonest > w.reach + 2) return t('leave.notBefore', { route: next.routeId, time: clock(soonest) });
      return t(gap ? 'leave.openGap' : 'leave.open', { route: next.routeId, gap: gap && mins(gap) });
    }
    if (j.transfers === 1) return t('leave.wait', { stop: stopName(j.legs[w.waits.length - 1].board), wait: mins(w.wait) });
    return t('leave.waits', { wait: mins(w.wait) });
  }

  // A bus is coming but you can't get to the stop before it, and there's none behind it.
  function missText(j) {
    var first = firstBusLeg(j);
    if (!first || noTimes() || trafficPending(j) || waysFor(j).length) return '';
    return nextBuses(first).moving && legRange(first).board > 0 ? t('leave.miss', { route: first.routeId }) : '';
  }

  // Would this way leave you at a change after its last bus of the day? By the timetable, so false if that isn't in.
  function stranded(j, x) { return !x.complete && x.why === 'none' && !!stepsOf(j)[x.stop].over; }
  // At the top of the directions: when to leave, and the other buses you could take instead.
  function leaveCard(j) {
    if (j.direct || noTimes()) return null;
    if (trafficPending(j)) return h('div', { class: 'leave-card' }, icon('schedule'), h('div', { class: 'leave-main' }, h('div', { class: 'leave-sub', text: t('leave.working') })));
    var ways = waysFor(j), w = wayFor(j, ways), over = overBy(j);
    if (over) return h('div', { class: 'leave-card over' }, icon('schedule'), h('div', { class: 'leave-main' },
      h('div', { class: 'leave-big', text: t('leave.notToday') }), h('div', { class: 'leave-sub', text: t('leave.over', { route: over }) })));
    if (!w) return h('div', { class: 'leave-card' }, icon('schedule'), h('div', { class: 'leave-main' }, h('div', { class: 'leave-sub', text: missText(j) || t(stepsOf(j).filter(function (s) { return s.type === 'bus'; })[0].notLeft ? 'leave.firstNotLeft' : 'leave.nothing') })));
    var change = changeText(j, w), others = ways.filter(function (x) { return x !== w && !stranded(j, x); }).slice(0, 3);
    return h('div', { class: 'leave-card' }, icon('schedule'), h('div', { class: 'leave-main' },
      h('div', { class: 'leave-big', text: w.leave < 1 ? t('leave.now') : t('leave.at', { time: clock(w.leave) }) }),
      h('div', { class: 'leave-sub', text: w.complete ? t('leave.sub', { time: clock(w.arrive), total: mins(w.arrive - w.leave) }) : t('leave.subCatch', { route: firstBusLeg(j).routeId, time: clock(w.boards[j.legs.indexOf(firstBusLeg(j))].at) }) }),
      w.rush ? h('div', { class: 'leave-warn', text: t('leave.rush') }) : null,
      w.tight && w.complete ? tightBox(tightNote(j, w, ways), true) : change ? h('div', { class: !w.complete ? 'leave-warn' : 'leave-sub', text: change }) : null,
      others.length ? h('div', { class: 'leave-others' }, h('span', { text: t('leave.others') }), others.map(function (x) {
        return h('button', { class: 'chip-btn', type: 'button', onClick: function () { S.follow = x.firstId; renderPanel(); refreshMap({ keepView: true }); } },
          t(x.complete ? 'leave.other' : 'leave.otherOpen', { leave: x.leave < 1 ? t('leave.nowShort') : clock(x.leave), time: x.complete ? clock(x.arrive) : '' }));
      })) : null));
  }

  // The bus followed on the map: the one you picked if it's still coming, else the nearest moving one.
  function followedBus(j) {
    var all = [];
    j.legs.forEach(function (l) { if (l.type === 'bus') all = all.concat(nextBuses(l).list); });
    if (S.follow && all.some(function (x) { return x.bus.bus_id === S.follow; })) return S.follow;
    var way = wayFor(j);
    if (way && way.firstId) return way.firstId;
    var first = firstBusLeg(j), nb = first && nextBuses(first);
    return nb && nb.moving ? nb.moving.bus.bus_id : null;
  }

  /* ---------- where the bus is among the stops ---------- */

  // The last stop a bus has passed on its route direction, and the stop it's at (within 30 m), or -1.
  function busPlace(b, routeId, dir) {
    var g = dirGeom(routeId, dir), last = -1;
    g.stopAt.forEach(function (a, i) { if (a <= b.along + 15) last = i; });
    return { last: last, at: last >= 0 && b.along - g.stopAt[last] <= 30 ? last : -1 };
  }
  function placeText(b, routeId, dir, key) {
    var st = net.routes[routeId].dirs[dir].stops, p = busPlace(b, routeId, dir);
    if (p.at >= 0 || p.last >= st.length - 1) return t(key + 'At', { stop: stopName(st[Math.max(p.at, p.last)]) });
    if (p.last < 0) return t(key + 'At', { stop: stopName(st[0]) });
    return t(key + 'Between', { a: stopName(st[p.last]), b: stopName(st[p.last + 1]) });
  }
  function busMark(color) {
    return h('span', { class: 'bus-mark', 'aria-hidden': 'true', style: 'background:' + color + ';color:' + textOn(color) }, icon('directions_bus'));
  }
  function toggler(id, list) {
    return function (e) {
      var btn = e.currentTarget, open = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', String(!open));
      list.hidden = open;
      S.open[id] = !open;
    };
  }

  // Bus legs of the open trip, keyed by option and leg, so a new search or option starts afresh.
  function legKey(idx) { return S.sel + ':' + idx; }
  function legRange(leg) {
    var k = leg.patternKey.split(':'), d = net.routes[k[0]].dirs[k[1]], g = dirGeom(k[0], k[1]);
    var bi = d.stops.indexOf(leg.board), ai = bi;
    while (ai < d.stops.length - 1 && d.stops[ai] !== leg.alight) ai++;
    return { route: k[0], dir: k[1], d: d, g: g, board: bi, alight: ai, boardAt: g.stopAt[bi], alightAt: g.stopAt[ai] };
  }

  // On the bus: once the bus you were waiting for reaches your stop and leaves, you're probably on it,
  // so the trip follows that bus until it gets to the stop where you get off. "Not on this bus?" undoes it.
  function rideBus(leg, key) {
    var s = S.me[key];
    if (s && s.on && s.along != null) return { bus_id: S.ride[key] || null, along: s.along, me: true };
    if (s && s.done) return null;
    var R = legRange(leg);
    function onRide(id) {
      var b = (live.buses || []).filter(function (x) { return x.bus_id === id; })[0];
      return b && b.dir && b.dir.route.id === R.route && b.dir.key === R.dir && !b.wrongWay && b.off <= 150 &&
        b.along > R.boardAt + 30 && b.along <= R.alightAt + 60 ? b : null;
    }
    var w = S.watch[key];
    if (!S.ride[key] && w && w.gap <= 400 && w.id !== S.notOn[key] && onRide(w.id)) S.ride[key] = w.id;
    var b = S.ride[key] ? onRide(S.ride[key]) : null;
    if (S.ride[key] && !b && live.buses) delete S.ride[key];   // past your stop, or no longer reporting (once the feed is in)
    return b;
  }
  function rideLive(leg, b) {
    var R = legRange(leg), left = R.g.stopAt.filter(function (a, i) { return i > R.board && i <= R.alight && a > b.along + 15; }).length;
    var stop = stopName(leg.alight);
    if (left <= 0 || R.alightAt - b.along < 60) return { cls: 'ok', text: t('ride.getOff', { stop: stop }) };
    if (left === 1) return { cls: 'ok', text: t('ride.nextStop', { stop: stop }) };
    return { cls: 'ok', text: t('ride.status', { stops: t('stops', { n: left }), stop: stop }) };
  }

  // While you wait: the stops the bus is passing on its way to yours, passed ones ticked.
  function approachBlock(leg, idx, defOpen, want) {
    var x = nextBuses(leg, want).moving;
    if (!x || x.gap <= 30) return null;
    var R = legRange(leg), p = busPlace(x.bus, R.route, R.dir), id = 'ap-' + legKey(idx);
    var open = S.open[id] != null ? S.open[id] : defOpen, rows = [];
    for (var i = Math.max(0, p.last - 1); i <= R.board; i++) {
      var name = stopName(R.d.stops[i]);
      if (i === p.at) rows.push(h('li', { class: 'bus-here' }, busMark(leg.color), h('span', { text: t('prog.busAt', { stop: name }) })));
      else if (i <= p.last) rows.push(h('li', { class: 'passed' }, icon('check'), h('span', { text: name })));
      else rows.push(h('li', { class: i === R.board ? 'yours' : null }, h('span', { class: 'o', 'aria-hidden': 'true' }), h('span', { text: name }),
        i === R.board ? h('span', { class: 'note', text: t('prog.youGetOn') }) : null));
      if (i === p.last && p.at !== i) rows.push(h('li', { class: 'bus-here' }, busMark(leg.color), h('span', { text: t('prog.busHere') })));
    }
    var list = h('ul', { class: 'progress', id: id, hidden: !open }, rows);
    return [h('button', { class: 'text-btn', type: 'button', 'aria-expanded': String(open), 'aria-controls': id, onClick: toggler(id, list) },
      icon('expand_more'), placeText(x.bus, R.route, R.dir, 'prog.place')), list];
  }

  function footLine() {
    // Short on purpose: how times are worked out is in About.
    return h('div', { class: 'footnote' }, t('foot.short', { date: asAt() }), ' ',
      h('a', { href: OFFICIAL_MAP, target: '_blank', rel: 'noopener' }, t('foot.officialMap')), ' ',
      h('a', { href: '#', onClick: function (e) { e.preventDefault(); openAbout(); } }, t('foot.about')));
  }

  /* ---------- results ---------- */

  function renderResults() {
    var r = S.result;
    if (S.orderOf !== r) { orderOptions(r); S.sel = S.order.length ? S.order[0] : -1; }
    var tags = tagsFor(r);
    var metroHelps = r.journeys.some(function (x) { return !x.direct; });
    append(body, h('div', { class: 'list-head' },
      h('div', { class: 'lh-text' },
        h('div', { class: 'lh-title', text: t('results.title', { from: pointName(r.from), to: pointName(r.to) }) }),
        S.order.length ? h('div', { class: 'lh-sub', text: t(!metroHelps ? 'results.noHelp' : noTimes() ? 'results.sorted' : 'results.best') }) : null),
      saveButton(r.journeys[S.order[0]])));
    if (metroHelps) append(body, liveNote());
    // Every way without a tuk has had its last bus: say so once, at the top.
    var plain = r.journeys.filter(function (j) { return !j.direct && !usesTuk(j); });
    if (plain.length && !plain.some(function (j) { return !overBy(j); })) {
      append(body, h('div', { class: 'live-note' }, icon('schedule'),
        t(r.journeys.some(function (j) { return usesTuk(j) && !overBy(j) && timed(j); }) ? 'results.overTuk' : 'results.over')));
    }
    if (!S.order.length) append(body, h('div', { class: 'empty' }, icon('directions_bus'), h('p', { text: t('results.noHelp') })));
    S.order.forEach(function (i, pos) {
      var j = r.journeys[i], first = firstBusLeg(j);
      var way = first && !trafficPending(j) ? wayFor(j) : null;
      var lv = first ? legLive(first, way && way.firstId, way && way.boards[j.legs.indexOf(first)]) : null;
      var over = first ? overBy(j) : '';
      var leave = way && !over ? leaveText(j, way) : '', change = over ? t('leave.over', { route: over }) : way ? changeText(j, way) : missText(j);
      if (over) lv = null;
      var tight = over ? null : tightNote(j, way);
      if (tight) change = [tight.head, tight.missed].filter(Boolean).join('. ');
      // The first bus has its own live line; later ones are only mentioned when nothing is coming.
      var later = j.legs.filter(function (l) { return l.type === 'bus' && l !== first && legTracked(l) === false; })
        .map(function (l) { return l.routeId; }).filter(function (id, k, a) { return a.indexOf(id) === k; });
      var laterText = later.length && !over ? t('results.untracked', { routes: later.join(', ') }) : '';
      var card = h('button', {
        class: 'opt', type: 'button', 'aria-current': String(i === S.sel),
        'aria-label': t('results.option', { n: pos + 1 }) + ': ' + (tags[i] ? tags[i].join(', ') + '. ' : '') + factsText(j) + '. ' + stripLabel(j) +
          (first ? '. ' + t('results.boardAt', { stop: stopName(first.board) }) : '') + (leave ? '. ' + leave : '') + (change ? '. ' + change : '') + (lv ? '. ' + lv.text : '') + (laterText ? '. ' + laterText : ''),
        onClick: function () {
          track('option-opened', { rank: pos + 1, buses: j.direct ? 0 : j.transfers + 1, direct: !!j.direct });
          S.sel = i; S.view = 'detail'; S.depLeg = null; S.follow = null; renderPanel(); refreshMap(); setSheet('peek'); body.scrollTop = 0; needTraffic();
        },
        onMouseenter: function () { if (!mobileMQ.matches && G.ok) refreshMap({ preview: i, keepView: true }); },
        onFocus: function () { if (!mobileMQ.matches && G.ok) refreshMap({ preview: i, keepView: true }); }
      },
        tags[i] ? h('div', { class: 'opt-tags', text: tags[i].join(' · ') }) : null,
        facts(j),
        routeStrip(j, over ? null : way),
        leave ? h('div', { class: 'opt-leave' }, icon('schedule'), h('span', { text: leave })) : null,
        tight ? tightBox(tight) : change ? h('div', { class: 'opt-change' + (!way || !way.complete ? ' warn' : ''), text: change }) : null,
        first ? h('div', { class: 'opt-board', text: t('results.boardAt', { stop: stopName(first.board) }) }) : null,
        lv ? liveLine(lv, null, i === S.sel) : null,
        laterText ? liveLine({ cls: 'none', text: laterText }) : null);
      body.appendChild(card);
    });
    body.onmouseleave = function () { if (!mobileMQ.matches && S.view === 'results') refreshMap({ keepView: true }); };
    append(body, footLine());
  }

  // Poles of one halt (a shared shelter) count as the same stop: you wait there for the next bus.
  function samePole(a, b) {
    if (!a || !b) return false;
    var A = net.stops[a], B = net.stops[b];
    return a === b || (A.halt && A.halt === B.halt) || MP.haversine(A, B) < 5;
  }

  // Google Maps directions from a to b (a free link, not an API call). Six decimals is about 10 cm.
  function gmapsUrl(a, b, mode) {
    function ll(p) { return +p.lat.toFixed(6) + ',' + +p.lng.toFixed(6); }
    return 'https://www.google.com/maps/dir/?api=1&origin=' + ll(a) + '&destination=' + ll(b) + '&travelmode=' + mode;
  }

  function backBtn(label, onClick) {
    return h('button', { class: 'icon-btn', type: 'button', 'aria-label': label, onClick: onClick }, icon('arrow_back'));
  }

  /* ---------- trip detail ----------
   * Step by step: stops in bold, walks and rides in short lines, each bus with how far the next one
   * is (live). Tapping a bus line opens all the buses heading to that stop. */
  function renderDetail() {
    var j = S.result.journeys[S.sel];
    live.highlight = followedBus(j);
    highlightBus();
    if (S.depLeg != null && j.legs[S.depLeg]) return renderDepartures(j, j.legs[S.depLeg]);

    append(body, h('div', { class: 'detail-head' },
      backBtn(t('detail.back'), function () { S.view = 'results'; renderPanel(); refreshMap(); }),
      h('div', { class: 'dh-text' }, facts(j)),
      h('div', { class: 'dh-actions' }, saveButton(j)),
      routeStrip(j, detailTimes(j).way)));
    append(body, meCard(j));
    var firstBus = firstBusLeg(j), timed = detailTimes(j), way = timed.way, over = timed.riding ? '' : overBy(j);
    if (firstBus) append(body, liveNote());
    if (!timed.riding) append(body, leaveCard(j));

    var tl = h('ol', { class: 'timeline' });
    function node(name, opts) {
      opts = opts || {};
      tl.appendChild(h('li', { class: 'tl tl-node' + (opts.cls ? ' ' + opts.cls : ''), style: opts.color ? '--c:' + opts.color : null },
        h('div', { class: 'tl-rail' }),
        h('div', { class: 'tl-body' }, h('div', { class: 'tl-name', text: name }), opts.meta ? h('div', { class: 'tl-meta', text: opts.meta }) : null)));
    }
    function seg(cls, color, content) {
      tl.appendChild(h('li', { class: 'tl tl-seg ' + cls, style: color ? '--c:' + color : null },
        h('div', { class: 'tl-rail' }), h('div', { class: 'tl-body' }, content)));
    }
    function viaNote(p, toward) {
      if (!p.via) return null;
      var stop = net.stops[p.via.stop] ? stopName(p.via.stop) : p.via.stop;   // older saves kept the name
      return t('detail.via', { stop: stop });
    }

    // Starting or ending at a stop you named: that stop is already the first or last one on the list.
    var last = j.legs.length - 1, fromStop = S.result.from.station && j.legs[0].type === 'bus', toStop = S.result.to.station && j.legs[last].type === 'bus';
    node(pointName(S.result.from), { cls: 'end', meta: viaNote(S.result.from, 'to') });
    var lastNodeStop = fromStop ? j.legs[0].board : null, riding = null;
    j.legs.forEach(function (leg, idx) {
      if (leg.type === 'walk' || leg.type === 'tuk') {
        // Time and distance from Google's real route; the turn-by-turn way is a link to Google Maps.
        var tuk = leg.type === 'tuk', mode = tuk ? 'driving' : 'walking';
        seg(leg.type, null, h('div', { class: 'walk-row' },
          icon(tuk ? 'local_taxi' : 'directions_walk'),
          h('span', { class: 'walk-text', text: t(tuk ? 'detail.tukFor' : 'detail.walkFor', { time: mins(legMins(leg)), dist: (legWalk(leg).estimated ? '~' : '') + fmtDist(legWalk(leg).m) }) }),
          h('a', { class: 'chip-btn maps-link', href: gmapsUrl(leg.from, leg.to, mode), target: '_blank', rel: 'noopener',
            onClick: function () { track('maps-link', { mode: mode }); },
            'aria-label': t(tuk ? 'detail.drivingLink' : 'detail.walkingLink') }, t('detail.openMaps'), icon('open_in_new'))));
        lastNodeStop = null;
        return;
      }
      // A change at the same shelter: the stop is already on the list.
      if (!samePole(lastNodeStop, leg.board)) node(stopName(leg.board), { color: leg.color });
      var key = legKey(idx), ride = rideBus(leg, key);
      if (ride) riding = riding || ride.bus_id;
      else { var nx = nextBuses(leg, wantAt(idx)).moving; S.watch[key] = nx ? { id: nx.bus.bus_id, gap: nx.gap } : null; }
      // The bus this trip gets stuck at, if any: buses after it aren't "next", so nothing live is said of them.
      var stopAt = way ? (way.complete ? null : way.stop) : over ? j.legs.indexOf(firstBus) : null, stuck = way && stopAt === idx ? way.reach : null;
      var ls = ride ? rideLive(leg, ride) : stopAt != null && idx > stopAt ? { cls: 'none', text: t('live.after') }
        : !way && stopAt === idx ? { cls: 'none', text: t('leave.over', { route: over }) } : legLive(leg, wantAt(idx), way && way.boards[idx], stuck);
      var bt = way && way.boards[idx], when = !bt ? '' : ride ? t('time.getOff', { time: clock(bt.off) })
        : bt.ready != null ? t('time.change', { time: clock(bt.at), wait: mins(bt.at - bt.ready) }) : t('time.bus', { time: clock(bt.at) });
      var tightHere = !ride && way && way.complete && !!way.tights && way.tights.indexOf(idx) >= 0;
      var n = leg.stopIds.length - 1, mids = leg.stopIds.slice(1, -1), listId = 'mid-' + key;
      var rideText = t('detail.ride', { stops: t('stops', { n: n }), dist: fmtDist(leg.m) });
      // "towards Kadawatha": the bus's direction, so it doesn't read as where the bus is now.
      var towards = leg.loop ? t('route.circular') : t('towards', { to: legTo(leg) });
      // On the bus, the stops of your ride tick off as it passes them (open unless you close it).
      var midOpen = ride ? S.open[listId] !== false : !!S.open[listId];
      var R = legRange(leg), rows = [], ri = R.board;
      if (ride && mids.length && R.g.stopAt[R.board + 1] > ride.along + 15) {
        rows.push(h('li', { class: 'bus-here' }, busMark(leg.color), h('span', { text: t('ride.busHere') })));
      }
      mids.forEach(function (id) {
        while (ri < R.d.stops.length - 1 && R.d.stops[++ri] !== id) { }
        var passed = ride && R.g.stopAt[ri] <= ride.along + 15, here = ride && passed && ride.along - R.g.stopAt[ri] <= 30;
        if (here) rows.push(h('li', { class: 'bus-here' }, busMark(leg.color), h('span', { text: t('ride.busAt', { stop: stopName(id) }) })));
        else rows.push(h('li', { class: passed ? 'passed' : null }, passed ? icon('check') : null, h('span', { text: stopName(id) })));
        var nextAt = R.g.stopAt[Math.min(ri + 1, R.alight)];
        if (ride && passed && !here && ride.along + 15 < nextAt) rows.push(h('li', { class: 'bus-here' }, busMark(leg.color), h('span', { text: t('ride.busHere') })));
      });
      if (ride && !mids.length) rows.push(h('li', { class: 'bus-here' }, busMark(leg.color), h('span', { text: t('ride.busHere') })));
      var midList = h('ul', { class: 'mid-stops', id: listId, hidden: !midOpen }, rows);
      var line = h('span', { class: 'tl-line' }, badge(leg.routeId, { lg: true, bus: true }), h('span', { class: 'towards', text: towards }));
      seg('bus', leg.color, [
        !ls ? h('div', { class: 'line-plain' }, line,
          when ? h('span', { class: 'bus-when' + (tightHere ? ' warn' : '') }, tightHere ? icon('warning') : null, when) : null,
          when ? liveLine({ cls: 'none', text: t('live.timetable.bus') }) : null) : h('button', {
          class: 'line-btn', type: 'button', 'aria-label': t('detail.lineAria', { route: leg.routeId, to: leg.loop ? t('route.circular') : legTo(leg), live: ls.text }),
          onClick: function () { track('bus-list-opened', { route: leg.routeId }); S.depLeg = idx; renderPanel(); body.scrollTop = 0; }
        },
          line,
          when ? h('span', { class: 'bus-when' + (tightHere ? ' warn' : '') }, tightHere ? icon('warning') : null, when) : null,
          liveLine(ls, icon('chevron_right'), ride ? true : leg === firstBus && !riding)),
        ride ? h('button', {
          class: 'text-btn not-on', type: 'button',
          onClick: function () {
            if (S.me[key]) { S.me[key].on = false; S.me[key].no = true; }
            S.notOn[key] = S.ride[key]; delete S.ride[key]; renderPanel();
          }
        }, t('ride.notOn')) : (way && way.boards[idx] && way.boards[idx].bus && way.boards[idx].bus.leaves != null) || (stopAt != null && idx >= stopAt) ? null : approachBlock(leg, idx, leg === firstBus, wantAt(idx)),
        rows.length ? h('button', {
          class: 'text-btn', type: 'button', 'aria-expanded': String(midOpen), 'aria-controls': listId, onClick: toggler(listId, midList)
        }, icon('expand_more'), rideText) : h('div', { class: 'ride-text', text: rideText }),
        rows.length ? midList : null
      ]);
      if (!(toStop && idx === last)) node(stopName(leg.alight), { color: leg.color, meta: bt && !ride ? t('time.about', { time: clock(bt.off) }) : null });
      lastNodeStop = leg.alight;
    });
    node(pointName(S.result.to), { cls: 'dest', meta: [way && way.complete ? t('time.about', { time: clock(way.arrive) }) : null, viaNote(S.result.to, 'from')].filter(Boolean).join(', ') || null });
    function wantAt(i) { var b = way && way.boards[i]; return b && b.id; }
    if (riding) { live.highlight = riding; highlightBus(); showBusesFor(); }   // ring the bus you're on
    // Each stop carries the line that leaves it down to its row's end, so lines join stop to stop.
    [].forEach.call(tl.children, function (li) {
      var nx = li.nextElementSibling;
      if (!li.classList.contains('tl-node') || !nx || !nx.classList.contains('tl-seg')) return;
      li.classList.add(nx.classList.contains('bus') ? 'down-bus' : nx.classList.contains('tuk') ? 'down-tuk' : 'down-walk');
      if (nx.style.getPropertyValue('--c')) li.style.setProperty('--d', nx.style.getPropertyValue('--c'));
    });
    body.appendChild(tl);
    append(body, footLine());
  }

  // Times for the open trip: from before you leave, or from the bus you're on.
  function detailTimes(j) {
    if (j.direct || noTimes() || trafficPending(j)) return { way: null, riding: false };
    for (var i = j.legs.length - 1; i >= 0; i--) {
      if (j.legs[i].type !== 'bus') continue;
      var on = rideBus(j.legs[i], legKey(i));
      if (!on) continue;
      var R = legRange(j.legs[i]);
      return { riding: true, way: window.Timing.onward(stepsOf(j), i, busMins(R.route, R.dir, on.along, Math.max(on.along, R.alightAt))) };
    }
    return { riding: false, way: wayFor(j) };
  }

  // Every tracked bus heading to this stop of the trip, nearest first, with how far it is.
  // Tapping one follows it on the map.
  function renderDepartures(j, leg) {
    var nb = nextBuses(leg), followed = live.highlight;
    append(body, h('div', { class: 'detail-head' },
      backBtn(t('dep.back'), function () { S.depLeg = null; renderPanel(); }),
      h('div', { class: 'dh-text' },
        h('div', { class: 'tl-line' }, badge(leg.routeId, { lg: true, bus: true }),
          h('span', { class: 'dep-to', text: leg.loop ? t('route.circular') : t('towards', { to: legTo(leg) }) })),
        h('div', { class: 'dh-sub', text: t('dep.at', { stop: stopName(leg.board) }) }))));
    if (live.count == null || !live.buses) { append(body, h('div', { class: 'dep-note', text: t('dep.unavailable') })); return; }
    if (!nb.list.length) append(body, h('div', { class: 'dep-note', text: t('dep.none', { route: leg.routeId }) }));
    var ul = h('ul', { class: 'dep-list' }), at = legRange(leg);
    nb.list.forEach(function (x) {
      var when = x.gap <= 30 ? t('dep.atStop') : x.stopped ? tidy(t('dep.stopped', { time: stillFor(x.bus) }))
        : t('dep.awayAt', { dist: fmtDist(x.gap), time: clock(busMins(at.route, at.dir, Math.max(0, x.bus.along), at.boardAt)) });
      var main = x.waiting ? h('div', { class: 'dep-when', text: tidy(t('dep.waiting', { stop: nb.from, time: stillFor(x.bus) })) })
        : h('div', { class: 'dep-when live' + (x.stopped ? '' : ' ok') }, liveDot(), when);
      var sub = x.waiting ? t('dep.notPublished', { dist: fmtDist(x.gap) })
        : x.stopped ? t('dep.stoppedSub', { dist: fmtDist(x.gap), stops: t('stops', { n: x.stops }) })
          : t('dep.stopsBefore', { stops: t('stops', { n: x.stops }) });
      var isF = x.bus.bus_id === followed;
      ul.appendChild(h('li', null, h('button', {
        type: 'button', class: 'dep-row' + (isF ? ' picked' : ''), 'aria-pressed': String(isF),
        onClick: function () { S.follow = x.bus.bus_id; S.depLeg = null; renderPanel(); body.scrollTop = 0; }
      }, h('div', { class: 'dep-main' }, main, h('div', { class: 'dep-sub', text: sub })),
        isF ? h('div', { class: 'dep-right' }, icon('check'), t('dep.onMap')) : null)));
    });
    body.appendChild(ul);
    append(body, h('div', { class: 'dep-note', text: t('dep.note') }));
    // Buses already past the stop where you get on, not yet at the one where you get off: if you're
    // on one (you got on before opening the app, or it was refreshed), pick it to follow your ride.
    var R = legRange(leg), key = legKey(S.depLeg);
    var past = (live.buses || []).filter(function (b) {
      return b.dir && b.dir.route.id === R.route && b.dir.key === R.dir && !b.wrongWay && b.off <= 150 &&
        b.along > R.boardAt + 30 && b.along < R.alightAt - 30;
    }).sort(function (a, b) { return a.along - b.along; });
    if (!past.length) return;
    append(body, h('div', { class: 'section-head' }, h('h2', { text: t('dep.passedTitle') })));
    var pl = h('ul', { class: 'dep-list' });
    past.forEach(function (b) {
      pl.appendChild(h('li', null, h('div', { class: 'dep-row' },
        h('div', { class: 'dep-main' },
          h('div', { class: 'dep-when live ok' }, liveDot(), t('dep.passedWhen', { dist: fmtDist(b.along - R.boardAt), stop: stopName(leg.board) })),
          h('div', { class: 'dep-sub', text: t('dep.passedSub', { next: stopName(nextStopOf(b)), reg: b.registration_number }) })),
        h('button', {
          class: 'chip-btn', type: 'button',
          onClick: function () {
            track('on-this-bus', { route: R.route });
            delete S.me[key]; delete S.notOn[key];
            S.ride[key] = b.bus_id; S.follow = b.bus_id; S.depLeg = null;
            renderPanel(); refreshMap(); body.scrollTop = 0;
          }
        }, t('dep.onThis')))));
    });
    body.appendChild(pl);
  }

  /* ---------- one route ---------- */

  function renderRoute() {
    var r = net.routes[S.route];
    var dir = r.dirs[S.routeDir] ? S.routeDir : 'fwd', other = dir === 'fwd' ? 'rev' : 'fwd';
    var d = r.dirs[dir], ids = d.stops;
    var m = d.m.reduce(function (a, b) { return a + b; }, 0);
    var sub = t('route.facts', { to: dirTo(r.id, dir), stops: t('stops', { n: ids.length }), dist: fmtDist(m) });
    append(body, [
      h('div', { class: 'detail-head' },
        backBtn(t('common.back'), closeRoute),
        h('div', { class: 'dh-text' },
          h('div', { class: 'tl-line' }, badge(r.id, { lg: true, bus: true }), h('span', { class: 'tl-name', text: routeName(r.id) })),
          h('div', { class: 'dh-sub', text: sub }),
          live.byRoute[r.id] ? h('div', { class: 'live ok' }, liveDot(), t('route.liveNow', { n: live.byRoute[r.id] })) : null)),
      r.dirs[other] ? h('div', { class: 'dir-toggle' }, h('button', {
        class: 'chip-btn', type: 'button',
        onClick: function () { S.routeDir = other; renderPanel(); refreshMap(); }
      }, icon('swap_vert'), t('route.otherDir', { to: dirTo(r.id, other) }))) : null,
      routeBuses(r),
      h('div', { class: 'section-head' }, h('h2', { text: t('route.stopsTitle', { to: dirTo(r.id, dir) }) })),
      h('ol', { class: 'stop-list', style: '--c:' + r.color }, ids.map(function (id) {
        // Other routes stopping within 80 m (either side of the road): where you can change.
        var others = uniqueRoutes(servedNear(net.stops[id], 80)).filter(function (x) { return x !== r.id; });
        return h('li', null, h('div', { class: 'sl-rail' }),
          h('div', null, h('button', {
            type: 'button', onClick: function () {
              if (G.ok) { G.map.panTo(net.stops[id]); if (G.map.getZoom() < 16) G.map.setZoom(16); openStopPopup(id); if (mobileMQ.matches) setSheet('min'); }
            }
          }, stopName(id), others.length ? h('div', { class: 'xfer' }, others.map(function (o) { return badge(o, { sm: true }); })) : null)));
      })),
      asAtLine(t('route.changeHint'))
    ]);
  }

  // Every tracked bus on the route, either direction, with what it's doing. Tap one to see it on the map.
  var STATE_ORDER = ['moving', 'start', 'stopped', 'end', 'depot', 'off'];
  function routeBuses(r) {
    var list = (live.buses || []).filter(function (b) { return routeByLmt[b.route_id].id === r.id; });
    if (!list.length) return null;
    list.sort(function (a, b) {
      return STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || String(a.dir && a.dir.key).localeCompare(String(b.dir && b.dir.key));
    });
    return [
      h('div', { class: 'section-head' }, h('h2', { text: t('route.busesNow') })),
      h('ul', { class: 'dep-list bus-list' }, list.map(function (b) {
        var sub = [b.dir ? t('route.otherDir', { to: dirTo(r.id, b.dir.key) }) : null, b.registration_number,
          b.total_capacity ? t('bus.capacity', { a: b.current_capacity, b: b.total_capacity }) : null].filter(Boolean).join(', ');
        return h('li', null, h('button', { type: 'button', class: 'dep-row bus-row' + (IDLE[b.state] ? ' idle' : ''), onClick: function () { showBusOnMap(b); } },
          busMark(r.color),
          h('div', { class: 'dep-main' }, h('div', { class: 'dep-when', text: (b.bus_id === free.on ? t('route.youOn') + ': ' : '') + busStateText(b) }), h('div', { class: 'dep-sub', text: sub }))));
      }))
    ];
  }
  function showBusOnMap(b) {
    if (!G.ok) return;
    G.map.panTo({ lat: b.lat, lng: b.lng });
    if (G.map.getZoom() < 15) G.map.setZoom(15);
    if (mobileMQ.matches) setSheet('min');
  }

  function openRoute(id, dir) {
    track('route-page', { route: id });
    S.prevView = S.view === 'route' ? S.prevView : S.view;
    S.view = 'route'; S.route = id; S.routeDir = dir || 'fwd';
    renderPanel(); setSheet('peek'); refreshMap();
    body.scrollTop = 0;
  }
  function closeRoute() {
    S.view = S.result && (S.prevView === 'results' || S.prevView === 'detail') ? S.prevView : S.prevView === 'saved' ? 'saved' : 'home';
    S.route = null;
    renderPanel(); refreshMap();
    if (S.view === 'home' && G.ok && !S.from && !S.to) fitToNetwork();
  }

  /* =====================================================================
   * Live bus positions: Lanka Metro's newer feed, read in livefeed.js.
   * Polled every 20 s while the page is visible. Positions only: no arrival times.
   * =================================================================== */

  var live = { markers: {}, count: null, byRoute: {}, buses: null, hist: {}, still: {} };
  var routeByLmt = {}, dirByLmt = {};
  window.METRO_DATA.routes.forEach(function (r) {
    routeByLmt[r.lmtId] = r;
    Object.keys(r.dirs).forEach(function (k) { dirByLmt[r.dirs[k].id] = { route: r, key: k, to: r.dirs[k].to }; });
  });

  function liveStatusText() {
    if (live.off) return t(live.off === 'stale' ? 'live.status.stale' : 'live.status.off');
    if (live.count == null) return t('live.status.unknown');
    if (!live.count) return t('live.status.none');
    return t('live.status.count', { n: live.count });
  }

  async function pollLive() {
    if (document.visibilityState !== 'visible') return;
    // Never ask Lanka Metro's feed more than once every 8 s (searches also trigger a refresh).
    if (live.lastPoll && Date.now() - live.lastPoll < 8000) { updateLiveLines(); return; }
    live.lastPoll = Date.now();
    try {
      var j = await window.LiveFeed.read(), recv = Date.now();
      // Ages are measured on the feed's own clock, so a phone whose clock is off doesn't skew them.
      var now = j && isFinite(j.timestamp) ? j.timestamp : recv;
      // The feed can answer yet say its positions aren't updating ("stale"). That isn't "no buses
      // running", so treat it as unavailable: no bus counts, old markers cleared.
      if (j && j.stale) throw Object.assign(new Error('live feed stale'), { stale: true });
      var buses = j && j.status !== 'off_service' && Array.isArray(j.buses) ? j.buses : [];
      buses = buses.filter(function (b) { return routeByLmt[b.route_id] && now - b.timestamp < 5 * 60 * 1000; });
      live.count = buses.length;
      live.byRoute = {};
      buses.forEach(function (b) {
        var id = routeByLmt[b.route_id].id;
        live.byRoute[id] = (live.byRoute[id] || 0) + 1;
        placeOnRoute(b, now);
        trackStill(b, now);
        b.state = busState(b);
      });
      Object.keys(live.still).forEach(function (id) { if (now - live.still[id].seen > 10 * 60 * 1000) delete live.still[id]; });
      live.buses = buses;
      live.off = null;
      live.lastGood = recv;
      drawLive(buses);
    } catch (e) {
      console.warn(e);
      live.count = null;
      live.buses = null;
      live.off = e.stale ? 'stale' : 'error';
      // One missed read keeps the buses where they were; after a minute they'd mislead, so clear them.
      if (e.stale || Date.now() - (live.lastGood || 0) > 60000) drawLive([]);
    }
    document.querySelectorAll('.live-status').forEach(function (el) { el.textContent = liveStatusText(); });
    updateLiveLines();
    needTraffic();
  }

  function drawLive(buses) {
    if (!G.ok) return;
    var seen = {};
    buses.forEach(function (b) {
      var r = routeByLmt[b.route_id], d = dirByLmt[b.direction_id];
      var title = r.id + (d ? ' ' + t('towards', { to: dirTo(r.id, d.key) }) : '') + ', ' + b.registration_number +
        ', ' + busStateText(b) + (b.total_capacity ? ', ' + t('bus.capacity', { a: b.current_capacity, b: b.total_capacity }) : '');
      seen[b.bus_id] = true;
      var m = live.markers[b.bus_id];
      if (m) {
        m.pos = new google.maps.LatLng(b.lat, b.lng);
        m.div.title = title;
        if (m.div.firstChild) m.div.firstChild.classList.toggle('idle', !!IDLE[b.state]);
        m.draw();
      } else {
        live.markers[b.bus_id] = new HtmlMarker({
          lat: b.lat, lng: b.lng, zIndex: 70, title: title,
          content: h('div', { class: 'live-bus' + (IDLE[b.state] ? ' idle' : ''), style: 'background:' + r.color + ';color:' + textOn(r.color) }, icon('directions_bus')),
          onClick: function () { openRoute(r.id, d ? d.key : 'fwd'); }
        });
      }
    });
    Object.keys(live.markers).forEach(function (id) {
      if (!seen[id]) { live.markers[id].setMap(null); delete live.markers[id]; }
    });
    showBusesFor();
    highlightBus();
  }

  // With a trip on the map, every tracked bus stays on it (one passing you may be useful), but only
  // those heading your way on the trip are at full strength: on one of its routes, in its
  // direction, not yet past the stop where you'd get on, or the bus you're on. The rest are faded.
  function showBusesFor() {
    var j = G.shown, keep = null;
    if (j && live.buses) {
      keep = {};
      j.legs.forEach(function (leg) {
        if (leg.type !== 'bus') return;
        var k = leg.patternKey.split(':'), d = net.routes[k[0]].dirs[k[1]];
        busesTo(k[0], k[1], d.stops.indexOf(leg.board)).forEach(function (x) { keep[x.bus.bus_id] = true; });
      });
      Object.keys(S.ride).forEach(function (k) { keep[S.ride[k]] = true; });   // and the bus you're on
    }
    Object.keys(live.markers).forEach(function (id) {
      var m = live.markers[id];
      m.show(true);
      if (m.div.firstChild) m.div.firstChild.classList.toggle('other', !!keep && !keep[id]);
    });
  }

  // Ring the bus the open directions are planned around, so you can watch it come.
  function highlightBus() {
    Object.keys(live.markers).forEach(function (id) {
      var el = live.markers[id].div.firstChild;
      if (el) el.classList.toggle('planned', S.view === 'detail' && id === live.highlight);
    });
  }

  /* ---------- where each tracked bus is on its route ----------
   * Distances along the route are measured, not estimated. */
  var geomCache = {};

  function dirGeom(routeId, dir) {
    var k = routeId + ':' + dir;
    if (geomCache[k]) return geomCache[k];
    var d = net.routes[routeId].dirs[dir], pts = [], cum = [], stopAt = [0];
    d.poly.forEach(function (p) {
      var seg = MP.decodePolyline(p);
      if (pts.length) seg.shift();
      seg.forEach(function (q) {
        cum.push(pts.length ? cum[cum.length - 1] + MP.haversine(pts[pts.length - 1], q) : 0);
        pts.push(q);
      });
      stopAt.push(cum[cum.length - 1]);
    });
    return (geomCache[k] = { pts: pts, cum: cum, stopAt: stopAt });
  }

  // Every place along the path that p could be: metres along it, and how far p is from it.
  // Usually one; two where the path goes out and back on the same road (CM03 to Apeksha
  // Hospital, CM08 at Piliyandala), since a position alone can't tell "going" from "coming back".
  function alongCands(g, p) {
    var kx = 111320 * Math.cos(p.lat * Math.PI / 180), ky = 110540, hits = [], best = Infinity;
    for (var i = 0; i < g.pts.length - 1; i++) {
      var a = g.pts[i], b = g.pts[i + 1];
      var ax = (a.lng - p.lng) * kx, ay = (a.lat - p.lat) * ky, bx = (b.lng - p.lng) * kx, by = (b.lat - p.lat) * ky;
      var dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
      var t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
      var off = Math.hypot(ax + t * dx, ay + t * dy);
      hits.push({ off: off, along: g.cum[i] + t * (g.cum[i + 1] - g.cum[i]) });
      if (off < best) best = off;
    }
    var out = [];
    hits.forEach(function (x) {
      if (x.off > best + 25) return;
      var last = out[out.length - 1];
      if (last && x.along - last.along < 200) { if (x.off < last.off) out[out.length - 1] = x; }
      else out.push(x);
    });
    return out;
  }

  // Which of those places the bus is at: the one that needs the least movement forward from
  // where it was last seen (at most 60 km/h). Unsettled (seen once, or parked on such a stretch):
  // the place nearer the end of the route, so a "leave by" time errs early, not late.
  // back = how far it went backwards since last seen, on the kindest reading of both positions.
  function pickAlong(g, cands, prev, ts) {
    var pick = cands.length === 1 ? cands[0] : null;
    var prevCands = !prev ? [] : prev.unsure ? alongCands(g, prev) : [prev];
    if (!pick && prev) {
      var reach = Math.max(0, ts - prev.t) / 60000 * 1000 + 100, pairs = [];
      alongCands(g, prev).forEach(function (p) {
        cands.forEach(function (c) { var adv = c.along - p.along; if (adv >= -30 && adv <= reach) pairs.push({ p: p, c: c, adv: Math.abs(adv) }); });
      });
      pairs.sort(function (a, b) { return a.adv - b.adv; });
      var close = pairs.filter(function (x) { return x.adv <= pairs[0].adv + 30; });
      var same = prev.unsure ? [] : close.filter(function (x) { return Math.abs(x.p.along - prev.along) < 30; });
      if (same.length) close = same;
      if (close.length && close.every(function (x) { return Math.abs(x.c.along - close[0].c.along) < 30; })) pick = close[0].c;
    }
    var far = cands[cands.length - 1];
    var r = pick ? { off: pick.off, along: pick.along } : { off: far.off, along: far.along, unsure: true };
    var nowCands = r.unsure ? cands : [r];
    r.back = -Infinity;
    prevCands.forEach(function (p) { nowCands.forEach(function (c) { r.back = r.back === -Infinity ? p.along - c.along : Math.min(r.back, p.along - c.along); }); });
    return r;
  }

  // Waiting to set off: buses stand up to 276 m from their first stop, inside the terminals (measured on
  // 29 Dec 2026 at every terminal in use), so one that near its first stop hasn't gone yet.
  var START_M = 350;
  function placeOnRoute(b, now) {
    var d = dirByLmt[b.direction_id];
    if (!d) return;
    b.atStart = MP.haversine(b, net.stops[d.route.dirs[d.key].stops[0]]) <= START_M;
    var g = dirGeom(d.route.id, d.key);
    var h = (live.hist[b.bus_id] || []).filter(function (x) { return x.dir === b.direction_id && now - x.t < 6 * 60 * 1000; });
    var prev = h[h.length - 1];
    if (prev && prev.t === b.timestamp) {   // the same reading as last time
      b.dir = d; b.along = prev.along; b.off = prev.off; b.wrongWay = prev.wrongWay;
      return;
    }
    var pr = pickAlong(g, alongCands(g, b), prev, b.timestamp);
    b.dir = d; b.along = pr.along; b.off = pr.off;
    // Lanka Metro sometimes gives a bus its next trip's direction before it reaches the end of
    // the line (this morning a CM04 drove 6 km the wrong way for its label). A bus seen going
    // backwards is left out of all times until it moves forward again.
    b.wrongWay = !!prev && (pr.back > 150 || (prev.wrongWay && pr.back > -30));
    h = h.filter(function (x) { return x.along <= b.along + 50; });
    h.push({ t: b.timestamp, along: b.along, off: b.off, lat: b.lat, lng: b.lng, dir: b.direction_id, unsure: !!pr.unsure, wrongWay: b.wrongWay });
    live.hist[b.bus_id] = h;
  }

  /* ---------- what each bus is doing ----------
   * The feed has no status, so it's worked out from the positions: away from its route (at the
   * depot once it has stayed put 5 minutes), at the first or last stop, stopped (hasn't moved 75 m
   * in 5 minutes) or on the way. How long a bus has stayed put is kept across a change of direction,
   * so a bus that turns round at the end of the line keeps its waiting time. */
  var STILL_M = 75, STOPPED_MS = 5 * 60 * 1000;
  var IDLE = { depot: true, end: true, stopped: true };
  function trackStill(b, now) {
    var s = live.still[b.bus_id];
    if (!s || MP.haversine(s, b) > STILL_M) s = live.still[b.bus_id] = { lat: b.lat, lng: b.lng, t: b.timestamp, known: !!s };
    s.seen = now;
    b.stillFor = Math.max(0, now - s.t);
    b.stillKnown = s.known;   // false: it was already there when the app first saw it
  }
  function busState(b) {
    var still = b.stillFor >= STOPPED_MS;
    if (!b.dir || (b.off > 150 && !b.atStart)) return still ? 'depot' : 'off';
    var g = dirGeom(b.dir.route.id, b.dir.key);
    if (b.atStart) return 'start';
    if (g.stopAt[g.stopAt.length - 1] - b.along < 60) return 'end';
    return still ? 'stopped' : 'moving';
  }
  // "for 8 min", or "for 8+ min" if it was already there when the app first saw it; '' under a minute.
  function stillFor(b) {
    var n = Math.floor(b.stillFor / 60000);
    return n < 1 ? '' : t(b.stillKnown ? 'bus.for' : 'bus.forPlus', { n: n });
  }
  // A sentence with an empty {time} left in: drop the doubled space or dangling comma.
  function tidy(text) { return text.replace(/\s+/g, ' ').replace(/\s+,/g, ',').replace(/[\s,]+$/, '').trim(); }
  function nextStopOf(b) {
    var g = dirGeom(b.dir.route.id, b.dir.key), st = net.routes[b.dir.route.id].dirs[b.dir.key].stops;
    for (var i = 0; i < st.length; i++) if (g.stopAt[i] > b.along + 15) return st[i];
    return st[st.length - 1];
  }
  function busStateText(b) {
    var d = b.dir, vars = { time: stillFor(b) };
    if (b.state === 'start') vars.stop = stopName(net.routes[d.route.id].dirs[d.key].stops[0]);
    if (b.state === 'end') vars.stop = dirTo(d.route.id, d.key);
    if (b.state === 'moving' || b.state === 'stopped') vars.stop = stopName(nextStopOf(b));
    return tidy(t('bus.state.' + b.state, vars));
  }

  // Tracked buses that will reach stop number stopIdx of a route direction, nearest first.
  // A bus parked at the start of the route has no time: its departure isn't published.
  function busesTo(routeId, dir, stopIdx) {
    var g = dirGeom(routeId, dir), target = g.stopAt[stopIdx], out = [];
    (live.buses || []).forEach(function (b) {
      if (!b.dir || b.dir.route.id !== routeId || b.dir.key !== dir || b.off > 150 || b.wrongWay) return;
      var gap = target - b.along;
      if (gap < -30) return;                                    // already past this stop
      var waiting = b.atStart && stopIdx > 0;
      out.push({
        bus: b, gap: Math.max(0, gap), waiting: waiting, stopped: !waiting && b.state === 'stopped',
        stops: g.stopAt.filter(function (a, n) { return n <= stopIdx && a > b.along + 15; }).length
      });
    });
    return out.sort(function (a, b) { return a.gap - b.gap; });
  }

  // After every feed read (20 s): redraw the open view with where each bus now is, keeping the
  // scroll position.
  function updateLiveLines() {
    if (S.view === 'home') document.querySelectorAll('[data-live-route]').forEach(fillLiveCount);
    if (S.view !== 'results' && S.view !== 'detail' && S.view !== 'route') return;
    var top = body.scrollTop;
    renderPanel();
    body.scrollTop = top;
  }

  setInterval(pollLive, 20000);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') pollLive(); });

  /* =====================================================================
   * Your location: the browser's own (the phone's GPS), which is free and never leaves the phone.
   * Not Google's paid Geolocation API. Watched only while the page is open and showing; the blue
   * dot is drawn on the map the app already loads. In the directions it says how far you are from
   * your stop, tells when you're on the bus (even one that isn't tracked), counts the stops left
   * and buzzes before yours (where the phone allows it: Android, not iPhone).
   * =================================================================== */
  var me = { on: false, watch: null, fix: null, ref: null, speed: 0, dot: null, ring: null, centre: false, drawn: 0 };
  var ME_KEY = 'metroRoutes.locate';
  var BUS_SPEED = 4;     // m/s: faster than anyone walks (about 14 km/h), so you're on a vehicle
  var STOP_SPEED = 2;    // m/s: walking pace or still

  function startMe(centre, how) {
    if (!('geolocation' in navigator)) { toast(t('toast.noLocation')); return; }
    if (!me.on) track('location-on', { how: how || (centre ? 'button' : 'trip') });
    me.on = true;
    if (centre) me.centre = true;
    try { localStorage.setItem(ME_KEY, '1'); } catch (e) {}
    if (me.watch == null) {
      me.watch = navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
    }
    if (centre && me.fix) centreOnMe();
    syncLocateBtn();
  }
  function pauseMe() {
    if (me.watch != null) { navigator.geolocation.clearWatch(me.watch); me.watch = null; }
  }
  function onFixError(err) {
    if (err.code !== 1) return;                       // 1: not allowed; timeouts just wait for the next fix
    me.on = false; me.fix = null; pauseMe();
    try { localStorage.removeItem(ME_KEY); } catch (e) {}
    toast(t('toast.noLocation'));
    drawMe(); syncLocateBtn(); updateLiveLines();
  }
  function onFix(pos) {
    var c = pos.coords, f = { lat: c.latitude, lng: c.longitude, acc: c.accuracy, t: pos.timestamp || Date.now() };
    // Speed: the phone's own when it has one, else from fixes at least 5 s apart (GPS jitters).
    if (c.speed != null && !isNaN(c.speed) && c.speed > 0) me.speed = c.speed;
    else if (me.ref && f.t - me.ref.t >= 5000) me.speed = MP.haversine(me.ref, f) / ((f.t - me.ref.t) / 1000);
    if (!me.ref || f.t - me.ref.t >= 5000) me.ref = f;
    me.fix = f;
    drawMe();
    if (me.centre) centreOnMe();
    trackTrip();
    trackFree();
    // Redraw the open trip at most every 4 s (GPS can update every second).
    if (Date.now() - me.drawn > 4000) { me.drawn = Date.now(); updateLiveLines(); }
  }
  function centreOnMe() {
    if (!G.ok || !me.fix) return;
    me.centre = false;
    G.map.panTo(me.fix);
    if (G.map.getZoom() < 16) G.map.setZoom(16);
    if (mobileMQ.matches && sheetState === 'full') setSheet('peek');
  }
  function drawMe() {
    if (!G.ok) return;
    if (!me.on || !me.fix) {
      if (me.dot) { me.dot.setMap(null); me.dot = null; }
      if (me.ring) { me.ring.setMap(null); me.ring = null; }
      return;
    }
    if (!me.dot) {
      me.dot = new HtmlMarker({ lat: me.fix.lat, lng: me.fix.lng, zIndex: 90, title: t('search.yourLocation'), content: h('div', { class: 'me-dot' }) });
      me.ring = new google.maps.Circle({ map: G.map, clickable: false, strokeColor: '#1a73e8', strokeOpacity: .35, strokeWeight: 1, fillColor: '#1a73e8', fillOpacity: .1, zIndex: 5 });
    }
    me.dot.pos = new google.maps.LatLng(me.fix.lat, me.fix.lng);
    me.dot.draw();
    me.ring.setCenter(me.fix);
    me.ring.setRadius(Math.min(me.fix.acc || 0, 500));
  }
  function syncLocateBtn() {
    var b = $('#locate-btn');
    if (!b) return;
    b.hidden = !G.ok;
    b.classList.toggle('on', me.on);
    b.setAttribute('aria-pressed', String(me.on));
  }

  // Where you are along a bus leg's road, if you're on it: within 40 m (or your GPS accuracy, up
  // to 80 m) of the road between just before the stop where you get on and just after the one
  // where you get off.
  function meAlong(leg) {
    if (!me.fix || me.fix.acc > 100) return null;
    var R = legRange(leg), best = null;
    alongCands(R.g, me.fix).forEach(function (c) {
      if (c.along >= R.boardAt - 150 && c.along <= R.alightAt + 150 && (!best || c.off < best.off)) best = c;
    });
    return best && best.off <= Math.min(80, Math.max(40, me.fix.acc)) ? best.along : null;
  }

  // On every fix: for each bus of the open trip, are you on it yet, and have you got off?
  // On it: past the stop where you get on, on its road, moving at bus speed, twice running.
  // Off: at your stop at walking pace, or off its road twice running (with a good fix).
  function trackTrip() {
    if (S.view !== 'detail' || !S.result || S.sel < 0) return;
    var j = S.result.journeys[S.sel];
    j.legs.forEach(function (leg, idx) {
      if (leg.type !== 'bus') return;
      var key = legKey(idx), s = S.me[key] || (S.me[key] = { on: false, done: false, no: false, hits: 0, miss: 0, along: null, buzzed: false });
      if (s.done || s.no) return;
      var R = legRange(leg), a = meAlong(leg);
      if (!s.on) {
        var forward = s.last == null || a > s.last;
        s.hits = a != null && me.speed >= BUS_SPEED && a > R.boardAt + 50 && a < R.alightAt - 30 && forward ? s.hits + 1 : 0;
        s.last = a;
        if (s.hits >= 2) { s.on = true; s.along = a; track('riding-detected', { route: R.route, tracked: !!S.ride[key] }); }
        return;
      }
      if (a != null) { s.along = Math.max(s.along, a); s.miss = 0; }
      else if (me.fix.acc <= 50) s.miss++;
      // A tracked bus right where you are is the one you're on: ring it on the map.
      if (!S.ride[key]) {
        var b = (live.buses || []).filter(function (x) {
          return x.dir && x.dir.route.id === R.route && x.dir.key === R.dir && Math.abs(x.along - s.along) < 120;
        })[0];
        if (b && b.bus_id !== S.notOn[key]) S.ride[key] = b.bus_id;
      }
      if (!s.buzzed && R.alightAt - s.along < 500) {
        s.buzzed = true;
        if (navigator.vibrate) navigator.vibrate([300, 150, 300]);
        toast(t('ride.nextStop', { stop: stopName(leg.alight) }), 6000);
      }
      if ((s.along >= R.alightAt - 40 && me.speed < STOP_SPEED) || s.miss >= 2) { s.on = false; s.done = true; delete S.ride[key]; }
    });
  }

  // No trip open: you're on a tracked bus when you're on its road, moving at bus speed, at or just
  // ahead of where it last reported (its position is up to 20 s old, so up to 400 m behind you),
  // for two of its reports running. The home page then offers to follow it.
  var free = { cand: null, hits: 0, seen: 0, on: null, away: 0, no: {} };
  function trackFree() {
    if (S.view === 'detail' || S.view === 'results' || !me.fix || me.fix.acc > 60) return;
    var was = free.on, best = null;
    (live.buses || []).forEach(function (b) {
      if (!b.dir || b.wrongWay || b.state === 'depot' || b.state === 'off' || free.no[b.bus_id]) return;
      var g = dirGeom(b.dir.route.id, b.dir.key), mine = null;
      alongCands(g, me.fix).forEach(function (c) {
        if (c.off <= 40 && (!mine || Math.abs(c.along - b.along) < Math.abs(mine.along - b.along))) mine = c;
      });
      if (!mine) return;
      var lead = mine.along - b.along;
      if (lead >= -60 && lead <= 400 && (!best || Math.abs(lead) < Math.abs(best.lead))) best = { b: b, lead: lead };
    });
    if (free.on) {
      // Still with it while near its road (stopped at a halt counts); off it after two fixes away.
      var on = best && best.b.bus_id === free.on;
      free.away = on ? 0 : free.away + 1;
      if (free.away >= 2) { free.on = null; free.cand = null; free.hits = 0; }
    } else if (best && me.speed >= BUS_SPEED) {
      if (free.cand !== best.b.bus_id) { free.cand = best.b.bus_id; free.hits = 0; free.seen = 0; }
      if (best.b.timestamp !== free.seen) { free.hits++; free.seen = best.b.timestamp; }
      if (free.hits >= 2) { free.on = free.cand; free.away = 0; track('bus-spotted', { route: best.b.dir.route.id }); }
    } else if (!best) { free.cand = null; free.hits = 0; }
    if (free.on !== was && (S.view === 'home' || S.view === 'route' || S.view === 'saved')) renderPanel();
  }
  function freeBus() {
    return free.on ? (live.buses || []).filter(function (b) { return b.bus_id === free.on; })[0] || null : null;
  }
  // The card on the home page when you seem to be on a bus with no trip open.
  function freeCard() {
    var b = freeBus();
    if (!b || !b.dir) return null;
    var r = b.dir.route, k = b.dir.key;
    return h('div', { class: 'me-card free' }, icon('directions_bus'),
      h('div', { class: 'free-text' },
        h('div', { text: t('free.onBus', { route: r.id, to: dirTo(r.id, k) }) }),
        h('div', { class: 'free-sub', text: t('free.sub', { reg: b.registration_number, stop: stopName(nextStopOf(b)) }) }),
        h('div', { class: 'free-acts' },
          h('button', { class: 'chip-btn', type: 'button', onClick: function () {
            track('follow-bus', { route: r.id });
            openRoute(r.id, k); live.highlight = b.bus_id; highlightBus();
            if (G.ok) { G.map.panTo({ lat: b.lat, lng: b.lng }); if (G.map.getZoom() < 15) G.map.setZoom(15); }
          } }, t('free.follow')),
          h('button', { class: 'text-btn', type: 'button', onClick: function () { free.no[b.bus_id] = true; free.on = null; renderPanel(); } }, t('ride.notOn')))));
  }

  // The card at the top of the directions: where you are on this trip, from your location.
  function meCard(j) {
    if (!('geolocation' in navigator)) return null;
    if (!me.on) {
      return h('div', { class: 'me-card off' }, h('button', { class: 'chip-btn', type: 'button', onClick: function () { startMe(false); } },
        icon('my_location'), t('me.follow')));
    }
    if (!me.fix) return h('div', { class: 'me-card' }, icon('my_location'), h('span', { text: t('me.finding') }));
    var text, buses = [];
    j.legs.forEach(function (leg, idx) { if (leg.type === 'bus') buses.push({ leg: leg, key: legKey(idx) }); });
    // The bus you're on, else the first bus you haven't ridden yet (a later one ridden counts for it).
    var lastDone = -1;
    buses.forEach(function (b, k) { var s = S.me[b.key]; if (s && (s.on || s.done)) lastDone = k; });
    var on = buses.filter(function (b) { return S.me[b.key] && S.me[b.key].on; })[0];
    var next = on ? null : buses[lastDone + 1] && !(S.me[buses[lastDone + 1].key] || {}).done ? buses[lastDone + 1] : null;
    if (on) {
      var ride = rideBus(on.leg, on.key), R = legRange(on.leg);
      var left = R.g.stopAt.filter(function (a, i) { return i > R.board && i <= R.alight && a > ride.along + 15; }).length;
      text = left <= 1 || R.alightAt - ride.along < 60 ? rideLive(on.leg, ride).text
        : t('me.onBus', { route: on.leg.routeId, stops: t('stops', { n: left }), stop: stopName(on.leg.alight) });
    } else if (next) {
      var stop = net.stops[next.leg.board], m = MP.estimateWalk(me.fix, stop);
      text = m <= Math.max(40, Math.min(me.fix.acc || 0, 80)) ? t('me.atStop', { stop: stopName(next.leg.board) })
        : t('me.toStop', { dist: fmtDist(m), stop: stopName(next.leg.board) });
    } else {
      var dest = S.result.to, m2 = MP.estimateWalk(me.fix, dest);
      text = m2 <= Math.max(40, Math.min(me.fix.acc || 0, 80)) ? t('me.arrived', { place: pointName(dest) })
        : t('me.toDest', { dist: fmtDist(m2), place: pointName(dest) });
    }
    return h('div', { class: 'me-card' + (on ? ' riding' : '') }, icon('my_location'),
      h('span', { text: text }),
      me.fix.acc > 100 ? h('span', { class: 'me-acc', text: t('me.rough', { dist: fmtDist(me.fix.acc) }) }) : null);
  }

  (function () {
    var b = $('#locate-btn');
    if (b) b.addEventListener('click', function () { if (me.on && me.fix) centreOnMe(); else startMe(true); });
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') { if (me.on) startMe(false); } else pauseMe();
    });
    // Back on: if you turned it on before and the browser already allows it, without asking again.
    var was = false;
    try { was = localStorage.getItem(ME_KEY) === '1'; } catch (e) {}
    if (was && navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: 'geolocation' }).then(function (r) { if (r.state === 'granted') startMe(false, 'auto'); }, function () {});
    }
  })();

  /* =====================================================================
   * Mobile bottom sheet
   * =================================================================== */

  var sheetState = 'peek';
  function sheetHeight(state) {
    var vh = window.innerHeight;
    var top = $('#search').getBoundingClientRect().bottom;
    if (state === 'full') return Math.max(200, vh - top - 8);
    if (state === 'min') return 96;
    return Math.round(vh * 0.46);
  }
  function setSheet(state) {
    sheetState = state;
    if (!mobileMQ.matches) return;
    document.documentElement.style.setProperty('--sheet-h', sheetHeight(state) + 'px');
  }
  (function bindSheet() {
    var handle = $('#sheet-handle'), sheet = $('#sheet');
    var startY = 0, startH = 0, dragging = false, moved = false;
    handle.addEventListener('pointerdown', function (e) {
      if (!mobileMQ.matches) return;
      dragging = true; moved = false; startY = e.clientY; startH = sheet.getBoundingClientRect().height;
      sheet.classList.add('dragging'); handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var dy = startY - e.clientY;
      if (Math.abs(dy) > 4) moved = true;
      var hgt = Math.min(sheetHeight('full'), Math.max(72, startH + dy));
      document.documentElement.style.setProperty('--sheet-h', hgt + 'px');
    });
    function end(e) {
      if (!dragging) return;
      dragging = false; sheet.classList.remove('dragging');
      if (!moved) { setSheet(sheetState === 'full' ? 'peek' : 'full'); return; }
      var hgt = sheet.getBoundingClientRect().height;
      var opts = ['min', 'peek', 'full'].map(function (s) { return { s: s, d: Math.abs(sheetHeight(s) - hgt) }; });
      opts.sort(function (a, b) { return a.d - b.d; });
      setSheet(opts[0].s);
    }
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
    handle.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSheet(sheetState === 'full' ? 'peek' : 'full'); }
    });
    window.addEventListener('resize', function () { setSheet(sheetState); });
    mobileMQ.addEventListener('change', function () {
      document.documentElement.style.removeProperty('--sheet-h');
      setSheet(sheetState);
      if (G.ok) G.map.setOptions({ zoomControl: !mobileMQ.matches });
    });
  })();

  /* =====================================================================
   * About dialog, swap, clear
   * =================================================================== */

  var lastFocus = null;
  function openDialog(el, focusSel) {
    lastFocus = document.activeElement;
    el.hidden = false;
    (el.querySelector(focusSel || '[data-close]') || el.querySelector('[data-close]')).focus();
  }
  function closeDialog(el) {
    el.hidden = true;
    if (lastFocus && document.body.contains(lastFocus)) lastFocus.focus();
  }
  function openAbout() { track('about-opened'); openDialog($('#about')); }
  $('#about-feedback').addEventListener('click', function () { closeDialog($('#about')); openFeedback(); });
  $('#home-btn').addEventListener('click', goHomePage);
  document.querySelectorAll('.modal').forEach(function (m) {
    m.addEventListener('click', function (e) { if (e.target === m || e.target.closest('[data-close]')) closeDialog(m); });
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var open = [].filter.call(document.querySelectorAll('.modal'), function (m) { return !m.hidden; })[0];
    if (open) closeDialog(open);
    else if (!menuEl.hidden) { closeMenu(); menuBtn.focus(); }
  });
  function showErr(el, msg) { el.textContent = msg; el.hidden = false; }
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  /* ---------- phone: fold the search to one line while a trip is open ---------- */

  function syncCompact() {
    var on = mobileMQ.matches && !S.editing && S.from && S.to && (S.view === 'results' || S.view === 'detail' || S.view === 'loading');
    $('#search').classList.toggle('compact', !!on);
    var ts = $('#trip-summary');
    ts.hidden = !on;
    if (!on) return;
    var tx = ts.querySelector('.ts-text');
    tx.textContent = '';
    append(tx, [h('span', { class: 'ts-from' }, h('span', { text: pointName(S.from) })), h('span', { class: 'ts-to' }, h('span', { text: pointName(S.to) }))]);
    ts.setAttribute('aria-label', t('search.edit', { from: pointName(S.from), to: pointName(S.to) }));
  }
  $('#trip-summary').addEventListener('click', function () {
    S.editing = true;
    syncCompact();
    setSheet(sheetState);
    toInput.focus();
  });
  [fromInput, toInput].forEach(function (input) {
    input.addEventListener('blur', function () {
      setTimeout(function () {
        if (document.activeElement === fromInput || document.activeElement === toInput || !S.editing) return;
        S.editing = false; syncCompact(); setSheet(sheetState);
      }, 200);
    });
  });

  /* ---------- menu: account, saved routes, language, feedback, about ---------- */

  var menuEl = $('#menu'), menuCard = $('#menu-card'), menuBtn = $('#menu-btn');

  function avatar(u) {
    var a = h('span', { class: 'avatar', 'aria-hidden': 'true' });
    if (u.photo) a.appendChild(h('img', { src: u.photo, alt: '', referrerpolicy: 'no-referrer' }));
    else a.textContent = (u.name || u.email || '?').trim().charAt(0).toUpperCase();
    return a;
  }
  function renderMenuButton() {
    var u = ACC.state().user;
    menuBtn.textContent = '';
    append(menuBtn, u ? avatar(u) : icon('menu'));
    menuBtn.setAttribute('aria-label', u ? t('menu.openSignedIn', { name: u.name || u.email }) : t('menu.open'));
  }
  function menuItem(ic, label, onClick, count) {
    return h('button', { class: 'menu-item', type: 'button', onClick: onClick },
      icon(ic), h('span', { text: label }), count ? h('span', { class: 'count', text: String(count) }) : null);
  }
  function renderMenu() {
    var st = ACC.state(), u = st.user, acct = null;
    menuCard.textContent = '';
    if (u) {
      acct = h('div', { class: 'acct' }, h('div', { class: 'acct-user' }, avatar(u),
        h('div', { class: 'who' }, h('div', { class: 'name', text: u.name || u.email }), u.name ? h('div', { class: 'email', text: u.email }) : null)));
    } else if (st.configured) {
      acct = h('div', { class: 'acct' }, h('h3', { text: t('menu.signInTitle') }), h('p', { text: t('menu.signInText') }),
        h('button', { class: 'btn primary block', type: 'button', onClick: function () { closeMenu(); openSignIn(); } }, t('signin.button')));
    }
    append(menuCard, [
      acct,
      h('ul', { class: 'menu-list' },
        h('li', null, menuItem('rate_review', t('menu.feedback'), function () { closeMenu(); openFeedback(); })),
        h('li', null, menuItem('info', t('menu.about'), function () { closeMenu(); openAbout(); }))),
      u ? h('ul', { class: 'menu-list signout' }, h('li', null, menuItem('logout', t('menu.signOut'), function () {
        closeMenu();
        ACC.signOut().then(function () { toast(t('toast.signedOut')); }, failToast);
      }))) : null
    ]);
  }
  function openMenu() {
    renderMenu();
    menuEl.hidden = false;
    menuBtn.setAttribute('aria-expanded', 'true');
    var first = menuCard.querySelector('button');
    if (first) first.focus();
  }
  function closeMenu() { menuEl.hidden = true; menuBtn.setAttribute('aria-expanded', 'false'); }
  menuBtn.addEventListener('click', function () { if (menuEl.hidden) openMenu(); else closeMenu(); });
  menuEl.addEventListener('click', function (e) { if (e.target === menuEl) { closeMenu(); menuBtn.focus(); } });

  /* ---------- saved routes: one tap from the header ---------- */

  var savedBtn = $('#saved-btn');
  function renderSavedBtn() {
    var n = ACC.state().routes.length, badge = savedBtn.querySelector('.count-badge');
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.hidden = !n;
    savedBtn.setAttribute('aria-pressed', String(S.view === 'saved'));
    savedBtn.setAttribute('aria-label', t('menu.saved') + (n ? ' (' + n + ')' : ''));
    savedBtn.title = t('menu.saved');
  }
  // A second tap goes back to where you were.
  savedBtn.addEventListener('click', function () {
    if (S.view !== 'saved') { openSaved(); return; }
    S.view = S.result && (S.prevView === 'results' || S.prevView === 'detail') ? S.prevView : 'home';
    renderPanel(); refreshMap();
  });

  /* ---------- language: top-right corner ---------- */

  var langBtn = $('#lang-btn'), langPop = $('#lang-pop');
  var LANG_CODES = { en: 'EN', si: 'SI', ta: 'TA' };   // on the button; the list gives the full names
  function renderLangBtn() {
    langBtn.querySelector('.lang-name').textContent = I.langs[I.lang];
    langBtn.querySelector('.lang-code').textContent = LANG_CODES[I.lang];
    langBtn.setAttribute('aria-label', t('menu.language') + ': ' + I.langs[I.lang]);
    langPop.setAttribute('aria-label', t('menu.language'));
    langPop.textContent = '';
    Object.keys(I.langs).forEach(function (l) {
      langPop.appendChild(h('button', { type: 'button', lang: l, 'aria-pressed': String(l === I.lang), onClick: function () { closeLang(); setLanguage(l); langBtn.focus(); } },
        h('span', { class: 'lang-opt-code', text: LANG_CODES[l] }), h('span', { text: I.langs[l] }), l === I.lang ? icon('check') : null));
    });
  }
  function openLang() {
    langPop.hidden = false; langBtn.setAttribute('aria-expanded', 'true');
    langPop.querySelector('[aria-pressed="true"]').focus();
  }
  function closeLang() { langPop.hidden = true; langBtn.setAttribute('aria-expanded', 'false'); }
  langBtn.addEventListener('click', function () { if (langPop.hidden) openLang(); else closeLang(); });
  document.addEventListener('pointerdown', function (e) { if (!langPop.hidden && !e.target.closest('#lang')) closeLang(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !langPop.hidden) { closeLang(); langBtn.focus(); } });

  // Everything on screen switches at once; Google's map labels follow the next time the app opens.
  function setLanguage(l) {
    if (l === I.lang) return;
    track('language', { lang: l });
    I.set(l);
    syncAsAt(); syncPlaceholder(); syncCredit(); syncOrgLinks(); renderLangBtn();
    if (S.from) fromInput.value = pointName(S.from);
    if (S.to) toInput.value = pointName(S.to);
    G.token = null;
    renderMenuButton(); if (!menuEl.hidden) renderMenu(); renderPanel();
    if (G.ok) { refreshMap({ keepView: true }); toast(t('toast.mapLanguage'), 5000); }
  }

  /* ---------- sign in ---------- */

  var signinEl = $('#signin'), signinBody = $('#signin-body');
  var GOOGLE_G = '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';
  function googleG() { var d = h('span'); d.innerHTML = GOOGLE_G; return d.firstChild; }

  function openSignIn() { renderSignIn('start'); openDialog(signinEl, '.btn-google, input, [data-close]'); }
  function renderSignIn(step, email) {
    signinBody.textContent = '';
    var st = ACC.state();
    if (!st.configured) { append(signinBody, h('p', { class: 'lead', text: t('signin.unavailable') })); return; }
    if (step === 'sent') {
      append(signinBody, h('div', { class: 'sent' }, icon('mail'),
        h('p', { class: 'lead', text: t('signin.sent', { email: email }) }), h('p', { class: 'fine', text: t('signin.sentHint') })));
      return;
    }
    var err = h('p', { class: 'form-error', role: 'alert', hidden: true });
    var emailIn = h('input', { type: 'email', id: 'si-email', autocomplete: 'email', maxlength: '200', required: true });
    if (step === 'confirm') {
      // The emailed link was opened on a different device: Firebase needs the address again.
      var finish = h('button', { class: 'btn primary block', type: 'submit' }, t('signin.finish'));
      append(signinBody, [h('form', {
        class: 'signin-form', novalidate: true, onSubmit: function (e) {
          e.preventDefault();
          finish.disabled = true;
          ACC.completeEmailLink(emailIn.value.trim()).then(function () { closeDialog(signinEl); toast(t('toast.signedIn')); },
            function (e2) { console.warn(e2); finish.disabled = false; showErr(err, t('signin.finishFailed')); });
        }
      }, h('p', { class: 'lead', text: t('signin.confirm') }), h('label', { class: 'field-label', for: 'si-email', text: t('signin.email') }), emailIn, finish), err]);
      return;
    }
    var send = h('button', { class: 'btn block', type: 'submit' }, icon('mail'), t('signin.sendLink'));
    append(signinBody, [
      h('p', { class: 'lead', text: t('signin.why') }),
      h('button', {
        class: 'btn btn-google block', type: 'button', onClick: function () {
          err.hidden = true;
          ACC.signInGoogle().then(function () { closeDialog(signinEl); toast(t('toast.signedIn')); }, function (e) {
            console.warn(e);
            if (e && (e.code === 'auth/popup-closed-by-user' || e.code === 'auth/cancelled-popup-request')) return;
            showErr(err, t('signin.googleFailed'));
          });
        }
      }, googleG(), t('signin.google')),
      h('div', { class: 'or', text: t('signin.or') }),
      h('form', {
        class: 'signin-form', novalidate: true, onSubmit: function (e) {
          e.preventDefault();
          var v = emailIn.value.trim();
          if (!EMAIL_RE.test(v)) { showErr(err, t('signin.badEmail')); emailIn.focus(); return; }
          send.disabled = true;
          ACC.sendLink(v).then(function () { renderSignIn('sent', v); }, function (e2) {
            console.warn(e2); send.disabled = false; showErr(err, t('signin.linkFailed'));
          });
        }
      }, h('label', { class: 'field-label', for: 'si-email', text: t('signin.email') }), emailIn, send),
      err,
      h('p', { class: 'fine', text: t('signin.privacy') })
    ]);
  }

  /* ---------- feedback ---------- */

  var fbEl = $('#feedback'), fbForm = $('#feedback-form'), fbErr = $('#fb-error');
  function openFeedback() {
    fbErr.hidden = true;
    var u = ACC.state().user;
    if (u && u.email && !fbForm.email.value) fbForm.email.value = u.email;
    openDialog(fbEl, 'textarea');
  }
  // What was on screen, so a report like "this route is wrong" can be followed up. Only the kind
  // of start and destination (address, stop, my location…), never the places themselves.
  function feedbackContext() {
    var parts = ['view: ' + S.view];
    if (S.from) parts.push('from: ' + pointKind(S.from));
    if (S.to) parts.push('to: ' + pointKind(S.to));
    if (S.route) parts.push('route: ' + S.route);
    return parts.join('; ');
  }
  // Feedback into a Google Sheet, through the Google Form linked to it. The form's pre-filled link
  // (made with Type "idea", Feedback "test", Email "test@example.com", optionally App "app") says
  // which question is which. Sent in the background; Google doesn't let the page read its answer,
  // so a request that went out counts as sent. Without a form, Firebase if that's set up.
  var FB_FORM = (function (link) {
    if (!link) return null;
    try {
      var u = new URL(link), map = {}, roles = { idea: 'kind', test: 'message', 'test@example.com': 'email', app: 'context' };
      u.searchParams.forEach(function (v, k) {
        var role = roles[String(v).trim().toLowerCase()];
        if (/^entry\.\d+$/.test(k) && role) map[role] = k;
      });
      return map.message ? { action: u.origin + u.pathname.replace(/\/viewform$/, '/formResponse'), map: map } : null;
    } catch (e) { return null; }
  })(String(cfg.FEEDBACK_FORM_LINK || '').trim());
  function sendFeedbackForm(f) {
    var data = new URLSearchParams();
    Object.keys(FB_FORM.map).forEach(function (role) { if (f[role]) data.append(FB_FORM.map[role], f[role]); });
    return fetch(FB_FORM.action, { method: 'POST', mode: 'no-cors', body: data });
  }

  fbForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var msg = fbForm.message.value.trim(), email = fbForm.email.value.trim();
    if (!msg) { showErr(fbErr, t('feedback.empty')); fbForm.message.focus(); return; }
    if (email && !EMAIL_RE.test(email)) { showErr(fbErr, t('signin.badEmail')); fbForm.email.focus(); return; }
    var btn = fbForm.querySelector('[type="submit"]');
    btn.disabled = true; fbErr.hidden = true;
    var f = { message: msg, kind: fbForm.kind.value, email: email, lang: I.lang, context: 'lang: ' + I.lang + '; ' + feedbackContext() };
    (FB_FORM ? sendFeedbackForm(f) : ACC.sendFeedback(f))
      .then(function () { track('feedback-sent', { kind: f.kind }); fbForm.reset(); closeDialog(fbEl); toast(t('toast.feedbackSent')); },
        function (err) { console.warn(err); showErr(fbErr, t(FB_FORM || ACC.state().configured ? 'feedback.failed' : 'feedback.unavailable')); })
      .then(function () { btn.disabled = false; });
  });

  // Signing in or out, or a saved route added anywhere: refresh what shows it.
  ACC.onChange(function (st) {
    renderMenuButton(); renderSavedBtn();
    if (!menuEl.hidden) renderMenu();
    if (['home', 'saved', 'results', 'detail'].indexOf(S.view) >= 0) { var top = body.scrollTop; renderPanel(); body.scrollTop = top; }
    if (st.needEmail && signinEl.hidden) { openDialog(signinEl, 'input'); renderSignIn('confirm'); signinEl.querySelector('input').focus(); }
  });

  $('#swap-btn').addEventListener('click', function () {
    var f = S.from; S.from = S.to; S.to = f;
    fromInput.value = S.from ? pointName(S.from) : '';
    toInput.value = S.to ? pointName(S.to) : '';
    syncClearButtons();
    if (S.from && S.to) runPlan(); else refreshMap();
  });

  document.querySelectorAll('.clear-btn').forEach(function (b) {
    b.addEventListener('click', function () {
      var which = b.getAttribute('data-for');
      S[which] = null;
      inputFor(which).value = '';
      syncClearButtons();
      S.result = null; S.sel = -1;
      if (S.view !== 'route' && S.view !== 'saved') S.view = 'home';
      renderPanel(); refreshMap();
      inputFor(which).focus();
    });
  });

  document.addEventListener('pointerdown', function (e) {
    if (!suggestEl.hidden && !e.target.closest('#search')) { closeSuggest(); fromInput.blur(); toInput.blur(); }
  });

  /* ---------- start ---------- */

  bindInput('from');
  bindInput('to');
  syncClearButtons();
  renderMenuButton();
  renderLangBtn();
  renderSavedBtn();
  if (!restoreTrip()) renderPanel();
  setSheet('peek');
  initGoogle().then(pollLive);

  // Exposed for debugging in the browser console.
  window.MetroApp = { state: S, net: net, plan: runPlan, setPoint: setPoint, live: live, busesTo: busesTo, dirGeom: dirGeom, busMins: busMins, waysFor: waysFor, pace: pace };
})();
