/*
 * NextHalt — UI: Google map, search, results and step-by-step directions, saved routes, menu,
 * sign-in and feedback dialogs. Finding trips and their times lives in trips.js (with engine.js, board.js and
 * predict.js) and works without Google, which adds the map, address search, real walks and live traffic.
 * Walking directions are links that open Google Maps, which costs nothing.
 * Text comes from i18n.js (English, Sinhala, Tamil); accounts and feedback from account.js.
 */
(function () {
  'use strict';

  var cfg = window.APP_CONFIG || {};
  var KEY = String(cfg.GOOGLE_MAPS_API_KEY || '').trim();
  var PLACES_KEY = String(cfg.GOOGLE_PLACES_API_KEY || '').trim() || KEY;
  var MP = window.Geo;
  var GR = window.GRoutes;   // Google's walking routes and traffic
  var TT = window.Timetable;  // Lanka Metro's departure times
  var I = window.I18N, t = I.t;
  var ACC = window.MetroAccount;
  var net = MP.index(window.METRO_DATA);   // { stops, routes } by id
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
  // Icons are a font (index.html waits for it). If it never comes, the ones that mean something are plain characters, not their names as words.
  var PLAIN = { arrow_back: '←', arrow_forward: '→', chevron_right: '›', expand_more: '▾', expand_less: '▴', close: '×', menu: '☰', swap_vert: '⇅', my_location: '◎', check: '✓', bookmark: '☆', edit: '✎', warning: '!', info: 'i', open_in_new: '↗', trip_origin: '○' };
  function noIcons() { return document.documentElement.classList.contains('noicons'); }
  function icon(name, cls) { return h('span', { class: 'ms' + (cls ? ' ' + cls : ''), 'aria-hidden': 'true', text: noIcons() ? PLAIN[name] || '' : name }); }
  window.plainIcons = function () { document.querySelectorAll('.ms').forEach(function (e) { if (/^[a-z_]{2,}$/.test(e.textContent.trim())) e.textContent = PLAIN[e.textContent.trim()] || ''; }); };
  if (noIcons()) window.plainIcons();

  function fmtDist(m) {
    if (m < 1000) return t('unit.m', { n: Math.max(10, Math.round(m / 10) * 10) });
    return t('unit.km', { n: (m / 1000).toFixed(m < 10000 ? 1 : 0) });
  }
  // The letters on a route's sign: white, only on a light one (the yellow CM02) black. The owner's choice, 2 Jan 2027: one look for all signs counts more
  // than the last bit of contrast on orange and light purple.
  function textOn(hex) {
    var c = parseInt(hex.slice(1), 16);
    return (0.299 * (c >> 16) + 0.587 * ((c >> 8) & 255) + 0.114 * (c & 255)) / 255 > 0.62 ? '#000000' : '#ffffff';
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
  // A direction goes by its end of the route's name, as Lanka Metro has it: CM05 to Battaramulla, though its last stop is Thalangama Depot.
  function dirTo(routeId, dir) {
    var ends = routeName(routeId).replace(/\s*\(.*$/, '').split(' – ');
    return ends[dir === 'fwd' ? 1 : 0] || lastStop(routeId, dir);
  }
  function lastStop(routeId, dir) { var st = net.routes[routeId].dirs[dir].stops; return stopName(st[st.length - 1]); }
  function legTo(leg) { var k = leg.patternKey.split(':'); return dirTo(k[0], k[1]); }
  // A chosen place: a Metro station follows the language, other places keep the name they came with.
  function pointName(p) { return isHere(p) ? t('search.yourLocation') : p.station && stations[p.station] ? stationName(stations[p.station]) : p.name; }

  // "Routes as at 17 Oct 2026", from the data's build date, with the official map link.
  var OFFICIAL_MAP = 'https://lankametro.lk/en/smartmetro';
  // Our own names: phones often have none for Sinhala, and fall back to English.
  var DATES = {
    en: { days: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'], months: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] },
    si: { days: ['ඉරිදා', 'සඳුදා', 'අඟහ', 'බදාදා', 'බ්‍රහස්', 'සිකු', 'සෙන'], months: ['ජන', 'පෙබ', 'මාර්තු', 'අප්‍රේල්', 'මැයි', 'ජූනි', 'ජූලි', 'අගෝ', 'සැප්', 'ඔක්', 'නොවැ', 'දෙසැ'] },
    ta: { days: ['ஞாயி', 'திங்', 'செவ்', 'புத', 'வியா', 'வெள்', 'சனி'], months: ['ஜன', 'பிப்', 'மார்', 'ஏப்', 'மே', 'ஜூன்', 'ஜூலை', 'ஆக', 'செப்', 'அக்', 'நவ', 'டிச'] }
  };
  function fmtDate(v) {
    var d = new Date(v + 'T00:00:00');
    return isNaN(d) ? v : d.getDate() + ' ' + (DATES[I.lang] || DATES.en).months[d.getMonth()] + ' ' + d.getFullYear();
  }
  function asAt() { return fmtDate(window.METRO_DATA.version); }
  function asAtLine(lead) {
    return h('div', { class: 'footnote' }, lead ? lead + ' ' : '', t('foot.asat', { date: asAt() }), ' ',
      h('a', { href: OFFICIAL_MAP, target: '_blank', rel: 'noopener' }, t('foot.officialMap')));
  }
  function syncAsAt() { document.querySelectorAll('[data-asat]').forEach(function (el) { el.textContent = asAt(); }); }
  syncAsAt();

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
    when: null,                   // now, or the day and time chosen (when.js)
    result: null, sel: -1,        // from trips.js: { all: [trips], ... }; the number of the one chosen
    view: 'home',                 // home | loading | results | detail | route | saved
    route: null, routeDir: 'fwd',
    active: null,                 // which input is being edited
    open: {},                     // which expandable lists are open in the directions
    ride: {}, notOn: {},          // per bus leg: the tracked bus you're on, and one you said you're not on
    me: {},                       // per bus leg: whether you're on it, how far along, whether you've got off (see The trip you're on)
    trip: null,                   // the trip that's followed, whatever screen is open
    depLeg: null                  // directions: leg index whose next buses are open
  };
  var G = { ok: false, map: null, placesOk: true, net: null, layer: [], token: null, iw: null, shown: null };
  var planSeq = 0;
  try { localStorage.removeItem('metroRoutes.home'); } catch (e) { }   // saved by an earlier version

  var fromInput = $('#from-input'), toInput = $('#to-input');
  var suggestEl = $('#suggest'), body = $('#sheet-body');

  /* ---------- toast ---------- */

  var toastTimer;
  // A word at the bottom of the screen; with something to tap, if there's something to undo.
  function toast(msg, ms, act, fn) {
    var t = $('#toast');
    t.textContent = msg; t.hidden = false;
    if (act) t.appendChild(h('button', { class: 'toast-act', type: 'button', onClick: function () { t.hidden = true; fn(); } }, act));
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
    // The key refused: then the search that shares it is off as well. A lost signal says nothing about the search.
    if (kind === 'rejected' && PLACES_KEY === KEY) G.placesOk = false;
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

  var mapTries = 0;
  async function initGoogle() {
    if (!KEY) { $('#map-placeholder').hidden = false; return; }
    try {
      await loadGoogle();
      await google.maps.importLibrary('maps');
    } catch (e) {
      console.warn(e); onGoogleFailure('network');
      // Tried again when the signal is back: after 15 seconds, then less and less often.
      if (mapTries < 8) setTimeout(function () { if (!G.ok) initGoogle(); }, 15000 * ++mapTries);
      return;
    }
    if (G.ok) return;
    G.failure = null; $('#map-placeholder').hidden = true;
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
        onClick: function () { openStop(d.codes[0]); }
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
    return marker({ lat: s.lat, lng: s.lng, zIndex: 40, content: wrap, title: stopName(id), onClick: function () { openStop(id); } });
  }

  function tripDot(id, color) {
    var s = net.stops[id];
    return marker({ lat: s.lat, lng: s.lng, zIndex: 35, title: stopName(id), onClick: function () { openStop(id); },
      content: h('div', { class: 'stop-dot trip', style: 'border-color:' + color }) });
  }

  function fitTo(points) {
    if (!G.ok || !points.length) return;
    var b = new google.maps.LatLngBounds();
    points.forEach(function (p) { b.extend(p); });
    // One place, or a few close together: some streets around them, not a doorstep.
    var c = b.getCenter(), size = b.toSpan();
    if (Math.max(size.lat(), size.lng()) < 0.006) [-0.003, 0.003].forEach(function (d) { b.extend({ lat: c.lat() + d, lng: c.lng() + d }); });
    var pad;
    if (mobileMQ.matches) {
      var top = $('#search').getBoundingClientRect().bottom + 16;
      var bottom = sheetHeight(sheetState) + 16;   // where the panel will be, not where it is on its way there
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
      if (!opts.keepView && pts.length === 2) fitTo(pts.map(function (p) { return { lat: p.lat, lng: p.lng }; }));
      else if (!opts.keepView && pts.length === 1) { G.map.panTo(pts[0]); if (G.map.getZoom() < 14) G.map.setZoom(14); }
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
    if (!fit) return;
    // With the steps showing there's only a strip of map: the way to your first stop and the bus coming there. Otherwise the whole trip.
    var first = firstBus(j), bus = first && S.view === 'detail' && mobileMQ.matches && sheetState === 'steps' ? busByReg(first.source === 'live' && first.bus.reg) : null;
    if (S.view === 'detail' && mobileMQ.matches && sheetState === 'steps' && first && j.riding == null) {
      var near = [S.result.from, net.stops[first.board]];
      if (bus && MP.haversine(bus, near[1]) < 6000) near.push(bus);
      fitTo(near.map(function (p) { return { lat: p.lat, lng: p.lng }; }));
    } else fitTo(all.concat([S.result.from, S.result.to]));
  }

  /* ---------- popups ---------- */

  function popupActions(point) {
    return h('div', { class: 'acts' },
      h('button', { class: 'chip-btn', type: 'button', onClick: function () { setPoint('from', point); if (G.iw) G.iw.close(); } }, icon('trip_origin'), t('pop.fromHere')),
      h('button', { class: 'chip-btn', type: 'button', onClick: function () { setPoint('to', point); if (G.iw) G.iw.close(); } }, icon('location_on'), t('pop.toHere')));
  }

  function openPointPopup(p) {
    var node = h('div', { class: 'stop-pop' },
      h('h3', { text: t('pop.droppedPin') }),
      popupActions(p));
    G.iw.setOptions({ content: node, position: p, pixelOffset: new google.maps.Size(0, 0) });
    // On a phone the box needs room between the search box and the panel: the panel goes down, and the pin sits just above it.
    if (mobileMQ.matches) {
      setSheet('min');
      var pr = G.map.getProjection(), z = Math.pow(2, G.map.getZoom()), y = window.innerHeight - sheetHeight('min') - 40, c = pr.fromLatLngToPoint(new google.maps.LatLng(p.lat, p.lng));
      G.iw.setOptions({ disableAutoPan: true });
      G.map.panTo(pr.fromPointToLatLng(new google.maps.Point(c.x, c.y - (y - window.innerHeight / 2) / z)));
    }
    G.iw.open({ map: G.map });
  }

  // A walk: Google's real route (distance, time and path) once it's in, else the planner's
  // estimate (straight line × 1.3).
  function legWalk(leg) {
    var w = GR.walkNow(leg.from, leg.to, leg.type);
    return w ? { m: w.m, sec: w.sec, path: w.path, estimated: false } : { m: leg.m, sec: 0, path: null, estimated: true };
  }
  /* =====================================================================
   * Search box + suggestions
   * =================================================================== */

  var sugItems = [], sugIndex = -1, sugTimer = null, sugSeq = 0;

  function inputFor(which) { return which === 'from' ? fromInput : toInput; }

  // Spelling varies: Ratmalana or Rathmalana, Dehiwela or Dehiwala, Ja-Ela or Ja Ela, Mt or Mount Lavinia. Both sides are
  // brought to one plain form before they're compared; other scripts pass through unchanged.
  function plain(s) {
    return String(s).toLowerCase().normalize('NFC').replace(/\bmt\b\.?/g, 'mount').replace(/\bstn\b\.?/g, 'station').replace(/\bjn\b\.?|\bjunc\b\.?|\bjct\b\.?/g, 'junction').replace(/\buni\b\.?/g, 'university')
      .replace(/([bcdgjkpt])h/g, '$1').replace(/w/g, 'v').replace(/ee|ie|ea/g, 'i').replace(/oo/g, 'u').replace(/(.)\1+/g, '$1').replace(/[^a-z0-9\u0d80-\u0dff\u0b80-\u0bff]+/g, '');
  }
  // How many letters apart two words are, up to `most`.
  function apart(a, b, most) {
    if (Math.abs(a.length - b.length) > most) return most + 1;
    var row = [], i, j;
    for (j = 0; j <= b.length; j++) row.push(j);
    for (i = 1; i <= a.length; i++) {
      var prev = row[0], low = row[0] = i;
      for (j = 1; j <= b.length; j++) { var was = row[j]; row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = was; low = Math.min(low, row[j]); }
      if (low > most) return most + 1;
    }
    return row[b.length];
  }

  // What people also call a stop's area.
  var ALSO = { 'kotuwa': 'Colombo Fort', 'fort railway station': 'Colombo Fort', 'fort station': 'Colombo Fort', 'pitakotuwa': 'Pettah', 'pettah bus stand': 'Pettah', 'kolpetty': 'Kollupitiya', 'colpetty': 'Kollupitiya',
    'galkissa': 'Mount Lavinia', 'mt lavinia': 'Mount Lavinia', 'cancer hospital': 'Maharagama Apeksha Hospital 1', 'kelani bridge': 'Peliyagoda (New Kelani Bridge)' };

  function localStopMatches(q) {
    q = q.trim();
    if (!q) return [];
    var low = q.toLowerCase(), key = plain(q), scored = [];
    // As typed first, then in its plain form, then a letter or two out.
    function score(text) {
      var k = text.toLowerCase(), i = k.indexOf(low);
      if (i >= 0) return { score: (i === 0 ? 0 : /[\s(\-\/]/.test(k[i - 1]) ? 1 : 2) * 100 + k.length, at: i };
      if (key.length < 2) return null;
      var p = plain(text), n = p.indexOf(key);
      if (n >= 0) return { score: (n === 0 ? 3 : 4) * 100 + k.length, at: -1 };
      if (key.length < 5) return null;
      var most = key.length > 7 ? 2 : 1, off = Math.min(apart(key, p.slice(0, key.length), most), apart(key, p.slice(0, key.length + 1), most));
      return off <= most ? { score: 500 + off * 50 + k.length, at: -1 } : null;
    }
    // Stations match in any of the three languages; the name shown is in the chosen one.
    Object.keys(stations).forEach(function (k) {
      var st = stations[k], shown = stationName(st), best = null;
      [shown, st.name, st.si, st.ta].forEach(function (name, n) {
        if (!name) return;
        var m = score(name);
        if (m && (!best || m.score < best.score)) best = { score: m.score, at: n === 0 || name === shown ? m.at : -1 };
      });
      if (best) scored.push({ st: st, score: best.score, at: best.at });
    });
    Object.keys(ALSO).forEach(function (name) {
      if (key.length < 4 || plain(name).indexOf(key) !== 0) return;
      var st = Object.keys(stations).map(function (k) { return stations[k]; }).filter(function (x) { return x.name === ALSO[name]; })[0], had = st && scored.filter(function (x) { return x.st === st; })[0];
      if (had) had.score = Math.min(had.score, 1); else if (st) scored.push({ st: st, score: 1, at: -1 });
    });
    (window.METRO_DATA.places || []).forEach(function (pl) {
      var m = score(pl.name);
      if (m) scored.push({ pl: pl, score: m.score + 1, at: m.at });
    });
    scored.sort(function (a, b) { return a.score - b.score; });
    // A station is the stop on both sides of the road; the planner walks you to the right pole.
    // A landmark is Lanka Metro's own: tied to its nearest stop, with their walking distance.
    return scored.slice(0, 6).map(function (x) {
      var match = x.at >= 0 ? [x.at, x.at + q.length] : null;
      if (x.pl) return { kind: 'landmark', place: x.pl, main: x.pl.name, match: match, score: x.score };
      return { kind: 'stop', station: x.st, main: stationName(x.st), match: match, routes: x.st.routes, score: x.score };
    });
  }

  // Places API (New) over plain HTTPS, so it can use its own key (the map's library would use the map's).
  async function placesFetch(url, fieldMask, payload) {
    var headers = { 'Content-Type': 'application/json', 'X-Goog-Api-Key': PLACES_KEY };
    if (fieldMask) headers['X-Goog-FieldMask'] = fieldMask;
    var res = await within(8000, fetch(url, payload
      ? { method: 'POST', headers: headers, body: JSON.stringify(payload) }
      : { headers: headers }));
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
      if (!/Places API 4/.test(e.message)) return 'offline';           // no signal, not a refusal: worth asking again
      if (G.placesOk) toast(t('toast.placesOff'), 6000);
      G.placesOk = false;
      return [];
    }
  }

  // "CM03", "cm 3" or "SPR1": the line itself.
  function lineMatches(q) {
    var k = q.toUpperCase().replace(/[\s-]/g, '');
    return !/^(CM|SPR)\d*$/.test(k) ? [] : window.METRO_DATA.routes.filter(function (r) { return r.id.indexOf(k) === 0 || r.id.replace(/^([A-Z]+)0+/, '$1').indexOf(k) === 0; })
      .map(function (r) { return { kind: 'line', id: r.id, main: r.id }; });
  }

  function openSuggest(which) {
    S.active = which;
    var q = inputFor(which).value;
    var seq = ++sugSeq;
    var typed = lineMatches(q);
    if (typed.length) { clearTimeout(sugTimer); renderSuggest(typed, q, false); return; }
    var base = [];
    if (!q.trim() && which === 'from' && 'geolocation' in navigator) base.push({ kind: 'me', main: t('search.yourLocation') });
    if (!q.trim()) base = base.concat(ownRows());
    if (!q.trim()) base = base.concat(recent().map(function (p) { return { kind: 'recent', main: pointName(p), place: p }; }));
    var local = localStopMatches(q);
    renderSuggest(base.concat(local), q, true);
    clearTimeout(sugTimer);
    // Google counts every request against the daily limit, so ask only once typing pauses for 0.6 s.
    if (q.trim().length >= 3 && PLACES_KEY && G.placesOk) {
      sugTimer = setTimeout(async function ask() {
        var remote = await googleMatches(q, seq);
        if (remote === null || seq !== sugSeq || S.active !== which) return;
        if (remote === 'offline') {                                    // said in the list, and asked again until there's an answer
          if (!suggestEl.hidden) { renderSuggest(base.concat(local), q, 'offline'); sugTimer = setTimeout(ask, 4000); }
          return;
        }
        // Google's own entry for a bus stop we already list would be a second row for the same place.
        var near = local.slice(0, remote.length ? 3 : 5);
        renderSuggest(base.concat(near, remote), q, false);
      }, 600);
    }
  }

  function boldMatch(text, match) {
    if (!match) return [text];
    return [text.slice(0, match[0]), h('b', { text: text.slice(match[0], match[1]) }), text.slice(match[1])];
  }

  var sugShown = 0;                                                  // when the list last opened: the second tap of two lands on it
  function renderSuggest(items, q, pending) {
    if (suggestEl.hidden) sugShown = Date.now();
    sugItems = items; sugIndex = -1;
    suggestEl.textContent = '';
    items.forEach(function (it, i) {
      var ico, sub;
      if (it.kind === 'me') { ico = h('span', { class: 'sug-ico me' }, icon('my_location')); sub = null; }
      else if (it.kind === 'own') { ico = h('span', { class: 'sug-ico' }, icon(it.own)); sub = it.place ? h('div', { class: 'sug-sub', text: pointName(it.place) }) : null; }
      else if (it.kind === 'own-off') { ico = h('span', { class: 'sug-ico' }, icon('close')); sub = h('div', { class: 'sug-sub', text: it.sub }); }
      else if (it.kind === 'own-keep') { ico = h('span', { class: 'sug-ico' }, icon('arrow_back')); sub = null; }
      else if (it.kind === 'recent') { ico = h('span', { class: 'sug-ico' }, icon('schedule')); sub = null; }
      else if (it.kind === 'landmark') {
        ico = h('span', { class: 'sug-ico' }, icon('location_on'));
        sub = h('div', { class: 'sug-sub', text: t('sug.landmark', { dist: fmtDist(it.place.walk), stop: stopName(it.place.stop) }) });
      } else if (it.kind === 'line') {
        ico = badge(it.id);
        sub = h('div', { class: 'sug-sub', text: t('sug.line') });
      } else if (it.kind === 'stop') {
        ico = h('span', { class: 'sug-ico' }, icon('directions_bus'));
        sub = h('div', { class: 'sug-sub' }, it.routes.map(function (r) { return badge(r, { sm: true }); }));
      } else {
        ico = h('span', { class: 'sug-ico' }, icon('location_on'));
        sub = h('div', { class: 'sug-sub', text: it.sub });
      }
      var row = h('button', {
        class: 'sug', type: 'button', role: 'option', id: 'sug-' + i, tabindex: '-1',
        onMousedown: function (e) { e.preventDefault(); },
        onClick: function () { if (Date.now() - sugShown > 400) chooseSuggestion(it); }
      }, ico, h('div', { class: 'sug-text' }, h('div', { class: 'sug-main' }, boldMatch(it.kind === 'line' ? routeName(it.id) : it.main, it.match)), sub));
      suggestEl.appendChild(it.kind !== 'own' || !it.place ? row : h('div', { class: 'sug-row', role: 'presentation' }, row, h('button', {
        class: 'icon-btn', type: 'button', 'aria-label': t('own.change.' + it.own),
        onMousedown: function (e) { e.preventDefault(); },
        onClick: function () { if (Date.now() - sugShown > 400) startNaming(S.active, it.own); }
      }, icon('edit'))));
    });
    if ((!items.length || pending === 'offline') && q.trim()) {
      var note = pending === 'offline' ? t('sug.offline') : !PLACES_KEY || !G.placesOk ? t('sug.noMatch')
        : q.trim().length < 3 ? t('sug.keepTyping') : t(pending ? 'sug.searching' : 'sug.nothing');
      suggestEl.appendChild(h('div', { class: 'sug-note', text: note }));
    }
    suggestEl.hidden = !suggestEl.childNodes.length;
    inputFor(S.active).setAttribute('aria-expanded', String(!suggestEl.hidden));
  }

  function closeSuggest() {
    clearTimeout(sugTimer); sugSeq++;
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

  /* ---------- Home and Work ----------
   * Two places kept on this device, offered when a box is empty. Not set yet: the next place picked becomes it. */
  var OWN = 'nexthalt.own', naming = null;
  // For some hours on 31 December 2026 they went under another name by mistake: those are taken over.
  (function () {
    try {
      Object.keys(localStorage).filter(function (k) { return k.indexOf('kind,sig,') === 0; }).forEach(function (k) {
        localStorage.setItem(OWN, JSON.stringify(Object.assign(JSON.parse(localStorage.getItem(OWN)) || {}, JSON.parse(localStorage.getItem(k)))));
        localStorage.removeItem(k);
      });
    } catch (e) {}
  })();
  function own() { try { return JSON.parse(localStorage.getItem(OWN)) || {}; } catch (e) { return {}; } }
  function setOwn(k, p) {
    var o = own();
    if (p) o[k] = { lat: p.lat, lng: p.lng, name: p.name, station: p.station, via: p.via }; else delete o[k];
    try { localStorage.setItem(OWN, JSON.stringify(o)); } catch (e) {}
  }
  function ownRows() {
    var o = own();
    // Choosing a place for Home or Work: what's there now can come off, and there's a way out if it was tapped by accident.
    if (naming) return (o[naming] ? [{ kind: 'own-off', own: naming, main: t('own.remove.' + naming), sub: pointName(o[naming]) }] : []).concat([{ kind: 'own-keep', main: t('own.cancel') }]);
    return ['home', 'work'].map(function (k) { return { kind: 'own', own: k, place: o[k] || null, main: t((o[k] ? 'own.' : 'own.add.') + k) }; });
  }
  function startNaming(which, k) {
    naming = k;
    var input = inputFor(which);
    input.placeholder = t('own.type.' + k);
    input.focus();
    openSuggest(which);
  }
  function stopNaming() {
    if (!naming) return;
    naming = null;
    fromInput.placeholder = t(fromInput.getAttribute('data-i18n-placeholder')); toInput.placeholder = t('search.to');
  }
  // The empty start box says "Your location", which looks filled in. Once the location couldn't be had, it asks for a starting point instead.
  // (Kept in the attribute the language switch reads.)
  function startHint(found) {
    var key = found ? 'search.from' : 'search.fromLabel';
    fromInput.setAttribute('data-i18n-placeholder', key);
    if (!naming) fromInput.placeholder = t(key);
  }
  // Home or Work comes off, and back on if that wasn't meant.
  function dropOwn(k, after) {
    var old = own()[k];
    setOwn(k, null); track('own-removed', { which: k });
    toast(t('own.removed.' + k), 7000, t('undo'), function () { setOwn(k, old); after(); });
    after();
  }
  // Every place picked for a box comes through here.
  function take(which, p) {
    if (naming && p) {
      var k = naming, old = own()[k] || null;
      setOwn(k, pointKind(p) === 'my-location' ? Object.assign({}, p, { name: t('own.' + k) }) : p);
      stopNaming();
      toast(t('own.saved.' + k), 7000, t('undo'), function () { setOwn(k, old); if (S.view === 'saved') renderPanel(); });
      track('own-place', { which: k });
    }
    setPoint(which, p);
  }
  // On the saved page: what's kept, and a way to take it off.
  function ownList() {
    var o = own(), list = ['home', 'work'].filter(function (k) { return o[k]; });
    return list.length ? h('ul', { class: 'saved-list' }, list.map(function (k) {
      return h('li', { class: 'saved-item own' }, h('div', { class: 'saved-open' }, h('div', { class: 'saved-ends' }, icon(k), h('b', { text: t('own.' + k) }), h('span', { text: pointName(o[k]) }))),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('own.remove.' + k), onClick: function () { dropOwn(k, renderPanel); } }, icon('close')));
    })) : null;
  }

  async function chooseSuggestion(it) {
    var which = S.active;
    closeSuggest();
    function put(p) { take(which, p); }
    if (it.kind === 'line') {
      inputFor(which).value = S[which] ? pointName(S[which]) : ''; inputFor(which).blur(); syncClearButtons();
      openRoute(it.id, 'fwd');
    } else if (it.kind === 'own') {
      if (it.place) put(Object.assign({}, it.place)); else startNaming(which, it.own);
    } else if (it.kind === 'own-keep') {
      stopNaming(); openSuggest(which);
    } else if (it.kind === 'own-off') {
      stopNaming(); dropOwn(it.own, function () { if (document.activeElement === inputFor(which)) openSuggest(which); });
    } else if (it.kind === 'landmark') {
      var ps = net.stops[it.place.stop];
      put({ lat: ps.lat, lng: ps.lng, name: it.place.name, via: { stop: ps.id, walk: it.place.walk } });
    } else if (it.kind === 'stop') {
      put({ lat: it.station.lat, lng: it.station.lng, name: stationName(it.station), station: it.station.key });
    } else if (it.kind === 'recent') {
      put(Object.assign({}, it.place));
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
    askedFor[which]++;
    S[which] = p;
    inputFor(which).value = p ? pointName(p) : '';
    syncClearButtons();
    if (S.from && S.to) { runPlan(); return; }
    // Where to, with the start left empty: from where you are, as the box says.
    if (p && which === 'to' && !fromInput.value && 'geolocation' in navigator) { useMyLocation('from'); return; }
    if (p && !S[which === 'from' ? 'to' : 'from']) {
      var other = inputFor(which === 'from' ? 'to' : 'from');
      if (!mobileMQ.matches) other.focus();
    }
    if (S.view !== 'route') { S.view = 'home'; S.stop = null; S.result = null; S.sel = -1; renderPanel(); }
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
      askedFor[which]++;                               // typing: where the phone is no longer matters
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
        if (it && !(sugIndex < 0 && it.kind === 'own-off')) chooseSuggestion(it);
      } else if (e.key === 'Escape') { closeSuggest(); input.blur(); }
    });
    input.addEventListener('blur', function () {
      setTimeout(function () {
        if (document.activeElement === input) return;
        if (document.activeElement !== fromInput && document.activeElement !== toInput) closeSuggest();
        if (!input.value.trim()) stopNaming();
        if (S[which]) input.value = pointName(S[which]);   // restore the chosen name if the user wandered off
        else if (input.value.trim() && input.value !== t('search.finding')) pickTyped(which, input.value);
        stopNaming();
        syncClearButtons();
      }, 150);
    });
  }

  // Typed, but nothing picked from the list: take the stop it plainly means, else say what to do.
  function pickTyped(which, text) {
    var m = localStopMatches(text)[0];
    if (m && m.kind === 'stop' && (m.score < 200 || m.score >= 500 || plain(m.main) === plain(text))) {        // it starts with that, or it's a letter out
      take(which, { lat: m.station.lat, lng: m.station.lng, name: stationName(m.station), station: m.station.key });
    } else toast(t('toast.pick'));
  }

  /* =====================================================================
   * Planning. trips.js finds the trips and keeps their times; this file only shows them, and works
   * out no time of its own.
   * =================================================================== */

  var TR;   // set at the start, below

  // The buses and today's timetable, or as much as comes: trips.js waits for this before it answers.
  function ready() {
    var jobs = window.METRO_DATA.routes.map(function (r) { return TT.load(r); });
    if (!live.buses || Date.now() - (live.lastGood || 0) > 60000) jobs.push(pollLive());
    return Promise.all(jobs);
  }

  async function runPlan() {
    if (!S.from || !S.to) return;
    if ((S.from.station && S.from.station === S.to.station) || MP.haversine(S.from, S.to) < 60) { toast(t('toast.same')); return; }
    var seq = ++planSeq, from = S.from, to = S.to, when = S.when;
    S.view = 'loading'; S.sel = -1; S.result = null; S.editing = false;
    renderPanel(); setSheet('peek');
    var lost = await locate([from, to]);
    if (seq !== planSeq) return;
    if (!S.from || !S.to) { S.view = 'home'; renderPanel(); refreshMap(); return; }   // a box was emptied meanwhile: never left on "Finding trips"
    if (lost) {                                                     // never found: ask for a place instead of starting from somewhere old
      var which = lost === from ? 'from' : 'to';
      S[which] = null; S.view = 'home'; inputFor(which).value = ''; if (which === 'from') startHint(false); syncClearButtons(); renderPanel(); inputFor(which).focus();
      return;
    }
    // A time that has gone by since it was chosen means now.
    if (when && !when.by && when.day + when.min * 60000 <= Date.now()) when = S.when = null;
    var r;
    try { r = await TR.plan(from, to, when); } catch (e) {
      console.error(e);
      track('plan-error', { what: String(e && e.message).slice(0, 80) });
      if (seq !== planSeq) return;
      S.view = 'home'; renderPanel(); toast(t('toast.planFailed'), 6000);          // never left waiting
      return;
    }
    if (seq !== planSeq) return;
    if (!S.from || !S.to) { S.view = 'home'; renderPanel(); refreshMap(); return; }   // a box was emptied meanwhile: never left on "Finding trips"
    S.result = r; r.madeBlind = r.blind; r.madeAt = Date.now(); explain(r);
    if (r.over === 'soon') S.when = when = null;                    // it can't be done by then: these are for now
    S.open = {}; S.depLeg = null; S.ride = {}; S.notOn = {}; S.me = {};
    S.view = 'results'; S.sel = r.all.length ? 0 : -1;
    remember(from); remember(to);
    track('trip-planned', { from: pointKind(from), to: pointKind(to), options: r.all.filter(function (o) { return !o.direct; }).length, when: when ? when.by ? 'by' : 'leave' : r.when ? 'next-day' : 'now' });
    renderPanel(); setSheet('peek'); body.scrollTop = 0;
    refreshMap();
    settle();
  }
  // Nothing by bus: say why. No stop near, or no way there.
  function explain(r) {
    if (r.all.some(function (o) { return o.kind === 'bus' || o.direct; })) return;
    r.dead = TR.why(r.from, r.to);
  }
  // Answered with a usual day's times because that day's timetable was slow to come, or never came: it's asked for again until it's in, and then the
  // list is made again.
  var settling = false;
  async function settle() {
    var r = S.result, days = r && Math.max(0, TR.daysTo(r.when)), routes = window.METRO_DATA.routes;
    if (settling || !r || !r.guess || underWay()) return;
    settling = true;
    try {
      await Promise.all(routes.map(function (x) { return TT.load(x, days); }));
      if (S.result === r && !underWay() && routes.filter(function (x) { return TT.known(x.id, days); }).length > (r.knew || 0)) replaceResult(r, await TR.plan(r.from, r.to, S.when));
    } catch (e) { console.warn(e); } finally { settling = false; }
  }
  // Are you part-way through a trip? Then nothing is planned over your head.
  function underWay() { return Object.keys(S.me).some(function (k) { return S.me[k].on || S.me[k].done; }); }
  // A fresh answer in place of the one on the screen; the trip that's open stays open if it's still there.
  function replaceResult(r, r2) {
    if (S.result !== r || underWay()) return;
    // But not when its bus turns out not to run, and the next one is much later.
    var open = S.view === 'detail' ? r.all[S.sel] : null, at = open && r2.all.filter(function (o) { return o.kind === open.kind && o.sig === open.sig && !(r.guess && o.arrive > open.arrive + 15); })[0];
    var going = open && open.told != null && !open.gone;             // on your way: the answer from where you began may not have your bus any more
    if (going && (r2.when || !at)) return;
    var mine = S.trip && S.trip.result === r && S.trip.sel === S.sel && at ? S.trip : null;
    S.result = r2; r2.madeBlind = false; explain(r2); S.depLeg = null;
    S.sel = at ? at.id : r2.all.length ? 0 : -1; S.ride = {}; S.notOn = {}; S.me = {};
    if (mine) PARTS.forEach(function (k) { mine[k] = S[k]; });       // the trip that's followed is this one now
    if (at) { at.opened = true; if (going) ['first', 'dep', 'leave', 'leaveAt', 'source', 'told', 'there'].forEach(function (k) { at[k] = open[k]; }); if (going && !open.pick) TR.retime(r2, null, null, at.id); if (open.pick) { at.pick = open.pick; TR.retime(r2, null, at.id, at.id); } }
    else if (open) { S.view = 'results'; toast(t('toast.changed'), 6000); }
    if (S.view === 'results' || S.view === 'detail') renderPanel();
    refreshMap({ keepView: true });
  }
  // Has the answer on the screen had its day? A new day has begun, the day chosen has gone by, or every bus on the list is over.
  var renewing = 0;
  function renew() {
    var r = S.result, now = Date.now();
    if (!r || underWay() || now - renewing < 60000) return false;
    var shown = S.view === 'detail' ? r.all[S.sel] : null;
    if (shown && shown.gone && shown.moved && r.now - shown.moved.at < 10) return false;                   // the last bus has just gone: you may be on it
    var trips = r.all.filter(function (o) { return !o.direct && !o.extra; });
    var blind = r.madeBlind && live.buses && live.lastGood > r.madeAt;         // the live buses came just after
    if (!blind && !(r.stale && S.view === 'results') && r.madeOn === TT.dayStart(now) && !(r.when && r.ahead < 0) && !(trips.length && trips.every(function (o) { return o.gone; }))) return false;
    renewing = now;
    if (S.when && whenPast(S.when)) S.when = null;
    var when = S.when;
    ready().then(function () { return locate([r.from, r.to]); }).then(function () { return TR.plan(r.from, r.to, when); }).then(function (r2) { replaceResult(r, r2); }, function (e) { console.warn(e); });
    return true;
  }
  // Back at a list from "Your location" after ten minutes or more: you may be somewhere else by now.
  async function elsewhere() {
    var r = S.result, p = S.view === 'results' && r && !underWay() && [r.from, r.to].filter(isHere)[0], was = p && { lat: p.lat, lng: p.lng };
    if (!p) return;
    await locate([p]);
    if (S.result === r && S.view === 'results' && MP.haversine(was, p) > 200) replaceResult(r, await TR.plan(r.from, r.to, S.when));
  }
  function whenPast(w) { return w.day + w.min * 60000 <= Date.now(); }

  function currentJourney(preview) {
    if (!S.result) return null;
    var i = preview != null ? preview : S.sel;
    if ((S.view === 'results' || S.view === 'detail') && i >= 0) return S.result.all[i] || null;
    return null;
  }

  // How far you've got on the open trip: on one of its buses, off one and waiting for the next, or there. Known from a tap or from
  // your location, never guessed from a bus going by: a bus passing your stop says nothing about you. It only moves forward.
  // Before the first bus: how far you still have to walk, if your location is on.
  function progress() {
    if (S.view !== 'detail' || !S.result || S.sel < 0) return null;
    var o = S.result.all[S.sel], n = 0, at = null, first = null;
    if (!o || o.direct) return null;
    o.legs.forEach(function (leg, idx) {
      if (leg.type !== 'bus') return;
      var key = legKey(idx), s = S.me[key] || {}, b = s.on && busById(S.ride[key]);
      first = first || leg;
      if (s.on) at = { trip: o.id, leg: n, key: leg.patternKey, bus: b && busAt(b, legRange(leg)) != null ? b.registration_number : null, along: s.along, seen: s.t };
      else if (s.done) at = { trip: o.id, leg: n + 1, waiting: true, off: s.done };
      n++;
    });
    if (at) {
      if (at.leg >= n) at.finished = true;
      else if (at.waiting && me.on && me.fix && me.fix.acc <= 100) at.away = MP.haversine(me.fix, net.stops[o.legs.filter(function (l) { return l.type === 'bus'; })[at.leg].board]);
      return at;
    }
    var also = S.result.when ? null : aboard(first), bus0 = also && busById(also.bus);
    if (also) return { trip: o.id, leg: 0, key: first.patternKey, bus: bus0 && busAt(bus0, legRange(first)) != null ? bus0.registration_number : null, along: also.s.along, seen: also.s.t };
    if (!me.on || !me.fix || me.fix.acc > 100) return null;
    // Right where the bus is that you're going for, and not before your stop any more: you're with it, not on your way to it.
    var a = meAlong(first), bus = a != null && a > legRange(first).boardAt - 60 && busByReg(o.first && o.first.reg), here = bus && Date.now() - bus.heard < 60000 && MP.haversine(me.fix, bus) < 100;
    return { trip: o.id, away: here ? 0 : MP.haversine(me.fix, net.stops[first.board]), here: MP.haversine(me.fix, S.result.from) > 150 ? herePoint(me.fix) : null };
  }

  // Everything on the screen timed again, from where the buses are now.
  function retime() {
    if (S.when && whenPast(S.when)) { S.when = null; syncWhen(); }
    if (!S.result || !TR || (S.view !== 'results' && S.view !== 'detail') || renew()) return;
    try { TR.retime(S.result, S.view === 'detail' ? onTheWay() : S.trip && S.trip.result === S.result ? onTrip(onTheWay) : null, undefined, S.view === 'detail' ? S.sel : null); } catch (e) {
      // Times that can't be brought up to date mustn't stand there as if they were: a fresh answer instead.
      console.error(e);
      track('retime-error', { what: String(e && e.message).slice(0, 80) });
      // Once a minute at most: planning asks for the buses, and that comes back here.
      if (!underWay() && Date.now() - renewing > 60000) {
        renewing = Date.now();
        var r = S.result;
        TR.plan(r.from, r.to, S.when).then(function (r2) { replaceResult(r, r2); }, function (x) { console.warn(x); });
      }
      return;
    }
    renew();                                                       // the last bus on the list has just gone
  }
  function busById(id) { return (live.buses || []).filter(function (b) { return b.bus_id === id; })[0] || null; }
  function busByReg(reg) { return reg ? (live.buses || []).filter(function (b) { return b.registration_number === reg; })[0] || null : null; }

  // Google's traffic for the buses in the open trip, or in the first options: asked for again when it's old.
  function needTraffic() {
    if (!S.result || S.result.when || document.visibilityState !== 'visible') return;
    var list = S.view === 'detail' ? [S.result.all[S.sel]] : S.view === 'results' ? S.result.all.slice(0, 2) : [], asked = {};
    list.forEach(function (o) {
      (o && !o.gone ? o.legs : []).forEach(function (l) {
        if (l.type !== 'bus' || asked[l.patternKey]) return;
        asked[l.patternKey] = true;
        GR.loadTraffic(l.patternKey, dirGeom(l.routeId, l.patternKey.split(':')[1]));
      });
    });
    if (list.length) window.METRO_DATA.routes.forEach(function (r) { TT.load(r); });   // half-hourly: Lanka Metro changes it during the day
  }

  /* ---------- places used lately, on this device only ---------- */
  var RECENT = 'nexthalt.recent';
  function recent() { try { return JSON.parse(localStorage.getItem(RECENT)) || []; } catch (e) { return []; } }
  function remember(p) {
    if (pointKind(p) === 'my-location' || pointKind(p) === 'map-pin') return;
    var list = recent().filter(function (x) { return x.name !== p.name; });
    list.unshift({ lat: p.lat, lng: p.lng, name: p.name, station: p.station, via: p.via });
    try { localStorage.setItem(RECENT, JSON.stringify(list.slice(0, 5))); } catch (e) {}
  }

  /* ---------- when: now, leaving at a time, or to be there by one ----------
   * S.when is what you asked for: null for now, else { day (that day's midnight in Colombo, ms), min, by }. S.result.when is the
   * moment the trips on the screen are for: not always the same, as when today's buses are over. */
  var DAY_MS = 24 * 60 * 60 * 1000, CLOCK_MS = 330 * 60 * 1000;                // Colombo's clock is five and a half hours ahead
  function midnight() { return Math.floor((Date.now() + CLOCK_MS) / DAY_MS) * DAY_MS - CLOCK_MS; }
  function minuteNow() { return Math.floor((Date.now() - midnight()) / 60000); }
  // "Fri 1 Jan", in the chosen language.
  function dateWord(day) {
    var d = new Date(day + CLOCK_MS), w = DATES[I.lang] || DATES.en;
    return w.days[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + w.months[d.getUTCMonth()];
  }
  function dayWord(day, inside) { var n = Math.round((day - midnight()) / DAY_MS); return n === 0 ? t(inside ? 'day.todayIn' : 'day.today') : n === 1 ? t(inside ? 'day.tomorrowIn' : 'day.tomorrow') : dateWord(day); }
  function whenText(w) {
    if (!w) return S.view === 'results' && S.result ? t('results.now', { time: clockNow(S.result.now) }) : t('when.now');
    return w.first ? t('when.first', { day: dayWord(w.day, true) }) : t(w.by ? 'when.arriveBy' : 'when.leaveAt', { day: dayWord(w.day, w.by), time: clockNow(w.min) });
  }
  function whenButton(w) {
    return h('button', { class: 'chip-btn when-btn', type: 'button', 'aria-haspopup': 'dialog', onClick: openWhen }, icon('schedule'), h('span', { text: whenText(w) }), icon('expand_more'));
  }
  // The one under the two boxes on the start page.
  function syncWhen() {
    if (S.when && whenPast(S.when)) S.when = null;                  // that time has gone by
    var row = $('#when-row');
    row.textContent = '';
    row.appendChild(whenButton(S.when));
    if (S.from && S.to) row.appendChild(h('button', { class: 'btn primary', type: 'button', onClick: runPlan }, t('when.show')));      // back from the list, with both places still there
  }

  // A dial to roll with a finger, like the alarm's on a phone; a tap on a number or the arrow keys do it too. round: it goes on and on.
  // onTurn(index, laps): laps is how many times it went past its end, one way or the other (11 to 12 makes am pm).
  function dial(items, index, label, round, onTurn) {
    var ROW = 44, n = items.length, copies = round ? 7 : 1, mid = Math.floor(copies / 2) * n, raw = mid + index, idle = 0, quiet = true;
    var el = h('div', { class: 'dial', tabindex: '0', role: 'spinbutton', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': n - 1 });
    for (var c = 0; c < copies; c++) items.forEach(function (x, i) { var k = c * n + i; el.appendChild(h('div', { class: 'dial-i', 'aria-hidden': 'true', text: x, onClick: function () { roll(k); } })); });
    function mark() { [].forEach.call(el.children, function (x, k) { x.classList.toggle('on', k === raw); }); el.setAttribute('aria-valuenow', raw % n); el.setAttribute('aria-valuetext', items[raw % n]); }
    function roll(k) { el.scrollTo({ top: Math.max(0, Math.min(n * copies - 1, k)) * ROW, behavior: 'smooth' }); }
    el.addEventListener('scroll', function () {
      var k = Math.max(0, Math.min(n * copies - 1, Math.round(el.scrollTop / ROW)));
      if (k !== raw) { var laps = Math.floor(k / n) - Math.floor(raw / n); raw = k; mark(); if (!quiet) onTurn(raw % n, laps); }
      clearTimeout(idle);
      idle = setTimeout(function () { quiet = false; if (round && Math.floor(raw / n) !== Math.floor(copies / 2)) { raw = mid + raw % n; el.scrollTop = raw * ROW; mark(); } }, 140);
    });
    el.addEventListener('keydown', function (e) { var d = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0; if (d) { e.preventDefault(); quiet = false; roll(raw + d); } });
    ['pointerdown', 'wheel', 'touchstart'].forEach(function (x) { el.addEventListener(x, function () { quiet = false; }, { passive: true }); });
    el.set = function (i) { if (raw % n === i) return; quiet = true; raw = mid + i; el.scrollTop = raw * ROW; mark(); };
    el.start = function () { quiet = true; el.scrollTop = raw * ROW; mark(); };
    return el;
  }
  // Leave now, today or tomorrow; to leave then or to be there by then (the owner's wish, 1 Jan 2027); and a clock to roll. The button says in words what you'll get.
  function openWhen() {
    var form = $('#when-form'), was = S.result && S.view !== 'home' ? S.result.when : S.when, today = midnight(), next = function () { return (Math.floor(minuteNow() / 5) + 1) * 5 % 1440; };
    var mode = !was ? 'now' : was.day <= today ? 'today' : 'tomorrow', by = !!(was && was.by), rolled = !!was, min = was && !was.first ? was.min : was ? 480 : next();
    var H = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(String), MM = [], half = [t('time.am', { time: '' }).trim(), t('time.pm', { time: '' }).trim()], i;
    for (i = 0; i < 60; i += 5) MM.push(('0' + i).slice(-2));
    min = Math.round(min / 5) * 5 % 1440;
    var dh = dial(H, Math.floor(min / 60) % 12, t('when.hour'), true, function (x, laps) { var pm = min >= 720; if (laps % 2) pm = !pm; take((x + (pm ? 12 : 0)) * 60 + min % 60); });
    var dm = dial(MM, min % 60 / 5, t('when.minute'), true, function (x) { take(Math.floor(min / 60) * 60 + x * 5); });
    var dp = dial(half, min >= 720 ? 1 : 0, t('when.half'), false, function (x) { take(min % 720 + x * 720); });
    // A time that has gone by today is meant for tomorrow, as with an alarm.
    function take(m) { min = m; rolled = true; if (mode === 'now') mode = 'today'; if (mode === 'today' && min <= minuteNow()) mode = 'tomorrow'; say(); }
    function turnTo(m) { min = m; dh.set(Math.floor(min / 60) % 12); dm.set(min % 60 / 5); dp.set(min >= 720 ? 1 : 0); }
    function choose(x) {
      mode = x;
      if (x === 'today' && min <= minuteNow()) turnTo(next());
      if (x === 'tomorrow' && !rolled) turnTo(480);                  // most people mean the morning
      say();
    }
    function when() { return mode === 'now' ? null : { day: mode === 'today' ? today : today + DAY_MS, min: min, by: by }; }
    var seg = h('div', { class: 'seg', role: 'group', 'aria-label': t('when.day') }, [['now', t('when.now')], ['today', t('day.today')], ['tomorrow', t('day.tomorrow')]].map(function (x) { return h('button', { type: 'button', 'data-mode': x[0], onClick: function () { choose(x[0]); } }, x[1]); }));
    var go = h('button', { type: 'submit', class: 'btn primary block when-go1' }), dials = h('div', { class: 'dials' }, dh, h('span', { class: 'dial-colon', 'aria-hidden': 'true', text: ':' }), dm, dp);
    var kind = h('div', { class: 'seg small', role: 'group' }, [[false, t('when.leave')], [true, t('when.by')]].map(function (x) { return h('button', { type: 'button', 'data-by': String(x[0]), onClick: function () { by = x[0]; if (mode === 'now') choose('today'); else say(); } }, x[1]); }));
    function say() {
      var w = when();
      if (!w) by = false;                                            // "now" is always about leaving
      [].forEach.call(kind.children, function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-by') === String(by))); });
      [].forEach.call(seg.children, function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-mode') === mode)); });
      dials.classList.toggle('off', mode === 'now');
      go.textContent = !w ? t('when.now') : t(by ? 'when.arriveBy' : 'when.go', { day: dayWord(w.day, true), time: clockNow(w.min) });
    }
    form.textContent = '';
    append(form, [seg, kind, dials, go]);
    form.onsubmit = function (e) {
      e.preventDefault();
      var w = S.when = when();
      closeDialog($('#when'));
      track('when', { mode: !w ? 'now' : w.by ? 'by' : 'leave', days: w ? Math.round((w.day - today) / DAY_MS) : 0 });
      syncWhen();
      if (S.from && S.to) runPlan();
    };
    openDialog($('#when'), '[data-mode=' + mode + ']');
    [dh, dm, dp].forEach(function (d) { d.start(); });
    say();
  }

  // Said once above the list when it isn't for the moment you asked for, or that day's buses aren't settled yet.
  // A road closed at that hour where a trip gets on: said once, on the list and on the trip.
  function noticeAt(key, i, ms) {
    return (window.METRO_DATA.notices || []).filter(function (n) { return n.keys.indexOf(key) >= 0 && i <= n.board && ms >= n.from && ms < n.to; })[0] || null;
  }
  function noticeCard(n) {
    return n ? h('div', { class: 'live-note' }, icon('info'), h('div', null, h('span', { text: n[I.lang] || n.en }), n.url ? ' ' : null, n.url ? h('a', { href: n.url, target: '_blank', rel: 'noopener' }, t('note.source')) : null)) : null;
  }
  function tripNotice(trips) {
    var base = S.result.when ? S.result.when.day : TT.dayStart(Date.now()), found = null;
    trips.forEach(function (o) { o.legs.forEach(function (l) { if (l.type === 'bus' && !found && l.dep != null) found = noticeAt(l.patternKey, l.i, base + l.dep * 60000) || leftOut(l.patternKey, base + l.dep * 60000); }); });
    return noticeCard(found);
  }
  // The trip starts or ends by a stop its line leaves out at that hour: say why it isn't used.
  function leftOut(key, ms) {
    return (window.METRO_DATA.notices || []).filter(function (n) {
      return n.keys.indexOf(key) >= 0 && ms >= n.from && ms < n.to && (n.skip || []).some(function (id) { return [S.result.from, S.result.to].some(function (p) { return p && MP.haversine(p, net.stops[id]) < 600; }); });
    })[0];
  }
  // What's wrong on a line now or later today; at one of its stops: what leaves that stop out.
  function lineNotice(key, id, day) {
    var now = Date.now();
    return (window.METRO_DATA.notices || []).filter(function (n) { return n.keys.indexOf(key) >= 0 && now < n.to && n.from < day + DAY_MS && n.to > day && (!id || (n.skip || []).indexOf(id) >= 0); })[0];
  }
  function fewNote(id, n, day) {
    var a = TT.count(id, n), b = TT.count(id, 0);
    return n > 0 && a && b && a < b * 2 / 3 ? h('div', { class: 'live-note' }, icon('info'), t('note.few', { route: id, n: a, m: b, day: dayWord(day, true) })) : null;
  }
  function whenNotes(r) {
    var out = [], w = r.when, a = r.asked, first = r.all.filter(function (o) { return o.kind === 'bus' && !o.extra; })[0];
    if (first && r.ahead > 0) first.routes.forEach(function (id) { var few = fewNote(id, r.ahead, r.when.day); if (few) out.push(few); });
    if (r.over === 'soon') {
      var soonest = r.all.filter(function (o) { return !o.extra && !o.gone; }).reduce(function (m, o) { return Math.min(m, o.arrive); }, Infinity);
      out.push(h('div', { class: 'live-note' }, icon('directions_bus'), h('div', null, h('b', { text: t('over.early', { time: clockNow(a.min) }) }), ' ', isFinite(soonest) ? h('span', { text: t('over.soonest', { time: clockNow(soonest) }) }) : null)));
    } else if (r.over && w) {
      var days = Math.round((w.day - midnight()) / DAY_MS), text = r.over === 'early' ? t('over.early', { time: clockNow(a.min) })
        : a ? t('over.late', { time: clockNow(a.min), day: dayWord(a.day, true) }) : t(days <= 0 ? 'over.night' : 'over.today');
      out.push(h('div', { class: 'live-note' }, icon('directions_bus'), h('div', null, h('b', { text: text }), ' ',
        h('span', { text: r.over === 'early' ? t('over.thatDay') : t(days <= 0 ? 'over.firstToday' : days === 1 ? 'over.firstTomorrow' : 'over.firstOn', { day: dateWord(w.day) }) }))));
    }
    if (r.loose) out.push(h('div', { class: 'live-note' }, icon('info'), t('note.loose')));
    return out;
  }


  /* =====================================================================
   * Panel rendering
   * =================================================================== */

  function draw() {
    append(body, tripStrip());
    if (S.view === 'loading') renderLoading();
    else if (S.view === 'results') renderResults();
    else if (S.view === 'detail') renderDetail();
    else if (S.view === 'route') renderRoute();
    else if (S.view === 'stop') renderStop();
    else if (S.view === 'saved') renderSaved();
    else renderHome();
  }
  var drawn = '', drawnView = '';
  // The screen for where you are. Should one trip ever fail to show, you get the list back with a word about it, never an empty page.
  function drawSafe() {
    try { draw(); } catch (e) {
      console.error(e);
      track('draw-error', { view: S.view, what: String(e && e.message).slice(0, 80) });
      body.textContent = '';
      if (S.view === 'detail' && S.result) { S.view = 'results'; S.depLeg = null; toast(t('toast.showFailed'), 6000); draw(); }
      else if (S.view !== 'home') { S.view = 'home'; S.result = null; S.sel = -1; S.stop = null; toast(t('toast.showFailed'), 6000); draw(); }
    }
  }
  function renderPanel() {
    body.textContent = '';
    syncCompact();
    syncWhen();
    drawSafe();
    stayAwake();
    document.documentElement.setAttribute('data-view', S.view); drawnView = S.view;
    // On a new screen a screen reader starts at its heading, not on nothing. Not while you're typing in the boxes: that would close them.
    var page = S.view + (S.view === 'detail' && S.depLeg != null ? ' others' : '');
    if (page !== drawn && drawn) {
      var own = $('#page-title'), top = own && !own.hidden ? own : body.querySelector('h2');
      if (top && !S.editing) { top.setAttribute('tabindex', '-1'); top.focus({ preventScroll: true }); }
    }
    drawn = page;
    if (S.view === 'loading') return;
    if (savedBtn) renderSavedBtn();
    saveTrip();
    syncBack();
  }
  // New numbers in place: only the parts that changed are replaced, so the page doesn't jump, and what you were on stays in focus.
  function updatePanel() {
    var real = body, fresh = h('div'), at = [], el = document.activeElement, top = real.scrollTop;
    for (var n = real.contains(el) && el !== real ? el : null; n && n !== real; n = n.parentNode) at.unshift([].indexOf.call(n.parentNode.childNodes, n));
    body = fresh;
    try { draw(); } catch (e) { body = real; renderPanel(); return; } finally { body = real; }
    var olds = [].slice.call(real.childNodes), news = [].slice.call(fresh.childNodes);
    news.forEach(function (x, i) {
      if (!olds[i]) real.appendChild(x);
      else if (olds[i].outerHTML !== x.outerHTML) real.replaceChild(x, olds[i]);
    });
    olds.slice(news.length).forEach(function (x) { real.removeChild(x); });
    real.scrollTop = top;
    if (at.length && !real.contains(document.activeElement)) {
      var to = at.reduce(function (p, i) { return p && p.childNodes[i]; }, real);
      if (to && to.focus) to.focus({ preventScroll: true });
    }
    saveTrip();
  }

  /* ---------- the phone's Back ----------
   * One step back, like the arrow on the screen: other buses, steps, options, start page. While there's somewhere to go back
   * to, one extra entry sits in the browser's history for Back to use up; at the start page Back leaves as usual. */
  function goBack() {
    if (S.view === 'stop') { closeStop(); return; }
    if (S.view === 'detail' && S.depLeg != null) { S.depLeg = null; S.open.day = false; renderPanel(); return; }
    if (S.view === 'detail') { if (S.result.all[S.sel]) S.result.all[S.sel].opened = false; S.view = 'results'; retime(); renderPanel(); setSheet('peek'); refreshMap(); return; }
    if (S.view === 'route') { closeRoute(); return; }
    if (S.view === 'saved') { S.view = S.result && (S.prevView === 'results' || S.prevView === 'detail') ? S.prevView : 'home'; renderPanel(); refreshMap(); return; }
    planSeq++;                                        // a search still going is dropped; the two places stay in their boxes
    S.view = 'home'; S.result = null; S.sel = -1;
    renderPanel(); setSheet('peek'); refreshMap();
  }
  var backEntry = !!(history.state && history.state.nexthalt), skipPop = false, backTimer = null;
  function openLayer() { return [].filter.call(document.querySelectorAll('.modal'), function (m) { return !m.hidden; })[0] || null; }
  function syncBack() {
    clearTimeout(backTimer);
    backTimer = setTimeout(function () {
      var need = S.view !== 'home' || !!openLayer() || !menuEl.hidden;
      if (need && !backEntry) { history.pushState({ nexthalt: true }, ''); backEntry = true; }
      else if (!need && backEntry) { backEntry = false; skipPop = true; history.back(); }
    }, 0);
  }
  window.addEventListener('popstate', function () {
    if (skipPop) { skipPop = false; return; }
    backEntry = false;
    if (openLayer()) closeDialog(openLayer());
    else if (!menuEl.hidden) closeMenu();
    else if (S.view !== 'home') goBack();
    syncBack();
  });

  /* ---------- the open trip survives a refresh ----------
   * Kept in this tab only (sessionStorage: gone when the tab closes), for 3 hours: where from and to,
   * which option, and whether you're on a bus. Per-leg state is keyed "option:leg", so it's stored
   * by leg alone and re-keyed to the option's new number when the trip is planned again. */
  var TRIP_KEY = 'nexthalt.trip', TRIP_TTL = 3 * 60 * 60 * 1000;
  var kept = false;                                                   // the trip kept is the followed one, not what's on the screen
  function forgetTrip() { kept = false; try { sessionStorage.removeItem(TRIP_KEY); } catch (e) {} }
  function saveTrip() {
    try {
      // The trip you're on, whatever is on the screen.
      if (!tripOpen() && tripLive()) { onTrip(function () { keepTrip(S.result.from, S.result.to, null); }); kept = true; return; }
      if (kept) forgetTrip();                                          // it's over, or stopped
      if (!S.from || !S.to) { sessionStorage.removeItem(TRIP_KEY); return; }
      if ((S.view !== 'results' && S.view !== 'detail') || !S.result) return;   // a route page or saved list on top keeps it
      keepTrip(S.from, S.to, S.when);
    } catch (e) {}
  }
  // Kept whole once it was time to leave: planned again from the start it could be gone, as its bus can't be reached from there any more.
  var KEPT = ['kind', 'sig', 'shape', 'whole', 'from', 'to', 'legs', 'direct', 'transfers', 'routes', 'leave', 'leaveAt', 'arrive', 'mins', 'dep', 'first', 'source', 'fare', 'tukFare', 'tukM', 'walkM'];
  function keepTrip(from, to, when) {
      var o = S.result.all[S.sel], pre = S.sel + ':';
      var mine = function (x) {
        var out = {};
        Object.keys(x).forEach(function (k) { if (k.indexOf(pre) === 0) out[k.slice(pre.length)] = x[k]; });
        return out;
      };
      sessionStorage.setItem(TRIP_KEY, JSON.stringify({
        t: Date.now(), from: from, to: to, when: when, day: S.result.when ? S.result.when.day : null, view: S.view, sig: o ? o.kind + ' ' + o.sig : null, pick: o ? o.pick || null : null, bus: o && o.first && !o.gone ? { first: o.first, dep: o.dep, leave: o.leave, leaveAt: o.leaveAt, source: o.source, told: o.told, there: o.there } : null, shape: o ? o.whole || o.shape : null,
        own: o && (underWay() || (S.view === 'detail' && !o.direct && !o.gone)) ? KEPT.reduce(function (z, k) { z[k] = o[k]; return z; }, {}) : null, ride: mine(S.ride), notOn: mine(S.notOn), me: mine(S.me), asked: S.trip && S.trip.result === S.result && S.trip.sel === S.sel ? S.trip.asked : false
      }));
  }
  function restoreTrip() {
    var saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(TRIP_KEY) || 'null'); } catch (e) {}
    if (!saved || !saved.from || !saved.to || Date.now() - saved.t > TRIP_TTL) return false;
    // A ride that's over, or a next bus that was never taken: nothing to come back to.
    var legs = saved.own ? saved.own.legs.filter(function (l) { return l.type === 'bus'; }) : [], riding = false, last = 0, left = 0;
    legs.forEach(function (l, n) { var s = (saved.me || {})[n] || {}; if (s.on && !(s.eta && Date.now() > s.eta + 20 * 60000)) riding = true; else if (s.on) { last = Math.max(last, 1); return; } if (s.done) last = Math.max(last, s.done); else left++; });
    if (last && !riding && Date.now() - last > (left ? 90 : 20) * 60000) { forgetTrip(); return false; }
    S.from = saved.from; S.to = saved.to; S.when = saved.when || null;
    // The trip itself comes back: where "Your location" was when it began doesn't matter any more, so the phone isn't asked.
    if (riding || last || (saved.view === 'detail' && Date.now() - saved.t < 20 * 60000)) [S.from, S.to].forEach(function (p) { if (isHere(p)) p.t = Date.now(); });
    fromInput.value = pointName(S.from); toInput.value = pointName(S.to);
    syncClearButtons();
    Promise.resolve(runPlan()).then(function () {
      if (!S.result || saved.view !== 'detail') return;
      var o = S.result.all.filter(function (x) { return x.kind + ' ' + x.sig === saved.sig; })[0];
      // Part-way through it, the trip itself is what matters, even if it would no longer be suggested from the start.
      var on = saved.day == null && Object.keys(saved.me || {}).some(function (k) { return saved.me[k].on || saved.me[k].done; });
      var own = saved.own && Object.assign({ id: 0, later: [], next: [], why: [], kinds: [], doubt: null, gone: false, known: true }, saved.own), plan = S.result;
      // The day it was for: with nothing left today a trip turns to tomorrow by itself, so that isn't always one you chose.
      var today = saved.day == null, same = today ? !plan.when : !!plan.when && plan.when.day === saved.day;
      var alone = { all: [own], when: null, ahead: 0, over: null, dead: null, stroll: null, needs: null, guess: false };
      if (on && own) {
        o = own; S.when = null; Object.assign(plan, alone); syncWhen();
      // Not on a bus yet: the very trip that was open, as long as it can still be made. (From where it began it may be too late for today's last bus.)
      } else if (own && o && same) Object.assign(o, own, { id: o.id, kinds: o.kinds, why: o.why });
      else if (own && today && saved.bus && (!plan.when || saved.bus.told != null)) {
        Object.assign(own, saved.bus, { opened: true });
        var r1 = Object.assign({}, plan, alone); TR.retime(r1, null, null, 0);
        if (own.gone) { if (!o) return; }
        else if (plan.when) { o = own; S.when = null; Object.assign(plan, alone); syncWhen(); }
        else { o = own; own.id = plan.all.length; plan.all.push(own); }
      } else if (saved.shape && (on || o)) o = TR.keep(S.result, o, saved.shape, saved.sig) || o;
      if (!o) return;
      S.sel = o.id;
      var back = function (x, into) { Object.keys(x || {}).forEach(function (leg) { into[o.id + ':' + leg] = x[leg]; }); };
      back(saved.ride, S.ride); back(saved.notOn, S.notOn); back(saved.me, S.me);
      if (saved.pick && !on) { o.pick = saved.pick; TR.retime(S.result, null, o.id); }      // the bus you'd chosen
      // The bus you were going for, and that you may be on your way to it.
      else if (saved.bus && !on && (S.result.when ? !today && S.result.when.day === saved.day : today)) Object.assign(o, saved.bus);
      o.opened = true;
      S.view = 'detail';
      if (on || saved.asked) follow(saved.asked);
      if (on) keepTrack(true);
      track('trip-restored', { riding: on });
      retime(); renderPanel(); setSheet('steps'); refreshMap();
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
  function failToast(e) { console.warn(e); toast(t('toast.failed')); }

  /* ---------- home ---------- */

  // The beta note at the top of the start page, as it was before the rebuild (the owner's wish, 1 Jan 2027: NextHalt is an internal Verite tool). Closed, it stays closed on this device.
  var BETA_KEY = 'nexthalt.betaNoteClosed2';
  function betaNote() {
    try { if (localStorage.getItem(BETA_KEY) === '1') return null; } catch (e) {}
    return h('div', { class: 'beta-note' },
      h('span', { class: 'beta', text: t('app.beta') }),
      h('span', { class: 'beta-text' }, t('home.beta'), ' ',
        h('a', { href: '#', onClick: function (e) { e.preventDefault(); openAbout(); } }, t('home.betaMore')), ' · ',
        h('a', { href: '#', onClick: function (e) { e.preventDefault(); openFeedback(); } }, t('home.betaTell'))),
      h('button', { class: 'icon-btn sm', type: 'button', 'aria-label': t('common.close'), onClick: function () {
        try { localStorage.setItem(BETA_KEY, '1'); } catch (e) {}
        track('beta-note-closed');
        renderPanel();
      } }, icon('close')));
  }

  function renderHome() {
    append(body, freeCard());
    append(body, betaNote());
    var only = S.from && !S.to ? S.from : S.to && !S.from ? S.to : null, st = only && only.station && stations[only.station];
    if (st) append(body, h('button', { class: 'more-ways', type: 'button', onClick: function () { openStop(st.codes[0].id); } }, t('home.stopTimes', { stop: stationName(st) }), icon('chevron_right')));
    var saved = ACC.state().routes;
    if (saved.length) {
      append(body, [
        h('div', { class: 'section-head' }, h('h2', { text: t('home.saved') }),
          saved.length > 3 ? h('button', { class: 'text-link', type: 'button', onClick: openSaved }, t('home.seeAll', { n: saved.length })) : null),
        savedList(saved.slice(0, 3))
      ]);
    }
    append(body, [
      h('div', { class: 'section-head' }, h('h2', { text: t('home.routes') })),
      h('ul', { class: 'route-list' }, window.METRO_DATA.routes.map(function (r) {
        // The ends, then the places on the way, as on the board of the bus: that's how you tell whether it's yours.
        return h('li', null, h('button', { class: 'route-item', type: 'button', onClick: function () { openRoute(r.id); } },
          badge(r.id, { lg: true }),
          h('div', { class: 'ri-text' }, h('div', { class: 'ri-name', text: routeName(r.id) }), h('div', { class: 'ri-sub', text: r.until && TT.dayName(TT.dayStart(Date.now())) > r.until && TT.count(r.id, 0) === 0 ? t('route.ended', { date: fmtDate(r.until) }) : t('via.' + r.id) })),
          fillLiveCount(h('span', { class: 'ri-live', 'data-live-route': r.id }))));
      })),
      h('p', { class: 'lead-note live-status', text: liveStatusText() })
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
          r.when && !whenPast(r.when) ? h('div', { class: 'st-sub', text: whenText(r.when) }) : null,
          routes.length ? h('div', { class: 'saved-routes' }, routes.map(function (id) { return badge(id, { sm: true }); })) : null),
        h('button', {
          class: 'icon-btn', type: 'button', 'aria-label': t('saved.remove', { from: pointName(r.from), to: pointName(r.to) }),
          onClick: function () { ACC.remove(r.id).then(function () { toast(t('toast.removed')); }, failToast); }
        }, icon('close')));
    }));
  }
  function openSavedRoute(r) {
    S.from = r.from; S.to = r.to;
    if (r.when && !whenPast(r.when)) { S.when = r.when; syncWhen(); }         // saved for a day and time that are still to come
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
    append(body, ownList());
    if (st.routes.length) append(body, savedList(st.routes));
    else append(body, h('div', { class: 'empty' }, icon('bookmark'), h('p', { text: t('saved.empty') })));
    if (!st.user && st.configured) {
      append(body, h('div', { class: 'empty' }, h('p', { text: t('saved.signInHint') }),
        h('button', { class: 'btn primary', type: 'button', onClick: function () { openSignIn(); } }, t('signin.button'))));
    }
  }

  // Save the from/to pair (with the routes of the trip on screen, to show in the list).
  function saveButton(o) {
    var from = S.result.from, to = S.result.to, id = ACC.savedId(from, to);
    return h('button', {
      class: 'btn save' + (id ? ' saved' : ''), type: 'button', 'aria-pressed': String(!!id),
      onClick: function () {
        if (id) { ACC.remove(id).then(function () { toast(t('toast.removed')); }, failToast); return; }
        var st = ACC.state();
        track('route-saved');
        ACC.save(from, to, o.routes, S.when && !S.when.first && !whenPast(S.when) ? S.when : null).then(function () {
          toast(t(!st.user && st.configured ? 'toast.savedDevice' : 'toast.saved'), 5000);
        }, failToast);
      }
    }, icon('bookmark'), t(id ? 'save.saved' : 'save.short'));
  }

  // Home button: clear both places and any trip, back to the start page.
  function goHomePage() {
    planSeq++;   // drop a search still in progress
    try { sessionStorage.removeItem(TRIP_KEY); } catch (e) {}
    S.from = S.to = null; S.when = null; S.result = null; S.sel = -1; S.view = 'home'; S.route = null; S.stop = null;
    S.open = {}; S.depLeg = null; S.editing = false; S.ride = {}; S.notOn = {}; S.me = {};
    fromInput.value = ''; toInput.value = '';
    closeSuggest(); syncClearButtons();
    live.highlight = null; highlightBus();
    renderPanel(); refreshMap(); setSheet('peek'); body.scrollTop = 0;
    if (G.ok) fitToNetwork();
  }

  /* ---------- "Your location" as a start or an end ----------
   * It means where you are at that moment: asked again for every search, also of a saved trip, never where you were the first time. */
  var askedFor = { from: 0, to: 0 };                   // which question to the phone is still wanted for each box
  function isHere(p) { return !!p && (!!p.me || ['Your location', 'ඔබ සිටින ස්ථානය', 'உங்கள் இருப்பிடம்'].indexOf(p.name) >= 0); }     // saved trips keep only the name
  function herePoint(at) { return { lat: at.lat, lng: at.lng, name: t('search.yourLocation'), me: true, t: Date.now() }; }
  // Where you are now. A phone's first answer is often rough: then up to four seconds more for a better one. null: not found.
  var ROUGH_M = 300;
  function whereNow(ms) {
    if (me.on && me.fix && Date.now() - me.heard < 30000 && me.fix.acc <= 100) return Promise.resolve(me.fix);
    return new Promise(function (ok) {
      if (!('geolocation' in navigator)) { ok(null); return; }
      var best = null, watch = null, how = { enableHighAccuracy: true, timeout: ms, maximumAge: 15000 };
      function got(pos) { onFix(pos); if (!best || pos.coords.accuracy <= best.acc) best = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: pos.coords.accuracy }; if (watch != null && best.acc <= 100) end(); }
      function end() { if (watch != null) { navigator.geolocation.clearWatch(watch); watch = null; } ok(best); }
      setTimeout(end, ms + 5000);
      navigator.geolocation.getCurrentPosition(function (pos) {
        got(pos);
        if (!(best.acc > 100)) { end(); return; }
        watch = navigator.geolocation.watchPosition(got, function () {}, how);
        setTimeout(end, 4000);
      }, end, how);
    });
  }
  function useMyLocation(which, done) {
    var input = inputFor(which), mine = ++askedFor[which];
    done = done || function (p) { setPoint(which, p); };
    if (!('geolocation' in navigator)) { input.focus(); return; }
    input.value = t('search.finding');
    whereNow(10000).then(function (at) {
      if (mine !== askedFor[which]) return;            // you've typed or picked something else meanwhile
      if (at && !(at.acc > ROUGH_M)) { startHint(true); done(herePoint(at)); startMe(false, 'search'); return; }
      input.value = ''; if (which === 'from') startHint(false);
      toast(at ? t('toast.rough', { dist: fmtDist(at.acc) }) : t('toast.noLocation'), 7000);
      input.focus();
    });
  }
  // Before a search: the ends that are "your location", as it is now. Not found: where you last were on this page, and that's said; if you never
  // were, or it's only known to within a few hundred metres, that end is given back.
  async function locate(points) {
    var mine = points.filter(isHere);
    if (!mine.length || mine.every(function (p) { return p.t && Date.now() - p.t < 30000; })) return null;
    var at = await whereNow(5000), lost = null, rough = at && at.acc > ROUGH_M;
    if (rough) toast(t('toast.rough', { dist: fmtDist(at.acc) }), 7000);
    mine.forEach(function (p) {
      if (rough) { if (!p.t || Date.now() - p.t > 5 * 60 * 1000) lost = p; return; }
      if (at) { p.lat = at.lat; p.lng = at.lng; p.me = true; p.t = Date.now(); startHint(true); }
      else if (!p.t || Date.now() - p.t > 5 * 60 * 1000) toast(p.t ? t('toast.oldLocation', { time: clockNow((p.t - midnight()) / 60000) }) : t('toast.noLocation'), 7000);
      if (!at && !p.t) lost = p;
    });
    return lost;
  }

  function renderLoading() {
    append(body, h('div', { class: 'list-head' }, h('div', { class: 'lh-text' }, h('div', { class: 'lh-title', text: t('results.finding') }))));
    for (var i = 0; i < 3; i++) append(body, h('div', { class: 'skel' }, h('i'), h('i'), h('i')));
  }

  /* ---------- times and money in words ---------- */

  // A phrase with something other than text in it (a route's plate): {name} is replaced by the node.
  function tx(key, nodes) {
    return t(key).split(/\{(\w+)\}/).map(function (part, i) { return i % 2 ? nodes[part] : part; });
  }
  // Minutes after midnight in Colombo -> "5:42". No am or pm: everything shown is in the next few hours, and the list says what time it is now.
  function clock(m) { m = Math.floor(m) + 1440; return ((Math.floor(m / 60) % 12) || 12) + ':' + ('0' + m % 60).slice(-2); }
  function clockNow(m) { return t(Math.floor(m / 60) % 24 < 12 ? 'time.am' : 'time.pm', { time: clock(m) }); }
  function mins(n) { n = Math.max(1, Math.round(n)); return n < 60 ? t('time.min', { n: n }) : n % 60 ? t('time.hm', { h: Math.floor(n / 60), m: n % 60 }) : t('time.h', { h: n / 60 }); }
  function whole(s) { return s.replace(/ /g, '\u00a0'); }   // "1 min" stays on one line
  // "in 12 min", or the time when it's more than an hour off.
  // A bus that should have left the stop where you get on, and still stands there, can go at any moment: no number of minutes then.
  function anyMinute(leg) { return !S.result.when && !!leg && !leg.on && leg.i === 0 && leg.how === 'waiting' && leg.due != null && leg.due < S.result.now; }
  function soonOf(leg) { return anyMinute(leg) ? t('time.any') : soon(leg.dep); }
  function soon(m) { if (S.result.when) return t('time.at', { time: clock(m) }); var d = Math.floor(m) - Math.floor(S.result.now); return d <= 0 ? t('time.now') : d <= 60 ? t('time.in', { time: whole(mins(d)) }) : t('time.at', { time: clock(m) }); }

  // The same words for another day than today: "the last one that day".
  function dayKey(key) { return S.result && S.result.ahead > 0 ? key + 'Day' : key; }
  function price(o) { return fmtFare(o.fare); }
  // The buses only get you near: the last stretch is by tuk. How far is said, never a price (the owner's wish, 1 Jan 2027).
  function lastBus(o) { return o.legs.filter(function (l) { return l.type === 'bus'; }).pop(); }
  function tukEnd(o) { return !!o && o.legs[o.legs.length - 1].type === 'tuk'; }
  function firstBus(o) { return o.legs.filter(function (l) { return l.type === 'bus'; })[0] || null; }
  function ownStop(o) { return o.legs[0].type === 'bus'; }   // you start at the stop itself, so there's nothing to walk

  // Where a time comes from, in a word, the same word everywhere: a bus we can see on the road, today's timetable, or a usual day's.
  function source(from) { return h('span', { class: 'src ' + (from === 'live' ? 'ok' : 'none') }, t(from === 'timetable' ? 'word.expected' : 'word.' + from)); }

  // Against the time you had to be there by: only just in time, or, once you're on your way, too late.
  function dueText(o) {
    var due = S.result.due != null ? S.result.due : S.result.when && S.result.when.by && o.arrive > S.result.when.min ? S.result.when.min : null;
    if (due != null) return o.arrive > due ? t('by.late', { n: whole(mins(o.arrive - due)), time: clockNow(due) }) : '';
    return o.close != null ? t(o.close < 1 ? 'by.none' : 'by.close', { n: whole(mins(o.close)) }) : '';
  }
  // A departure's name: at its first stop the timetable's minute, whenever it's now expected to go; further on, when it's expected.
  function ownTime(leg) { return leg.i === 0 && leg.due != null ? leg.due : leg.dep; }
  // Why a bus may not come: it stands still, it's the day's last, nobody has confirmed it, or it should have been seen by now.
  function mayNot(r, route, dep) {
    var why = r.why || (S.result.ahead > 0 ? 'loose' : 'unseen');
    return t('warn.' + why, { route: route, time: why === 'stuck' ? whole(mins(r.stuck)) : clock(dep) });
  }
  // A change that could go wrong: time is short, or the bus hasn't been seen when it should have been. And what that would mean.
  function riskText(leg) {
    var r = leg.risk, then = r.last ? t(dayKey(r.tight ? 'warn.lost' : 'warn.ifnotLost')) : r.arrive != null ? t(r.tight ? 'warn.missed' : 'warn.ifnot', { time: clock(r.arrive) }) : '';
    return [r.tight ? t('warn.tight', { wait: whole(mins(Math.max(1, leg.wait))), stop: stopName(leg.board) }) : mayNot(r, leg.routeId, ownTime(leg)), then].filter(Boolean).join(' ');
  }
  function riskyLeg(o) {
    var list = o.legs.filter(function (l) { return l.risk && (l.risk.tight || l.risk.unseen) && !l.on; });
    return list.sort(function (a, b) { return b.risk.tight - a.risk.tight || b.risk.p - a.risk.p; })[0] || null;
  }

  // A first bus that may not come, or that you'd have to run for.
  // What to take if the bus that's due this moment has just gone.
  function ifGone(j) { return !j.route ? t(dayKey('warn.nowLost')) : t(j.stop ? 'warn.nowOther' : 'warn.nowNext', { route: j.route, stop: j.stop ? stopName(j.stop) : '', time: clock(j.dep), arrive: clock(j.arrive) }); }
  function doubtText(o) {
    var d = o.doubt;
    if (d.just) return t('warn.now') + ' ' + ifGone(d.just);
    var leg = o.waiting != null ? o.legs.filter(function (l) { return l.type === 'bus'; })[o.waiting] : firstBus(o), then = d.last ? t(dayKey(d.unseen ? 'warn.ifnotLost' : 'warn.lost')) : d.arrive != null ? t(d.unseen ? 'warn.ifnot' : 'warn.missed', { time: clock(d.arrive) }) : '';
    return [d.unseen ? mayNot(d, leg.routeId, ownTime(leg)) : S.result.when ? t('warn.soon', { wait: whole(mins(Math.max(1, d.spare))) }) : d.first === 'any' ? t('warn.any') : d.first === 'due' ? t('warn.first', { time: clock(leg.due) }) : t('warn.rush', { wait: whole(mins(Math.max(1, d.spare))) }), then].filter(Boolean).join(' ');
  }

  // Why the bus isn't the one shown before.
  function movedText(o) {
    var m = o.moved;
    if (o.gone && m.dep) return t(m.why === 'gone' ? 'moved.wasLast' : 'moved.lastOne', { route: m.route, time: clock(m.dep) });       // nothing after it
    return m.why === 'over' || m.why === 'past' && !m.dep ? t('moved.over') : t('moved.' + m.why, { route: m.route, time: clock(m.dep) });
  }

  // Why you'd pick this one over the first.
  function whyText(o) {
    var w = o.why && o.why[0];
    if (!w) return '';
    if (w.what === 'sooner') return t('why.sooner', { time: mins(w.by) });
    if (w.what === 'later') return t('why.later', { time: mins(w.by) });
    if (w.what === 'first') return t('why.first');
    if (w.what === 'changes') return t(o.transfers ? 'why.fewer' : 'why.direct');
    if (w.what === 'walk') return t('why.walk', { dist: fmtDist(w.by) });
    if (w.what === 'cheaper') return t('why.cheaper', { fare: fmtFare(Math.round(w.by)) });
    return t('why.safer');
  }

  // Said once above the options or the steps when no bus is tracked.
  function liveNote() {
    var r = S.result;
    if (!r) return null;
    var ago = Date.now() - (live.lastGood || 0), off = live.clock && live.clock.runs ? Math.abs(live.clock.gap) : 0;
    if (off > 120000) return h('div', { class: 'live-note' }, icon('schedule'), t('note.clock', { time: whole(mins(off / 60000)) }));
    if (!r.when && !r.usual && live.reading && ago > 60000 && !live.off) return h('div', { class: 'live-note' }, icon('schedule'), t('note.checking'));
    if (!r.when && !r.blind && ago > 90000) return h('div', { class: 'live-note' }, icon('cloud_off'), t('note.lost', { time: whole(mins(ago / 60000)) }));
    if (!r.blind && !r.usual) return null;
    return h('div', { class: 'live-note' }, icon('cloud_off'), t(r.usual ? 'note.usual' : 'note.blind'));
  }

  // The tracked buses on their way to the stop where a leg gets on, nearest first.
  function nextBuses(leg) {
    var k = leg.patternKey.split(':');
    return busesTo(k[0], k[1], net.routes[k[0]].dirs[k[1]].stops.indexOf(leg.board));
  }

  /* ---------- where the bus is among the stops ---------- */

  // The last stop a bus has passed on its route direction, and the stop it's at (within 30 m), or -1.
  function busPlace(b, routeId, dir) {
    var g = dirGeom(routeId, dir), last = -1;
    g.stopAt.forEach(function (a, i) { if (a <= b.along + 15) last = i; });
    return { last: last, at: last >= 0 && b.along - g.stopAt[last] <= 30 ? last : -1 };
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
  // What's known about your ride on a leg is kept by which bus of the trip it is: steps come and go (a walk to the stop), its buses don't.
  function legKey(idx) { return S.sel + ':' + S.result.all[S.sel].legs.slice(0, idx).filter(function (l) { return l.type === 'bus'; }).length; }
  function legRange(leg) {
    var k = leg.patternKey.split(':'), d = net.routes[k[0]].dirs[k[1]], g = dirGeom(k[0], k[1]);
    var bi = d.stops.indexOf(leg.board), ai = bi;
    while (ai < d.stops.length - 1 && d.stops[ai] !== leg.alight) ai++;
    return { route: k[0], dir: k[1], d: d, g: g, board: bi, alight: ai, boardAt: g.stopAt[bi], alightAt: g.stopAt[ai] };
  }

  // The bus you're on: how far along you are, as far as is known. Another way that starts with that same bus goes by it too.
  function rideBus(leg, key) {
    var s = S.me[key], at = s && s.on ? { s: s, bus: S.ride[key] } : leg.on ? aboard(leg) : null;
    return at ? { bus_id: at.bus || null, along: at.s.at != null ? at.s.at : at.s.along } : null;
  }
  // You're on the bus this leg needs, by the trip that's followed: { s, bus }.
  function aboard(leg) {
    return S.trip && !tripOpen() ? onTrip(function () {
      var at = stage(), s = at && at.s;
      return s && !s.past && at.leg.patternKey === leg.patternKey && s.along < legRange(leg).alightAt - 100 && s.along > legRange(leg).boardAt - 100 ? { s: s, bus: S.ride[at.key] } : null;
    }) : null;
  }
  function rideLive(leg, b) {
    var R = legRange(leg), left = R.g.stopAt.filter(function (a, i) { return i > R.board && i <= R.alight && a > b.along + 15; }).length;
    var stop = stopName(leg.alight);
    if (left <= 0 || R.alightAt - b.along < 60) return { cls: 'ok', text: t('ride.getOff', { stop: stop }) };
    if (left === 1) return { cls: 'ok', text: t('ride.nextStop', { stop: stop }) };
    return { cls: 'ok', text: t('ride.status', { stops: t('stops', { n: left }), stop: stop }) };
  }

  function footLine() {
    // Short on purpose: how times are worked out is in About.
    return h('div', { class: 'footnote' }, t('foot.short', { date: asAt() }), ' ',
      h('a', { href: OFFICIAL_MAP, target: '_blank', rel: 'noopener' }, t('foot.officialMap')), ' · ',
      h('a', { href: '#', onClick: function (e) { e.preventDefault(); openAbout(); } }, t('foot.about')));
  }

  /* ---------- results ---------- */

  // The trip in one row: walks worth knowing about, and the buses in riding order.
  function plates(o) {
    var out = [];
    o.legs.forEach(function (l) {
      var x = l.type === 'bus' ? badge(l.routeId) : l.type === 'tuk' ? h('span', { class: 'by' }, icon('local_taxi'), t('word.tuk') + ' ' + fmtDist(l.m))
        : l.mins >= 3 || o.direct ? h('span', { class: 'by' }, icon('directions_walk'), t('time.min', { n: l.mins })) : null;
      if (!x) return;
      if (out.length) out.push(icon('chevron_right', 'sep'));
      out.push(x);
    });
    return h('span', { class: 'plates' }, out);
  }
  // A wait as it can be said. The bus planned on is the one you can count on, and an earlier one often turns up: of 177 waits said to be 20 to 40
  // minutes, the real one was 13 in the middle and 10 or more longer in 6% (1 Jan 2027, recorded buses). Shorter ones are about right.
  function waitSaid(n) { return t(n >= 20 ? 'time.upTo' : 'time.about', { time: mins(n) }); }
  // How long you wait for each next bus, and where: it matters as much as the walks (the owner's wish, 1 Jan 2027).
  function waitLine(o, shown) {
    var w = o.legs.filter(function (l) { return l.type === 'bus'; }).slice(1).filter(function (l) { return l.wait >= 1 && !(l.risk && l.risk.tight && shown === riskText(l)); });
    return w.length ? h('span', { class: 'opt-wait' }, icon('schedule'), h('span', null, w.map(function (l) {
      var said = t('opt.wait', { time: '\n', stop: stopName(l.board) }).split('\n');
      return h('span', { class: 'ow' }, said[0], h('b', { text: waitSaid(l.wait) }), said[1]);
    }))) : null;
  }
  // One line of small print: the most urgent thing about this trip.
  function smallPrint(o) {
    var f = firstBus(o), tight = riskyLeg(o);
    if (o.gone) return { warn: true, text: t('warn.over') };
    if (!f) return null;
    if (o.doubt) return { warn: true, text: doubtText(o) };
    if (o.last && !(tight && tight.risk.last)) return { warn: true, text: t(dayKey('warn.last')) };
    if (tight) return { warn: true, text: riskText(tight) };
    if (dueText(o)) return { warn: true, text: dueText(o) };
    if (o.moved) return { warn: true, text: movedText(o) };
    var text = t('opt.first', { route: f.routeId, stop: stopName(f.board), when: soonOf(f) });
    if (o.hurry && !S.result.when) text += '. ' + t(o.hurry.rush ? 'opt.hurry' : 'opt.sooner', { time: clock(o.hurry.dep) });
    return { source: o.source, text: text };
  }
  // One that can't be drawn is left out; the others still show.
  function cardSafe(o) { try { return card(o); } catch (e) { console.error(e); track('card-error', { what: String(e && e.message).slice(0, 80) }); return null; } }
  function card(o) {
    var note = smallPrint(o), why = whyText(o), times = clock(o.leave) + ' → ' + clock(o.arrive);
    return h('button', {
      class: 'opt' + (o.gone ? ' gone' : ''), type: 'button', 'aria-current': String(o.id === S.sel),
      'aria-label': [why, t('opt.aria', { leave: clock(o.leave), arrive: clock(o.arrive), time: mins(o.mins) }), o.routes.length ? t('opt.buses', { n: o.routes.length }) + ': ' + o.routes.join(', ') : t('opt.walk'),
        o.direct ? '' : price(o), note ? note.text : ''].filter(Boolean).join('. '),
      onClick: function () { openTrip(o.id); },
      onMouseenter: function () { if (!mobileMQ.matches && G.ok) refreshMap({ preview: o.id, keepView: true }); },
      onFocus: function () { if (!mobileMQ.matches && G.ok) refreshMap({ preview: o.id, keepView: true }); }
    },
      why ? h('span', { class: 'opt-why', text: why }) : null,
      h('span', { class: 'opt-top' }, h('b', { text: times }), h('span', { class: 'opt-facts' }, h('span', { text: mins(o.mins) }), o.direct ? null : h('span', { text: price(o) }))),
      plates(o),
      waitLine(o, note && note.text),
      note ? h('span', { class: 'opt-note' + (note.warn ? ' warn' : '') }, note.warn ? icon('warning') : source(note.source), h('span', { text: note.text })) : null);
  }

  function renderResults() {
    var r = S.result, list = r.all.filter(function (o) { return !o.hidden; }), extra = list.filter(function (o) { return o.extra; }), bus = list.filter(function (o) { return !o.extra; });
    append(body, h('div', { class: 'list-head' },
      h('h2', { class: 'lh-title' + (list.length ? ' sr-only' : ''), text: list.length ? t('results.ways', { n: bus.length }) : pointName(r.from) + ' → ' + pointName(r.to) }),
      whenButton(r.when)));
    append(body, whenNotes(r));
    if (!bus.some(function (o) { return !o.direct; })) append(body, deadNote(r));
    append(body, [list.length ? liveNote() : null, tripNotice(bus.filter(function (o) { return !o.direct && !o.gone; }))]);
    if (r.stroll) append(body, h('div', { class: 'live-note' }, icon('directions_walk'), t('note.stroll', { time: mins(r.stroll) })));
    append(body, bus.map(cardSafe));
    var one = bus.filter(function (o) { return !o.direct; });
    if (one.length === 1 && !one[0].gone && one[0].later.length) append(body, h('div', { class: 'laters' }, h('span', { text: t('list.later') }), one[0].later.slice(0, 2).map(function (x) {
      return h('button', { class: 'later-chip', type: 'button', onClick: function () { track('later-from-list'); openTrip(one[0].id); pick(one[0], x.id); } }, clock(x.leave) + ' → ' + clock(x.arrive));
    })));
    if (extra.length && S.open.extra) append(body, extra.map(cardSafe));
    else if (extra.length) append(body, h('button', { class: 'more-ways', type: 'button', onClick: function () { track('more-ways'); S.open.extra = true; renderPanel(); } }, t('results.more'), icon('expand_more')));
    body.onmouseleave = function () { if (!mobileMQ.matches && S.view === 'results') refreshMap({ keepView: true }); };
    var best = body.querySelector('.opt');
    if (best) best.classList.add('best');
  }
  function deadNote(r) {
    var d = r.dead;
    if (!d) return null;
    var off = r.needs, base = r.when ? r.when.day : TT.dayStart(Date.now());
    var text = off ? (off.day > base ? t('warn.over') + ' ' : '') + t('dead.unlisted', { routes: off.routes.join(', '), day: dayWord(off.day, true) }) : d.what === 'far' ? t('dead.far', { place: pointName(d.end === 'from' ? r.from : r.to), stop: stopName(d.stop), dist: fmtDist(d.m) }) : t('dead.none');
    return h('div', { class: 'dead' }, icon('directions_bus'), h('p', { class: 'dead-head', text: text }));
  }

  // Another way that was offered on the open trip: opened as a trip of its own. If the open one was being followed, this one is from now on.
  function takeWay(f) {
    track('quicker-way');
    var asked = S.trip && tripOpen() && S.trip.asked, o = TR.join(S.result, f), id = f.x.call.b.id;
    if (o.id !== S.sel) openTrip(o.id);
    if (asked) follow(true);
    if (!o.first || o.first.id !== id) pick(o, id);                  // by the bus that was offered, not that way's first one
    else { refreshView(); refreshMap(); }
  }
  function openTrip(id) {
    var o = S.result.all[id];
    track('option-opened', { rank: id + 1, buses: o.direct ? 0 : o.transfers + 1, direct: !!o.direct });
    S.sel = id; S.view = 'detail'; S.depLeg = null; o.opened = true;
    followOpen();
    renderPanel(); body.scrollTop = 0;
    setSheet('steps'); refreshMap();
    needTraffic();
  }

  // Google Maps directions from a to b (a free link, not an API call). Six decimals is about 10 cm.
  function gmapsUrl(a, b, mode) {
    function ll(p) { return p.via ? encodeURIComponent(p.name + ', Sri Lanka') : +p.lat.toFixed(6) + ',' + +p.lng.toFixed(6); }      // a built-in place: where it is, not its stop
    return 'https://www.google.com/maps/dir/?api=1&origin=' + ll(a) + '&destination=' + ll(b) + '&travelmode=' + mode;
  }
  function backBtn(label, onClick) {
    return h('button', { class: 'icon-btn back-btn', type: 'button', 'aria-label': label, onClick: onClick }, icon('arrow_back'));
  }

  /* ---------- directions ----------
   * What to do, step by step, each with its time. The top says when to go; a change that could be missed carries its
   * warning; where the bus is now and the stops on the way open with a tap. */
  function renderDetail() {
    var o = S.result.all[S.sel];
    live.highlight = o.direct ? null : followedBus(o);
    highlightBus();
    if (S.depLeg != null && o.legs[S.depLeg]) return renderDepartures(o, S.depLeg);
    append(body, [headOf(o), liveNote(), S.result.loose ? h('div', { class: 'live-note' }, icon('info'), t('note.loose')) : null, tripNotice([o]), meCard(o)].concat(o.wrong || offRoute(o) ? [] : [steps(o), hintOf(o), lastBack(o)]).concat([h('div', { class: 'spacer' }), tripBar(o)]));
  }

  // When to go, when you'd arrive, what it costs, and one later (or sooner) choice.
  function headOf(o) {
    if (o.wrong || offRoute(o)) return h('div', { class: 'trip-head' }, backBtn(t('detail.back'), goBack), h('div', { class: 'th-main' }, h('div', { class: 'th-r1' }, h('h2', { text: t(o.wrong ? 'ride.offNext' : 'go.strayed') }))));
    var back = backBtn(t('detail.back'), goBack), sum, main, side = '', started = o.riding != null || o.waiting != null || o.done;
    var home = o.legs[o.legs.length - 1];
    if (o.done && strayed(o)) main = t('go.strayed');
    else if (o.done && arrived(o)) main = t('me.arrived', { place: pointName(o.to) });
    else if (o.done) {
      var far = home.type === 'walk' && home.mins >= 3;
      main = home.type === 'tuk' ? t('step.tuk', { place: pointName(o.to) }) : far ? t('step.walk', { place: pointName(o.to) }) : t('go.arrived', { place: pointName(o.to) });
      side = far ? mins(home.mins) : '';
    }
    else if (o.riding != null) {
      var on = o.legs.filter(function (l) { return l.on; })[0], left = Math.max(0, on.arr - Math.floor(S.result.now));
      var s = S.me[legKey(o.legs.indexOf(on))] || {}, unsure = s.past || s.stuck;
      main = t(s.past ? 'go.past' : 'go.off', { stop: stopName(on.alight) }); side = unsure ? '' : left < 1 || (s.on && legRange(on).alightAt - (s.at != null ? s.at : s.along) < 60) ? t('time.now') : t('time.in', { time: whole(mins(left)) });
    } else if (o.waiting != null && !o.gone) {
      var nx = o.legs.filter(function (l) { return l.type === 'bus'; })[o.waiting];
      main = t('go.next', { route: nx.routeId, stop: stopName(nx.board) }); side = soonOf(nx);
    } else if (o.going || o.overdue) {
      main = t('go.next', { route: firstBus(o).routeId, stop: stopName(firstBus(o).board) }); side = soonOf(firstBus(o));
    } else {
      var ahead = S.result.when, wait = ahead ? 99 : o.leave - Math.floor(S.result.now), stop = ownStop(o);
      main = o.gone ? t('warn.over') : wait < 1 ? t(stop ? 'go.nowStop' : 'go.now') : t(stop ? 'go.stop' : 'go.leave', { time: ahead ? clockNow(o.leave) : clock(o.leave) });
      side = ahead ? dayWord(ahead.day) : o.gone || wait < 1 ? '' : t('time.in', { time: whole(mins(wait)) });
    }
    var say = S.result.when ? clockNow : clock;
    sum = o.done || o.gone || unsure ? [] : [tukEnd(o) ? t('go.arriveTuk', { stop: stopName(lastBus(o).alight), time: say(o.arrive) }) : t('go.arrive', { time: say(o.arrive) }), started ? null : mins(o.mins), o.direct ? null : price(o)].filter(Boolean);
    var next = !started && o.later[0], sooner = o.pick && !started, gone = o.moved && o.moved.why === 'gone' && busByReg(o.moved.bus && o.moved.bus.reg);
    return h('div', { class: 'trip-head' }, back, h('div', { class: 'th-main' },
      h('div', { class: 'th-r1' }, h('h2', { text: main }), !side ? null : S.result.when && !started ? h('button', { class: 'th-in th-day', type: 'button', 'aria-haspopup': 'dialog', onClick: openWhen }, side) : h('span', { class: 'th-in', text: side })),
      h('div', { class: 'th-r2' }, sum.map(function (x) { return h('span', { text: x }); })),
      o.doubt && !o.gone && o.riding == null && !o.done ? h('div', { class: 'th-warn' }, icon('warning'), h('span', { text: o.doubt.just && o.doubt.just.x ? t('warn.now') : doubtText(o) })) : null,
      o.doubt && o.doubt.just && o.doubt.just.x && !o.gone && o.riding == null && !o.done ? h('button', { class: 'th-later offer', type: 'button', onClick: function () { takeWay(o.doubt.just); } }, h('span', { text: ifGone(o.doubt.just) }), icon('chevron_right')) : null,
      o.last && !(o.doubt && (o.doubt.last || o.doubt.arrive != null)) && !o.gone && !started ? h('div', { class: 'th-warn' }, icon('warning'), t(dayKey('warn.last'))) : null,
      o.overdue && o.riding == null && !o.done ? h('div', { class: 'th-warn' }, icon('schedule'), h('span', { text: t(o.unseen ? 'warn.unseenDue' : 'warn.overdue', { time: clock(o.waiting != null ? o.legs.filter(function (l) { return l.type === 'bus'; })[o.waiting].dep : o.dep) }) })) : null,
      !o.gone && !o.done && dueText(o) ? h('div', { class: 'th-warn' }, icon('warning'), h('span', { text: dueText(o) })) : null,
      o.moved ? h('div', { class: 'th-warn' }, icon('warning'), h('span', { text: movedText(o) }),
        gone ? h('button', { class: 'chip-btn', type: 'button', onClick: function () { onBus(o, gone); } }, t('go.onIt')) : null) : null,
      o.offer && o.offer.x ? h('button', { class: 'th-later offer', type: 'button', onClick: function () { takeWay(o.offer); } },
        h('span', { text: t('go.quicker', { route: firstBus(o.offer).routeId, stop: stopName(firstBus(o.offer).board), time: clock(o.offer.arrive), fare: price(o.offer) }) }), icon('chevron_right')) : null,
      o.safer && !started ? h('button', { class: 'th-later', type: 'button', onClick: function () { pick(o, o.safer.id); } }, h('span', { text: t(ownStop(o) ? 'go.saferStop' : 'go.safer', { leave: clock(o.safer.leave) }) })) : null,
      sooner ? h('button', { class: 'th-later', type: 'button', onClick: function () { pick(o, null); } }, h('span', { text: t('go.back') })) : null,
      o.hurry && !started && !S.result.when ? h('button', { class: 'th-later', type: 'button', onClick: function () { pick(o, o.hurry.id); } }, h('span', { text: t(o.hurry.rush ? 'go.hurry' : 'go.sooner', { route: firstBus(o).routeId, time: clock(o.hurry.rush ? o.hurry.dep : o.hurry.leave), arrive: clock(o.hurry.arrive) }) })) : null,
      next ? h('button', { class: 'th-later', type: 'button', onClick: function () { pick(o, next.id); } },
        h('span', { text: t(ownStop(o) ? 'go.laterStop' : 'go.later', { leave: clock(next.leave), arrive: clock(next.arrive) }) })) : null,
      o.offer && !o.offer.x ? h('button', { class: 'th-later offer', type: 'button', onClick: function () { TR.switchTo(o); refreshView(); refreshMap(); } },
        h('span', { text: t('go.offer', { stop: stopName(o.offer.legs[0].alight), routes: o.offer.routes.slice(1).join(', '), time: clock(o.offer.arrive) }) }), icon('chevron_right')) : null));
  }
  function arrived(o) { return me.on && !!me.fix && Date.now() - me.heard < 60000 && MP.estimateWalk(me.fix, o.to) + (o.to.via ? o.to.via.walk || 0 : 0) <= Math.max(40, Math.min(me.fix.acc || 0, 80)); }
  // Too far from the first stop to be on your way there, for half a minute, on a trip that began where you were.
  function offRoute(o) { return o.astray != null && !o.done && o.riding == null && o.waiting == null && S.result.now - o.astray >= 0.5; }
  // Its last bus is over, but you're nowhere near where it should have left you.
  function strayed(o) {
    var end = o.legs.filter(function (l) { return l.type === 'bus'; }).pop();
    return !tukEnd(o) && me.on && !!me.fix && Date.now() - me.heard < 60000 && MP.haversine(me.fix, o.to) > 700 && MP.haversine(me.fix, net.stops[end.alight]) > 700;
  }
  // Under the steps. The further off a bus is, the more its time can still move; and a page that's closed can't tell you anything.
  function hintOf(o) {
    var started = o.riding != null || o.waiting != null || o.done;
    var text = started && !o.done ? t('go.keepOpen') : asked() && beforeLeaving(o) && S.result.ahead <= 0 ? t(me.refused ? 'go.keepLeaveOnly' : 'go.keepLeave') : started || o.gone || o.direct ? '' : S.result.ahead > 0 ? t('go.checkDay') : o.leave - S.result.now >= 20 ? t('go.check', { time: clock(o.leave - 10) }) : '';
    return text ? h('div', { class: 'footnote hint', text: text }) : null;
  }
  // "I'm on it": your word for it, so the trip follows that bus from here.
  function onBus(o, b, idx) {
    if (idx == null) idx = o.legs.indexOf(o.legs.filter(function (l) { return l.type === 'bus'; })[o.waiting || 0]);
    var key = legKey(idx), R = legRange(o.legs[idx]);
    if (stillAt(o.legs[idx], b)) { toast(t('ride.stillAt', { stop: stopName(o.legs[idx].board) }), 7000); return; }
    track('on-this-bus', { route: o.legs[idx].routeId });
    readySound();
    o.missed = o.moved;
    delete S.notOn[key];
    S.ride[key] = b.bus_id;
    S.me[key] = { on: true, along: Math.max(R.boardAt, b.along || 0), t: Date.now(), tap: Date.now(), from: Date.now() };
    S.depLeg = null;
    follow(true);
    trackTrip(true);
    refreshView(); refreshMap(); body.scrollTop = 0;
  }
  // Take another departure of the same trip (null: back to the one suggested).
  function pick(o, id) {
    o.pick = id ? { id: id } : null;
    if (!id) o.first = null;
    o.moved = null;                                                 // your choice now, not something that happened to your bus
    if (S.result.ahead > 0) TR.retime(S.result, null, o.id);
    refreshView(); refreshMap({ keepView: true }); body.scrollTop = 0;
  }
  function refreshView() { retime(); renderPanel(); }

  // Will I get home? For an open trip that ends after 3 pm today, looked up again every quarter of an hour. A line's last departure of the day doesn't
  // always run (4 of 16 on 30 Dec 2026 didn't), so the time given is the last one that doesn't rest on it; one after that is only mentioned.
  function lastBack(o) {
    var r = S.result, b = r.back;
    if (r.when || o.direct || o.arrive < 15 * 60) return null;
    if (!b || Date.now() - b.at > 15 * 60 * 1000) {
      b = r.back = Object.assign({}, b, { at: Date.now() });
      (async function () {
        async function last(sure) {
          for (var i = 0, m = [1559, 1320, 1140]; i < m.length; i++) {
            var x = await TR.plan(r.to, r.from, { day: midnight(), min: m[i], by: true }, { quiet: true, sure: sure }), w = x.over ? null : x.all.filter(function (y) { return y.kind === 'bus'; }).sort(function (p, q) { return q.leave - p.leave; })[0];
            if (w) return w.leave;
          }
          return null;
        }
        var sure = await last(true), any = await last(false);
        Object.assign(b, { known: true, sure: sure, more: any != null && (sure == null || any > sure + 1) ? any : null });
        if (S.result === r && S.view === 'detail') updatePanel();
      })().catch(function (e) { console.warn(e); });
    }
    if (!b.known) return null;
    var end = b.more != null ? b.more : b.sure, sure = b.sure != null && b.sure > o.arrive, more = b.more != null && b.more > o.arrive;
    var text = end == null ? t('trip.noneBack') : end <= o.arrive ? t('trip.noBack', { time: clockNow(end) })
      : sure && more ? t('trip.backSure', { time: clockNow(b.sure) }) + ' ' + t('trip.backMore', { time: clockNow(b.more) }) : t('trip.back', { time: clockNow(end) }) + (more ? ' ' + t('trip.backMaybe') : '');
    return h('div', { class: 'footnote hint', text: text });
  }
  // One button, for whichever comes next: being told when to leave, then when to get off.
  function tripBar(o) {
    var early = beforeLeaving(o) && o.leave - S.result.now >= 1, can = early ? !asked() : !(me.on && tripOpen()) && 'geolocation' in navigator;
    return h('div', { class: 'trip-bar' }, saveButton(o),
      !can || o.direct || o.done || (S.result.when && !startable(o)) ? null : h('button', { class: 'btn primary start', type: 'button', onClick: function () { readySound(); if ('geolocation' in navigator) startMe(false); follow(true); me.leaveAsk = early && S.result.ahead <= 0; if (me.leaveAsk) toast(t('go.keepLeave'), 7000); tellLeave(); renderPanel(); } },
        t(early ? 'trip.startLeave' : 'trip.start')));
  }
  function beforeLeaving(o) { return !o.direct && !o.gone && !o.done && o.riding == null && o.waiting == null; }
  function asked() { return !!(S.trip && S.trip.asked && tripOpen()); }
  // Time to leave, said out loud to whoever asked for it: five minutes before (if there's that much), when it's time, and again if the bus turns out to come
  // earlier. By the clock, not by the last redraw: with the page in the background nothing is redrawn, but this may still get through.
  function tellLeave() {
    if (!S.trip || !S.trip.asked) return;
    onTrip(function () {
      var o = S.result && S.result.all[S.sel], k = S.trip.leave;
      if (!o || !beforeLeaving(o) || S.result.ahead > 0) return;
      var f = firstBus(o), now = (Date.now() - TT.dayStart(Date.now())) / 60000, left = o.leave - now, which = { route: f.routeId, dep: clock(f.dep) };
      var spare = f.dep - now - (ownStop(o) ? 0 : o.legs[0].mins), begun = left < 1 && spare > 10.5;
      if (!k) k = S.trip.leave = { bus: f.bus.id, dep: f.dep, said: o.leave, soon: left < 7, now: left < 1 && !begun };
      // Every bus has its own: going for a later one, by choice or because the first has gone, it starts afresh.
      else if (k.bus !== f.bus.id) { if (f.dep >= k.dep + 3) k = S.trip.leave = { bus: f.bus.id, said: o.leave, soon: left < 5, now: false }; k.bus = f.bus.id; }
      k.dep = f.dep;
      if (k.now) return;
      // Never kept quiet by where you seem to be: a home beside the stop, or one rough reading, and somebody who counts on it would miss the bus.
      function say(key, more) { ping(); toast(t(key + (ownStop(o) ? 'Stop' : ''), Object.assign({}, which, more)), 15000); track('leave-alert', { what: key }); }
      // You live beside the stop, or are there long before your bus: there's no leaving to speak of. Then it goes by the bus, ten minutes before and three.
      if (begun || k.near && left < 1) {
        k.near = true;
        if (spare > 10.5 || k.three || (k.ten && spare > 3.5)) return;
        if (spare <= 3.5) k.three = true;
        k.ten = true; ping(); toast(t('leave.bus', Object.assign({ time: whole(mins(Math.max(1, Math.round(f.dep - now)))) }, which)), 15000); track('leave-alert', { what: 'leave.bus' });
        return;
      }
      k.near = false;
      if (left < 0.75) { k.now = true; say('leave.now'); }
      else if (o.leave <= k.said - 3 && left <= 15) { k.said = o.leave; k.soon = k.soon || left < 6; say('leave.earlier', { time: clock(o.leave) }); }       // (further off it may well change back)
      else {
        k.said = Math.max(k.said, o.leave);
        if (!k.soon && left <= 5.5) { k.soon = true; say('leave.soon', { time: whole(mins(Math.max(1, Math.round(left)))) }); }
      }
    });
  }

  // A trip for later can be started from an hour before you leave.
  function startable(o) { return S.result.ahead <= 0 && o.leave - S.result.now <= 60; }

  // When each part begins and ends: what's behind you as it really was (you may have caught an earlier bus), the rest as expected.
  function reallyAt(o) {
    var day = TT.dayStart(Date.now()), out = o.legs.map(function (l, i) {
      var s = S.me[legKey(i)] || {}, m = function (ms, or) { return ms ? Math.floor((ms - day) / 60000) : or; };
      return l.type === 'bus' && (s.done || s.on) ? { dep: m(s.from, l.dep), arr: m(s.done, l.arr) } : { dep: l.dep, arr: l.arr };
    });
    for (var i = out.length - 2; i >= 0; i--) {
      var next = out[i + 1].dep != null ? out[i + 1].dep : out[i + 1].arr;
      if (out[i].arr > next) out[i].arr = next;
      if (out[i].dep > out[i].arr) out[i].dep = out[i].arr;
    }
    return out;
  }
  function steps(o) {
    var ol = h('ol', { class: 'steps' }), n = o.legs.length;
    function step(cls, color, time, main, subs, more) {
      ol.appendChild(h('li', { class: 'st ' + cls, style: color ? '--c:' + color : null },
        h('span', { class: 'st-time', text: time == null ? '' : clock(time) }), h('span', { class: 'st-rail', 'aria-hidden': 'true' }),
        h('div', { class: 'st-main' }, h('div', { class: 'st-what' }, main), subs, more || null)));
    }
    function sub(text, cls) { return text ? h('div', { class: 'st-sub' + (cls ? ' ' + cls : ''), text: text }) : null; }
    function mapsLink(leg) {
      var mode = leg.type === 'tuk' ? 'driving' : 'walking';
      return h('a', { class: 'st-map', href: gmapsUrl(leg.from, leg.to, mode), target: '_blank', rel: 'noopener', onClick: function () { track('maps-link', { mode: mode }); },
        'aria-label': t('detail.walkingLink') }, t('step.map'), icon('open_in_new'));
    }
    var past = o.riding != null || o.waiting != null || !!o.done, bus = -1, when = reallyAt(o);
    o.legs.forEach(function (leg, idx) {
      var next = o.legs[idx + 1], prev = o.legs[idx - 1], key = legKey(idx);
      if (leg.type === 'bus') bus++;
      if (leg.on || (o.waiting != null && leg.type === 'bus' && bus >= o.waiting)) past = false;
      if (leg.type !== 'bus') {
        // A walk between two buses is told at the stop where you get off, unless you start with it.
        if (prev && prev.type === 'bus' && next) return;
        var toPlace = !next, name = toPlace ? pointName(o.to) : stopName(leg.to.stopId);
        if (prev && prev.type === 'bus') return;
        step(leg.type + (past ? ' past' : ''), null, when[idx].dep, t(leg.type === 'tuk' ? 'step.tuk' : 'step.walk', { place: name }),
          [sub(leg.type === 'tuk' ? legDist(leg) : [mins(leg.mins), legDist(leg)].filter(Boolean).join(', ')),
            !prev && next && !past && next.dep - leg.arr >= 4 ? sub(t('step.early', { time: clock(leg.arr) })) : null, mapsLink(leg)]);
        if (toPlace) step('end', null, leg.arr, pointName(o.to), viaNote(o.to));
        return;
      }
      // Get on.
      var id = 'st-' + key, open = S.open[id] != null ? S.open[id] : !!leg.on, stops = leg.stopIds.length - 1;
      var more = h('div', { class: 'st-more', id: id, hidden: !open }, legMore(o, leg, idx));
      var head = h('button', { class: 'st-btn', type: 'button', 'aria-expanded': String(open), 'aria-controls': id, onClick: toggler(id, more) },
        h('span', { class: 'st-line' }, leg.on ? tx('step.riding', { route: badge(leg.routeId) }) : tx('step.on', { route: badge(leg.routeId), to: legTo(leg) })), icon('expand_more'));
      var soonest = !past && !leg.on && !ol.querySelector('.next');
      step('on' + (past ? ' past' : leg.on ? ' now' : soonest ? ' next' : ''), leg.color, leg.on ? null : anyMinute(leg) && leg.due < S.result.now - 2 && !(idx && !past && when[idx - 1].arr > leg.due) ? leg.due : when[idx].dep, head, [      // a late bus's own time, unless you only get there after it
        leg.on ? null : sub([t('stops', { n: stops }), past ? null : mins(leg.arr - leg.dep), fmtFare(leg.fare)].filter(Boolean).join(', ')),
        past ? null : statusLine(leg, idx, key)
      ], more);
      // Get off, and what comes next: a wait, a walk, or you're there.
      var change = next && next.type === 'walk' && o.legs[idx + 2] ? next : null, onward = change ? o.legs[idx + 2] : next && next.type === 'bus' ? next : null, end = next && next.type !== 'bus' && !change ? next : null;
      var last = !next, subs = past || leg.stopIds.length < 3 ? [] : [sub(t('step.after', { stop: stopName(leg.stopIds[leg.stopIds.length - 2]) }))];
      if (change) subs.push(h('div', { class: 'st-sub' }, stopName(onward.board) === stopName(leg.alight) ? t('step.changeNear', { dist: legDist(change) }) : t('step.changeWalk', { time: mins(change.mins), stop: stopName(onward.board), dist: legDist(change) }), ' ', mapsLink(change)));
      if (onward && !past) subs.push(tight(onward) ? tightBox(onward, !change) : sub(t(change ? 'step.wait' : 'step.waitSame', { time: waitSaid(onward.wait) })));
      if (onward && !past && o.bonus && o.bonus.n === bus + 1) subs.push(sub(t('bonus.step', { route: o.bonus.route }), 'bonus'));
      if (end) subs.push(end.type === 'tuk' ? h('div', { class: 'st-sub tuk' }, icon('local_taxi'), h('span', null, t('step.tukFrom', { place: pointName(o.to), dist: legDist(end) }), ' ', mapsLink(end))) : h('div', { class: 'st-sub' }, t('step.endWalk', { time: mins(end.mins), place: pointName(o.to), dist: legDist(end) }), ' ', mapsLink(end)));
      step((last && o.to.station ? 'end' : 'off') + (past ? ' past' : ''), leg.color, when[idx].arr, t('step.off', { stop: stopName(leg.alight) }), subs);
      if (end) step('end', null, end.type === 'tuk' ? null : end.arr, pointName(o.to), viaNote(o.to));
      else if (last && !o.to.station) step('end', null, leg.arr, pointName(o.to), viaNote(o.to));
    });
    if (o.direct) return ol;
    return ol;
    function tight(l) { return l.risk && (l.risk.tight || l.risk.unseen); }
  }
  function legDist(leg) { return (GR.walkNow(leg.from, leg.to, leg.type) ? '' : '~') + fmtDist(leg.m); }
  function viaNote(p) {
    if (!p.via) return null;
    return h('div', { class: 'st-sub', text: t('detail.via', { stop: net.stops[p.via.stop] ? stopName(p.via.stop) : p.via.stop }) });
  }
  function tightBox(leg, same) {
    var r = leg.risk;
    if (!r.tight) return [h('div', { class: 'st-sub', text: t(same ? 'step.waitSame' : 'step.wait', { time: waitSaid(leg.wait) }) }), h('div', { class: 'tight' }, icon('warning'), h('span', { text: riskText(leg) }))];
    return h('div', { class: 'tight' }, icon('warning'), h('div', null, h('b', { text: t(same ? 'step.tightSame' : 'step.tight', { time: whole(mins(Math.max(1, leg.wait))) }) }), ' ',
      r.last ? t(dayKey('warn.lost')) : r.arrive != null && !r.next ? t('warn.missed', { time: clock(r.arrive) }) : r.arrive != null ? t('step.missed', { route: r.next.route, dep: clock(r.next.dep), time: clock(r.arrive) }) : ''));
  }

  // Where this bus is, in minutes and stops; or that it hasn't set off, and what its time goes by.
  function statusLine(leg, idx, key) {
    var ride = leg.on ? rideBus(leg, key) : null;
    if (ride) return (S.me[key] || {}).past ? null : h('div', { class: 'st-sub live ok' }, rideLive(leg, ride).text);
    if (leg.on) return null;
    var R = legRange(leg), text;
    if (leg.source === 'live') {
      var b = busByReg(leg.bus.reg), n = b ? R.g.stopAt.filter(function (a, i) { return i <= R.board && a > b.along + 15; }).length : 0;
      var ago = b ? (Date.now() - (b.place ? b.place.t : b.heard)) / 60000 : 0;
      text = b && b.place && b.place.stuck >= 8 && n ? t('live.stuck', { time: whole(mins(b.place.stuck)), stops: t('stops', { n: n }) }) : ago > 1.7 ? t(n ? 'live.lost' : 'live.lostNear', { time: whole(mins(ago)), stops: t('stops', { n: n }), when: soon(leg.dep) })  : b && b.leaving && R.board === 0 ? t('live.leavingNow') : b && Math.abs(R.boardAt - b.along) <= 40 ? t(((S.result.all[S.sel] || {}).doubt || {}).just ? 'live.due' : 'live.here') : n ? t(leg.dep <= S.result.now ? 'live.dueNow' : 'live.in', { when: soon(leg.dep), stops: t('stops', { n: n }) }) : t('live.near', { when: soon(leg.dep) });
      return h('div', { class: 'st-sub live ok' }, h('span', { text: text }));
    }
    if (S.result.when && leg.due != null) text = t('word.' + leg.source) + (R.board === 0 ? '' : ': ' + t('live.setsOff', { stop: stopName(R.d.stops[0]), time: clock(leg.due), here: clock(leg.dep) }));
    else if ((leg.how === 'waiting' || leg.how === 'coming') && leg.due != null && leg.due < S.result.now - 2) text = t('live.overdue', { time: clock(leg.due), stop: stopName(R.d.stops[0]) });
    else text = t('word.' + leg.source) + ': ' + (leg.how === 'waiting' || leg.how === 'coming' ? R.board === 0 ? t('live.leavesHere') : t('live.leaves', { stop: stopName(R.d.stops[0]) }) : t('live.unseen'));
    return h('div', { class: 'st-sub src-line' }, h('span', { text: text }));
  }

  // Opened with a tap: where the bus is now, the stops you ride past, and the other buses.
  function legMore(o, leg, idx) {
    var key = legKey(idx), R = legRange(leg), ride = leg.on ? rideBus(leg, key) : null, out = [], b = busByReg(leg.source === 'live' && leg.bus.reg);
    if (b && !leg.on && R.boardAt - b.along > 40) out.push(h('h4', { text: t('step.where') }), approach(leg, b, R));
    out.push(h('h4', { text: t('step.stops') }));
    var rows = [], from = leg.on ? ride && ride.along : null, k = R.board - 1, seq = leg.stopIds.map(function (id) { return k = R.d.stops.indexOf(id, k + 1); });      // seq: which stops of the line (closed ones aren't among them)
    // On the bus: where it is and what's still to come. The stops behind you are no use any more.
    leg.stopIds.forEach(function (id, n) {
      var i = seq[n], a = R.g.stopAt[i], passed = from != null && a <= from + 15, here = passed && from - a <= 30;
      if (!passed || here) rows.push(h('li', { class: (here ? 'bus-here' : '') + (i === R.board || i === R.alight ? ' key' : '') }, h('span', { class: 'o', 'aria-hidden': 'true' }), h('span', { text: here ? t('ride.busAt', { stop: stopName(id) }) : stopName(id) })));
      else if (i < R.alight && R.g.stopAt[seq[n + 1]] > from + 15) rows.push(h('li', { class: 'bus-here' }, busMark(leg.color), h('span', { text: t('ride.busHere') })));
    });
    out.push(h('ul', { class: 'progress' }, rows));
    if (leg.on && S.me[key] && S.me[key].on) out.push(h('button', { class: 'text-btn not-on', type: 'button', onClick: function () { notOn(key); } }, t('ride.notOn')));
    out.push(h('button', { class: 'st-others', type: 'button', onClick: function () { track('bus-list-opened', { route: leg.routeId }); S.depLeg = idx; renderPanel(); body.scrollTop = 0; } },
      t('step.others', { route: leg.routeId }), icon('chevron_right')));
    return out;
  }
  // Your location is at the stop, and that bus is somewhere else.
  function stillAt(leg, b) {
    return !!(b && me.on && me.fix && Date.now() - me.heard < 30000 && me.fix.acc <= 100 && MP.haversine(me.fix, net.stops[leg.board]) < 120 && Date.now() - b.heard < 90000 && MP.haversine(me.fix, b) > 400);
  }
  // "I'm on that bus" taken back: then you missed it, as it said before.
  function missedAgain() {
    var o = S.result.all[S.sel];
    if (o && o.missed && !o.moved) o.moved = Object.assign({}, o.missed, { at: S.result.now });
    if (o) o.missed = null;
  }
  function notOn(key) {
    var now_ = S.result.all[S.sel];
    if (S.ride[key]) notBus[S.ride[key]] = true;
    if (now_.before != null) {                                          // it had gone over to this bus by itself: back to the trip you had
      S.me[key] = { no: Date.now() }; delete S.ride[key]; now_.hidden = now_.gone = true;
      if (S.trip && S.trip.sel === S.sel) S.trip.sel = now_.before;
      S.sel = now_.before; refreshView(); refreshMap();
      return;
    }
    S.notOn[key] = S.ride[key]; delete S.ride[key];
    S.me[key] = { no: Date.now() };
    S.result.all[S.sel].offer = null; missedAgain();
    refreshView();
  }
  // The stops your bus still has to pass before yours.
  function approach(leg, b, R) {
    var p = busPlace(b, R.route, R.dir), rows = [];
    for (var i = Math.max(0, p.last); i <= R.board; i++) {
      var name = stopName(R.d.stops[i]);
      if (i === p.at) rows.push(h('li', { class: 'bus-here' }, busMark(leg.color), h('span', { text: t('prog.busAt', { stop: name }) })));
      else if (i > p.last) rows.push(h('li', { class: i === R.board ? 'yours' : null }, h('span', { class: 'o', 'aria-hidden': 'true' }), h('span', { text: name }), i === R.board ? h('span', { class: 'note', text: t('prog.youGetOn') }) : null));
      if (i === p.last && p.at !== i) rows.push(h('li', { class: 'bus-here' }, busMark(leg.color), h('span', { text: t('prog.busHere') })));
    }
    return h('ul', { class: 'progress' }, rows);
  }

  // The bus drawn large on the map: the one you're on, else the first one you'll take.
  function followedBus(o) {
    var on = o.legs.filter(function (l) { return l.on; })[0], leg = on || firstBus(o), b = leg && busByReg(leg.bus && leg.bus.reg);
    return b && (on || leg.source === 'live' || leg.how === 'waiting') ? b.bus_id : null;
  }

  /* ---------- the other buses of one line at your stop ----------
   * From the same predicted timetable as the trip itself. For the first bus, tapping one takes it instead. */
  function renderDepartures(o, idx) {
    var leg = o.legs[idx], R = legRange(leg), key = legKey(idx), canPick = leg === firstBus(o) && o.riding == null && o.waiting == null;
    append(body, h('div', { class: 'trip-head' }, backBtn(t('dep.back'), goBack), h('div', { class: 'th-main' },
      h('div', { class: 'st-line' }, badge(leg.routeId), h('span', { text: t('towards', { to: legTo(leg) }) })), h('div', { class: 'th-r2' }, h('span', { text: t('dep.at', { stop: stopName(leg.board) }) })))));
    // It opens around your own bus. Only the ones this trip works with can be taken: near enough to reach, and there in time if you asked for that.
    var every = TR.calls(leg.patternKey, leg.i, null, S.result), ok = canPick ? TR.firsts(S.result, o) : {}, mine = every.map(function (x) { return !!leg.bus && (x.id === leg.bus.id || (!!x.reg && x.reg === leg.bus.reg)); }).indexOf(true);
    var list = S.open.day ? every : every.slice(Math.max(0, mine - 2)).slice(0, 6);
    if (!list.length) append(body, h('div', { class: 'dep-note', text: t('dep.none', { route: leg.routeId }) }));
    append(body, h('ul', { class: 'dep-list' }, list.map(function (x) {
      var yours = leg.bus && (x.id === leg.bus.id || (x.reg && x.reg === leg.bus.reg));
      var b = x.source === 'live' ? busByReg(x.reg) : null, n = b ? R.g.stopAt.filter(function (a, i) { return i <= R.board && a > b.along + 15; }).length : 0;
      var main = [h('span', { class: 'dep-main' }, h('span', { class: 'dep-when', text: x.any != null && !S.result.when ? clock(x.any) + '  ' + t('time.any') : (S.result.when ? clockNow(x.dep) : clock(x.dep)) + (!S.result.when && Math.floor(x.dep) - S.result.now <= 60 ? '  ' + soon(x.dep) : '') }),
        h('span', { class: 'dep-sub' }, source(x.source), n ? t('dep.stopsBefore', { stops: t('stops', { n: n }) }) : null)),
        yours ? h('span', { class: 'dep-right' }, icon('check'), t('dep.yours')) : ok[x.id] ? h('span', { class: 'dep-right take' }, t('dep.take')) : null];
      return h('li', null, ok[x.id] && !yours ? h('button', { type: 'button', class: 'dep-row', onClick: function () { S.depLeg = null; pick(o, x.id); } }, main) : h('div', { class: 'dep-row' + (yours ? ' picked' : '') }, main));
    })));
    if (every.length > list.length) append(body, h('button', { class: 'more-ways', type: 'button', onClick: function () { S.open.day = true; renderPanel(); } }, t('dep.all', { n: every.length - list.length }), icon('expand_more')));
    if (S.result.when) return;
    // Buses already past your stop, not yet where you get off: if you're on one, pick it to follow your ride.
    var past = (live.buses || []).filter(function (b) {
      return b.dir && b.dir.route.id === R.route && b.dir.key === R.dir && !b.wrongWay && b.off <= 150 && b.along > R.boardAt + 30 && b.along < R.alightAt - 30;
    }).sort(function (a, b) { return a.along - b.along; });
    if (!past.length) return;
    append(body, [h('div', { class: 'section-head' }, h('h2', { text: t('dep.passedTitle') })), h('ul', { class: 'dep-list' }, past.map(function (b) {
      return h('li', null, h('div', { class: 'dep-row' },
        h('span', { class: 'dep-main' }, h('span', { class: 'dep-when', text: t('dep.passedNext', { stop: stopName(nextStopOf(b)) }) }), h('span', { class: 'dep-sub', text: t('dep.passedWhen', { dist: fmtDist(b.along - R.boardAt), stop: stopName(leg.board) }) })),
        h('button', { class: 'chip-btn', type: 'button', onClick: function () {
          onBus(o, b, idx);
        } }, t('dep.onThis'))));
    }))]);
  }

  /* ---------- one stop: every line that calls there, by day ----------
   * The next few times of each line; a tap shows the whole day, hour by hour, like the board at a stop. From the same predicted
   * timetable as the trips. S.stop: { ids: [this side and the other side of the road], line: only this one, day: null for today }. */
  function openStop(id, line) {
    track('stop-page');
    var st = stations[stationOf[id]];
    if (S.view !== 'stop') S.stopFrom = S.view;
    S.stop = { id: id, ids: st ? st.codes.map(function (c) { return c.id; }) : [id], line: line || null, day: null, open: {} };
    if (line) S.stop.open[line + '@' + id] = true;
    S.view = 'stop';
    renderPanel(); setSheet('steps'); body.scrollTop = 0;
    if (G.ok) { G.iw.close(); fitTo([{ lat: net.stops[id].lat, lng: net.stops[id].lng }]); }
    loadDay();
  }
  function closeStop() {
    S.view = S.stopFrom === 'route' && S.route ? 'route' : S.result && (S.stopFrom === 'results' || S.stopFrom === 'detail') ? S.stopFrom : 'home';
    S.stop = null;
    renderPanel(); setSheet('peek'); refreshMap();
  }
  // That day's departure times, and today's traffic-free live buses, as they come in.
  function loadDay() {
    var s = S.stop, n = TR.daysTo({ day: s.day == null ? midnight() : s.day });      // the day on the calendar: before 3 am that's not yet today's service
    Promise.all(window.METRO_DATA.routes.map(function (r) { return TT.load(r, Math.max(0, n)); })).then(function () {
      if (S.view !== 'stop' || S.stop !== s) return;
      // Nothing left today: tomorrow's times, not an empty page.
      if (n === 0 && !s.asked && !stopLines(s).some(function (x) { return TR.calls(x.key, x.i, midnight()).some(function (c) { return c.dep >= minuteNow(); }); })) { s.asked = s.over = true; s.day = midnight() + DAY_MS; renderPanel(); loadDay(); return; }
      updatePanel();
    });
  }
  function stopLines(s) {
    var seen = {}, out = [];
    s.ids.forEach(function (id) {
      TR.net.at[id].forEach(function (x) {
        var L = TR.net.lines[x.key], k = x.key + '@' + id;
        if (seen[k] || x.i >= L.stops.length - 1 || (s.line && k !== s.line + '@' + s.id)) return;   // nobody gets on at the last stop
        seen[k] = true;
        out.push({ id: k, key: x.key, i: x.i, route: L.route, dir: L.dir, pole: id });
      });
    });
    return out.sort(function (a, b) { return a.route < b.route ? -1 : a.route > b.route ? 1 : a.dir < b.dir ? -1 : 1; });
  }
  function renderStop() {
    var s = S.stop, today = midnight(), day = s.day == null ? today : s.day, now = minuteNow(), isToday = day === today, any = false, loose = false;
    append(body, [h('div', { class: 'detail-head' }, backBtn(t('common.back'), closeStop),
      h('div', { class: 'dh-text' }, h('div', { class: 'tl-line' }, s.line ? badge(s.line.split(':')[0]) : null, h('span', { class: 'tl-name', text: stopName(s.id) })),
        h('div', { class: 'dh-sub', text: s.line ? t('towards', { to: dirTo(s.line.split(':')[0], s.line.split(':')[1]) }) : t('stop.times') }))),
      null]);
    function nextTimes(list) {
      return h('div', { class: 'sl-next' }, list.slice(0, 3).map(function (c) {
        var d = Math.floor(c.dep) - now;
        return h('span', { class: 'sl-time' + (c.source === 'live' ? ' ok' : '') }, h('b', { text: clockNow(isToday && c.any != null ? c.any : c.dep) }), isToday && d <= 60 ? h('small', { text: c.any != null ? t('time.any') : c.source === 'live' ? t('stop.liveIn', { when: d <= 0 ? t('time.now') : t('time.in', { time: whole(mins(d)) }) }) : d <= 0 ? t('time.now') : t('time.in', { time: whole(mins(d)) }) }) : null);
      }), list.length > 3 && !s.line ? h('span', { class: 'sl-last', text: t('stop.last1', { time: clockNow(list[list.length - 1].dep) }) }) : list.length <= 3 ? h('span', { class: 'sl-last', text: t(isToday ? 'stop.lastToday' : 'stop.lastDay') }) : null);
    }
    var lines = stopLines(s), usual = false;
    if (!lines.length && s.line) { s.line = null; lines = stopLines(s); }        // that line ends here; others may start
    if (s.over) append(body, h('div', { class: 'live-note' }, icon('schedule'), t('stop.over')));
    var told = {};
    lines.forEach(function (x) { if (!told[x.route]) { told[x.route] = true; append(body, fewNote(x.route, Math.max(0, TR.daysTo({ day: day })), day)); } });
    if (isToday || s.over) lines.forEach(function (x) { append(body, noticeCard(lineNotice(x.key, x.pole, today))); });
    lines.forEach(function (x) {
      var list = TR.calls(x.key, x.i, day).filter(function (c) { return !isToday || c.dep >= now; });
      if (list.length) any = true;
      if (TT.loose(x.route, Math.max(0, TR.daysTo({ day: day })))) loose = true;
      if (list.some(function (c) { return c.source === 'usual'; })) usual = true;
      var head = h('div', { class: 'sl-top' }, badge(x.route), h('span', { class: 'sl-to', text: t('towards', { to: dirTo(x.route, x.dir) }) }), icon('chevron_right', 'go'));
      var times = list.length ? nextTimes(list) : h('div', { class: 'st-sub', text: t(isToday ? 'stop.noneLeft' : 'stop.none') });
      append(body, h('button', { type: 'button', class: 'stop-line', onClick: function () { openRoute(x.route, x.dir, { tab: 'times', stop: x.pole }); } }, head, times));
    });
    if (!lines.length) append(body, h('div', { class: 'dep-note', text: t('stop.last') }));
    if (loose) append(body, h('div', { class: 'live-note' }, icon('info'), t('note.loose')));
    if (any && usual) append(body, h('div', { class: 'dep-note', text: t('stop.noteUsual') }));
    append(body, [h('div', { class: 'spacer' }), h('div', { class: 'trip-bar' }, popupActions({ lat: net.stops[s.id].lat, lng: net.stops[s.id].lng, name: stopName(s.id), stopId: s.id, station: stationOf[s.id] && stations[stationOf[s.id]] ? stations[stationOf[s.id]].key : null }))]);
  }
  // A whole day, a row for each hour: "6 am  6:05  6:20  6:45".
  function hours(list) {
    var rows = {}, order = [];
    list.forEach(function (c) { var hh = Math.floor(c.dep / 60); if (!rows[hh]) { rows[hh] = []; order.push(hh); } rows[hh].push(c); });
    return h('div', { class: 'hours' }, order.map(function (hh) {
      return h('div', { class: 'hour' }, h('span', { class: 'hh', text: t(hh % 24 < 12 ? 'time.am' : 'time.pm', { time: (hh % 12) || 12 }) }), h('span', { class: 'mm' }, rows[hh].map(function (c) { return h('span', { class: c.source === 'live' ? 'ok' : null, text: clock(c.dep) }); })));
    }));
  }

  /* ---------- one route ---------- */

  function renderRoute() {
    var r = net.routes[S.route];
    var dir = r.dirs[S.routeDir] ? S.routeDir : 'fwd', other = dir === 'fwd' ? 'rev' : 'fwd';
    var d = r.dirs[dir], ids = d.stops;
    var m = d.m.reduce(function (a, b) { return a + b; }, 0);
    var sub = t('route.facts', { to: dirTo(r.id, dir), stops: t('stops', { n: ids.length }), dist: fmtDist(m) }), key = r.id + ':' + dir, tab = S.routeTab === 'times' ? 'times' : 'stops';
    append(body, [
      h('div', { class: 'detail-head' },
        backBtn(t('common.back'), closeRoute),
        h('div', { class: 'dh-text' },
          h('div', { class: 'tl-line' }, badge(r.id, { lg: true, bus: true }), h('span', { class: 'tl-name', text: routeName(r.id) })),
          h('div', { class: 'dh-sub', text: sub }),
          live.byRoute[r.id] ? h('div', { class: 'live ok' }, liveDot(), t('route.liveNow', { n: live.byRoute[r.id] })) : null)),
      h('div', { class: 'seg tabs', role: 'tablist' }, [['stops', t('route.tabStops')], ['times', t('route.tabTimes')]].map(function (x) {
        return h('button', { type: 'button', role: 'tab', 'aria-selected': String(x[0] === tab), onClick: function () { S.routeTab = x[0]; renderPanel(); setSheet(x[0] === 'times' ? 'steps' : 'peek'); loadRoute(); } }, x[1]);
      })),
      r.dirs[other] ? h('button', { class: 'towards', type: 'button', 'aria-label': t('route.flip'), onClick: function () { S.routeDir = other; S.routeStop = S.timesAt = null; renderPanel(); refreshMap(); loadRoute(); } }, h('span', { text: t('towards', { to: dirTo(r.id, dir) }) }), icon('swap_vert')) : null,
      noticeCard(lineNotice(key, null, midnight()))
    ]);
    append(body, tab === 'times' ? routeTimes(r, dir, ids, key) : [h('p', { class: 'lead-note tap-stop', text: t('route.tapStop') }), routeStops(r, dir, ids, key), routeBuses(r)]);
  }
  // The stops in order. A tap opens one: when its next buses come, and from or to there.
  function routeStops(r, dir, ids, key) {
    var now = minuteNow();
    return h('ol', { class: 'stop-list', style: '--c:' + r.color }, ids.map(function (id, i) {
      // Other routes stopping within 80 m (either side of the road): where you can change.
      var others = uniqueRoutes(servedNear(net.stops[id], 80)).filter(function (x) { return x !== r.id; }), open = S.routeStop === id, more = null;
      if (open) {
        var list = i === ids.length - 1 ? [] : TR.calls(key, i, midnight()).filter(function (c) { return c.dep >= now; }).slice(0, 3);
        more = h('div', { class: 'rs-open' },
          h('div', { class: 'rs-next' }, i === ids.length - 1 ? h('span', { class: 'st-sub', text: t('stop.last') }) : !list.length ? h('span', { class: 'st-sub', text: t('stop.noneLeft') }) : [h('span', { class: 'rs-title', text: t('route.nextHere') })].concat(list.map(function (c) {
            var d = Math.floor(c.dep) - now;
            return h('span', { class: 'rs-t' + (c.source === 'live' ? ' ok' : '') }, h('b', { text: c.any != null ? t('time.any') : d <= 0 ? t('time.now') : d <= 90 ? whole(mins(d)) : clockNow(c.dep) }), c.source === 'live' ? h('small', { text: t('word.live') }) : d <= 90 ? h('small', { text: clockNow(c.dep) }) : null);
          }))),
          popupActions({ lat: net.stops[id].lat, lng: net.stops[id].lng, name: stopName(id), stopId: id, station: stationOf[id] && stations[stationOf[id]] ? stations[stationOf[id]].key : null }));
      }
      return h('li', { class: open ? 'open' : null }, h('div', { class: 'sl-rail' }),
        h('div', null, h('button', { type: 'button', 'aria-expanded': String(open), onClick: function () { S.routeStop = open ? null : id; updatePanel(); if (!open && G.ok) fitTo([{ lat: net.stops[id].lat, lng: net.stops[id].lng }]); } },
          h('span', { class: 'sl-name', text: stopName(id) }), icon(open ? 'expand_less' : 'expand_more', 'go'), others.length ? h('div', { class: 'xfer' }, others.map(function (o) { return badge(o, { sm: true }); })) : null), more));
    }));
  }
  // The timetable: which stop, which day, and a board as at a bus stand: the hour, then the minutes.
  function routeTimes(r, dir, ids, key) {
    var at = ids.indexOf(S.timesAt) >= 0 && ids.indexOf(S.timesAt) < ids.length - 1 ? S.timesAt : ids[0], i = ids.indexOf(at), today = midnight(), now = minuteNow(), isToday = !S.timesDay, day = isToday ? today : today + DAY_MS;
    var list = TR.calls(key, i, day).filter(function (c) { return !isToday || c.dep >= now; });
    function pick(label, items, on, tap) { return h('select', { 'aria-label': label, onChange: function (e) { tap(e.target.value); } }, items.map(function (x) { var o = h('option', { value: x[0], text: x[1] }); if (x[0] === on) o.selected = true; return o; })); }
    return [
      h('div', { class: 'tt-pick' },
        pick(t('tt.stop'), ids.slice(0, -1).map(function (id) { return [id, stopName(id)]; }), at, function (v) { S.timesAt = v; updatePanel(); }),
        pick(t('when.day'), [['0', t('day.today')], ['1', t('day.tomorrow')]], isToday ? '0' : '1', function (v) { S.timesDay = v === '1'; renderPanel(); loadRoute(); })),
      h('p', { class: 'tt-say', text: t('tt.say', { route: r.id, to: dirTo(r.id, dir), stop: stopName(at) }) }),
      list.length ? h('ul', { class: 'board' }, list.map(function (c, k) {
        return h('li', { class: (c.source === 'live' ? 'ok' : '') + (isToday && !k ? ' first' : '') }, clockNow(c.dep), isToday && !k ? h('small', { text: t('tt.next') }) : null);
      })) : h('div', { class: 'dep-note', text: t(isToday ? 'stop.noneLeft' : 'stop.none') }),
      list.some(function (c) { return c.source === 'live'; }) ? h('p', { class: 'lead-note', text: t('stop.noteToday') }) : null,
      list.some(function (c) { return c.source === 'usual'; }) ? h('p', { class: 'lead-note', text: t('stop.noteUsual') }) : null
    ];
  }
  function loadRoute() {
    var r = net.routes[S.route];
    if (r) TT.load(r, S.timesDay ? 1 : 0).then(function () { if (S.view === 'route') updatePanel(); });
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

  // o: { tab: 'times', stop }, to open it on its timetable.
  function openRoute(id, dir, o) {
    track('route-page', { route: id });
    S.prevView = S.view === 'route' ? S.prevView : S.view;
    S.view = 'route'; S.route = id; S.routeDir = dir || 'fwd';
    S.routeTab = o && o.tab || 'stops'; S.timesAt = o && o.stop || null; S.routeStop = null; S.timesDay = false;
    renderPanel(); setSheet(S.routeTab === 'times' ? 'steps' : 'peek'); refreshMap();
    body.scrollTop = 0;
    loadRoute();
  }
  function closeRoute() {
    S.view = S.prevView === 'stop' && S.stop ? 'stop' : S.result && (S.prevView === 'results' || S.prevView === 'detail') ? S.prevView : S.prevView === 'saved' ? 'saved' : 'home';
    S.route = null;
    renderPanel(); refreshMap();
    if (S.view === 'home' && G.ok && !S.from && !S.to) fitToNetwork();
  }

  /* =====================================================================
   * Live bus positions: Lanka Metro's newer feed, read in livefeed.js.
   * Polled every 20 s while the page is visible. Positions only: no arrival times.
   * =================================================================== */

  var live = { markers: {}, count: null, byRoute: {}, buses: null, hist: {}, still: {}, road: {}, wait: {}, gone: {} };
  var routeByLmt = {}, dirByLmt = {};
  window.METRO_DATA.routes.forEach(function (r) {
    routeByLmt[r.lmtId] = r;
    Object.keys(r.dirs).forEach(function (k) { dirByLmt[r.dirs[k].id] = { route: r, key: k, to: r.dirs[k].to }; });
  });

  function liveStatusText() {
    if (live.off) return t(live.off === 'stale' ? 'live.status.stale' : 'live.status.off');
    return '';
  }

  /* ---------- the live buses ----------
   * Read every 20 s while the page shows. What was seen stays known and grows old by itself: an answer that's lost or never comes changes nothing, and
   * each bus is taken to go on from where it was last seen. Of 51 buses that left their road part-way on 29-30 Dec 2026 without going to park, 50 were
   * back on it further along within 10 minutes, so that's how long one is still counted on. "Has gone" is only said of a bus seen going past (trips.js). */
  var ANSWER_MS = 8000, KNOWN_MS = 10 * 60 * 1000;

  // A promise that gives up: a request the network has forgotten mustn't hold up the page.
  function within(ms, p) {
    return Promise.race([p, new Promise(function (ok, no) { setTimeout(function () { var e = new Error('no answer in time'); e.late = true; no(e); }, ms); })]);
  }

  // How far this phone's clock is ahead of the feed's. A feed that goes on sending the same old picture stands still: the gap then stays as it was,
  // and its buses grow old like any others.
  function clockGap(ts, recv) {
    var c = live.clock;
    if (!c) live.clock = { ts: ts, recv: recv, gap: recv - ts };
    else if (ts - c.ts > (recv - c.recv) / 2) live.clock = { ts: ts, recv: recv, gap: recv - ts, runs: true };
    else if (!c.runs && Math.abs(c.gap) > 90000) c.gap = 0;          // the very first picture was an old one: this phone's clock is the better guide
    return live.clock.gap;
  }

  // One reading at a time, and whoever needs it waits for the one under way.
  function pollLive() {
    if (!live.reading) live.reading = readLive().finally(function () { live.reading = null; });
    return live.reading;
  }
  async function readLive() {
    if (document.visibilityState !== 'visible') return;
    // Never ask Lanka Metro's feed more than once every 8 s (searches also trigger a refresh).
    if (live.lastPoll && Math.abs(Date.now() - live.lastPoll) < 8000) { updateLiveLines(); return; }
    live.lastPoll = Date.now();
    var asked = window.LiveFeed.read();
    try { picture(await within(ANSWER_MS, asked)); } catch (e) {
      console.warn(e);
      // Slower than that: nobody waits for it, but it's used when it comes.
      if (e.late) asked.then(function (j) { if (live.taken === undefined || isNaN(j.timestamp) || j.timestamp > live.taken) { picture(j); showLive(); } }, function () {});
    }
    showLive();
  }
  // One picture of all the buses.
  function picture(j) {
    live.taken = j.timestamp;
    var recv = Date.now(), now = recv - clockGap(isFinite(j.timestamp) ? j.timestamp : recv, recv);
    var buses = (Array.isArray(j.buses) ? j.buses : []).filter(function (b) { return routeByLmt[b.route_id] && now - b.timestamp < KNOWN_MS; }), here = {};
    buses.forEach(function (b) {
      here[b.bus_id] = true;
      b.heard = recv - Math.max(0, now - b.timestamp);              // on this phone's clock, so one that's off does no harm
      placeOnRoute(b, now);
      trackStill(b, now);
      b.state = busState(b);
      b.place = roadPlace(b);
    });
    Object.keys(live.still).forEach(function (id) { if (now - live.still[id].seen > 10 * 60 * 1000) delete live.still[id]; });
    // One that's missing from the list was on its way a moment ago, and still is.
    live.buses = buses.concat((live.buses || []).filter(function (b) { return !here[b.bus_id] && b.place && recv - b.place.t < KNOWN_MS; }));
    live.off = null;
    live.lastGood = recv;
  }
  function showLive() {
    forgetOld();
    drawLive(live.buses || []);
    document.querySelectorAll('.live-status').forEach(function (el) { el.textContent = liveStatusText(); });
    updateLiveLines();
    needTraffic();
  }
  // Within 350 m of its first stop a bus is waiting to leave, wherever it's parked. It has left once it has moved 70 m from where it stood and further from
  // the stop, from 2 minutes before its time on; not when it only pulls up to the stop, or settles down again. (178 departures, 29-30 Dec 2026: noticed
  // 0.8 minutes after it moved off instead of 1.8, and wrong 4 times.)
  function waitingAt(b, first) {
    var id = b.bus_id, w = live.wait[id], far = MP.haversine(b, first), now = b.timestamp;
    function spot(left) { return (live.wait[id] = { dir: b.direction_id, lat: b.lat, lng: b.lng, far: far, t: now, left: left }); }
    if (far > START_M) { delete live.wait[id]; if (b.off <= 60 && b.along > START_M) live.gone[id] = { dir: b.direction_id, t: now }; return false; }
    // Out of Pettah the road goes round the block and back past the terminal: a bus there has left, however near it is. It's known from having been away
    // on this trip, or, just come into sight, from being on that road when its time has come. (Buses park beside it too.)
    var out = live.gone[id];
    if (b.along > START_M + 150 && (out && out.dir === b.direction_id && now - out.t < 20 * 60000 || b.off <= 40 && timeToGo(b, now))) { delete live.wait[id]; return false; }
    if (!w || w.dir !== b.direction_id) w = spot(false);
    else if (MP.haversine(b, w) > 70) w = spot(far > 40 && (w.left || (now - w.t >= 120000 && far > w.far + 20 && timeToGo(b, now))));
    else if (now - w.t >= 120000) w.left = false;
    return !w.left;
  }
  // Is it 2 minutes or less to the departure the timetable gives this bus, or past it? Yes, too, when it gives none.
  function timeToGo(b, now) {
    var d = dirByLmt[b.direction_id], own = (d && TT.starts(d.route.id, d.key) || []).filter(function (s) { return s.plate === b.registration_number && Math.abs(s.t - now) < 40 * 60000; })
      .sort(function (x, y) { return Math.abs(x.t - now) - Math.abs(y.t - now); })[0];
    return !own || now > own.t - 120000;
  }
  // Too long ago to count on, read or no read.
  function forgetOld() {
    var now = Date.now();
    if (live.buses) live.buses = live.buses.filter(function (b) { return now - b.heard < KNOWN_MS; });
    if (now - (live.lastGood || 0) > KNOWN_MS) { live.buses = null; live.off = 'error'; }
    live.count = live.buses ? live.buses.length : null;
    live.byRoute = {};
    (live.buses || []).forEach(function (b) { var id = routeByLmt[b.route_id].id; live.byRoute[id] = (live.byRoute[id] || 0) + 1; });
    [].forEach.call(document.querySelectorAll('[data-live-route]'), fillLiveCount);
  }

  // Where a bus is on its road, for working out times: there now; a street or two beside it (a detour, a closed road); or, further off, where it was
  // last on it. null: parked, going the other way, or away too long. stuck: how long it has stood in one spot part-way, 120 m at most along the road.
  function roadPlace(b) {
    var id = b.bus_id, was = live.road[id], on = b.dir && (b.off <= 150 || b.atStart), beside = b.off <= 400 && b.stillKnown && b.stillFor < 180000;
    if (!b.dir || b.wrongWay || b.state === 'depot') return null;
    if (was && (was.dir !== b.direction_id || b.heard - was.t > KNOWN_MS)) was = null;
    if (!on && !was && !beside) return null;
    if (on || (beside && (!was || b.along >= was.along - 50))) {
      var spot = was && Math.abs(b.along - was.spot) <= 120 ? was.spot : b.along, since = was && spot === was.spot && !b.atStart ? was.since : b.heard;      // the wait at the first stop doesn't count
      if (on) live.road[id] = { dir: b.direction_id, along: b.along, t: b.heard, spot: spot, since: since };
      return { along: b.along, ahead: b.ahead, t: b.heard, stuck: (b.heard - since) / 60000 };
    }
    return { along: was.along, t: was.t, stuck: 0 };
  }

  // A bus glides from where it was to where it is now, for as long as two readings are apart, instead of jumping. Only the picture: all times go by its real place.
  var GLIDE = 10000, still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches, gliding = 0;
  function glide(m, lat, lng) {
    var a = m.pos.lat(), b = m.pos.lng(), far = MP.haversine({ lat: a, lng: b }, { lat: lat, lng: lng });
    if (still || far > 1500 || document.visibilityState !== 'visible') { m.way = null; m.pos = new google.maps.LatLng(lat, lng); m.draw(); return; }
    if (far < 2) return;
    m.way = { a: a, b: b, lat: lat - a, lng: lng - b, t: performance.now() };
    if (!gliding) gliding = setTimeout(move, 80);
  }
  function move() {
    var now = performance.now(), more = false;
    gliding = 0;
    Object.keys(live.markers).forEach(function (id) {
      var m = live.markers[id], w = m.way;
      if (!w) return;
      var f = Math.min(1, (now - w.t) / GLIDE);
      m.pos = new google.maps.LatLng(w.a + w.lat * f, w.b + w.lng * f);
      m.draw();
      if (f < 1) more = true; else m.way = null;
    });
    if (more) gliding = setTimeout(move, 80);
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
        glide(m, b.lat, b.lng);
        m.div.title = title;
        if (m.div.firstChild) m.div.firstChild.classList.toggle('idle', !!IDLE[b.state]);
      } else {
        live.markers[b.bus_id] = new HtmlMarker({
          lat: b.lat, lng: b.lng, zIndex: 70, title: title,
          content: h('div', { class: 'live-bus' + (IDLE[b.state] ? ' idle' : ''), style: 'background:' + r.color + ';color:' + textOn(r.color) }, icon('directions_bus'), h('span', { class: 'n', text: r.id })),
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

  // With a trip on the map, only its own buses are drawn, with their numbers: those heading to a stop where you get on, and
  // the one you're on. The other eighty would only hide them.
  function showBusesFor() {
    var j = G.shown, keep = null;
    if (S.view === 'route' && live.buses) { keep = {}; live.buses.forEach(function (b) { if (routeByLmt[b.route_id].id === S.route) keep[b.bus_id] = true; }); }
    if (j && !j.direct && live.buses) {
      keep = {};
      j.legs.forEach(function (leg) {
        if (leg.type === 'bus') nextBuses(leg).slice(0, 4).forEach(function (x) { keep[x.bus.bus_id] = true; });
      });
      Object.keys(S.ride).forEach(function (k) { keep[S.ride[k]] = true; });   // and the bus you're on
    }
    $('#map').classList.toggle('trip', !!keep && S.view !== 'route');
    Object.keys(live.markers).forEach(function (id) { live.markers[id].show(!keep || !!keep[id]); });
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

  // Which way the road goes at a place along it (degrees), and how far apart two ways are.
  function wayOf(g, x) {
    var n = 0;
    while (n < g.cum.length - 2 && g.cum[n + 1] < x) n++;
    var a = n, b = n + 1;
    while (a > 0 && x - g.cum[a] < 12) a--;
    while (b < g.pts.length - 1 && g.cum[b] - x < 12) b++;
    var p = g.pts[a], q = g.pts[b];
    return (Math.atan2((q.lng - p.lng) * Math.cos(p.lat * Math.PI / 180), q.lat - p.lat) * 180 / Math.PI + 360) % 360;
  }
  function turnOf(a, b) { return Math.abs((a - b + 540) % 360 - 180); }

  // Which of those places the bus is at: the one that needs the least movement forward from
  // where it was last seen (at most 60 km/h). Unsettled (seen once, or parked on such a stretch):
  // the place nearer the end of the route, so a "leave by" time errs early, not late.
  // back = how far it went backwards since last seen, on the kindest reading of both positions.
  function pickAlong(g, cands, prev, ts, faces) {
    var pick = cands.length === 1 ? cands[0] : null;
    // The way it faces tells going from coming back at once (48 of 48 on 31 Dec 2026), also when it has only just come into sight.
    var fit = pick || faces == null ? [] : cands.filter(function (c) { return turnOf(faces, wayOf(g, c.along)) <= 70; });
    if (fit.length === 1) pick = fit[0];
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
    // With a stop between the two it's put at the nearer one, or that stop would be called passed; ahead = the other, for the stops beyond both.
    var far = cands[cands.length - 1], near = cands[0], ahead = null;
    if (g.stopAt.some(function (m) { return m > near.along - 40 && m < far.along - 40; })) { ahead = far.along; far = near; }
    var r = pick ? { off: pick.off, along: pick.along } : { off: far.off, along: far.along, unsure: true, ahead: ahead };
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
    var g = dirGeom(d.route.id, d.key);
    var h = (live.hist[b.bus_id] || []).filter(function (x) { return x.dir === b.direction_id && now - x.t < 6 * 60 * 1000; });
    var prev = h[h.length - 1];
    if (prev && prev.t === b.timestamp) {   // the same reading as last time
      b.dir = d; b.along = prev.along; b.ahead = prev.ahead; b.off = prev.off; b.wrongWay = prev.wrongWay; b.atStart = !!prev.atStart; b.leaving = !!prev.leaving;
      return;
    }
    var pr = pickAlong(g, alongCands(g, b), prev, b.timestamp, b.heading);
    b.dir = d; b.along = pr.along; b.ahead = pr.ahead; b.off = pr.off;
    b.atStart = waitingAt(b, net.stops[d.route.dirs[d.key].stops[0]]); b.leaving = !b.atStart && !!live.wait[b.bus_id];
    // Lanka Metro sometimes gives a bus its next trip's direction before it reaches the end of
    // the line (this morning a CM04 drove 6 km the wrong way for its label). A bus seen going
    // backwards is left out of all times until it moves forward again.
    var sure = b.off <= 60 || b.atStart;
    b.wrongWay = !b.atStart && !!prev && (sure ? pr.back > 150 || (prev.wrongWay && pr.back > -30) : prev.wrongWay);
    // The way it faces says it sooner, and says when it's over.
    if (b.heading != null && sure && !b.atStart) { var turned = turnOf(b.heading, wayOf(g, b.along)); if (turned > 120) b.wrongWay = true; else if (turned <= 70) b.wrongWay = false; }
    if (!sure && prev && pr.back > 0) { b.along = prev.along; live.hist[b.bus_id] = h; return; }             // beside it, and nothing learnt about how far along
    h = h.filter(function (x) { return x.along <= b.along + 50; });
    h.push({ t: b.timestamp, along: b.along, ahead: b.ahead, off: b.off, lat: b.lat, lng: b.lng, dir: b.direction_id, unsure: !!pr.unsure, wrongWay: b.wrongWay, atStart: b.atStart, leaving: b.leaving });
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
    if (b.state === 'end') vars.stop = lastStop(d.route.id, d.key);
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

  // After every feed read (20 s) and location fix: the same screen with the times and places of now. Never while a finger is down.
  var touching = false, held = false;
  function updateLiveLines() {
    if (S.view === 'home') document.querySelectorAll('[data-live-route]').forEach(fillLiveCount);
    // No new location: a phone that isn't moving may send none, and one that has lost it can't. The trip you're on goes on.
    if (!me.on || !me.fix || Date.now() - me.heard > 15000) { me.speed = 0; keepTrack(true); }
    keepTimes();
    if (touching) { held = true; return; }
    if (S.view !== 'results' && S.view !== 'detail' && S.view !== 'route' && S.view !== 'stop') { tellLeave(); syncStrip(); return; }
    settle();
    retime();
    tellLeave();
    updatePanel();
  }
  body.addEventListener('pointerdown', function () { touching = true; });
  ['pointerup', 'pointercancel'].forEach(function (e) {
    window.addEventListener(e, function () { touching = false; if (held) { held = false; setTimeout(updateLiveLines, 300); } });
  });

  // Every 20 s, whatever the network does; every 10 while you look at all the buses or one route's, so that they keep moving. Back from a pocket: at once, with what's still known, and not with where you were when it went in.
  var hiddenAt = 0, awakeAt = 0, turn = 0;
  setInterval(function () {
    if (++turn % 2 && !(S.view === 'home' || S.view === 'route')) return;
    if (document.visibilityState !== 'visible') { if (turn % 2) return; tellLeave(); return; }
    if (live.reading) updateLiveLines(); else pollLive();
  }, 10000);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') { hiddenAt = Date.now(); return; }
    if (hiddenAt && Date.now() - hiddenAt > 10 * 60 * 1000) elsewhere();
    if (hiddenAt && Date.now() - hiddenAt > 20000) { awakeAt = Date.now(); me.fix = null; me.ref = null; me.speed = 0; drawMe(); updateLiveLines(); }
    hiddenAt = 0;
    pollLive();
  });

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

  // While a trip is followed the screen stays on: with it off the browser sleeps, and nobody would tell you to get off.
  var awake = null, audio = null;
  function stayAwake() {
    var on = me.on && S.view === 'detail' || tripLive();
    if (on && !awake && navigator.wakeLock && document.visibilityState === 'visible') {
      awake = 'asked';
      navigator.wakeLock.request('screen').then(function (l) { awake = l; l.addEventListener('release', function () { awake = null; }); }, function () { awake = null; });
    }
    if (!on && awake && awake.release) { awake.release(); awake = null; }
  }
  document.addEventListener('visibilitychange', stayAwake);
  // Sound is only allowed after a tap, so "Start trip" gets it ready.
  function readySound() {
    try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch (e) {}
  }
  function ping() {
    if (navigator.vibrate) navigator.vibrate([300, 150, 300]);
    if (!audio) return;
    try {
      [0, 0.35].forEach(function (at) {
        var o = audio.createOscillator(), g = audio.createGain(), t0 = audio.currentTime + at;
        o.frequency.value = 880; o.connect(g); g.connect(audio.destination);
        g.gain.setValueAtTime(0.001, t0); g.gain.exponentialRampToValueAtTime(0.4, t0 + 0.03); g.gain.exponentialRampToValueAtTime(0.001, t0 + 0.28);
        o.start(t0); o.stop(t0 + 0.3);
      });
    } catch (e) {}
  }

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
    // Somebody who only asked to be told when to leave has been: that goes by the clock and the buses, not by where they are.
    me.refused = true;
    toast(t(me.leaveAsk ? 'go.keepLeaveOnly' : 'toast.noLocation'), 7000); me.leaveAsk = false;
    drawMe(); syncLocateBtn(); updateLiveLines();
  }
  function onFix(pos) {
    var c = pos.coords, f = { lat: c.latitude, lng: c.longitude, acc: c.accuracy, t: pos.timestamp || Date.now() };
    startHint(true); me.leaveAsk = false; me.refused = false;
    // Speed: the phone's own when it has one, else from fixes at least 5 s apart (GPS jitters).
    if (c.speed != null && !isNaN(c.speed) && c.speed > 0) me.speed = c.speed;
    else if (me.ref && f.t - me.ref.t >= 5000) me.speed = MP.haversine(me.ref, f) / ((f.t - me.ref.t) / 1000);
    if (!me.ref || f.t - me.ref.t >= 5000) me.ref = f;
    me.fix = f; me.heard = Date.now();
    trail.push({ t: me.heard, lat: f.lat, lng: f.lng });
    while (trail.length > 2 && me.heard - trail[0].t > 150000) trail.shift();
    drawMe();
    if (me.centre) centreOnMe();
    keepTrack();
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

  // How far from its road you can be and still be taken to be on it: 60 m, or twice what the phone says it may be out, up to 120 m.
  function offRoad() { return Math.min(120, Math.max(60, 2 * me.fix.acc)); }

  // Where you are along a bus leg's road, if you're on it, between just before the stop where you get on and just after the one where you get off.
  function meAlong(leg) {
    if (!me.fix || me.fix.acc > 100) return null;
    var R = legRange(leg), best = null;
    alongCands(R.g, me.fix).forEach(function (c) {
      if (c.along >= R.boardAt - 150 && c.along <= R.alightAt + 150 && (!best || c.off < best.off)) best = c;
    });
    return best && best.off <= offRoad() ? best.along : null;
  }
  var PARTS = ['view', 'result', 'sel', 'ride', 'notOn', 'me'];
  /* ---------- the trip you're on ----------
   * One trip is followed until it's over, you stop it or start another. Asked for with a tap ("Tell me when to get off", "I'm on it") it stays yours,
   * whatever else you look at; else it's the one that's open. It goes on whatever screen is open: S.trip keeps its state, and onTrip() lets everything
   * below see it as if it were the open one. */
  function follow(asked) {
    var was = S.trip && S.view === 'detail' && S.trip.result === S.result && S.trip.sel === S.sel ? S.trip : {}, o = S.result.all[S.sel];
    S.trip = { asked: asked || was.asked || false, leave: was.leave || null, until: asked ? Date.now() + (Math.max(0, (o.leave || 0) - S.result.now) + 90) * 60000 : was.until || 0 };
    PARTS.forEach(function (k) { S.trip[k] = S[k]; });
  }
  function tripOpen() { return S.view === 'detail' && (!S.trip || (S.result === S.trip.result && S.sel === S.trip.sel)); }
  var away = false;      // the trip you're on isn't the one on the screen
  function onTrip(fn) {
    if (!S.trip || tripOpen()) return fn();
    var was = {};
    PARTS.forEach(function (k) { was[k] = S[k]; S[k] = S.trip[k]; }); away = true;
    try { return fn(); } finally { PARTS.forEach(function (k) { S.trip[k] = S[k]; S[k] = was[k]; }); away = false; }
  }
  // Where you are in it: on a bus { leg, key, s }, between two { next: leg }, or null: before the first or after the last.
  function stage() {
    var o = S.view === 'detail' && S.result && S.result.all[S.sel], out = null, off = false;
    if (!o || o.direct) return null;
    o.legs.forEach(function (leg, idx) {
      if (leg.type !== 'bus') return;
      var s = S.me[legKey(idx)] || {};
      if (s.on) { out = { leg: leg, key: legKey(idx), s: s }; off = false; }
      else if (s.done) { out = null; off = true; }
      else if (off) { out = { next: leg }; off = false; }
    });
    return out;
  }
  // Are you part-way through it, or was it asked for and is it still to come?
  function tripLive() {
    if (!S.trip) return false;
    if (onTrip(function () { var o = S.result.all[S.sel]; return o && o.wrong; })) return true;
    var at = onTrip(stage), off = 0;
    // Waiting for the next bus: for an hour and a half after the last one, then you've gone another way.
    if (at && at.next) Object.keys(S.trip.me).forEach(function (k) { off = Math.max(off, S.trip.me[k].done || 0); });
    if (at) return !at.next || Date.now() < off + 90 * 60000;
    return S.trip.asked && Date.now() < S.trip.until && !onTrip(underWay);
  }
  // The open trip is the one that's followed, unless another one is under way, or was asked for and it isn't the open one's bus that you've taken.
  function followOpen() { if (S.view === 'detail' && me.on && (tripOpen() || !tripLive() || (!onTrip(stage) && tookOpen()))) follow(); }
  // Riding along with a tracked bus of the open trip's first line, and none of the other trip's line anywhere near: two lines' buses often leave together.
  function tookOpen() {
    function mate() {
      var o = S.result && S.result.all[S.sel], leg = o && !o.direct && firstBus(o), a = leg && me.fix ? meAlong(leg) : null, R = a != null && legRange(leg);
      return R && a > R.boardAt + 50 && a < R.alightAt - 30 ? busAround(R, a) : null;
    }
    return me.speed >= BUS_SPEED && !!mate() && !onTrip(mate);
  }
  function stopTrip() {
    forgetTrip();
    onTrip(function () { Object.keys(S.me).forEach(function (k) { S.me[k] = { no: Date.now() }; delete S.ride[k]; }); });
    S.trip = null;
  }

  // On every new location and every 20 s: are you on one of its buses yet, how far along, and have you got off? idle: no new location since last time.
  function trackTrip(idle) {
    var o = S.view === 'detail' && S.result && S.result.all[S.sel], cur = -1, done = -1, own = me.on && me.fix && Date.now() - me.heard < 30000 && me.fix.acc <= 150 ? me.fix : null;
    if (!o || o.direct || S.result.when) return;                    // a trip for later isn't the ride you're on now
    var legs = [];
    o.legs.forEach(function (leg, idx) {
      var key = legKey(idx);
      if (leg.type === 'bus') legs.push({ leg: leg, key: key, R: legRange(leg), s: S.me[key] || (S.me[key] = {}) });
    });
    legs.forEach(function (x, n) { if (x.s.on) cur = n; if (x.s.done) done = n; });
    company();
    var with_ = own ? ridingWith() : null, own_ = cur >= 0 && S.ride[legs[cur].key];
    if (o.wrong) {
      var wb = busById(o.wrong.id), left_ = !beside[o.wrong.id] || (wb && own && MP.haversine(own, wb) > 300);
      if (left_ && own && me.speed < STOP_SPEED) { if (offAgain(o)) return; o.wrong.short = t('ride.fromHere'); o.wrong.left = true; }
      if ((with_ && with_.bus_id !== o.wrong.id) || (!beside[o.wrong.id] && me.speed >= BUS_SPEED)) o.wrong = null;
    }
    if (done >= 0 && cur < 0 && legs[done].s.past && own && me.speed < STOP_SPEED && MP.haversine(own, net.stops[legs[done].leg.alight]) > 250 && offAgain(o)) return;
    // (The bus you've just left standing beside you is no news; carriedOn() sees to it if you hadn't left it.)
    if (with_ && with_.bus_id !== own_ && !(own_ && beside[own_]) && !legs.some(function (x) { return x.s.done && x.s.bus === with_.bus_id; })) {
      var is = -1;
      legs.forEach(function (x, n) { if (n >= Math.max(cur, 0) && !x.s.done && is < 0 && x.leg.patternKey === lineOf(with_) && with_.place.along > x.R.boardAt - 100 && with_.place.along < x.R.alightAt - 30) is = n; });
      if (is < 0) { otherBus(with_); return; }
      if (is !== cur) {
        legs.slice(0, is).forEach(function (x) { if (x.s.on || !x.s.done) { x.s = S.me[x.key] = { done: Date.now(), bus: S.ride[x.key] || null }; delete S.ride[x.key]; } });
        legs[is].s = S.me[legs[is].key] = { on: true, along: with_.place.along, t: Date.now(), from: Date.now() };
        cur = is;
      }
      S.ride[legs[is].key] = with_.bus_id;
    }
    // The next one only once you're off the one before, or out of touch so long that nobody could have seen you get off. The one you seemed to have
    // got off counts again: if you're riding on towards your stop, you hadn't.
    if (own && !idle) for (var n = cur >= 0 ? cur + 1 : Math.max(0, done); n < legs.length && (cur < 0 || legs[cur].s.gap); n++) {
      // Not on the next one while the bus you were on is still right with you, and none of the next line is nearer.
      var old = done >= 0 && n > done && busById(legs[done].s.bus), new_ = old && meAlong(legs[n].leg) != null && busAround(legs[n].R, meAlong(legs[n].leg));
      if (old && Date.now() - old.heard < 60000 && MP.haversine(me.fix, old) < 400 && !(new_ && MP.haversine(me.fix, new_) < MP.haversine(me.fix, old))) continue;
      if (!gotOn(legs[n])) continue;
      legs.slice(0, n).forEach(function (x) { if (x.s.on || !x.s.done) { x.s = S.me[x.key] = { done: Date.now(), bus: S.ride[x.key] || null }; delete S.ride[x.key]; } });
      cur = n;
      break;
    }
    if (cur >= 0) riding(legs[cur], own, idle);
    else if (done >= 0 && own && !idle && !(tukEnd(o) && done === legs.length - 1)) carriedOn(legs[done]);
  }

  /* Which bus you're on, whatever the trip says. A bus's report is held against where you were at that same moment: within 100 m three times running, while
   * you've both come 300 m at more than a walker's pace, or eight times within 40 m however slowly (a jam), and you're on it. */
  var trail = [], beside = {}, notBus = {};
  function placeAt(t) {
    for (var i = trail.length - 1; i > 0; i--) {
      var a = trail[i - 1], b = trail[i];
      if (a.t <= t && b.t >= t) { var f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0; return b.t - a.t > 30000 ? null : { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f }; }
    }
    var z = trail[trail.length - 1];
    return z && Math.abs(z.t - t) < 5000 ? z : null;
  }
  function company() {
    var now = Date.now();
    (live.buses || []).forEach(function (b) {
      var c = beside[b.bus_id], p = c && c.id === b.timestamp ? null : placeAt(b.heard);
      if (!p) return;                                                  // nothing new from it, or your own place then isn't known
      var d = MP.haversine(p, b);
      if (d > 100) delete beside[b.bus_id];
      else beside[b.bus_id] = c ? { id: b.timestamp, n: c.n + 1, t: b.heard, t0: c.t0, from: c.from, at: p, far: c.far + d } : { id: b.timestamp, n: 1, t: b.heard, t0: b.heard, from: p, at: p, far: d };
    });
    Object.keys(beside).forEach(function (id) { if (now - beside[id].t > 180000) delete beside[id]; });
  }
  function ridingWith() {
    var ids = Object.keys(beside).filter(function (id) { var c = beside[id], m = MP.haversine(c.from, c.at); return !notBus[id] && m >= 300 && (c.n >= 3 && m / ((c.t - c.t0) / 1000) >= 2.5 || c.n >= 8 && c.far / c.n <= 40); });
    ids.sort(function (x, y) { return beside[x].far / beside[x].n - beside[y].far / beside[y].n; });
    var b = ids.length ? busById(ids[0]) : null;
    return b && b.dir && b.place && !b.wrongWay ? b : null;
  }
  // The open trip's own bus was right beside you at its last report, and you're past the stop together: a moment more and it's certain you're on it.
  // Getting on: past the stop with the bus, a reading or two short of being sure you're on it. The times go on as always; only that this bus "has gone"
  // isn't said meanwhile (trips.js, 3 minutes at most).
  function boarding() {
    var mine = Object.keys(S.me).filter(function (k) { return k.indexOf(S.sel + ':') === 0; }).map(function (k) { return S.me[k]; });
    return !mine.some(function (s) { return s.on; }) && (withOwnBus() || mine.some(function (s) { return !s.done && ((s.since && Date.now() - s.since < 100000) || (s.with && Date.now() - s.with.t < 5 * 60 * 1000)); }));
  }
  function onTheWay() {
    var at = progress();
    if (at && (at.leg == null || at.waiting) && boarding()) { at.boarding = true; at.away = 0; }      // with the bus, not on the way back to its stop
    return at;
  }
  function withOwnBus() {
    var o = S.result && S.result.all[S.sel], leg = o && !o.direct && !o.gone && o.riding == null && o.waiting == null && !S.result.when ? firstBus(o) : null, b = leg && o.first && busByReg(o.first.reg), c = b && beside[b.bus_id];
    var a = c && Date.now() - c.t < 75000 && !notBus[b.bus_id] && !S.notOn[S.sel + ':0'] ? meAlong(leg) : null;
    return a != null && a > legRange(leg).boardAt + 20;
  }
  function lineOf(b) { return b.dir ? b.dir.route.id + ':' + b.dir.key : ''; }
  // A bus of another line has been right beside you, and none of this one: then it's too soon to say you're on this one.
  function otherBeside(key) {
    var other = null, mine = null;
    Object.keys(beside).forEach(function (id) {
      var b = busById(id), c = beside[id], d = c.far / c.n;
      if (!b || notBus[id]) return;
      if (lineOf(b) === key) mine = Math.min(mine == null ? d : mine, d); else other = Math.min(other == null ? d : other, d);
    });
    return other != null && (mine == null || other < mine * 0.6);
  }
  // You've taken another bus than the trip's. The trip goes on from that one; if you'd be there sooner by getting off at its next stop, as on the right line
  // the wrong way, or it doesn't get you there at all, that's said.
  function otherBus(b) {
    var o = S.result.all[S.sel], r = TR.aboard(S.result, lineOf(b), b.registration_number) || {}, v = r.on, route = b.dir.route.id, to = dirTo(route, b.dir.key), place = pointName(S.result.to);
    var same = o.legs.some(function (l) { return l.type === 'bus' && l.routeId === route; }), off = r.back && (!v || r.back.arrive + 5 <= v.arrive || (same && r.back.arrive <= v.arrive + 5));
    if (off || !v) {
      var text = off ? t('ride.wrongWay', { route: route, to: to, place: place, stop: stopName(r.back.stop) }) : t('ride.wrongBus', { route: route, to: to, place: place });
      var short = t('toast.wrongWay', { stop: off ? stopName(r.back.stop) : t('toast.nextStop') });
      if (!o.wrong || o.wrong.id !== b.bus_id) { track('other-bus', { route: route, found: false }); ping(); if (away) toast(short, 9000); }
      o.wrong = { id: b.bus_id, text: text, short: short };
      return;
    }
    track('other-bus', { route: route, found: true });
    v.id = S.result.all.length; S.result.all.push(v);
    v.before = S.sel; S.sel = v.id; o.wrong = null;
    if (S.trip && S.trip.result === S.result) S.trip.sel = v.id;
    S.me[legKey(0)] = { on: true, along: b.place.along, t: Date.now(), from: Date.now() }; S.ride[legKey(0)] = b.bus_id;
    ping(); toast(t('toast.other', { route: route, stop: stopName(v.legs[0].alight) }), 9000);
  }

  // The tracked bus of a leg's line that you could be on: where you are, or as far behind you as it can have driven since it last said where it was.
  function busAround(R, along) {
    function lead(x) { return along - x.along; }
    return (live.buses || []).filter(function (x) { return x.dir && x.dir.route.id === R.route && x.dir.key === R.dir && lead(x) > -80 && lead(x) < 80 + 12 * Math.min(60, (Date.now() - x.heard) / 1000); })
      .sort(function (x, y) { return Math.abs(lead(x)) - Math.abs(lead(y)); })[0] || null;
  }
  // On it: past the stop where you get on, on its road, at bus speed, twice running, and one of its buses was right beside you at its last report. Buses
  // report every half a minute or minute: if none of this line has after 100 seconds, nor another line's, it's taken to be one without a tracker.
  // Or, in a jam, moving along together with one of its buses.
  function gotOn(x) {
    var s = x.s, R = x.R, a = meAlong(x.leg), past = a != null && a > R.boardAt + 50 && a < R.alightAt - 30, b = past && busAround(R, a);
    // "Not on this bus?" was about that bus: another one, or five minutes later, is a new case.
    var no = S.notOn[x.key] && (b ? b.bus_id === S.notOn[x.key] : Date.now() - s.no < 5 * 60 * 1000);
    s.hits = past && !no && me.speed >= BUS_SPEED && (s.last == null || a > s.last) ? (s.hits || 0) + 1 : 0;
    s.last = a;
    if (!past) s.since = null; else if (s.hits && !s.since) s.since = Date.now();
    var known = !!b && !!beside[b.bus_id], waited = !live.lastGood || Date.now() - live.lastGood > 60000 || (s.since && Date.now() - s.since > 100000);
    if (otherBeside(x.leg.patternKey)) { s.hits = 0; s.with = null; return false; }
    if (!b || no) s.with = null;
    else if (!s.with || s.with.id !== b.bus_id) s.with = { id: b.bus_id, a: a, b: b.along, t: Date.now() };
    if (!known && !(waited && !Object.keys(beside).length)) return false;
    if (s.hits < 2 && !(s.with && a - s.with.a >= 80 && b.along - s.with.b >= 80)) return false;
    x.s = S.me[x.key] = { on: true, along: a, t: Date.now(), from: Date.now() };
    if (known && !no) S.ride[x.key] = b.bus_id;
    track('riding-detected', { route: R.route, tracked: !!S.ride[x.key] });
    return true;
  }

  // Where a tracked bus is along this leg's road, if it was seen there in the last minute and a half. now: with what it has driven since.
  function busAt(b, R, now) {
    var p = b && b.dir && b.dir.route.id === R.route && b.dir.key === R.dir && !b.wrongWay && b.place, age = p ? (Date.now() - p.t) / 1000 : 999;
    return age > 90 ? null : p.along + (now && b.state !== 'stopped' && !b.atStart ? 5 * Math.min(60, age) : 0);
  }
  // Your own place along the road while you ride: the first one that isn't behind you and that a bus could have reached. The road drawn for a line isn't
  // always the one its buses take (38 of 190 runs on 30 Dec 2026 were beside it for a minute or more), so anywhere within 400 m of it counts.
  function ownAlong(R, s, own) {
    var all = alongCands(R.g, own), reach = 200 + 30 * Math.max(5, (Date.now() - s.t) / 1000);
    var ok = all.filter(function (c) { return c.off <= 400 && c.along >= s.along - 300 && c.along <= s.along + reach; })[0];
    if (ok) { s.odd = 0; return ok.along; }
    // Three times running somewhere else on it: then that's where you are.
    var there = all.filter(function (c) { return c.off <= offRoad() && c.along >= R.boardAt - 150; })[0];
    s.odd = there ? (s.odd || 0) + 1 : 0;
    return s.odd >= 3 ? (s.odd = 0, there.along) : null;
  }

  // While you're on it. How far along: by your own location, else by the bus itself, else by the time it should take.
  // Off it: at your stop at walking pace, or near it for a minute and a half; the bus somewhere else, seen twice; beyond your stop and not moving on; or far
  // from its road for ten minutes. Losing sight of you is never a reason: nobody would tell you to get off.
  function riding(x, own, idle) {
    var s = x.s, R = x.R, now = Date.now(), stop = net.stops[x.leg.alight], name = stopName(x.leg.alight), fast = me.speed >= BUS_SPEED, slow = me.speed < STOP_SPEED;
    if (s.tap && stillAt(x.leg, busById(S.ride[x.key])) && now - s.tap > 20000) {
      S.me[x.key] = { no: now }; delete S.ride[x.key]; missedAgain();
      toast(t('ride.stillAt', { stop: stopName(x.leg.board) }), 7000);
      return;
    }
    var last = s.t, b = busById(S.ride[x.key]), there = busAt(b, R, true), mine = own ? ownAlong(R, s, own) : null, near = !!(b && own && MP.haversine(own, b) < 800);
    if (own && !idle) { if (s.fix && me.heard - s.fix > 60000) s.gap = true; else if (s.gap && mine != null && s.was != null && mine > s.was + 5 && mine < R.alightAt - 60) s.gap = false; s.was = mine; s.fix = me.heard; }
    if (mine != null) { if (mine > s.along || s.along - mine > 300) s.along = mine; s.t = now; }
    else if (there != null && (!own || near)) { s.along = Math.max(s.along, there); s.t = now; }
    var known = s.t === now, slept = known && s.eta && now > s.eta + 20 * 60 * 1000 && now - last > 60000;
    // When it should be at your stop, as long as it's known where it is; without that, on it goes at the pace that takes.
    if (known) { s.eta = x.leg.arr != null && S.result ? now + Math.max(0, x.leg.arr - S.result.now) * 60000 : null; s.at = s.along; }
    else if (s.eta) s.at = s.along + (R.alightAt - s.along) * Math.min(1, (now - s.t) / Math.max(60000, s.eta - s.t));
    // A tracked bus right where you are is the one you're on: ring it on the map.
    if (!S.ride[x.key] && mine != null) { var c = busAround(R, mine); if (c && c.bus_id !== S.notOn[x.key]) S.ride[x.key] = c.bus_id; }

    var left = R.alightAt - s.at, beyond = mine != null && mine > R.alightAt + 120, along = near && there != null && Math.abs(there - mine) < 400;
    var stops = R.g.stopAt.filter(function (a, i) { return i > R.board && i <= R.alight && a > s.at + 15; }).length;
    // Carried past: beyond your stop on its road and still going, twice running. Not when you come back to the page long after.
    if (!idle && own) s.over = beyond && !slept && (fast || (along && there > R.alightAt + 120)) ? (s.over || 0) + 1 : 0;
    if (s.over >= 2 && !s.past) { s.past = true; ping(); toast(t('ride.past', { stop: name }), 8000); }
    // Nearly there: said when the next stop is yours, and a stop earlier where stops are close together. By the bus's own reports, some of them a
    // minute old, a little sooner. Out of sight altogether: by the clock, and it's said that it's a guess.
    if (!beyond && !s.past && known && left < (mine != null ? 500 : 800)) {
      if (stops > 1 && !s.soon) { s.soon = true; ping(); toast(t('ride.soon', { stops: t('stops', { n: stops }), stop: name }), 6000); }
      if (stops <= 1 && !s.told) { s.soon = s.told = true; ping(); toast(t('ride.nextStop', { stop: name }), 6000); }
    }
    if (!known && s.eta && !s.told && now - awakeAt > 10000 && s.eta - now < 90000) { s.soon = s.told = true; ping(); toast(t('ride.guess', { stop: name }), 10000); }

    // Not moved 75 m in ten minutes, and not at the first stop: broken down, or stuck.
    if (known && (!s.spot || Math.abs(s.along - s.spot.a) > 75 || (R.board === 0 && s.along < START_M))) s.spot = { a: s.along, t: now };
    s.stuck = known && s.spot && now - s.spot.t > 10 * 60 * 1000;

    s.still = slow ? s.still || now : null;
    var by = mine != null ? Math.abs(R.alightAt - mine) : Infinity, seen = own && slow && b && now - b.heard < 90000 ? MP.haversine(own, b) : 0;
    var gone = seen > 800 || (seen > 400 && mine != null && busAt(b, R) != null && busAt(b, R) - mine > 400);
    if (!gone) s.apart = 0; else if (s.apartAt !== b.heard) { s.apart = (s.apart || 0) + 1; s.apartAt = b.heard; }
    s.away = own && mine == null && !near ? s.away || now : null;
    // No location: the bus going past your stop, or turning back at the end of the line, is what there is to go by.
    s.gone = !own && b && b.heard > now - 90000 && (there != null ? busAt(b, R) > (R.alight === R.d.stops.length - 1 ? R.alightAt - 40 : R.alightAt + 60) : left < 300) ? s.gone || now : null;
    var off = own && slow && (by <= 40 || MP.haversine(own, stop) <= 50 || (by <= 150 && !along && now - s.still > 90000) || (s.past && !along && now - s.still > (b ? 10000 : 60000)) || (beyond && !along) || s.apart >= 2);
    if (off || slept || (s.away && now - s.away > 10 * 60 * 1000) || (s.gone && (!me.on || now - s.gone > 30000)) || (!known && s.eta && now > s.eta + 10 * 60 * 1000)) {
      S.me[x.key] = { done: now, past: s.past, bus: S.ride[x.key] || null, slept: slept };
      delete beside[S.ride[x.key]]; delete S.ride[x.key];
    }
  }
  // You seemed to have got off, but within ten minutes you're beyond your stop on the same road at bus speed, and the bus isn't somewhere else: carried past.
  function carriedOn(x) {
    var s = x.s, R = x.R, b = busById(s.bus);
    var beyond = Date.now() - s.done < 10 * 60 * 1000 && !s.past && !s.slept && me.speed >= BUS_SPEED && me.fix.acc <= 100 && !(busAt(b, R) != null && MP.haversine(me.fix, b) > 800) &&
      alongCands(R.g, me.fix).every(function (c) { return c.off <= offRoad() && c.along > R.alightAt + 120 && c.along < R.alightAt + 4000; });
    s.over = beyond ? (s.over || 0) + 1 : 0;
    if (s.over < 2) return;
    S.me[x.key] = { on: true, past: true, along: R.alightAt + 120, t: Date.now(), told: true, soon: true };
    if (s.bus) S.ride[x.key] = s.bus;
    ping(); toast(t('ride.past', { stop: stopName(x.leg.alight) }), 8000);
  }
  // Every 20 s and on every new location.
  function keepTrack(idle) {
    followOpen();
    onTrip(function () { trackTrip(idle); });
  }
  // The followed trip isn't the one on the screen: its times are kept up here, those of the open one when it's drawn.
  var timedAt = 0;
  function keepTimes() {
    if (!S.trip || tripOpen() || Math.abs(Date.now() - timedAt) < 15000 || (S.view === 'results' && S.trip.result === S.result) || !tripLive()) return;
    timedAt = Date.now();
    try { onTrip(function () { TR.retime(S.result, progress(), undefined, S.sel); }); } catch (e) { console.error(e); }
  }
  // On the other screens: the trip you're on, a tap away.
  function tripStrip() {
    var text = !tripOpen() && tripLive() ? onTrip(function () { var o = S.result.all[S.sel]; return o && o.wrong ? o.wrong.short : rideText() || nextText(); }) : null;
    return text ? h('div', { class: 'me-card strip' }, h('button', { class: 'strip-go', type: 'button', onClick: function () { openTheTrip(); var o = S.result && S.result.all[S.sel]; if (o && o.wrong && o.wrong.left) offAgain(o); } }, icon('directions_bus'), h('span', { text: text }), icon('chevron_right')),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': t('trip.stop'), title: t('trip.stop'), onClick: function () {
        track('trip-stopped');
        var was = S.trip, me_ = JSON.stringify(was.me), ride = JSON.stringify(was.ride);
        stopTrip(); renderPanel();
        toast(t('trip.stopped'), 8000, t('undo'), function () { Object.assign(was.me, JSON.parse(me_)); Object.assign(was.ride, JSON.parse(ride)); S.trip = was; renderPanel(); });
      } }, icon('close'))) : null;
  }
  function syncStrip() {
    var was = body.querySelector('.strip'), now = tripStrip();
    if (S.trip) saveTrip();
    if (was && now) { if (was.outerHTML !== now.outerHTML) was.parentNode.replaceChild(now, was); } else if (was) was.remove(); else if (now) body.insertBefore(now, body.firstChild);
  }
  function openTheTrip() {
    planSeq++;
    PARTS.forEach(function (k) { S[k] = S.trip[k]; });
    S.when = null; S.from = S.result.from; S.to = S.result.to; S.depLeg = null; S.editing = false;
    fromInput.value = pointName(S.from); toInput.value = pointName(S.to); closeSuggest(); syncClearButtons();
    retime(); renderPanel(); body.scrollTop = 0; setSheet('steps'); refreshMap();
  }
  // Before the first bus: which one, and when.
  function nextText() {
    var o = S.result.all[S.sel], b = firstBus(o);
    return o.gone ? t('warn.over') : t('go.next', { route: b.routeId, stop: stopName(b.board) }) + ', ' + soonOf(b);
  }
  // The trip in a line: how far to your stop, or the next bus. news: only what the steps don't say already.
  function rideText(news) {
    var at = stage(), s = at && at.s;
    if (!at) return null;
    if (s && s.t < awakeAt && Date.now() - awakeAt < 10000) return t('me.finding');
    if (at.next && S.result.all[S.sel].gone) return t('warn.over');
    if (at.next) return t('go.next', { route: at.next.routeId, stop: stopName(at.next.board) }) + (at.next.dep != null ? ', ' + soonOf(at.next) : '');
    var R = legRange(at.leg), name = stopName(at.leg.alight), left = R.g.stopAt.filter(function (a, i) { return i > R.board && i <= R.alight && a > (s.at != null ? s.at : s.along) + 15; }).length;
    if (s.past) return t('ride.past', { stop: name });
    if (s.stuck) return t('ride.stuck', { time: mins(Math.floor((Date.now() - s.spot.t) / 60000)) });
    return left <= 1 || R.alightAt - (s.at != null ? s.at : s.along) < 60 ? rideLive(at.leg, { along: s.at != null ? s.at : s.along }).text : news ? null : t('me.onBus', { route: at.leg.routeId, stops: t('stops', { n: left }), stop: name });
  }
  // "Find the way from here": a new trip from where you are, or where your bus is.
  function fromHere(bus) {
    var p = me.on && me.fix && Date.now() - me.heard < 60000 ? me.fix : bus;
    return !p ? null : h('button', { class: 'chip-btn', type: 'button', onClick: function () {
      track('from-here');
      S.when = null; S.from = herePoint(p); S.to = S.result.to; fromInput.value = pointName(S.from);
      stopTrip(); runPlan();
    } }, t('ride.fromHere'));
  }
  // Carried past your stop, or got off beyond it: the way from where you are now.
  // Off the wrong bus, or off beyond your stop: the way from where you are now, opened at once. (Only on the open trip: another screen isn't taken over.)
  function offAgain(o) {
    if (S.view !== 'detail' || o.replanned || (S.trip && !(S.trip.result === S.result && S.trip.sel === S.sel)) || drawnView !== 'detail') return false;
    o.replanned = true; o.wrong = null;
    setTimeout(replanHere, 0);
    return true;
  }
  async function replanHere() {
    var r = S.result, asked = S.trip && S.trip.asked;
    if (!r || !me.fix || S.view !== 'detail') return;
    track('replanned');
    S.when = null; S.from = herePoint(me.fix); S.to = r.to; fromInput.value = pointName(S.from);
    stopTrip();
    await runPlan();
    var first = S.view === 'results' && S.result ? S.result.all.filter(function (y) { return !y.hidden && !y.extra; })[0] : null;
    if (!first) return;
    openTrip(first.id);
    if (asked && !first.direct) follow(true);
    renderPanel(); toast(t('toast.newPlan'), 6000);
  }
  function pastCard(j) {
    var s = null, leg = null, later = false;
    j.legs.forEach(function (l, idx) { var x = l.type === 'bus' && S.me[legKey(idx)]; if (x && x.past) { s = x; leg = l; later = false; } else if (x && x.on) later = true; });
    if (!s || later || !me.fix || (s.done && MP.haversine(me.fix, net.stops[leg.alight]) < 250)) return null;
    return h('div', { class: 'me-card' }, icon('warning'), h('span', { text: s.done ? t('me.toStop', { dist: fmtDist(MP.estimateWalk(me.fix, net.stops[leg.alight])), stop: stopName(leg.alight) }) : t('ride.offNext') }), fromHere());
  }

  // No trip open: you're on a tracked bus when you're on its road, moving at bus speed, at or just
  // ahead of where it last reported (its position is up to 20 s old, so up to 400 m behind you),
  // for two of its reports running. The home page then offers to follow it.
  var free = { cand: null, hits: 0, seen: 0, on: null, away: 0, no: {} };
  function trackFree() {
    if (S.view === 'detail' || S.view === 'results' || !me.fix || me.fix.acc > 60 || onTrip(stage)) { free.on = null; return; }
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

  // The card at the top of the directions: where you are on this trip.
  function meCard(j) {
    if (j.direct) return null;
    var at = stage(), dist, near = Math.max(40, Math.min(me.fix && me.fix.acc || 0, 80)), started = Object.keys(S.me).some(function (k) { return S.me[k].done; });
    // On the bus the steps already say how many stops are left: here only what's new.
    if (at && at.s) {
      var news = rideText(true);
      return pastCard(j) || (!news ? null : h('div', { class: 'me-card riding' }, icon(at.s.stuck ? 'warning' : 'directions_bus'), h('span', { text: news }), at.s.stuck ? fromHere(busById(S.ride[at.key])) : null));
    }
    if (!me.on || !('geolocation' in navigator)) return null;
    // Location lost on the way: the last one known is somewhere behind you.
    var lost = Object.keys(S.me).some(function (k) { return S.me[k].done && me.heard < S.me[k].done - 30000; });
    if (!me.fix || lost) return h('div', { class: 'me-card' }, icon('my_location'), h('span', { text: t('me.finding') }));
    if (j.wrong) return h('div', { class: 'me-card' }, icon('warning'), h('span', { text: j.wrong.text }), fromHere());
    var past = pastCard(j), next = at ? at.next : started ? null : firstBus(j), text;
    if (past) return past;
    if (j.done && arrived(j)) return null;                           // the heading says it
    if (next) {
      dist = MP.estimateWalk(me.fix, net.stops[next.board]);
      text = dist <= near ? t('me.atStop', { stop: stopName(next.board) }) : t('me.toStop', { dist: fmtDist(dist), stop: stopName(next.board) });
    } else {
      dist = MP.estimateWalk(me.fix, S.result.to) + (S.result.to.via ? S.result.to.via.walk || 0 : 0);
      text = dist <= near ? t('me.arrived', { place: pointName(S.result.to) }) : t('me.toDest', { dist: fmtDist(dist), place: pointName(S.result.to) });
    }
    return h('div', { class: 'me-card' }, icon('my_location'), h('span', { text: text }),
      me.fix.acc > 100 ? h('span', { class: 'me-acc', text: t('me.rough', { dist: fmtDist(me.fix.acc) }) }) : null, (j.done && strayed(j)) || offRoute(j) ? fromHere() : null);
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
    if (state === 'steps') return Math.min(sheetHeight('full'), Math.round(vh * 0.72));   // directions: every step, a strip of map above
    return Math.round(vh * (S.view === 'results' ? 0.54 : 0.46));
  }
  function setSheet(state) {
    sheetState = state;
    document.documentElement.setAttribute('data-sheet', state);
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
      if (!moved) { setSheet(sheetState === 'full' || sheetState === 'steps' ? 'peek' : S.view === 'detail' ? 'steps' : 'full'); if (S.view === 'detail') refreshMap(); return; }
      var hgt = sheet.getBoundingClientRect().height;
      var opts = ['min', 'peek', 'steps', 'full'].map(function (s) { return { s: s, d: Math.abs(sheetHeight(s) - hgt) }; });
      opts.sort(function (a, b) { return a.d - b.d; });
      setSheet(opts[0].s);
      if (S.view === 'detail' || S.view === 'results') refreshMap();
    }
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
    handle.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSheet(sheetState === 'full' || sheetState === 'steps' ? 'peek' : 'full'); }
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
    ['#sidebar', '#map', '#locate-btn'].forEach(function (x) { $(x).inert = true; });
    (el.querySelector(focusSel || '[data-close]') || el.querySelector('[data-close]')).focus();
    syncBack();
  }
  function closeDialog(el) {
    el.hidden = true;
    ['#sidebar', '#map', '#locate-btn'].forEach(function (x) { $(x).inert = false; });
    if (lastFocus && document.body.contains(lastFocus)) lastFocus.focus();
    syncBack();
  }
  function openAbout() { track('about-opened'); openDialog($('#about')); }
  $('#about-feedback').addEventListener('click', function () { closeDialog($('#about')); openFeedback(); });
  // The logo starts again; on a phone with a trip open it's an arrow, and goes back one step instead.
  $('#home-btn').addEventListener('click', function () { if ($('#search').classList.contains('compact')) goBack(); else goHomePage(); });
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
    var page = mobileMQ.matches && !S.editing && (S.view === 'route' || S.view === 'stop' || S.view === 'saved');
    var on = page || (mobileMQ.matches && !S.editing && S.from && S.to && (S.view === 'results' || S.view === 'detail' || S.view === 'loading'));
    $('#search').classList.toggle('compact', !!on);
    $('#search').classList.toggle('page', !!page);
    $('#home-btn').setAttribute('aria-label', t(on ? 'common.back' : 'search.home'));
    var ts = $('#trip-summary'), pt = $('#page-title');
    pt.hidden = !page;
    pt.textContent = '';
    ts.hidden = !on || !!page;
    if (page) {
      var k = S.view === 'stop' && S.stop.line ? S.stop.line.split(':') : null;
      append(pt, S.view === 'saved' ? h('b', { text: t('saved.title') })
        : S.view === 'route' ? [h('b', null, badge(S.route), ' ', routeName(S.route)), h('span', { text: t('towards', { to: dirTo(S.route, S.routeDir) }) })]
        : [h('b', null, k ? [badge(k[0]), ' '] : null, stopName(S.stop.id)), h('span', { text: k ? t('towards', { to: dirTo(k[0], k[1]) }) : t('stop.times') })]);
      return;
    }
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
        h('li', null, menuItem('bookmark', t('menu.saved'), function () { closeMenu(); openSaved(); }, st.routes.length)),
        h('li', { class: 'menu-langs', role: 'group', 'aria-label': t('menu.language') }, icon('language'), Object.keys(I.langs).map(function (l) {
          return h('button', { type: 'button', lang: l, 'aria-pressed': String(l === I.lang), onClick: function () { closeMenu(); setLanguage(l); } }, I.langs[l]);
        })),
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
    syncBack();
  }
  function closeMenu() { menuEl.hidden = true; menuBtn.setAttribute('aria-expanded', 'false'); syncBack(); }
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
    fbForm.querySelector('.fine').hidden = !(S.result && S.sel >= 0 && (S.view === 'detail' || S.view === 'results'));      // said only when there's a trip to send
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
    var o = S.result && S.sel >= 0 && (S.view === 'detail' || S.view === 'results') ? S.result.all[S.sel] : null;
    if (o && !o.direct) parts.push('trip: ' + o.legs.filter(function (l) { return l.type === 'bus'; }).map(function (l) { return l.routeId + ' ' + net.stops[l.board].name + ' ' + clock(l.dep || l.arr) + ' > ' + net.stops[l.alight].name + ' ' + clock(l.arr) + ' ' + l.source; }).join(', ') + (S.result.when ? ', for ' + new Date(S.result.when.day + COLOMBO).toISOString().slice(0, 10) : ''));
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
    var f = { message: msg, kind: 'other', email: email, lang: I.lang, context: 'lang: ' + I.lang + '; ' + feedbackContext() };
    (FB_FORM ? sendFeedbackForm(f) : ACC.sendFeedback(f))
      .then(function () { track('feedback-sent', { kind: f.kind }); fbForm.reset(); closeDialog(fbEl); toast(t('toast.feedbackSent')); },
        function (err) { console.warn(err); showErr(fbErr, t(FB_FORM || ACC.state().configured ? 'feedback.failed' : 'feedback.unavailable')); })
      .then(function () { btn.disabled = false; });
  });

  // Signing in or out, or a saved route added anywhere: refresh what shows it.
  ACC.onChange(function (st) {
    renderMenuButton(); renderSavedBtn();
    if (!menuEl.hidden) renderMenu();
    if (['home', 'saved', 'results', 'detail'].indexOf(S.view) >= 0) updatePanel();
    if (st.needEmail && signinEl.hidden) { openDialog(signinEl, 'input'); renderSignIn('confirm'); signinEl.querySelector('input').focus(); }
  });

  // Pressing a button in the form must not take the cursor out of a box. On a phone that brings back the top of the page, the button moves away from
  // under the finger and the tap hits nothing: flip and the crosses didn't work with the keyboard open (the owner found it, 2 Jan 2027).
  $('.dir-form').addEventListener('mousedown', function (e) { if (e.target.closest('button')) e.preventDefault(); });
  // Flip: what's in the boxes changes places, also text that's still being typed.
  $('#swap-btn').addEventListener('click', function () {
    var was = { from: { p: S.from, text: fromInput.value }, to: { p: S.to, text: toInput.value } }, typing = document.activeElement === fromInput || document.activeElement === toInput, finding = t('search.finding');
    stopNaming(); closeSuggest();
    [['from', was.to], ['to', was.from]].forEach(function (x) { askedFor[x[0]]++; S[x[0]] = x[1].p; inputFor(x[0]).value = x[1].p ? pointName(x[1].p) : x[1].text; });
    syncClearButtons();
    if (S.from && S.to) { runPlan(); return; }
    // An end that was still being looked up, or a start left empty: where you are, as the box says.
    var here = !S.to && toInput.value === finding ? 'to' : !S.from && S.to && (!fromInput.value || fromInput.value === finding) ? 'from' : null;
    if (here && 'geolocation' in navigator) { useMyLocation(here); return; }
    if (typing) { var next = inputFor(S.from ? 'to' : 'from'); if (document.activeElement === next) openSuggest(S.from ? 'to' : 'from'); else next.focus(); }
    refreshMap();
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
      if (document.activeElement === inputFor(which)) openSuggest(which); else inputFor(which).focus();   // already there: focus() alone wouldn't redraw the list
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
  TR = window.Trips({ D: window.METRO_DATA, geom: dirGeom, live: function () { return live; }, ready: ready, stations: stations, tables: window.NEXTHALT_TABLES || {}, GR: GR, TT: TT, MP: MP });
  window.METRO_DATA.routes.forEach(function (r) { TT.load(r); });
  if (!restoreTrip()) renderPanel();
  setSheet('peek');
  pollLive();
  initGoogle().then(function () { if (live.buses) drawLive(live.buses); });

  // Typed while the page was still loading: searched now.
  ['from', 'to'].forEach(function (k) { var b = inputFor(k); if (document.activeElement === b && b.value.trim() && !S[k]) openSuggest(k); });

  // Exposed for the tests in NextHalt-tests and the browser console.
  window.MetroApp = { state: S, trips: TR, plan: runPlan, setPoint: setPoint, live: live, dirGeom: dirGeom, retime: updateLiveLines, company: function () { return beside; } };
})();
