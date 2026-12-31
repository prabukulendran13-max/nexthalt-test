/*
 * NextHalt — accounts, saved routes and feedback.
 * Saved routes stay on this device until you sign in; then they live in your account (Google
 * Firebase), so they follow you to any device, and anything saved here first moves across.
 * Firebase loads only when config.js has its settings.
 */
(function () {
  'use strict';

  var cfg = (window.APP_CONFIG || {}).FIREBASE || {};
  var configured = !!(cfg.apiKey && cfg.authDomain && cfg.projectId && cfg.appId);
  var SDK = 'https://www.gstatic.com/firebasejs/10.14.1/';
  var LOCAL = 'metroRoutes.saved', EMAIL = 'metroRoutes.emailForSignIn';

  var state = { configured: configured, ready: !configured, user: null, routes: readLocal(), needEmail: null };
  var listeners = [], fb = null, unsubRoutes = null, booting = null;

  function emit() { listeners.forEach(function (fn) { try { fn(state); } catch (e) { console.warn(e); } }); }
  function readLocal() { try { return JSON.parse(localStorage.getItem(LOCAL) || '[]'); } catch (e) { return []; } }
  function writeLocal(list) { try { localStorage.setItem(LOCAL, JSON.stringify(list)); } catch (e) { } }
  function store(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { } }
  function stored(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }

  function loadScript(src) {
    return new Promise(function (ok, fail) {
      var s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = ok; s.onerror = function () { fail(new Error('Could not load ' + src)); };
      document.head.appendChild(s);
    });
  }

  function boot() {
    if (!configured) return Promise.reject(new Error('Accounts are not set up'));
    if (booting) return booting;
    booting = loadScript(SDK + 'firebase-app-compat.js')
      .then(function () { return Promise.all([loadScript(SDK + 'firebase-auth-compat.js'), loadScript(SDK + 'firebase-firestore-compat.js')]); })
      .then(function () {
        var app = firebase.initializeApp(cfg);
        fb = { auth: app.auth(), db: app.firestore() };
        fb.auth.onAuthStateChanged(onUser);
        return finishEmailLink();
      });
    return booting;
  }

  /* ---------- signing in ---------- */

  // Back from the emailed link: finish signing in. Opened on another device, the email isn't known
  // here, so the app asks for it (state.needEmail) and calls completeEmailLink.
  function finishEmailLink() {
    if (!fb.auth.isSignInWithEmailLink(location.href)) return null;
    var email = stored(EMAIL);
    if (!email) { state.needEmail = location.href; emit(); return null; }
    return completeEmailLink(email, location.href);
  }
  function completeEmailLink(email, href) {
    return boot().then(function () { return fb.auth.signInWithEmailLink(email, href || state.needEmail); }).then(function () {
      store(EMAIL, null);
      state.needEmail = null;
      history.replaceState(null, '', location.pathname);
      emit();
    });
  }

  // The popup has to open inside the click, so Firebase must already be loaded (it loads with the page).
  function signInGoogle() {
    if (!fb) return boot().then(function () { throw new Error('Try again'); });
    return fb.auth.signInWithPopup(new firebase.auth.GoogleAuthProvider());
  }
  function sendLink(email) {
    return boot().then(function () {
      return fb.auth.sendSignInLinkToEmail(email, { url: location.origin + location.pathname, handleCodeInApp: true });
    }).then(function () { store(EMAIL, email); });
  }
  function signOut() { return fb ? fb.auth.signOut() : Promise.resolve(); }

  function onUser(u) {
    if (unsubRoutes) { unsubRoutes(); unsubRoutes = null; }
    state.ready = true;
    state.user = u ? { uid: u.uid, name: u.displayName || '', email: u.email || '', photo: u.photoURL || '' } : null;
    if (!u) { state.routes = readLocal(); emit(); return; }
    var col = routesCol();
    // Routes saved on this device before signing in move into the account.
    var pending = readLocal();
    if (pending.length) {
      Promise.all(pending.map(function (r) { return col.doc(r.id).set(toDoc(r)); }))
        .then(function () { writeLocal([]); })
        .catch(function (e) { console.warn(e); });
    }
    unsubRoutes = col.orderBy('savedAt', 'desc').onSnapshot(function (snap) {
      state.routes = snap.docs.map(function (d) { return Object.assign({ id: d.id }, d.data()); });
      emit();
    }, function (e) { console.warn(e); });
    emit();
  }

  /* ---------- saved routes ---------- */

  function routesCol() { return fb.db.collection('users').doc(state.user.uid).collection('routes'); }
  function routeId(from, to) {
    return [from.lat, from.lng, to.lat, to.lng].map(function (x) { return Number(x).toFixed(4); }).join('_');
  }
  // Only plain fields (Firestore refuses undefined values).
  function cleanPoint(p) {
    var out = { name: String(p.name || '').slice(0, 200), lat: Number(p.lat), lng: Number(p.lng) };
    if (p.station) out.station = String(p.station);
    if (p.via) out.via = { stop: String(p.via.stop), walk: Number(p.via.walk) };
    return out;
  }
  function toDoc(r) {
    var d = { from: cleanPoint(r.from), to: cleanPoint(r.to), routes: (r.routes || []).slice(0, 8), savedAt: Number(r.savedAt) || Date.now() };
    if (r.when && isFinite(r.when.day) && isFinite(r.when.min)) d.when = { day: r.when.day, min: r.when.min, by: !!r.when.by };       // for a day and time chosen, until they've gone by
    return d;
  }
  function savedId(from, to) {
    var id = routeId(from, to);
    return state.routes.some(function (r) { return r.id === id; }) ? id : null;
  }
  function save(from, to, routes, when) {
    var r = Object.assign({ id: routeId(from, to) }, toDoc({ from: from, to: to, routes: routes, when: when, savedAt: Date.now() }));
    if (state.user) return routesCol().doc(r.id).set(toDoc(r));
    var list = readLocal().filter(function (x) { return x.id !== r.id; });
    list.unshift(r);
    writeLocal(list);
    state.routes = list;
    emit();
    return Promise.resolve();
  }
  function remove(id) {
    if (state.user) return routesCol().doc(id).delete();
    var list = readLocal().filter(function (x) { return x.id !== id; });
    writeLocal(list);
    state.routes = list;
    emit();
    return Promise.resolve();
  }

  /* ---------- feedback ---------- */

  function sendFeedback(f) {
    return boot().then(function () {
      var doc = {
        message: String(f.message).slice(0, 2000), kind: f.kind, lang: f.lang,
        context: String(f.context || '').slice(0, 300),
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      };
      if (f.email) doc.email = String(f.email).slice(0, 200);
      if (state.user) doc.uid = state.user.uid;
      return fb.db.collection('feedback').add(doc);
    });
  }

  window.MetroAccount = {
    state: function () { return state; },
    onChange: function (fn) { listeners.push(fn); },
    savedId: savedId, save: save, remove: remove,
    signInGoogle: signInGoogle, sendLink: sendLink, completeEmailLink: completeEmailLink, signOut: signOut,
    sendFeedback: sendFeedback
  };

  if (configured) boot().catch(function (e) { console.warn(e); state.ready = true; emit(); });
})();
