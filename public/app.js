/* FSP client. Plain JS, no build step. Video is drawn by JSMpeg on a <canvas>
   (Drive mode only blocks <video>), audio plays in an <audio> element that we keep in sync. */
(function () {
  'use strict';

  var FPS = 30;      // fallback; each title's constant output rate comes from /api/play (info.fps)
  var app = document.getElementById('app');
  var me = null, sections = null, navCount = 0;

  // Same check as Frunk: the Tesla browser doesn't name itself, it reports plain
  // Linux Chrome ("X11; Linux x86_64"). What sets it apart is the touchscreen, which
  // Linux desktops almost never have. Android and ChromeOS identify themselves.
  var IS_TESLA = (function () {
    var ua = navigator.userAgent;
    if (/\bTesla\b/i.test(ua)) return true;
    return /X11; Linux/.test(ua) && !/Android|CrOS/.test(ua) && navigator.maxTouchPoints > 0;
  })();
  var IS_TOUCH = !IS_TESLA && !!(window.matchMedia && matchMedia('(pointer: coarse)').matches);

  // Fullscreen. The Tesla browser has no fullscreen button and doesn't report its
  // state, but it goes fullscreen on youtube.com and stays that way after leaving,
  // so a pass through youtube.com/redirect turns it on for the rest of the session.
  // Coming back with ?fs=1 is how we know (the same trick and check as Frunk).
  // Anywhere else, the browser's own fullscreen.
  var FS_KEY = 'fsp_fs';
  if (/[?&]fs=1\b/.test(location.search)) {
    try { sessionStorage.setItem(FS_KEY, '1'); } catch (e) {}
    history.replaceState(null, '', location.pathname + location.hash);
  }
  function teslaFullscreen() { try { return sessionStorage.getItem(FS_KEY) === '1'; } catch (e) { return false; } }
  function inFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement) ||
      !!(window.matchMedia && matchMedia('(display-mode: fullscreen)').matches) || (IS_TESLA && teslaFullscreen());
  }
  function goFullscreen() {
    if (IS_TESLA) {
      var back = location.origin + '/?fs=1' + location.hash;
      location.assign('https://www.youtube.com/redirect?q=' + encodeURIComponent(back));
      return;
    }
    var root = document.documentElement;
    var req = root.requestFullscreen || root.webkitRequestFullscreen;
    if (req) Promise.resolve(req.call(root)).catch(function () {});
  }
  function exitFullscreen() {
    var exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) Promise.resolve(exit.call(document)).catch(function () {});
  }
  var CAN_FULLSCREEN = IS_TESLA || !!(document.fullscreenEnabled || document.webkitFullscreenEnabled);
  document.documentElement.classList.add(IS_TESLA ? 'is-tesla' : IS_TOUCH ? 'is-touch' : 'is-desktop');
  // The car's screen: everything drawn a step smaller (Medium) unless picked otherwise in
  // the account menu. The page is laid out in pixels, so it's scaled whole.
  var SIZES = [['Small', 0.75], ['Medium', 0.85], ['Large', 1]];
  // How big everything is drawn. The car defaults to Medium; phones and computers to Large (their usual look).
  function screenSize() { var z = Number(store('pd_size')); return SIZES.some(function (x) { return x[1] === z; }) ? z : IS_TESLA ? 0.85 : 1; }
  if (screenSize() !== 1) document.documentElement.style.zoom = String(screenSize());
  // Only the Tesla needs the canvas player (it pauses <video> while driving). Everything
  // else plays Plex's HLS in a regular <video>, decoded by the device's own hardware.
  // ?player=canvas forces the canvas player, for trying it on a computer.
  var NATIVE = !IS_TESLA && !/[?&]player=canvas\b/.test(location.search);
  // ?player=canvas&tier=new&stats ("Play like a Tesla", on the Car check page): a phone or
  // computer plays as a Ryzen car would, with a live readout (and no car notes).
  var TEST_CAR = /[?&]tier=(new|old)\b/.test(location.search);
  var STATS = /[?&]stats\b/.test(location.search);

  // This browser as its own player in Plex and Tautulli ("FSP · Tesla", "FSP · iPhone"…):
  // a random id kept on the device, and what kind of device it is.
  var DEVICE = (function () {
    var id = store('fsp_device');
    if (!id || !/^[a-z0-9]{8,32}$/.test(id)) {
      id = (Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10)).replace(/[^a-z0-9]/g, '');
      store('fsp_device', id);
    }
    var ua = navigator.userAgent;
    var name = IS_TESLA ? 'Tesla'
      : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad'
      : /iPhone/.test(ua) ? 'iPhone' : /Android/.test(ua) ? 'Android'
      : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Browser';
    return { id: id, name: name };
  })();

  // The logo mark: a windshield, with the movie where the road usually is.
  function logoMark() {
    var ns = 'http://www.w3.org/2000/svg', svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 64 64');
    svg.setAttribute('aria-hidden', 'true');
    [['path', { d: 'M13 44 Q14 22 20 18 L44 18 Q50 22 51 44 Z', fill: '#e5a00d' }],
     ['path', { d: 'M28 25 L40 32 L28 39 Z', fill: '#1b1c21' }],
     ['rect', { x: 10, y: 47, width: 44, height: 4, rx: 2, fill: '#8f919b' }]].forEach(function (d) {
      var e = document.createElementNS(ns, d[0]);
      for (var k in d[1]) e.setAttribute(k, d[1][k]);
      svg.appendChild(e);
    });
    return el('div', { class: 'logo-mark' }, svg);
  }

  // The wordmark: FS + a Plex-gold P (Front Seat Plex).
  function wordmark() { return el('span', null, 'FS', el('b', null, 'P')); }

  // ---------- tiny helpers ----------

  var ICONS = {
    play: 'M8 5v14l11-7z',
    fs: 'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z',
    fsExit: 'M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z',
    pip: 'M19 7h-8v6h8V7zm2-4H3c-1.1 0-2 .9-2 2v14c0 1.1.9 1.98 2 1.98h18c1.1 0 2-.88 2-1.98V5c0-1.1-.9-2-2-2zm0 16.01H3V4.98h18v14.03z',
    volOff: 'M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z',
    pause: 'M6 19h4V5H6v14zm8-14v14h4V5h-4z',
    back: 'M20 11H7.83l5.59-5.59L12 4l-8 8 8 8 1.41-1.41L7.83 13H20v-2z',
    close: 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
    search: 'M15.5 14h-.79l-.28-.27A6.47 6.47 0 0016 9.5 6.5 6.5 0 109.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z',
    rew: 'M11.99 5V1l-5 5 5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6h-2c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z',
    fwd: 'M12 5V1l5 5-5 5V7c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6h2c0 4.42-3.58 8-8 8s-8-3.58-8-8 3.58-8 8-8z',
    movie: 'M18 4l2 4h-3l-2-4h-2l2 4h-3l-2-4H8l2 4H7L5 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V4h-4z',
    tv: 'M21 3H3c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h5v2h8v-2h5c1.1 0 1.99-.9 1.99-2L23 5c0-1.1-.9-2-2-2zm0 14H3V5h18v12z',
    check: 'M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
    vol: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0014 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z',
    next: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
    logout: 'M17 7l-1.41 1.41L18.17 11H8v2h10.17l-2.58 2.58L17 17l5-5zM4 5h8V3H4c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h8v-2H4V5z',
    phone: 'M17 1.01L7 1c-1.1 0-2 .9-2 2v18c0 1.1.9 2 2 2h10c1.1 0 2-.9 2-2V3c0-1.1-.9-1.99-2-1.99zM17 19H7V5h10v14z',
    shield: 'M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4z',
    bolt: 'M7 2v11h3v9l7-12h-4l4-8z',
    star: 'M12 17.27L18.18 21l-1.64-7.03L22 9.24l-7.19-.61L12 2 9.19 8.63 2 9.24l5.46 4.73L5.82 21z',
    restart: 'M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z',
    eq: 'M7 18h2V6H7v12zm4 4h2V2h-2v20zm-8-8h2v-4H3v4zm12 4h2V6h-2v12zm4-8v4h2v-4h-2z',
    playlist: 'M19 9H2v2h17V9zm0-4H2v2h17V5zM2 15h13v-2H2v2zm15-2v6l5-3-5-3z',
    chev: 'M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z',
    cc: 'M19 4H5c-1.11 0-2 .9-2 2v12c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm-8 7H9.5v-.5h-2v3h2V13H11v1c0 .55-.45 1-1 1H7c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1zm7 0h-1.5v-.5h-2v3h2V13H18v1c0 .55-.45 1-1 1h-3c-.55 0-1-.45-1-1v-4c0-.55.45-1 1-1h3c.55 0 1 .45 1 1v1z',
    share: 'M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11A2.99 2.99 0 0021 5a3 3 0 10-5.91.7L8.04 9.81A2.99 2.99 0 003 12a3 3 0 005.04 2.19l7.12 4.16c-.05.21-.08.43-.08.65A2.92 2.92 0 1018 16.08z',
    copy: 'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z',
    people: 'M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z'
  };

  function icon(name) {
    var ns = 'http://www.w3.org/2000/svg';
    var s = document.createElementNS(ns, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    var p = document.createElementNS(ns, 'path');
    p.setAttribute('d', ICONS[name]);
    s.appendChild(p);
    return s;
  }

  // el('div', {class:'x', onclick: fn}, child, 'text', [more]) — text is always textContent (no HTML injection)
  function el(tag, props) {
    var e = document.createElement(tag);
    if (props) {
      for (var k in props) {
        var v = props[k];
        if (v == null || v === false) continue;
        if (k === 'class') e.className = v;
        else if (k === 'text') e.textContent = v;
        else if (k === 'style') e.style.cssText = v;
        else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
        else e.setAttribute(k, v);
      }
    }
    for (var i = 2; i < arguments.length; i++) add(e, arguments[i]);
    return e;
  }
  function add(e, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { add(e, x); }); return; }
    e.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
  }
  function noop() {}

  function api(url, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
    if (opts.body) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(opts.body); }
    if (opts.keepalive) init.keepalive = true;
    return fetch(url, init).then(function (r) {
      if (r.status === 401 && url.indexOf('/auth/') !== 0) { showLogin(); throw new Error('Signed out'); }
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || 'Something went wrong (' + r.status + ')');
        return j;
      });
    });
  }

  function thumb(path, w, h) {
    return path ? '/api/thumb?w=' + w + '&h=' + h + '&path=' + encodeURIComponent(path) : null;
  }

  function pic(src, label) {
    if (!src) return el('div', { class: 'fallback', text: label || '' });
    return el('img', {
      src: src, alt: '', loading: 'lazy', decoding: 'async',
      onload: function () { this.classList.add('ld'); },
      onerror: function () { this.replaceWith(el('div', { class: 'fallback', text: label || '' })); }
    });
  }

  function clock(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }
  function dur(ms) {
    var m = Math.round((ms || 0) / 60000);
    return m >= 60 ? Math.floor(m / 60) + 'h ' + (m % 60) + 'm' : m + 'm';
  }
  function left(m) { return dur((m.duration || 0) - (m.viewOffset || 0)) + ' left'; }
  function pct(m) { return m.duration ? Math.min(100, 100 * (m.viewOffset || 0) / m.duration) : 0; }
  function epCode(m) { return 'S' + (m.parentIndex != null ? m.parentIndex : '?') + ' · E' + (m.index != null ? m.index : '?'); }
  function progressBar(m) { return m.viewOffset ? el('div', { class: 'prog' }, el('i', { style: 'width:' + pct(m) + '%' })) : null; }
  function playHash(m) { return '#/play/' + m.id + '?t=' + Math.floor((m.viewOffset || 0) / 1000); }
  // A tap that doesn't say where to start (a card, an episode): one with progress asks first
  function playAsk(m) { return '#/play/' + m.id + (m.viewOffset > 0 ? '?ask=1' : '?t=0'); }

  var toastTimer;
  function toast(msg, ms) {
    var t = document.getElementById('toast');
    t.textContent = msg;
    t.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('on'); }, ms || 3500);
  }

  function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } }
  // Once: forget step downs saved before October 2026's fixes (pictures waiting for the
  // sound, then a patchy connection's bursts, were taken for a car falling behind, which
  // stepped cars that decode fine down to MPEG-1).
  if (store('pd_reset') !== '2') {
    store('pd_codec', '');
    try { localStorage.removeItem('pd_q'); } catch (e) { /* no storage */ }
    store('pd_reset', '2');
  }

  // ---------- login ----------

  var linkPoll = null;

  function showLogin(err) {
    closePlayer();
    clearTimeout(linkPoll);
    linkSeq++; // a code still being fetched is for a screen that's gone
    me = null;
    app.innerHTML = '';
    var card = el('div', { class: 'login-card' });
    // As CoDrive: anywhere but a phone, the code card sits beside the sign-in, shown at once.
    var codeCard = IS_TOUCH ? null : el('div', { class: 'login-card code-card' });
    app.appendChild(el('div', { class: 'login' + (codeCard ? ' login-split' : '') }, card, codeCard));
    card.appendChild(el('div', { class: 'logo' }, logoMark(), wordmark()));
    card.appendChild(el('div', { class: 'brand-sub', text: 'Front Seat Plex (Supervised)' }));
    card.appendChild(el('p', { text: 'Enjoy your drive. Vroom vroom 🚗' }));
    if (err) card.appendChild(el('div', { class: 'err', text: err }));
    // The car signs in with a code from your phone (no typing on the car screen), like a
    // streaming stick, shown straight away: sending the car's browser off to Plex's site
    // could leave it on Plex (fullscreen, if Frunk had gone fullscreen) and fail to come
    // back. A phone signs in directly; desktops get both.
    var plexBtn = function (cls) { return el('a', { class: 'btn btn-xl ' + cls, href: '/auth/login' }, icon('play'), 'Sign in with Plex'); };
    // The car: the code beside is the way in (Plex's own sign-in is a small link there).
    if (!IS_TESLA) card.appendChild(plexBtn('btn-gold'));
    else card.appendChild(el('div', { class: 'waiting', text: 'Use the code with your phone: nothing to type here.' }));
    card.appendChild(el('div', { class: 'waiting', style: 'margin-top:28px', text: 'Anyone with access to this Plex server can sign in.' }));
    if (codeCard) linkFlow(codeCard);
  }

  var linkSeq = 0;
  function linkFlow(card) {
    var mine = ++linkSeq; // a newer code request overtakes this one
    card.innerHTML = '';
    card.appendChild(el('div', { class: 'waiting' }, el('div', { class: 'spin' }), 'Getting a code…'));
    api('/auth/link', { method: 'POST' }).then(function (r) {
      if (mine !== linkSeq) return;
      card.innerHTML = '';
      card.appendChild(el('div', { class: 'eyebrow', text: 'No keyboard' }));
      card.appendChild(el('h2', { class: 'code-title', text: 'Sign in with your phone' }));
      if (r.qr) {
        var qr = el('div', { class: 'login-qr', role: 'img', 'aria-label': 'QR code that opens Plex sign-in on your phone' });
        card.appendChild(qr);
        loadQr().then(function () {
          return window.QRCode.toString(r.qr, { type: 'svg', margin: 2, color: { dark: '#090A0B', light: '#FFFFFF' } });
        }).then(function (svg) { qr.innerHTML = svg; }).catch(function () { qr.remove(); });
      }
      card.appendChild(el('p', { style: 'margin-bottom:6px' }, r.qr ? 'Scan it, or go to' : 'On your phone, go to'));
      card.appendChild(el('div', { class: 'link-url', text: 'plex.tv/link' }));
      card.appendChild(el('div', { class: 'code' }, String(r.code).split('').map(function (c) { return el('span', { text: c }); })));
      card.appendChild(el('div', { class: 'waiting' }, el('div', { class: 'spin' }), 'Waiting for your phone…'));
      // The code signs in whichever Plex account the phone is signed in to (a phone on a
      // second Plex account got 'no access' though the car's own Plex login had it).
      card.appendChild(el('div', { class: 'code-hint', text: 'It signs in the Plex account your phone is signed in to.' }));
      card.appendChild(el('button', { class: 'btn btn-glass', style: 'margin-top:26px', onclick: function () { linkFlow(card); } }, icon('restart'), 'New code'));
      // A car already signed in to Plex (plex.tv in this browser) can just use that.
      if (IS_TESLA) card.appendChild(el('div', null, el('a', { class: 'alt-signin', href: '/auth/login' }, 'Already signed in to Plex in this car? Sign in here')));
      var started = Date.now();
      (function poll() {
        linkPoll = setTimeout(function () {
          if (mine !== linkSeq) return;
          api('/auth/link/status?p=' + encodeURIComponent(r.id)).then(function (s) {
            if (s.ok) return location.replace('/');
            if (s.error) return showLogin(s.error);
            if (s.expired || Date.now() - started > 9 * 60 * 1000) return linkFlow(card); // a fresh code in its place
            poll();
          }).catch(poll);
        }, 2000);
      })();
    }).catch(function (e) { showLogin(e.message); });
  }

  // ---------- shell ----------

  var viewEl, searchInput;

  function renderShell() {
    app.innerHTML = '';
    searchInput = el('input', { type: 'search', placeholder: 'Search movies & shows', enterkeyhint: 'search', autocomplete: 'off' });
    var searchTimer;
    function go() {
      var q = searchInput.value.trim();
      if (q.length < 2) return;
      var h = '#/search?q=' + encodeURIComponent(q);
      if (location.hash.indexOf('#/search') === 0) location.replace(h); else location.hash = h;
    }
    searchInput.addEventListener('input', function () { clearTimeout(searchTimer); searchTimer = setTimeout(go, 450); });
    searchInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') { clearTimeout(searchTimer); go(); searchInput.blur(); } });

    var av = el('button', { class: 'avatar', onclick: openMenu, 'aria-label': 'Account' },
      me.thumb ? el('img', { src: me.thumb, alt: '', onerror: function () { this.replaceWith(document.createTextNode(initial())); } }) : initial());

    app.appendChild(el('header', { class: 'top' },
      el('div', { class: 'logo', role: 'link', 'aria-label': 'Home', onclick: goHome },
        logoMark(), wordmark()),
      el('label', { class: 'search' }, icon('search'), searchInput),
      av,
      // The libraries: a tab on the left edge, under the bar, so it stays put as the page scrolls
      el('button', { class: 'drawer-thumb', 'aria-label': 'Libraries', onclick: openDrawer }, icon('chev'))));
    viewEl = el('main', { id: 'view' });
    app.appendChild(viewEl);
  }
  function initial() { return (me.username || '?').charAt(0).toUpperCase(); }

  // The logo: the home page, from anywhere. Already there (route() keeps a page it's
  // showing, for coming back from the player): drawn afresh, from the top.
  function goHome() {
    if (location.hash.replace(/^#\/?/, '') === '') { lastView = ''; viewHome(); window.scrollTo(0, 0); }
    else location.hash = '#/';
  }

  function setView() {
    var v = el('main', { id: 'view' });
    viewEl.replaceWith(v);
    viewEl = v;
    window.scrollTo(0, 0);
    refreshProgress = null;
    return v;
  }
  // What the view on screen redraws when the player closes over it: progress changed
  // (Continue Watching, Resume from…), and the view behind the player was kept as it was.
  var refreshProgress = null;

  // Plex Home profiles: fetched once the app opens (plex.tv takes a moment), kept for the menu
  var profilesCache = null, profilesP = null;
  function loadProfiles() {
    if (!profilesP) profilesP = api('/auth/profiles').then(function (list) { profilesCache = list; return list; }).catch(function () { profilesP = null; return []; });
    return profilesP;
  }

  // Share the app: the phone's share sheet where there is one; elsewhere (the car, computers)
  // a QR code to scan with a phone, and the link to copy.
  function shareApp(sheet) {
    var url = location.origin + '/';
    if (navigator.share && !IS_TESLA) {
      navigator.share({ title: 'FSP · Front Seat Plex', text: 'Why should backseaters have all the fun?', url: url }).catch(function (e) {
        if (e && e.name !== 'AbortError') showQr();
      });
      return;
    }
    showQr();
    function showQr() {
      var box = el('div', { class: 'share-box' });
      sheet.innerHTML = '';
      sheet.appendChild(el('div', { class: 'who' }, el('b', { text: 'Share FSP' })));
      sheet.appendChild(el('div', { class: 'sub', style: 'text-align:center', text: 'Scan with a phone camera to open it.' }));
      sheet.appendChild(box);
      sheet.appendChild(el('div', { class: 'share-url', text: url.replace(/^https?:\/\//, '').replace(/\/$/, '') }));
      sheet.appendChild(el('button', { class: 'btn btn-glass', onclick: function () {
        (navigator.clipboard ? navigator.clipboard.writeText(url) : Promise.reject()).then(function () { toast('Link copied'); }, function () { toast("Couldn't copy here. Scan the code instead"); });
      } }, icon('copy'), 'Copy Link'));
      loadQr().then(function () {
        return window.QRCode.toString(url, { type: 'svg', margin: 1, color: { dark: '#090A0B', light: '#FFFFFF' } });
      }).then(function (svg) { box.innerHTML = svg; }).catch(function () { box.remove(); });
    }
  }
  var qrP = null;
  function loadQr() {
    if (!qrP) qrP = new Promise(function (ok, fail) {
      var sc = document.createElement('script');
      sc.src = '/vendor/qrcode.min.js';
      sc.onload = ok; sc.onerror = function () { qrP = null; fail(); };
      document.head.appendChild(sc);
    });
    return qrP;
  }

  function openMenu() {
    var scrim = el('div', { class: 'scrim', onclick: function (e) { if (e.target === scrim) scrim.remove(); } });
    var sheet = el('div', { class: 'sheet' });
    sheet.appendChild(el('div', { class: 'who' },
      el('div', { class: 'avatar' }, me.thumb ? el('img', { src: me.thumb, alt: '' }) : initial()),
      el('div', null, el('b', { text: me.username }), el('div', { class: 'sub', text: me.isOwner ? 'Server owner' : 'Guest of ' + (me.owner || 'this server') }))));
    // Plex Home: who's watching (only when this account's home has other profiles). The list is
    // fetched when the app opens, so the button is there with the menu instead of popping in.
    var switchSlot = el('div');
    sheet.appendChild(switchSlot);
    function addSwitch(list) {
      if (!list || list.length < 2 || switchSlot.firstChild) return;
      switchSlot.appendChild(el('button', { class: 'btn btn-glass', onclick: function () { profilePicker(sheet, list); } }, icon('people'), 'Switch Profile'));
    }
    addSwitch(profilesCache);
    loadProfiles().then(addSwitch);
    // Display (the car): how big everything is drawn, and fullscreen while it isn't.
    function head(text) { return el('div', { class: 'd-label m-head', text: text }); }
    var showFull = CAN_FULLSCREEN && !(IS_TESLA && inFullscreen());
    sheet.appendChild(head('Display'));
    {
      sheet.appendChild(el('div', { class: 'seg size-seg', 'aria-label': 'Screen size' }, SIZES.map(function (x) {
        return el('button', { class: screenSize() === x[1] ? 'on' : '', onclick: function () {
          store('pd_size', String(x[1]));
          document.documentElement.style.zoom = String(x[1]);
          [].forEach.call(this.parentNode.children, function (b) { b.classList.remove('on'); });
          this.classList.add('on');
        } }, x[0]);
      })));
    }
    if (showFull) {
      var full = inFullscreen();
      sheet.appendChild(el('button', { class: 'btn btn-glass', onclick: function () {
        scrim.remove();
        if (full) exitFullscreen(); else goFullscreen();
      } }, icon('tv'), full ? 'Exit Fullscreen' : IS_TESLA ? 'Go Fullscreen' : 'Fullscreen'));
    }
    sheet.appendChild(el('button', { class: 'btn btn-glass m-out', onclick: function () {
      api('/auth/logout', { method: 'POST' }).then(function () { location.replace('/'); });
    } }, icon('logout'), 'Sign Out'));
    // The server owner's tools, last (Car Check is locked to the owner too).
    if (me.isOwner) {
      sheet.appendChild(head('Admin'));
      sheet.appendChild(el('a', { class: 'btn btn-glass', href: '/probe/decode.html' }, icon('tv'), 'Car Check'));
      if (IS_TESLA) sheet.appendChild(el('a', { class: 'btn btn-glass', href: '/probe/' }, icon('bolt'), 'Browser Check'));
    }
    sheet.appendChild(el('button', { class: 'btn btn-glass m-share', onclick: function () { shareApp(sheet); } }, icon('share'), 'Share App'));
    scrim.appendChild(sheet);
    document.body.appendChild(scrim);
  }

  // ---------- libraries drawer ----------

  // From the left: the libraries, then Playlists (one entry, its own page). One opens its own page; home is the
  // logo, or that page's back arrow.
  var libHubs = {}; // section id -> Promise of its rows (Recently Added, Recently Released…)
  function sectionHubs(id) {
    if (!libHubs[id]) {
      libHubs[id] = api('/api/section/' + id + '/hubs').then(function (r) { return r.hubs; });
      libHubs[id].catch(function () { delete libHubs[id]; });
    }
    return libHubs[id];
  }
  function allSections() { return sections ? Promise.resolve(sections) : api('/api/sections').then(function (s) { return (sections = s); }); }

  var playlistsP = null;
  function allPlaylists() {
    if (!playlistsP) {
      playlistsP = api('/api/playlists');
      playlistsP.catch(function () { playlistsP = null; });
      setTimeout(function () { playlistsP = null; }, 5 * 60000); // made or changed in Plex meanwhile
    }
    return playlistsP;
  }

  function openDrawer() {
    var here = location.hash || '#/';
    var scrim = el('div', { class: 'scrim drawer-scrim', onclick: function (e) { if (e.target === scrim) close(); } });
    var list = el('nav', { class: 'drawer-list' }, el('div', { class: 'd-label', text: 'Libraries' }));
    var drawer = el('aside', { class: 'drawer', role: 'dialog', 'aria-label': 'Libraries' },
      el('div', { class: 'drawer-head' },
        el('div', { class: 'logo' }, logoMark(), wordmark()),
        el('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: close }, icon('close'))),
      list);
    function close() {
      document.removeEventListener('keydown', onKey);
      drawer.classList.add('out'); scrim.classList.add('out');
      setTimeout(function () { scrim.remove(); }, 220);
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    load();
    scrim.appendChild(drawer);
    document.body.appendChild(scrim);

    // Placeholder rows until the libraries arrive (slow after a server restart), and a
    // way to try again if they don't.
    function load() {
      while (list.childNodes.length > 1) list.removeChild(list.lastChild);
      var wait = el('div');
      for (var i = 0; i < 4; i++) wait.appendChild(el('div', { class: 'sk', style: 'height:52px;margin:6px 4px 12px' }));
      list.appendChild(wait);
      allSections().then(function (secs) {
        wait.remove();
        fill(secs);
      }).catch(function () {
        wait.remove();
        list.appendChild(el('div', { class: 'sub', style: 'padding:8px 14px 14px', text: "Couldn't load the libraries." }));
        list.appendChild(el('button', { class: 'btn btn-glass', style: 'margin:0 14px', onclick: load }, 'Try again'));
      });
    }
    function fill(secs) {
      if (!secs.length) list.appendChild(el('div', { class: 'sub', style: 'padding:8px 14px', text: 'No libraries shared with you yet.' }));
      secs.forEach(function (sec) {
        var href = '#/lib/' + sec.id;
        sectionHubs(sec.id).catch(noop); // its page then opens with its rows in hand
        // A link to where you already are doesn't change the hash: close by hand.
        list.appendChild(el('a', { class: 'd-link' + (here === href ? ' on' : ''), href: href, onclick: close },
          icon(sec.type === 'show' ? 'tv' : 'movie'), el('span', { text: sec.title }), el('i', { class: 'chev' }, icon('chev'))));
      });
      // Then one entry for the user's playlists, if they have any: it opens their page.
      return allPlaylists().then(function (pls) {
        if (!pls.length) return;
        list.appendChild(el('a', { class: 'd-link d-gap' + (here === '#/playlists' ? ' on' : ''), href: '#/playlists', onclick: close },
          icon('playlist'), el('span', { text: 'Playlists' }), el('i', { class: 'chev' }, icon('chev'))));
      }).catch(noop); // the libraries are there; playlists can wait for next time
    }
  }

  // ---------- a library ----------

  // Its own rows (Recently Added, Recently Released…), each with See all, then everything
  // in it. Chips at the top jump to each. The back arrow always goes home.
  function viewLibrary(id) {
    var v = setView();
    searchInput.value = '';
    var title = el('h1', { class: 'page-title' });
    var mark = el('span', { class: 'lib-mark' });
    v.appendChild(el('div', { class: 'page-head' },
      el('button', { class: 'icon-btn back', 'aria-label': 'Home', onclick: function () { location.hash = '#/'; } }, icon('back')),
      mark, title));
    var cats = el('div', { class: 'tabs cats' });
    var hubsSlot = el('div'), gridSlot = el('div');
    var allHead = el('div', { class: 'section-title' }, 'Everything');
    var toolsSlot = el('div', { class: 'browse-tools' });
    add(v, [cats, hubsSlot, allHead, toolsSlot, gridSlot]);
    add(hubsSlot, skeletonRail());
    function chip(label, target) {
      cats.appendChild(el('button', { class: 'chip', onclick: function () { target.scrollIntoView({ behavior: 'smooth', block: 'start' }); } }, label));
    }
    allSections().then(function (secs) {
      var sec = secs.filter(function (s) { return s.id === id; })[0];
      if (!sec) { hubsSlot.innerHTML = ''; gridSlot.appendChild(el('div', { class: 'sub', text: "This library isn't shared with you." })); return; }
      title.textContent = sec.title;
      mark.appendChild(icon(sec.type === 'show' ? 'tv' : 'movie'));
      browseTools(sec, toolsSlot, gridSlot);
      // Plex names a library's rows after it ("Recently Added in TV Shows"): here, it's said.
      var inLib = new RegExp('\\s+in\\s+' + sec.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i');
      sectionHubs(id).then(function (hubs) {
        hubsSlot.innerHTML = '';
        hubs.forEach(function (h) {
          var r = hubRail({ title: h.title.replace(inLib, ''), key: h.key, items: h.items });
          add(hubsSlot, r);
          chip(r[0].textContent.replace(/See all$/, ''), r[0]);
        });
        chip('Everything', allHead);
      }).catch(function () { hubsSlot.innerHTML = ''; });
    }).catch(function (e) { toast(e.message); });
  }

  // Everything in a library, sorted and filtered: the sort, Unwatched, a genre, and an
  // A–Z bar (A–Z order only) that jumps to a letter. Kept per library.
  var SORT_NAMES = [['title', 'A–Z'], ['added', 'Added'], ['released', 'Released'], ['year', 'Year']];
  function browseTools(sec, tools, grid) {
    var key = 'pd_view_' + sec.id, o = {};
    try { o = JSON.parse(store(key) || '{}') || {}; } catch (e) { o = {}; }
    o.sort = o.sort || 'title';
    var az = el('div', { class: 'az' });
    var genre = el('select', { class: 'chip genre', 'aria-label': 'Genre', onchange: function () { o.genre = genre.value || null; apply(); } },
      el('option', { value: '', text: 'All genres' }));
    var unwatched = el('button', { class: 'chip' + (o.unwatched ? ' on' : ''), onclick: function () {
      o.unwatched = !o.unwatched; unwatched.classList.toggle('on', o.unwatched); apply();
    } }, 'Unwatched');
    var sorts = el('div', { class: 'seg' }, SORT_NAMES.map(function (c) {
      return el('button', { class: o.sort === c[0] ? 'on' : '', 'data-s': c[0], onclick: function () {
        o.sort = c[0];
        [].forEach.call(sorts.children, function (b) { b.classList.toggle('on', b.dataset.s === o.sort); });
        apply();
      } }, c[1]);
    }));
    add(tools, [el('div', { class: 'bt-row' }, sorts, unwatched, genre), az]);
    api('/api/section/' + sec.id + '/genres').then(function (gs) {
      gs.forEach(function (g) { genre.appendChild(el('option', { value: g.id, text: g.title, selected: g.id === o.genre ? '' : null })); });
      if (!gs.length) genre.remove();
    }).catch(function () { genre.remove(); });
    function apply(startAt) {
      store(key, JSON.stringify(o));
      libraryGrid(sec, grid, o, startAt);
      letters();
    }
    function letters() {
      az.innerHTML = '';
      if (o.sort !== 'title') return;
      api('/api/section/' + sec.id + '/letters?x=1' + viewQuery({ unwatched: o.unwatched, genre: o.genre })).then(function (ls) {
        var at = 0;
        ls.forEach(function (l) {
          var from = at;
          at += l.size;
          if (!l.size) return;
          az.appendChild(el('button', { onclick: function () {
            libraryGrid(sec, grid, o, from);
            grid.scrollIntoView({ behavior: 'smooth', block: 'start' });
          } }, l.letter));
        });
      }).catch(noop);
    }
    libraryGrid(sec, grid, o);
    letters();
  }

  // "Who's watching?": the home's profiles; one with a PIN asks for it. Switching signs
  // this browser in as that profile (what it may see is Plex's to say), then starts over.
  function profilePicker(sheet, list) {
    sheet.innerHTML = '';
    sheet.appendChild(el('div', { class: 'who' }, el('b', { text: "Who's watching?" })));
    var grid = el('div', { class: 'profiles' });
    sheet.appendChild(grid);
    list.forEach(function (u) {
      grid.appendChild(el('button', { class: 'profile' + (u.current ? ' on' : ''), onclick: function () { if (!u.current) go(u); } },
        el('div', { class: 'avatar' }, u.thumb ? el('img', { src: u.thumb, alt: '' }) : (u.title || '?').charAt(0).toUpperCase()),
        el('span', { text: u.title }), u.pin ? el('small', { text: 'PIN' }) : null));
    });
    function go(u, pin) {
      if (u.pin && !pin) return askPin(u);
      api('/auth/profile', { method: 'POST', body: { uuid: u.uuid, pin: pin || undefined } }).then(function () {
        location.replace('/');
      }).catch(function (e) { toast(e.message); if (u.pin) askPin(u); });
    }
    function askPin(u) {
      sheet.innerHTML = '';
      var input = el('input', { class: 'pin-in', type: 'password', inputmode: 'numeric', pattern: '[0-9]*', maxlength: 4, autocomplete: 'off', 'aria-label': 'PIN' });
      input.addEventListener('input', function () { input.value = input.value.replace(/\D/g, '').slice(0, 4); if (input.value.length === 4) go(u, input.value); });
      add(sheet, [el('div', { class: 'who' }, el('b', { text: u.title + "'s PIN" })), input,
        el('button', { class: 'btn btn-glass', onclick: function () { profilePicker(sheet, list); } }, icon('back'), 'Back')]);
      input.focus();
    }
  }

  // ---------- home ----------

  function greeting() {
    var h = new Date().getHours();
    return h < 5 ? 'Up late' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  }

  function viewHome() {
    var v = setView();
    searchInput.value = '';
    v.appendChild(el('h1', { class: 'greet' }, greeting() + ', ', el('span', { text: me.username }), ' 👋'));
    v.appendChild(el('div', { class: 'sub', text: 'What are we watching?' }));
    var heroSlot = el('div'), railSlot = el('div'), libsSlot = el('div'), hubsSlot = el('div');
    S.slot = el('div');
    add(v, [S.slot, heroSlot, railSlot, libsSlot, hubsSlot]);
    followCard();

    heroSlot.appendChild(el('div', { class: 'hero sk', style: 'min-height:300px' }));
    var homeRows = api('/api/home');
    function loadContinue() {
      return api('/api/continue').then(function (list) {
        heroSlot.innerHTML = ''; railSlot.innerHTML = '';
        // Nothing to pick up: what's new, in turn.
        if (!list.length) return homeRows.then(function (r) { featured(heroSlot, r.hubs); }).catch(noop);
        heroSlot.appendChild(hero(list[0]));
        if (list.length > 1) {
          railSlot.appendChild(el('div', { class: 'section-title' }, 'Continue watching'));
          railSlot.appendChild(el('div', { class: 'rail' }, list.slice(1).map(wideCard)));
        }
      }).catch(function () { if (heroSlot.querySelector('.sk')) heroSlot.innerHTML = ''; });
    }
    loadContinue();
    refreshProgress = loadContinue;

    // Plex's own home rows: Recently Added, Recently Released, seasonal picks, collections…
    add(hubsSlot, skeletonRail());
    homeRows.then(function (r) {
      hubsSlot.innerHTML = '';
      r.hubs.forEach(function (h) { add(hubsSlot, hubRail(h)); });
    }).catch(function () { hubsSlot.innerHTML = ''; });

    // The libraries, as cards (each its own page; the drawer has them too).
    allSections().then(function (secs) {
      if (!secs.length) { libsSlot.appendChild(el('div', { class: 'sub', style: 'margin-top:30px', text: 'No movie or TV libraries are shared with you yet.' })); return; }
      add(libsSlot, [el('div', { class: 'section-title' }, 'Your libraries'), el('div', { class: 'rail libs' }, secs.map(function (s) {
        var show = s.type === 'show';
        return el('a', { class: 'lib-card', href: '#/lib/' + s.id },
          el('span', { class: 'lib-mark' }, icon(show ? 'tv' : 'movie')),
          el('b', { text: s.title }),
          el('span', { class: 's', text: s.size != null ? s.size + (show ? (s.size === 1 ? ' show' : ' shows') : (s.size === 1 ? ' title' : ' titles')) : '' }));
      }))]);
    }).catch(function (e) { toast(e.message); });
  }

  // The banner when there's nothing to pick up: titles with a backdrop from the first
  // rows (Recently Added…), a new one every 8 s while the home page shows.
  function featured(slot, hubs) {
    var seen = {}, list = [];
    (hubs || []).forEach(function (h) {
      h.items.forEach(function (m) {
        var id = m.type === 'episode' ? m.grandparentId || m.id : m.id;
        if (m.art && !seen[id] && list.length < 6) { seen[id] = true; list.push(m); }
      });
    });
    if (!list.length) return;
    var i = 0, cur = null;
    function showNext() {
      var m = list[i++ % list.length], isEp = m.type === 'episode';
      var bg = thumb(m.art, 1600, 900);
      var card = el('div', { class: 'hero featured' },
        el('div', { class: 'hero-bg', style: bg ? 'background-image:url("' + bg + '")' : '' }),
        el('div', { class: 'hero-body' },
          el('div', { class: 'eyebrow' }, icon('star'), 'New for You'),
          el('h2', { text: isEp ? m.grandparentTitle : m.title }),
          el('div', { class: 'meta', text: isEp ? epCode(m) + ' — ' + m.title : m.year || '' }),
          el('div', { class: 'row-btns' },
            m.type === 'movie' || isEp ? el('a', { class: 'btn btn-gold btn-xl', href: playAsk(m) }, icon('play'), 'Play') : null,
            el('a', { class: 'btn btn-glass btn-xl', href: '#/item/' + (isEp ? m.grandparentId || m.id : m.id) }, 'Details')),
          list.length > 1 ? el('div', { class: 'dots' }, list.map(function (x, j) { return el('i', { class: j === (i - 1) % list.length ? 'on' : '' }); })) : null));
      if (cur) cur.replaceWith(card); else slot.appendChild(card);
      cur = card;
    }
    showNext();
    if (list.length < 2) return;
    var timer = setInterval(function () {
      if (!document.body.contains(slot)) return clearInterval(timer); // left the home page
      if (!P && document.visibilityState === 'visible') showNext();
    }, 8000);
  }

  function hubRail(h) {
    var head = el('div', { class: 'section-title' }, el('span', { text: h.title }),
      h.key ? el('a', { class: 'see-all', href: '#/hub?key=' + encodeURIComponent(h.key) + '&t=' + encodeURIComponent(h.title) }, 'See all') : null);
    return [head, el('div', { class: 'rail' }, h.items.map(function (m) { return m.type === 'clip' ? clipCard(m) : poster(m); }))];
  }

  function skeletonRail() {
    var r = el('div', { class: 'rail' });
    for (var i = 0; i < 8; i++) r.appendChild(el('div', { class: 'poster' }, el('div', { class: 'pic sk' })));
    return [el('div', { class: 'section-title' }, el('span', { class: 'sk', style: 'width:220px;height:28px;display:block' })), r];
  }

  function hero(m) {
    var isEp = m.type === 'episode';
    var bg = thumb(m.art || m.thumb, 1600, 900);
    return el('div', { class: 'hero' },
      el('div', { class: 'hero-bg', style: bg ? 'background-image:url("' + bg + '")' : '' }),
      el('div', { class: 'hero-body' },
        el('div', { class: 'eyebrow' }, icon('play'), 'Pick up where you left off'),
        el('h2', { text: isEp ? m.grandparentTitle : m.title }),
        el('div', { class: 'meta', text: (isEp ? epCode(m) + ' — ' + m.title + ' · ' : (m.year ? m.year + ' · ' : '')) + left(m) }),
        el('div', { class: 'bar' }, el('i', { style: 'width:' + pct(m) + '%' })),
        el('div', { class: 'row-btns' },
          el('a', { class: 'btn btn-gold btn-xl', href: playHash(m) }, icon('play'), 'Resume'),
          el('a', { class: 'btn btn-glass btn-xl', href: '#/item/' + (isEp ? m.grandparentId || m.id : m.id) }, 'Details'))));
  }

  function wideCard(m) {
    var isEp = m.type === 'episode';
    return el('div', { class: 'wide', onclick: function () { location.hash = playAsk(m); } },
      el('div', { class: 'pic' }, pic(thumb(isEp ? m.thumb : m.art || m.thumb, 640, 360), m.title),
        el('div', { class: 'play' }, icon('play')), progressBar(m)),
      el('div', { class: 't', text: isEp ? m.grandparentTitle : m.title }),
      el('div', { class: 's', text: (isEp ? epCode(m) + ' · ' : '') + left(m) }));
  }

  // Home videos and other "clips" are 16:9 stills, not posters
  function clipCard(m) {
    return el('div', { class: 'wide clip', onclick: function () { location.hash = '#/item/' + m.id; } },
      el('div', { class: 'pic' }, pic(thumb(m.thumb, 640, 360), m.title), progressBar(m)),
      el('div', { class: 't', text: m.title }),
      el('div', { class: 's', text: m.year || (m.duration ? dur(m.duration) : '') }));
  }

  function poster(m) {
    var badge = null;
    if ((m.type === 'show' || m.type === 'season') && m.leafCount) {
      var unwatched = m.leafCount - (m.viewedLeafCount || 0);
      badge = unwatched > 0 ? el('div', { class: 'badge', text: unwatched }) : el('div', { class: 'badge done' }, icon('check'));
    } else if (m.viewCount && !m.viewOffset) {
      badge = el('div', { class: 'badge done' }, icon('check'));
    }
    var title = m.type === 'episode' ? m.grandparentTitle : m.type === 'season' ? m.parentTitle || m.title : m.title;
    var sub = m.type === 'episode' ? epCode(m) + ' · ' + m.title
      : m.type === 'season' ? m.title
      : m.type === 'show' ? (m.leafCount ? m.leafCount + ' episodes' : m.year || '')
      : m.year || '';
    return el('div', { class: 'poster', onclick: function () { location.hash = '#/item/' + m.id; } },
      el('div', { class: 'pic' }, pic(thumb(m.poster || m.thumb, 340, 510), title), badge, progressBar(m)),
      el('div', { class: 't', text: title }),
      el('div', { class: 's', text: sub }));
  }

  function skeletonGrid(n) {
    var g = el('div', { class: 'grid' });
    for (var i = 0; i < n; i++) g.appendChild(el('div', null, el('div', { class: 'sk', style: 'aspect-ratio:2/3' })));
    return g;
  }

  // A grid that pages itself in as you scroll. fetchPage(start) → Promise<{items, more}>
  var gridObserver = null;
  // startAt: begin that far into the listing (the A–Z bar's jump).
  function pagedGrid(slot, fetchPage, startAt) {
    if (gridObserver) gridObserver.disconnect();
    slot.innerHTML = '';
    slot.appendChild(skeletonGrid(12));
    var start = startAt || 0, more = true, loading = false, first = true, shown = 0;
    var grid = el('div', { class: 'grid' });
    var moreBtn = el('button', { class: 'btn btn-glass btn-xl', onclick: load }, 'Show more');
    var moreRow = el('div', { class: 'more hidden' }, moreBtn);
    var token = {};
    slot.pagedToken = token;

    function load() {
      if (loading || !more) return;
      loading = true;
      moreBtn.textContent = 'Loading…';
      fetchPage(start).then(function (r) {
        if (slot.pagedToken !== token) return; // user switched libraries meanwhile
        if (first) { first = false; slot.innerHTML = ''; slot.appendChild(grid); slot.appendChild(moreRow); }
        r.items.forEach(function (m, i) { var p = poster(m); p.style.animationDelay = Math.min(i, 20) * 25 + 'ms'; grid.appendChild(p); });
        start += r.items.length;
        shown += r.items.length;
        more = r.more && r.items.length > 0;
        moreRow.classList.toggle('hidden', !more);
        if (!shown) slot.appendChild(el('div', { class: 'sub', text: 'Nothing here yet.' }));
      }).catch(function (e) { toast(e.message); }).then(function () {
        loading = false;
        moreBtn.textContent = 'Show more';
      });
    }
    load();
    if ('IntersectionObserver' in window) {
      gridObserver = new IntersectionObserver(function (es) { if (es[0].isIntersecting) load(); }, { rootMargin: '800px' });
      gridObserver.observe(moreRow);
    }
  }

  // o: { sort, unwatched, genre } (see the server's SORTS); startAt: where to begin.
  function libraryGrid(sec, slot, o, startAt) {
    var qs = viewQuery(o || {});
    pagedGrid(slot, function (start) {
      return api('/api/section/' + sec.id + '?size=60&start=' + start + qs).then(function (r) {
        return { items: r.items, more: start + r.items.length < r.total };
      });
    }, startAt);
  }
  function viewQuery(o) {
    return (o.sort ? '&sort=' + o.sort : '') + (o.unwatched ? '&unwatched=1' : '') + (o.genre ? '&genre=' + o.genre : '');
  }

  function viewHub(key, title) {
    var v = setView();
    v.appendChild(el('div', { class: 'page-head' }, backBtn(), el('h1', { class: 'page-title', text: title || 'See all' })));
    var slot = el('div');
    v.appendChild(slot);
    pagedGrid(slot, function (start) {
      return api('/api/hub?size=60&start=' + start + '&key=' + encodeURIComponent(key));
    });
  }

  // ---------- playlists ----------

  // The user's Plex playlists, as cards (Plex's poster collage for each). One opens as a
  // page of its items, in the playlist's order.
  function viewPlaylists() {
    var v = setView();
    searchInput.value = '';
    v.appendChild(el('div', { class: 'page-head' },
      el('button', { class: 'icon-btn back', 'aria-label': 'Home', onclick: function () { location.hash = '#/'; } }, icon('back')),
      el('span', { class: 'lib-mark' }, icon('playlist')), el('h1', { class: 'page-title', text: 'Playlists' })));
    var slot = el('div');
    v.appendChild(slot);
    slot.appendChild(skeletonGrid(8));
    allPlaylists().then(function (pls) {
      slot.innerHTML = '';
      if (!pls.length) { slot.appendChild(el('div', { class: 'sub', text: 'No playlists yet. Make one in Plex and it shows up here.' })); return; }
      slot.appendChild(el('div', { class: 'grid pls' }, pls.map(function (pl, i) {
        var c = el('div', { class: 'poster sq', onclick: function () {
          location.hash = '#/hub?key=' + encodeURIComponent('/playlists/' + pl.id + '/items') + '&t=' + encodeURIComponent(pl.title);
        } },
          el('div', { class: 'pic' }, pic(thumb(pl.art, 440, 440), pl.title)),
          el('div', { class: 't', text: pl.title }),
          el('div', { class: 's', text: pl.count + (pl.count === 1 ? ' item' : ' items') + (pl.duration ? ' · ' + dur(pl.duration) : '') }));
        c.style.animationDelay = Math.min(i, 20) * 25 + 'ms';
        return c;
      })));
    }).catch(function (e) { slot.innerHTML = ''; toast(e.message); });
  }

  // ---------- item ----------

  function backBtn() {
    return el('button', { class: 'icon-btn back', 'aria-label': 'Back', onclick: goBack }, icon('back'));
  }
  function goBack() { if (navCount > 1) history.back(); else location.hash = '#/'; }

  function viewItem(id) {
    var v = setView();
    v.appendChild(el('div', { class: 'detail' }, backBtn(), el('div', { class: 'd-wrap' },
      el('div', { class: 'd-poster sk' }), el('div', { class: 'd-info' }, el('div', { class: 'sk', style: 'height:60px;width:60%' })))));
    refreshProgress = function () {
      return api('/api/item/' + id).then(function (m) {
        if (viewEl !== v) return;
        var y = window.scrollY;
        renderItem(v, m);
        window.scrollTo(0, y);
      }).catch(noop);
    };
    api('/api/item/' + id).then(function (m) {
      if (viewEl !== v) return;
      playTheme(m);
      renderItem(v, m);
    }).catch(function (e) {
      if (viewEl !== v) return;
      stopTheme();
      v.innerHTML = '';
      v.appendChild(el('div', { class: 'detail' }, backBtn(), el('h2', { text: "Couldn't load that title" }), el('div', { class: 'sub', text: e.message })));
    });
  }

  function renderItem(v, m) {
    v.innerHTML = '';
    var isEp = m.type === 'episode';
    var bg = thumb(m.art, 1600, 900);
    var d = el('div', { class: 'detail' + (bg ? ' has-art' : '') });
    if (m.colors) { // the page takes on the backdrop's colors, below where the picture fades out
      d.style.setProperty('--c1', m.colors[0]);
      d.style.setProperty('--c2', m.colors[1]);
      d.appendChild(el('div', { class: 'detail-glow' }));
    }
    if (bg) d.appendChild(el('div', { class: 'detail-bg', style: 'background-image:url("' + bg + '")' }));
    d.appendChild(el('div', { class: 'd-bar' }, backBtn(), m.theme ? themeBtn(m) : null));

    // One quiet line of facts, then what stands out as pills
    var facts = [];
    if (m.year) facts.push(m.year);
    if (m.contentRating) facts.push(m.contentRating);
    if (m.duration && m.type !== 'show') facts.push(dur(m.duration));
    if (m.type === 'show' && m.leafCount) facts.push(m.leafCount + (m.leafCount === 1 ? ' episode' : ' episodes'));
    if (m.genres && m.genres.length) facts.push(m.genres.join(', '));
    var pills = [];
    if (isEp) pills.push(el('span', { class: 'pill gold', text: epCode(m) }));
    if (m.rating) pills.push(el('span', { class: 'pill gold' }, icon('star'), ' ' + Number(m.rating).toFixed(1)));
    if (m.resolution) pills.push(el('span', { class: 'pill', text: /^\d+$/.test(m.resolution) ? m.resolution + 'p' : String(m.resolution).toUpperCase() }));
    if (m.channels > 2) pills.push(el('span', { class: 'pill', text: m.channels - 1 + '.1' }));
    if (m.viewCount && !m.viewOffset && m.playable) pills.push(el('span', { class: 'pill' }, icon('check'), ' Watched'));

    // The title as its own logo when Plex has one; in words otherwise (or if it won't load)
    var h1 = el('h1', { text: m.title });
    if (m.logo && m.type !== 'season') {
      h1 = el('h1', { class: 'd-logo' }, el('img', { src: thumb(m.logo, 800, 320), alt: m.title, onerror: function () {
        var h = this.parentNode;
        h.className = '';
        h.textContent = m.title;
      } }));
    }
    var by = [];
    if (m.directors && m.directors.length) by.push('Directed by ' + m.directors.join(' & '));
    if (m.studio) by.push(m.studio);

    var actions = el('div', { class: 'row-btns' });
    if (m.playable) {
      if (m.viewOffset > 0) {
        actions.appendChild(el('a', { class: 'btn btn-gold btn-xl', href: playHash(m) }, icon('play'), 'Resume from ' + clock(m.viewOffset / 1000)));
        actions.appendChild(el('a', { class: 'btn btn-glass btn-xl', href: '#/play/' + m.id + '?t=0' }, icon('restart'), 'Start Over'));
      } else {
        actions.appendChild(el('a', { class: 'btn btn-gold btn-xl', href: '#/play/' + m.id + '?t=0' }, icon('play'), m.viewCount ? 'Watch Again' : 'Play'));
      }
      if (isEp && m.grandparentId) actions.appendChild(el('a', { class: 'btn btn-glass btn-xl', href: '#/item/' + m.grandparentId }, icon('tv'), 'All Episodes'));
    }

    d.appendChild(el('div', { class: 'd-wrap' },
      el('div', { class: 'd-poster' }, pic(thumb(m.poster || m.thumb, 560, 840), m.title)),
      el('div', { class: 'd-info' },
        isEp ? el('div', { class: 'eyebrow', text: m.grandparentTitle }) : null,
        m.type === 'season' && m.parentTitle ? el('div', { class: 'eyebrow', text: m.parentTitle }) : null,
        h1,
        m.tagline ? el('div', { class: 'd-tag', text: m.tagline }) : null,
        facts.length ? el('div', { class: 'd-facts', text: facts.join('  ·  ') }) : null,
        pills.length ? el('div', { class: 'd-meta' }, pills) : null,
        m.summary ? el('div', { class: 'd-sum', text: m.summary, onclick: function () { this.classList.toggle('all'); } }) : null,
        by.length ? el('div', { class: 'd-by', text: by.join('  ·  ') }) : null,
        m.playable && m.viewOffset > 0 ? el('div', { class: 'd-prog' }, el('div', { class: 'bar' }, el('i', { style: 'width:' + pct(m) + '%' })), el('span', { text: left(m) })) : null,
        actions)));
    v.appendChild(d);

    // (Inside .detail, so its colors carry on behind them)
    if (m.type === 'show') showSeasons(d, m, actions);
    else if (m.type === 'season') d.appendChild(episodeList(m.children || [], actions));
    if (m.cast && m.cast.length) add(d, castRail(m.cast));
    if (m.type === 'movie' || m.type === 'show') showRelated(v, d, m);
  }

  function castRail(cast) {
    return [el('div', { class: 'section-title' }, 'Cast'), el('div', { class: 'rail cast' }, cast.map(function (c) {
      var letters = String(c.name || '?').split(/\s+/).map(function (w) { return w.charAt(0); }).slice(0, 2).join('').toUpperCase();
      return el('div', { class: 'person' },
        el('div', { class: 'pic' }, pic(c.thumb, letters)),
        el('div', { class: 't', text: c.name }),
        c.role ? el('div', { class: 's', text: c.role }) : null);
    }))];
  }

  // Its collection, more with the same people, similar shows. Kept for the redraw when the
  // player closes, so the page doesn't jump.
  var relatedFor = null, relatedHubs = null;
  function showRelated(v, d, m) {
    var slot = el('div');
    d.appendChild(slot);
    function fill(hubs) { hubs.forEach(function (h) { add(slot, hubRail(h)); }); }
    if (relatedFor === m.id) return fill(relatedHubs);
    api('/api/item/' + m.id + '/related').then(function (r) {
      relatedFor = m.id; relatedHubs = r.hubs;
      if (viewEl === v) fill(r.hubs);
    }).catch(noop); // (an extra: the page is whole without it)
  }

  // ---------- theme music ----------

  // A title's page plays its theme once, quietly, as Plex does; the button by Back turns it
  // off (remembered on this device). It stops for the player, on leaving the page, and when
  // the browser is put away, and doesn't start while another of this person's screens plays
  // (in the car, both share the speakers).
  var T = null; // { id, audio, timer }
  var THEME_VOL = 0.35;
  function themeOn() { return store('fsp_theme') !== '0'; }
  function playTheme(m, asked) {
    if (T && T.id === m.themeId && !asked) return; // a show, then its episode: it plays on
    stopTheme();
    if (!m.theme || !themeOn() || P || document.visibilityState === 'hidden') return;
    if (!asked && (S.role === 'follower' || S.others.some(function (o) { return o.ch && !o.paused; }))) return;
    var a = new Audio();
    var t = T = { id: m.themeId, audio: a, timer: null };
    a.volume = 0;
    a.src = m.theme;
    a.addEventListener('playing', function () { if (T === t) { fadeTheme(t, THEME_VOL); paintTheme(); } });
    a.addEventListener('ended', function () { if (T === t) paintTheme(); });
    a.addEventListener('error', function () { if (T === t) stopTheme(); });
    var started = a.play();
    // (Refused: the browser wants a tap on the page first. The button is one.)
    if (started) started.catch(function () { if (T === t) stopTheme(); });
  }
  function fadeTheme(t, to, done) {
    clearInterval(t.timer);
    var step = (to - t.audio.volume) / 12;
    var n = 0;
    t.timer = setInterval(function () {
      t.audio.volume = Math.max(0, Math.min(1, ++n >= 12 ? to : t.audio.volume + step));
      if (n >= 12) { clearInterval(t.timer); if (done) done(); }
    }, 50);
  }
  // fade: leaving for another page. Otherwise at once (the player's sound is next).
  function stopTheme(fade) {
    var t = T;
    if (!t) return;
    T = null;
    function end() { clearInterval(t.timer); t.audio.pause(); t.audio.removeAttribute('src'); t.audio.load(); }
    if (fade && !t.audio.paused) fadeTheme(t, 0, end); else end();
    paintTheme();
  }
  function themePlaying() { return !!T && !T.audio.paused && !T.audio.ended; }
  function themeBtn(m) {
    return el('button', { class: 'icon-btn theme-btn' + (themePlaying() ? ' on' : ''), 'aria-label': 'Theme Music', 'aria-pressed': String(themePlaying()), onclick: function () {
      if (themePlaying()) { store('fsp_theme', '0'); stopTheme(); } else { store('fsp_theme', '1'); playTheme(m, true); }
    } }, icon(themePlaying() ? 'vol' : 'volOff'));
  }
  function paintTheme() {
    var b = document.querySelector('.theme-btn'), on = themePlaying();
    if (!b) return;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
    setIcon(b, on ? 'vol' : 'volOff');
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') stopTheme(); });
  window.addEventListener('pagehide', function () { stopTheme(); });

  function showSeasons(v, show, actions) {
    var seasons = (show.children || []).filter(function (c) { return c.type === 'season'; });
    if (!seasons.length) return;
    var key = 'pd_season_' + show.id;
    var pick = seasons.filter(function (s) { return s.id === store(key); })[0] ||
      seasons.filter(function (s) { return s.index > 0 && (s.viewedLeafCount || 0) < (s.leafCount || 0); })[0] || seasons[0];
    var bar = el('div', { class: 'seasons' });
    var list = el('div');
    v.appendChild(bar);
    v.appendChild(list);
    var nextBtn = null;

    function select(s) {
      store(key, s.id);
      [].forEach.call(bar.children, function (b) { b.classList.toggle('on', b.dataset.id === s.id); });
      list.innerHTML = '';
      list.appendChild(el('div', { class: 'eps' }, [1, 2, 3].map(function () { return el('div', { class: 'sk', style: 'height:120px' }); })));
      api('/api/item/' + s.id).then(function (season) {
        list.innerHTML = '';
        var eps = season.children || [];
        list.appendChild(episodeList(eps));
        // Big "play next" button: first in-progress or unwatched episode of this season
        var up = eps.filter(function (e) { return e.viewOffset > 0; })[0] || eps.filter(function (e) { return !e.viewCount; })[0];
        if (nextBtn) nextBtn.remove();
        if (up) {
          nextBtn = el('a', { class: 'btn btn-gold btn-xl', href: playHash(up) }, icon('play'), (up.viewOffset ? 'Resume ' : 'Play ') + epCode(up));
          actions.insertBefore(nextBtn, actions.firstChild);
        }
      }).catch(function (e) { toast(e.message); });
    }

    seasons.forEach(function (s) {
      var done = s.leafCount && s.viewedLeafCount >= s.leafCount;
      var b = el('button', { class: 'tab', 'data-id': s.id, onclick: function () { select(s); } }, done ? icon('check') : null, s.title);
      bar.appendChild(b);
    });
    select(pick);
  }

  function episodeList(eps) {
    if (!eps.length) return el('div', { class: 'sub', style: 'margin-top:20px', text: 'No episodes.' });
    return el('div', { class: 'eps' }, eps.map(function (e, i) {
      var watched = e.viewCount && !e.viewOffset;
      var row = el('div', { class: 'ep', onclick: function () { location.hash = playAsk(e); } },
        el('div', { class: 'th' }, pic(thumb(e.thumb, 520, 292), 'E' + e.index), el('div', { class: 'play' }, icon('play')), progressBar(e)),
        el('div', { class: 'bd' },
          el('div', { class: 'n', text: 'Episode ' + (e.index != null ? e.index : '') }),
          el('div', { class: 't', text: e.title }),
          el('div', { class: 's', text: e.viewOffset ? left(e) : dur(e.duration) })),
        watched ? el('div', { class: 'chk' }, icon('check')) : null);
      row.style.animationDelay = Math.min(i, 15) * 30 + 'ms';
      return row;
    }));
  }

  // ---------- search ----------

  function viewSearch(q) {
    var v = setView();
    if (searchInput.value !== q) searchInput.value = q;
    v.appendChild(el('div', { class: 'section-title' }, 'Results for “' + q + '”'));
    v.appendChild(skeletonGrid(6));
    api('/api/search?q=' + encodeURIComponent(q)).then(function (list) {
      if (viewEl !== v) return;
      v.lastChild.remove();
      if (!list.length) { v.appendChild(el('div', { class: 'sub', text: 'Nothing matched. Try another title.' })); return; }
      v.appendChild(el('div', { class: 'grid' }, list.map(poster)));
    }).catch(function (e) { toast(e.message); });
  }

  // ---------- player ----------

  var P = null;
  var vol = parseFloat(store('pd_vol'));
  if (isNaN(vol)) vol = 1;

  function openPlayer(id, t, ask) {
    if (P && P.id === id) return;
    closePlayer();
    stopTheme();
    var p = P = {
      // Canvas (the car): a remembered choice, else 1080p on newer cars (AMD) and 720p on
      // older or unknown ones; H.264 unless this car had to fall back to MPEG-1 (720p).
      // The car's quality comes from its model, or the one picked by hand; it doesn't
      // step down by itself.
      id: id, q: NATIVE ? store('pd_qv') || 'orig' : Math.min(parseInt(store('pd_q'), 10) || 1080, window.H264 ? H264.maxQ() : 720),
      codec: 'h264', backend: null, offset: t || 0, frames: 0, vOff: null, ask: !!ask,
      playing: false, ended: false, info: null, lastFrame: 0, reported: 0,
      jsm: null, canvas: null, ui: {}, native: NATIVE,
      // The car's sound (the server's SOUND): 0 the film's mix, 1 dialogue boosted, 2 night.
      sound: store('pd_sound') ? Number(store('pd_sound')) : store('pd_boost') === '0' ? 0 : 1,
      // The Level trim (dB, -6 to 6) on Boost and Night: set once by ear against the car's music.
      trim: Math.max(-6, Math.min(6, Math.round(Number(store('pd_trim')) || 0))),
      audio: null, subs: null, sub: null // a sound track picked here; subtitles: cues, track
    };
    p.muted = S.role === 'follower'; // (both screens may play through the same speakers)
    buildPlayer(p);
    applySound(p);
    followBar();
    playerFollow();
    api('/api/play/' + id + '?q=' + p.q + ((t || 0) < 10 ? '&pre=1' : '')).then(function (info) {
      if (P !== p) return;
      p.info = info;
      p.leveled = info.leveled !== false;
      var isEp = info.type === 'episode';
      p.ui.title.textContent = isEp ? info.grandparentTitle : info.title;
      p.ui.sub.textContent = isEp ? epCode(info) + ' — ' + info.title : (info.year || '');
      p.ui.dur.textContent = clock(info.duration / 1000);
      if (info.busy && !p.native) return message(p, 'Too many people are watching right now', 'Try again', function () { start(p, p.offset); });
      autoSub(p);
      var art = thumb(info.art || info.thumb, 1280, 720);
      if (art) p.ui.still.style.backgroundImage = 'url("' + art + '")';
      if (p.native) return begin(p);
      H264.choose(info.codecs, { q: p.q }).then(function (c) {
        if (P !== p) return;
        p.codec = c.codec; p.q = c.q; p.backend = c.backend;
        var force = /[?&]h264=(wasm|webcodecs|off)\b/.exec(location.search); // for testing either decoder, or MPEG-1
        if (force && force[1] === 'off') { p.codec = 'mpeg1'; p.q = Math.min(p.q, H264.maxQ('mpeg1')); }
        else if (force && p.codec === 'h264') p.backend = force[1];
        markQuality(p);
        begin(p);
      });
    }).catch(function (e) { if (P === p) message(p, "Couldn't Open This Title", 'Back', goBack, e.message); });
  }

  // A movie from the beginning plays the server's preroll first (one of its preroll videos, as
  // Plex's own players do), in the same player: Skip, or its end, starts the movie. It isn't
  // reported to Plex, so it's no one's progress or history.
  function begin(p) {
    if (S.role === 'follower') { p.ask = false; p.info.preroll = null; }
    if (p.ask) return askStart(p);
    if (!p.info.preroll) return start(p, p.offset);
    var main = p.pre = { id: p.id, info: p.info, offset: p.offset };
    p.id = main.info.preroll.id;
    api('/api/play/' + p.id + '?q=' + p.q).then(function (info) {
      if (P !== p || p.pre !== main) return;
      p.info = info;
      p.ui.dur.textContent = clock(info.duration / 1000);
      start(p, 0);
    }).catch(function () { if (P === p && p.pre === main) endPreroll(p); });
  }
  // Opened without a place to start (a card, an episode) and it has progress: where from.
  // Resuming skips the preroll; from the beginning plays it, as Play does.
  function askStart(p) {
    p.ask = false;
    var at = (p.info.viewOffset || 0) / 1000, durS = (p.info.duration || 0) / 1000;
    if (at < 10 || (durS && durS - at < 30)) { p.offset = 0; return begin(p); }
    hideMessage(p);
    buffering(p, false);
    function go(sec) {
      hideMessage(p);
      p.offset = sec;
      if (sec) p.info.preroll = null;
      begin(p);
    }
    p.ui.msg = el('div', { class: 'p-msg' }, el('div', null,
      el('h3', { text: 'Pick Up Where You Left Off?' }),
      el('div', { class: 'sub', style: 'margin:-10px 0 22px', text: dur(p.info.duration - p.info.viewOffset) + ' Left' }),
      el('div', { class: 'row-btns', style: 'justify-content:center' },
        el('button', { class: 'btn btn-gold btn-xl', onclick: function () { go(at); } }, icon('play'), 'Resume from ' + clock(at)),
        el('button', { class: 'btn btn-glass btn-xl', onclick: function () { go(0); } }, icon('restart'), 'Start from the Beginning'))));
    p.ui.stage.appendChild(p.ui.msg);
  }
  function endPreroll(p) {
    var main = p.pre;
    if (!main) return;
    p.pre = null;
    stopStreams(p, true);
    if (p.native) nDetach(p);
    p.id = main.id; p.info = main.info; p.ended = false;
    p.leveled = main.info.leveled !== false;
    p.ui.dur.textContent = clock(main.info.duration / 1000);
    start(p, main.offset); // (start says so at once: followers start with it)
  }

  // The sound: the volume, or none while muted.
  function applySound(p) {
    var u = p.ui;
    if (p.jsm) p.jsm.volume = p.muted ? 0 : vol;
    if (u.video) { u.video.volume = vol; u.video.muted = !!p.muted; }
    if (S.bar) { var fb = S.bar.querySelector('.pf-btns .icon-btn'); if (fb) fb.replaceChildren(icon(p.muted ? 'volOff' : 'vol')); }
    if (u.muteBtn) {
      u.muteBtn.replaceChildren(icon(p.muted || vol === 0 ? 'volOff' : 'vol'));
      u.muteBtn.setAttribute('aria-label', p.muted ? 'Sound On' : 'Mute');
    }
  }
  function canPip(p) {
    if (!p.native) return false;
    var v = document.createElement('video');
    return !!(document.pictureInPictureEnabled || (v.webkitSupportsPresentationMode && v.webkitSupportsPresentationMode('picture-in-picture')));
  }
  function enterPip(p) {
    var v = p.ui.video;
    if (!v) return;
    if (v.webkitSupportsPresentationMode && v.webkitSupportsPresentationMode('picture-in-picture')) return v.webkitSetPresentationMode('picture-in-picture');
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(function () {});
    else if (v.requestPictureInPicture) v.requestPictureInPicture().catch(function () {});
  }
  // Fullscreen from the player: the whole page where the browser allows it, else (an iPhone)
  // the phone's own player, which goes picture in picture by itself when swiped away.
  function playerFullscreen(p) {
    if (inFullscreen()) return exitFullscreen();
    if (document.fullscreenEnabled || document.webkitFullscreenEnabled) return goFullscreen();
    var v = p.ui.video;
    if (v && v.webkitEnterFullscreen) v.webkitEnterFullscreen();
  }
  function fsChanged() {
    if (P && P.ui && P.ui.fsBtn) P.ui.fsBtn.replaceChildren(icon(inFullscreen() ? 'fsExit' : 'fs'));
  }
  document.addEventListener('fullscreenchange', fsChanged);
  document.addEventListener('webkitfullscreenchange', fsChanged);

  function buildPlayer(p) {
    var u = p.ui;
    u.still = el('div', { id: 'still' });
    u.title = el('b');
    u.sub = el('span');
    u.playBtn = el('button', { class: 'icon-btn big', 'aria-label': 'Play/Pause', onclick: function (e) { e.stopPropagation(); togglePlay(p); } }, icon('play'));
    u.cur = el('span', { text: '0:00' });
    u.dur = el('span', { text: '--:--' });
    u.fill = el('div', { class: 'fill' });
    u.knob = el('div', { class: 'knob' });
    u.tip = el('div', { class: 'tip' });
    u.scrub = el('div', { class: 'scrub' }, el('div', { class: 'track' }, u.fill), u.knob, u.tip);
    u.fps = el('span', { class: 'fps' });
    u.buffer = el('div', { class: 'p-buffer' }, el('div', { class: 'spin' }));
    // The car's canvas: 360/480/720, and 1080 on newer cars. Phones and computers: full
    // quality by default.
    var choices = p.native ? [['orig', 'Original'], ['1080', '1080p', 'FHD'], ['720', '720p', 'HD'], ['480', '480p']]
      : [[360, '360p'], [480, '480p'], [720, '720p', 'HD']].concat(H264.maxQ() > 720 ? [[1080, '1080p', 'FHD']] : []);
    var qs = el('div', { class: 'seg' }, choices.map(function (c) {
      return el('button', { class: String(c[0]) === String(p.q) ? 'on' : '', 'data-q': c[0], onclick: function () { setQuality(p, c[0]); } },
        c[1], c[2] && el('small', { text: c[2] }));
    }));
    u.seg = qs;
    // Sound, and subtitles: each a panel over the picture (built when opened, from the title's tracks).
    u.tracks = el('button', { class: 'icon-btn tracks-btn', 'aria-label': 'Subtitles', onclick: function (e) { e.stopPropagation(); toggleTracks(p, 'subs'); } }, icon('cc'));
    u.soundBtn = p.native ? null : el('button', { class: 'icon-btn tracks-btn', 'aria-label': 'Sound', onclick: function (e) { e.stopPropagation(); toggleTracks(p, 'sound'); } }, icon('eq'));
    u.subEl = el('div', { class: 'p-subs' });
    u.skipLabel = el('span', { text: 'Skip Intro' });
    u.skipIntro = el('button', { class: 'btn btn-glass skip-intro hidden', onclick: function (e) {
      e.stopPropagation();
      var s = skipNow(p, position(p));
      if (s) s.go();
    } }, icon('fwd'), u.skipLabel);
    var volIn = el('input', { type: 'range', min: 0, max: 100, value: Math.round(vol * 100), 'aria-label': 'Volume' });
    volIn.addEventListener('input', function () {
      vol = volIn.value / 100; store('pd_vol', vol);
      p.muted = false;
      applySound(p);
    });
    // Sound on or off, at the bottom right (a phone too: iOS ignores a video's volume, not its mute)
    u.muteBtn = el('button', { class: 'icon-btn', 'aria-label': 'Mute', onclick: function (e) { e.stopPropagation(); p.muted = !p.muted; applySound(p); } }, icon('vol'));
    // At the top right: picture in picture (a video in its own window, which stays up when FSP
    // is put away; not the car's canvas), and fullscreen (a phone, a computer; the car's comes
    // from the menu, as it goes by way of youtube.com and would stop the title).
    u.pipBtn = canPip(p) ? el('button', { class: 'icon-btn', 'aria-label': 'Picture in Picture', onclick: function (e) { e.stopPropagation(); enterPip(p); } }, icon('pip')) : null;
    u.fsBtn = !IS_TESLA && (CAN_FULLSCREEN || (p.native && IS_TOUCH)) ? el('button', { class: 'icon-btn', 'aria-label': 'Fullscreen', onclick: function (e) { e.stopPropagation(); playerFullscreen(p); } }, icon(inFullscreen() ? 'fsExit' : 'fs')) : null;

    // (asking: only Back and the title until it's settled where to start; start() ends it)
    u.ui = el('div', { class: 'p-ui' + (p.ask ? ' asking' : '') },
      el('div', { class: 'p-top' },
        el('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: goBack }, icon('back')),
        el('div', { class: 'p-title' }, u.title, u.sub),
        u.fps, u.followIn = el('span', { class: 'p-follow-in' }), u.pipBtn, u.fsBtn),
      u.mid = el('div', { class: 'p-mid' },
        el('button', { class: 'icon-btn skip', 'aria-label': 'Back 15 seconds', onclick: function () { skip(p, -15); } }, icon('rew'), el('small', { text: '15' })),
        u.playBtn,
        el('button', { class: 'icon-btn skip', 'aria-label': 'Forward 30 seconds', onclick: function () { skip(p, 30); } }, icon('fwd'), el('small', { text: '30' }))),
      el('div', { class: 'p-bot' },
        el('div', { class: 'p-times' }, u.cur, u.dur),
        u.scrub,
        el('div', { class: 'p-row' },
          qs,
          el('div', { class: 'grow' }),
          u.soundBtn,
          u.tracks,
          el('div', { class: 'vol' }, u.muteBtn, IS_TOUCH ? null : volIn))));  // iOS ignores audio.volume
    // A tap anywhere but a control shows or hides the controls. The tap that just showed
    // them (on press, below) never reaches here: it's swallowed so it presses nothing.
    u.ui.addEventListener('click', function (e) {
      if (p.ui.panel && !e.target.closest('button')) return toggleTracks(p); // a tap outside the panel closes it
      if (!e.target.closest('button, a, input, .scrub, .seg, .vol')) toggleUI(p);
    });

    if (p.native) {
      u.video = el('video', { playsinline: '', 'webkit-playsinline': '', preload: 'auto' });
      u.video.volume = vol;
      u.video.addEventListener('waiting', function () { if (p.playing) buffering(p, true); });
      u.video.addEventListener('playing', function () { buffering(p, false); u.still.style.backgroundImage = ''; });
      u.video.addEventListener('ended', function () { if (P === p) ended(p); });
      ['play', 'pause', 'seeked', 'waiting', 'playing'].forEach(function (ev) { u.video.addEventListener(ev, function () { if (S.role === 'primary' || ev !== 'waiting') sayNow(); }); });
      u.video.addEventListener('error', function () {
        if (P === p && !p.hls && u.video.getAttribute('src')) message(p, "Couldn't play this", 'Try again', function () { nStart(p, position(p)); });
      });
    }
    u.stage = el('div', { id: 'stage' }, u.still, u.video || null, u.buffer, u.ui, u.subEl, u.skipIntro);
    u.root = el('div', { id: 'player' }, u.stage);
    document.body.appendChild(u.root);
    document.body.style.overflow = 'hidden';
    bindScrub(p);
    p.tick = setInterval(function () { tick(p); }, 250);
    p.keys = function (e) {
      if (u.ui.classList.contains('asking') && e.key !== 'Escape') return;
      if (e.key === ' ' || e.key === 'k') { e.preventDefault(); togglePlay(p); }
      else if (e.key === 'ArrowLeft') skip(p, -10);
      else if (e.key === 'ArrowRight') skip(p, 10);
      else if (e.key === 'Escape') goBack();
    };
    document.addEventListener('keydown', p.keys);
    showUI(p);
  }

  function setIcon(btn, name) { btn.replaceChild(icon(name), btn.firstChild); }

  // While it plays, the controls fade after 4.5 s without a touch; with the sound or
  // subtitles panel open, after 8 s, and the panel fades with them (in the car nobody
  // wants to reach over to close it).
  function showUI(p) {
    if (S.internal && p.ui.ui.classList.contains('off')) return; // (following: not touched, so not woken)
    p.ui.ui.classList.remove('off');
    clearTimeout(p.uiTimer);
    if (p.playing) p.uiTimer = setTimeout(function () { fadeUI(p); }, p.ui.panel ? 8000 : 4500);
  }
  function fadeUI(p) {
    if (!p.playing || p.dragging) return;
    var panel = p.ui.panel;
    if (panel) {
      p.ui.panel = null; p.ui.panelKind = null;
      panel.classList.add('off');
      setTimeout(function () { panel.remove(); }, 300);
    }
    p.ui.ui.classList.add('off');
  }
  function toggleUI(p) {
    if (p.ui.ui.classList.contains('off')) showUI(p);
    else if (p.playing) { clearTimeout(p.uiTimer); p.ui.ui.classList.add('off'); }
  }
  // A press while the controls are hidden only wakes them: the tap mustn't also press
  // whatever control appears under the finger (the tap finishes after they show).
  document.addEventListener('pointerdown', function () {
    if (!P) return;
    P.wakeTap = P.ui.ui.classList.contains('off');
    showUI(P); // woken, or kept a while longer: any touch restarts the fade
  }, true);
  document.addEventListener('click', function (e) {
    if (!P || !P.wakeTap) return;
    P.wakeTap = false;
    if (P.ui.ui.contains(e.target)) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  // Back after the phone was locked (or the page away) for a while: iOS hands the sound
  // back stuck, and the canvas may not show new pictures until it's made anew. One tap
  // starts both fresh, from where it paused (the player paused when the page was hidden).
  var hiddenAt = 0;
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    var p = P, away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    // Not in a Tesla (its screen doesn't lock; a camera view over the browser hides it,
    // and the player carries on by itself after).
    if (IS_TESLA || !p || p.native || !p.playing || !p.jsm || away < 2000) return;
    var at = position(p);
    stopStreams(p, true); p.playing = false; p.offset = at; setIcon(p.ui.playBtn, 'play');
    tapToContinue(p, at);
  });
  // Fresh sound (and picture), started by the tap iOS insists on, from where it was.
  function tapToContinue(p, at) {
    message(p, 'Tap to continue', 'Play', function () { H264.dropSound(); start(p, at); });
  }

  function buffering(p, on) {
    if (p.ui.buffer.classList.contains('hidden') === !on) return;
    p.ui.buffer.classList.toggle('hidden', !on);
    if (S.role === 'primary') sayNow(); // (followers go by a fresh place, not one carried on through a stall)
  }

  // A quiet hint when the car can't keep up: never switches by itself, one tap to the next
  // quality down (for this session; the car's own pick stays). Slow connection: the buffer
  // under 10 s for half a minute (not at the start, or near the end, where it drains on
  // purpose); gone once it's back over 20 s. Behind: gone after 2 minutes keeping up.
  // Closed: not again for this title.
  var HINTS = { slow: 'Slow connection', behind: 'Struggling to keep up' };
  function hint(p, why) {
    var to = p.q > 720 ? 720 : p.q > 480 ? 480 : p.q > 360 ? 360 : 0;
    if (!to || p.hint || p.hintClosed) return;
    p.hintWhy = why;
    p.hint = el('div', { class: 'p-hint', role: 'status' },
      el('button', { class: 'go', onclick: function (e) { e.stopPropagation(); hideHint(p); setQuality(p, to, true); } },
        el('span', { text: HINTS[why] + ' · ' }), el('b', { text: 'Try ' + to + 'p' })),
      el('button', { class: 'x', 'aria-label': 'Dismiss', onclick: function (e) { e.stopPropagation(); p.hintClosed = true; hideHint(p); } }, '×'));
    p.ui.stage.appendChild(p.hint);
    requestAnimationFrame(function () { if (p.hint) p.hint.classList.add('on'); });
  }
  // Start test: Claude follows along (a reading every 10 s to /api/admin/phone-test).
  var testRun = null;
  function testSend(r) {
    fetch('/api/admin/phone-test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(r), credentials: 'same-origin', keepalive: true }).catch(noop);
  }
  function reading(p) {
    var j = p.jsm, out = j && j.audioOut, v = j && j.video;
    return {
      title: p.info && p.info.title, q: p.q, codec: p.codec, backend: p.backend, tier: H264.carTier(), target: p.bufferS, sound: p.sound,
      pos: Math.round(position(p)), have: j ? +H264.buffered(j).toFixed(1) : null, sound: j && j.steady ? +j.steady.ahead().toFixed(1) : out ? +out.enqueuedTime.toFixed(1) : null,
      state: j && j.steady ? j.steady.state : null, rebuffers: (p.rebuffers || []).length, wake: wakeState, restarts: (v && v.restarts) || 0,
      fps: parseInt(p.ui.fps.textContent, 10) || 0, gaps: (out && out.gaps) || 0, waiting: v && v.queue ? v.queue.length : null,
      decodeMs: v && v.decodeTime != null ? Math.round(v.decodeTime * 1000) : null, clockStalled: !!(j && j.clockStalled),
      stalled: !!p.stalled, hint: p.hint ? p.hintWhy : null, playing: !!p.playing,
    };
  }
  function showStats(p) {
    if (!p.statsEl) {
      p.statsText = el('div', { style: 'white-space:pre' });
      p.testBtn = el('button', { class: 'btn btn-gold', style: 'margin-top:6px;padding:8px 14px;font-size:14px', onclick: function (e) {
        e.stopPropagation();
        if (testRun) { testSend({ ev: 'end', ran: Math.round((Date.now() - testRun) / 1000) }); testRun = null; }
        else { testRun = Date.now(); p.testSent = 0; var r = reading(p); r.ev = 'start'; r.ua = navigator.userAgent; r.gpu = H264.gpuName(); testSend(r); }
      } });
      p.statsEl = p.ui.stage.appendChild(el('div', { style: 'position:absolute;left:8px;bottom:8px;z-index:4;padding:6px 10px;border-radius:10px;background:rgba(0,0,0,.7);font:12px/1.4 ui-monospace,monospace;color:#9f9' }, p.statsText, p.testBtn));
    }
    p.testBtn.textContent = testRun ? 'End test (' + Math.round((Date.now() - testRun) / 1000) + ' s)' : 'Start test';
    if (testRun && Date.now() - (p.testSent || 0) >= 10000) { p.testSent = Date.now(); var r = reading(p); r.ev = 'sample'; testSend(r); }
    var j = p.jsm, out = j && j.audioOut, v = j && j.video;
    p.statsText.textContent = [
      p.q + 'p ' + p.codec + (p.codec === 'h264' ? '/' + p.backend : '') + '  tier ' + H264.carTier() + '  buffer target ' + p.bufferS + ' s' + '  sound ' + ['film', 'boost', 'night'][p.sound],
      'in hand ' + (j ? H264.buffered(j).toFixed(1) : '-') + ' s   sound decoded ' + (out ? out.enqueuedTime.toFixed(1) : '-') + ' s',
      (p.ui.fps.textContent || '-') + '   sound gaps ' + ((out && out.gaps) || 0) + '   pictures waiting ' + (v && v.queue ? v.queue.length : '-'),
      'decode ' + (v && v.decodeTime != null ? Math.round(v.decodeTime * 1000) + ' ms' : '-') + (j && j.clockStalled ? '   clock stalled' : ''),
    ].join('\n');
  }
  function hideHint(p) { if (p.hint) { p.hint.remove(); p.hint = null; } }
  function watchBuffer(p, durS, pos) {
    var have = H264.buffered(p.jsm), now = Date.now();
    if (p.hintWhy === 'behind' && now - p.behindAt > 120000) hideHint(p); // kept up for 2 minutes
    if (have >= 20) { p.lowSince = 0; if (p.hintWhy === 'slow') hideHint(p); return; }
    if (have >= 10 || !p.noteStart || now - p.noteStart < 60000 || (durS && durS - pos < p.bufferS + 40)) { p.lowSince = 0; return; }
    p.lowSince = p.lowSince || now;
    if (now - p.lowSince > 30000) hint(p, 'slow');
  }

  function message(p, title, btnLabel, fn, detail) {
    hideMessage(p);
    buffering(p, false);
    p.ui.msg = el('div', { class: 'p-msg' }, el('div', null,
      el('h3', { text: title }),
      detail ? el('div', { class: 'sub', style: 'margin:-10px 0 22px', text: detail }) : null,
      el('div', { class: 'row-btns', style: 'justify-content:center' },
        el('button', { class: 'btn btn-gold btn-xl', onclick: function () { hideMessage(p); fn(); } }, btnLabel),
        btnLabel !== 'Back' ? el('button', { class: 'btn btn-glass btn-xl', onclick: goBack }, 'Back') : null)));
    p.ui.stage.appendChild(p.ui.msg);
  }
  function hideMessage(p) { if (p.ui.msg) { p.ui.msg.remove(); p.ui.msg = null; } }

  function position(p) {
    if (p.native) return p.ui.video && p.ui.video.readyState && p.hlsQ ? p.ui.video.currentTime : p.offset;
    if (p.seekTarget != null) return p.seekTarget;
    if (!p.playing) return p.offset;
    if (p.frames > 0) return p.vOff + (p.frames + (p.skipped || 0)) / ((p.info && p.info.fps) || FPS);
    return p.offset;
  }

  // The sound comes inside the video stream (one ffmpeg on the server, kept in step by
  // JSMpeg), whichever codec the car plays.
  // A title whose sound hasn't been measured yet (server/loudness.js, a few minutes the
  // first time): asked again every 20 s while it plays; once it's in, the stream starts
  // again where it is, at the title's own level. Once per title and sound track.
  function watchLevel(p) {
    if (p.native || p.leveled || p.levelTimer || p.pre) return;
    p.levelTimer = setTimeout(function () {
      p.levelTimer = null;
      if (P !== p || p.leveled) return;
      api('/api/leveled/' + p.id + '?q=' + p.q + (p.audio != null ? '&audio=' + p.audio : '')).then(function (r) {
        if (P !== p) return;
        // (A muted follower: not worth a new stream, unless it comes to lead)
        if (!r.leveled || (S.role === 'follower' && p.muted)) return watchLevel(p);
        p.leveled = true;
        if (p.playing && !p.ended && p.sound !== 0 && p.jsm) start(p, position(p));
      }).catch(function () { if (P === p) watchLevel(p); });
    }, 20000);
  }

  function start(p, sec) {
    sayNow();
    p.ui.ui.classList.remove('asking');
    if (p.native) return nStart(p, sec);
    stopStreams(p, true);
    hideMessage(p);
    p.offset = sec; p.frames = 0; p.skipped = 0; p.lastFrame = 0; p.stalled = false; p.lowSince = 0;
    hideHint(p);
    p.playing = true; p.ended = false; p.startedAt = Date.now(); p.seekTarget = null;
    setIcon(p.ui.playBtn, 'pause');
    buffering(p, true);
    showUI(p);
    openVideo(p, sec);
    watchLevel(p);
    keepAwake(true); // here too: usually from a tap, which some browsers want for it
    // Sound needs a tap when the browser hasn't let this page play any yet.
    var jsm = p.jsm;
    setTimeout(function () {
      var ctx = jsm && jsm.audioOut && jsm.audioOut.context;
      if (P === p && p.jsm === jsm && ctx && ctx.state === 'suspended') {
        message(p, 'Tap to turn on sound', 'Play', function () {
          if (jsm.audioOut.unlock) jsm.audioOut.unlock(noop);
          ctx.resume().catch(noop);
        });
      }
    }, 1500);
  }

  function openVideo(p, v) {
    // The canvas player's sound is the page's Web Audio, which an iPhone's silent switch
    // mutes (a <video>'s sound isn't): say it's media playback, as a video's is.
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* older Safari */ }
    p.vOff = v;
    var c = el('canvas', { style: 'opacity:0' });
    p.ui.stage.insertBefore(c, p.ui.buffer);
    p.canvas = c;
    // Seconds of video FSP sends ahead: a car on patchy mobile data rides out a dead zone
    // that long. Less on older cars, which have less memory to spare.
    var buffer = p.bufferS = H264.carTier() === 'new' ? 60 : 20;
    var at = function (s) { return '/api/video?id=' + p.id + '&q=' + p.q + '&codec=' + p.codec + '&offset=' + s.toFixed(3) + '&buffer=' + buffer + '&sound=' + p.sound + '&trim=' + p.trim + (p.audio != null ? '&audio=' + p.audio : '') + '&device=' + DEVICE.id + '&dname=' + DEVICE.name; };
    var url = at(v);
    p.fpsCount = 0; p.fpsAt = Date.now();
    p.noteStart = 0;
    var opts = {
      canvas: c, audio: true, streaming: true, pauseWhenHidden: false, preserveDrawingBuffer: false,
      buffer: buffer,
      source: H264.fetchSource(null, function (err) { if (P === p && p.canvas === c) streamFailed(p, err); }, function () {
        // A break before the title's end: carry on from where the data in hand ends.
        var end = P === p && p.canvas === c && H264.dataEnd(p.jsm, v, (p.info && p.info.fps) || FPS);
        return end && end < p.info.duration / 1000 - 1 ? at(end) : null;
      }),
      fps: (p.info && p.info.fps) || FPS, backend: p.backend,
      // Following: where to come in, and pictures passed over to get there
      align: function (film) { return P === p && p.canvas === c ? alignTo(p, film) : 0; },
      onSkipped: function (n) { if (P === p && p.canvas === c) p.skipped += n; },
      onSoundFull: function () { if (P === p && p.canvas === c) carNote(p, 'sound room full'); },
      onBehind: function () {
        if (P !== p || p.canvas !== c) return;
        if (!p.behindNoted) { p.behindNoted = true; carNote(p, 'fell behind'); }
        p.behindAt = Date.now();
        hint(p, 'behind');
      },
      // The buffered player's state: buffering (the spinner), playing, or paused (the
      // page hidden). Running dry twice in 3 minutes: the connection can't keep up.
      onState: function (state, why) {
        if (P !== p || p.canvas !== c) return;
        if (state === 'playing') { p.stalled = false; if (p.frames) buffering(p, false); if (S.role === 'primary') sayNow(); }
        else if (state === 'buffering' && p.frames) buffering(p, true);
        // The device's sound stopped moving (iOS after a lock): a tap starts it anew, here.
        if (why === 'sound') return tapToContinue(p, position(p));
        if (why === 'dry') {
          var now = Date.now();
          p.rebuffers = (p.rebuffers || []).filter(function (t) { return now - t < 180000; });
          if (p.rebuffers.push(now) >= 2) hint(p, 'slow');
        }
        if (testRun) testSend({ ev: 'state', state: state, why: why || null, pos: Math.round(position(p)), have: p.jsm ? +H264.buffered(p.jsm).toFixed(1) : null });
      },
      onVideoDecode: function () {
        if (P !== p || p.canvas !== c) return;
        p.frames++; p.fpsCount++;
        if (!p.noteStart) p.noteStart = Date.now(); // for the car note: frames since this stream's first picture
        p.lastFrame = Date.now();
        if (p.frames === 1) { c.style.opacity = 1; p.ui.still.style.backgroundImage = ''; buffering(p, false); }
        if (p.stalled) { p.stalled = false; buffering(p, false); }
      }
    };
    p.jsm = p.codec === 'h264' ? H264.createPlayer(url, opts) : H264.limitBuffer(new JSMpeg.Player(url, H264.soundOptions(opts)), buffer);
    applySound(p);
  }

  // The stream was refused (too many watching) or broke off (the network, a restart).
  function streamFailed(p, err) {
    var at = p.frames ? position(p) : p.offset;
    stopStreams(p, true); p.playing = false; p.offset = at; setIcon(p.ui.playBtn, 'play');
    if (p.frames) report(p, 'paused');
    message(p, p.frames ? 'Lost the connection' : err.message, 'Try again', function () { start(p, at); });
  }

  function stopStreams(p, snapshot) {
    if (p.native) { if (p.ui.video) p.ui.video.pause(); return; }
    clearInterval(p.wait);
    p.wait = null;
    if (p.jsm) {
      if (snapshot && p.canvas && p.frames) {
        var still = H264.snapshot(p.jsm, p.canvas);
        if (still) p.ui.still.style.backgroundImage = 'url(' + still + ')';
      }
      try { p.jsm.destroy(); } catch (e) { /* already closed */ }
      p.jsm = null;
    }
    if (p.canvas) { p.canvas.remove(); p.canvas = null; }
  }

  function tick(p) {
    if (P !== p || !p.info) return;
    var durS = p.info.duration / 1000;
    var pos = position(p);
    if (!p.dragging && !p.ui.ui.classList.contains('off')) paintScrub(p, pos, durS); // not while hidden
    if (Date.now() - p.fpsAt >= 1000 && p.fpsAt) {
      p.ui.fps.textContent = p.playing && p.frames ? p.fpsCount + ' fps' : '';
      p.fpsCount = 0; p.fpsAt = Date.now();
    }
    keepAwake(!p.native && p.playing && !p.ended);
    paintSub(p, pos);
    if (!p.playing || p.ended) return;
    markerTick(p, pos, durS);
    if (p.native) {
      if (p.info.next && durS && durS - pos < 25 && !p.upShown) showUpNext(p, false);
      if (Date.now() - p.reported > 10000) report(p, 'playing');
      return;
    }
    var nearEnd = durS && durS - pos < 3;

    // Sound the browser stopped (the page hidden, iOS interrupting it): the pictures wait
    // with it (not a lost connection); start it again, and if it won't, ask for a tap.
    var ctx = p.jsm && p.jsm.audioOut && p.jsm.audioOut.context;
    if (ctx && p.frames && ctx.state !== 'running' && ctx.state !== 'closed') {
      var now = Date.now();
      p.lastFrame = now;
      p.soundStoppedAt = p.soundStoppedAt || now;
      if (document.visibilityState === 'visible' && now - (p.resumedAt || 0) > 2000) { p.resumedAt = now; ctx.resume().catch(noop); }
      if (document.visibilityState === 'visible' && now - p.soundStoppedAt > 5000 && !p.ui.msg) {
        var j = p.jsm;
        var from = position(p);
        message(p, 'Tap to turn on sound', 'Play', function () {
          if (j.audioOut.unlock) j.audioOut.unlock(noop);
          ctx.resume().catch(noop);
          // Still not going: fresh sound, started by this tap.
          setTimeout(function () { if (P === p && p.jsm === j && ctx.state !== 'running') { H264.dropSound(); start(p, from); } }, 600);
        });
      }
    } else if (p.soundStoppedAt) {
      p.soundStoppedAt = 0;
      if (p.ui.msg && /sound/.test(p.ui.msg.textContent)) hideMessage(p);
    }

    // A buffered player paused (the page was hidden), or buffering while data still comes:
    // not a lost connection.
    var steady = p.jsm && p.jsm.steady;
    if (steady && (steady.frozen || steady.state === 'paused' || (steady.state === 'buffering' && Date.now() - (p.jsm.source.lastByte || 0) < 15000))) p.lastFrame = Date.now();

    if (p.frames > 0) {
      var since = Date.now() - p.lastFrame;
      if (since > 1500 && !p.stalled && !nearEnd) { p.stalled = true; buffering(p, true); }
      // The server closes the stream at the end of the file; dropped frames can leave the
      // frame clock a little short of it, so going quiet in the last minute is the end.
      if (since > 15000 && durS && durS - pos < 60) return ended(p);
      if (since > 15000 && !nearEnd) {
        var at = pos;
        stopStreams(p, true); p.playing = false; p.offset = at; setIcon(p.ui.playBtn, 'play');
        report(p, 'paused');
        return message(p, 'Lost the connection', 'Try again', function () { start(p, at); });
      }
    } else if (p.vOff != null && Date.now() - p.startedAt > 25000) {
      stopStreams(p, false); p.playing = false; setIcon(p.ui.playBtn, 'play');
      return message(p, "The video didn't start", 'Try again', function () { start(p, p.offset); });
    }

    // After a car's first full minute of canvas playback, a quiet note on how it went.
    if (!p.noted && p.noteStart && Date.now() - p.noteStart > 60000) { p.noted = true; carNote(p, 'first minute'); }
    if (p.jsm) watchBuffer(p, durS, pos);
    if (STATS) showStats(p);
    if (p.info.next && durS && durS - pos < 25 && !p.upShown) showUpNext(p, false);
    if (durS && pos >= durS - 0.6) return ended(p);
    if (Date.now() - p.reported > 10000) report(p, 'playing');
  }

  // ---------- sound & subtitles ----------

  // The panels: 'sound' (film / boost / night, and the title's sound tracks) or 'subs' (its
  // subtitles). Sound and track changes restart the stream where it is; subtitles don't.
  // Its own button again (or no kind: a tap outside) closes it; the other button swaps it.
  var SOUND_NOTES = ['The film\'s own mix', 'Dialogue lifted, quiet parts louder', 'Much quieter and even: nothing jumps out, for sleeping passengers'];
  function toggleTracks(p, kind) {
    var u = p.ui, was = u.panelKind;
    if (u.panel) { u.panel.remove(); u.panel = null; u.panelKind = null; if (!kind || kind === was) return; }
    if (!p.info) return;
    function section(title, rows) { return rows ? el('div', { class: 'tp-sec' }, el('div', { class: 'd-label', text: title }), rows) : null; }
    function choice(label, on, fn) {
      // Picked: drawn again (closed and opened) to move the tick.
      return el('button', { class: 'tp-row' + (on ? ' on' : ''), onclick: function (e) { e.stopPropagation(); fn(); toggleTracks(p); toggleTracks(p, kind); } },
        el('span', { text: label }), on ? icon('check') : null);
    }
    var sound = p.native ? null : el('div', { class: 'seg tp-seg' }, [['Film', 0], ['Boost', 1], ['Night', 2]].map(function (c) {
      return el('button', { class: p.sound === c[1] ? 'on' : '', onclick: function (e) {
        e.stopPropagation();
        p.sound = c[1]; store('pd_sound', String(c[1]));
        [].forEach.call(this.parentNode.children, function (b) { b.classList.remove('on'); });
        this.classList.add('on');
        note.textContent = SOUND_NOTES[p.sound];
        drawTrim();
        if (p.playing) start(p, position(p));
      } }, c[0]);
    }));
    // Level: Boost and Night a little louder or quieter, to match the car's music by ear.
    // Taps in a row restart the stream once, after the last.
    var trimLabel = el('span', { class: 'tp-trim-v' });
    function drawTrim() {
      trimLabel.textContent = p.sound === 0 ? 'Film plays as mixed' : (p.trim > 0 ? '+' : '') + p.trim + ' dB';
      trimRow.classList.toggle('dim', p.sound === 0);
    }
    function nudge(d) {
      return function (e) {
        e.stopPropagation();
        if (p.sound === 0) return;
        var t = Math.max(-6, Math.min(6, p.trim + d));
        if (t === p.trim) return;
        p.trim = t; store('pd_trim', String(t));
        drawTrim();
        clearTimeout(p.trimTimer);
        p.trimTimer = setTimeout(function () { if (p.playing) start(p, position(p)); }, 900);
      };
    }
    var trimRow = p.native ? null : el('div', { class: 'seg tp-seg tp-trim' },
      el('button', { 'aria-label': 'Quieter', onclick: nudge(-1) }, '\u2212'), trimLabel,
      el('button', { 'aria-label': 'Louder', onclick: nudge(1) }, '+'));
    if (trimRow) drawTrim();
    var audios = p.info.audios || [];
    var cur = p.audio != null ? p.audio : (audios.filter(function (a) { return a.selected; })[0] || {}).id;
    var tracks = !p.native && audios.length > 1 ? el('div', null, audios.map(function (a) {
      return choice(a.title, a.id === cur, function () { p.audio = a.id; p.leveled = false; autoSub(p); if (p.playing) start(p, position(p)); });
    })) : null;
    // English first (then the sound track's own language), the rest in Plex's order.
    var aLang = (audios.filter(function (a) { return a.id === cur; })[0] || {}).lang;
    function rank(x) { return /^en/.test(x.lang || '') || /^English/i.test(x.title) ? 0 : x.lang && x.lang === aLang ? 1 : 2; }
    var subList = (p.info.subs || []).map(function (x, i) { return [x, i]; })
      .sort(function (a, b) { return rank(a[0]) - rank(b[0]) || a[1] - b[1]; }).map(function (x) { return x[0]; });
    var subs = subList.length ? el('div', null, [choice('Off', !p.sub, function () { p.subPicked = true; setSub(p, null); })].concat(subList.map(function (x) {
      return choice(x.title, p.sub === x.id, function () { p.subPicked = true; setSub(p, x.id); });
    })), el('div', { class: 'tp-sep' }), choice('Forced subtitles automatically', store('pd_forced') !== '0', function () {
      store('pd_forced', store('pd_forced') !== '0' ? '0' : '1');
      autoSub(p);
    }), el('div', { class: 'tp-note', text: 'Foreign-language lines, in your sound track\'s language, even with subtitles off' })) : null;
    var note = el('div', { class: 'tp-note', text: SOUND_NOTES[p.sound] });
    var body = kind === 'sound'
      ? [section('Mode', sound && el('div', null, sound, note)), section('Level', trimRow), section('Sound track', tracks)]
      : [subs || el('div', { class: 'tp-note', text: 'No text subtitles for this title.' })];
    u.panel = el('div', { class: 'p-panel', onclick: function (e) { e.stopPropagation(); } },
      [el('div', { class: 'tp-head' }, el('b', { text: kind === 'sound' ? 'Sound' : 'Subtitles' }),
        el('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: function (e) { e.stopPropagation(); toggleTracks(p); } }, icon('close')))].concat(body));
    u.panelKind = kind;
    u.stage.appendChild(u.panel);
    showUI(p); // after it's open: the longer wait
  }

  // Subtitles: the track's cues, fetched once per title and track, drawn over the picture.
  function setSub(p, id, auto) {
    p.subAuto = !!auto;
    if (!auto) store('pd_subs', id ? '1' : '0');
    if (p.sub === id) return;
    p.sub = id; p.subs = null; p.ui.subEl.textContent = '';
    if (!id) return;
    api('/api/subs/' + (p.pre ? p.pre.id : p.id) + '?stream=' + id).then(function (cues) {
      if (P === p && p.sub === id) { p.subs = cues; p.subAt = 0; }
    }).catch(function () { if (P === p && p.sub === id) toast("Couldn't load those subtitles"); });
  }
  // The track to show without being asked, until one is picked for this title: the one Plex has
  // selected (unless subtitles were last turned off), else (like Plex's "shown with foreign audio")
  // a forced track in the sound track's language, for the lines spoken in another language.
  function autoSub(p) {
    if (p.subPicked || !p.info) return;
    var subs = p.info.subs || [], audios = p.info.audios || [];
    var plexSub = subs.filter(function (x) { return x.selected; })[0];
    if (plexSub && store('pd_subs') !== '0') return setSub(p, plexSub.id, true);
    var a = p.audio != null ? audios.filter(function (x) { return x.id === p.audio; })[0] : audios.filter(function (x) { return x.selected; })[0];
    var lang = a && a.lang;
    var forced = store('pd_forced') === '0' ? null : subs.filter(function (x) { return x.forced && (!lang || !x.lang || x.lang === lang); })[0];
    if (forced) setSub(p, forced.id, true);
    else if (p.subAuto) setSub(p, null, true);
  }
  function paintSub(p, pos) {
    var c = p.subs, el2 = p.ui.subEl;
    if (p.pre) { if (el2.dataset.t) { el2.dataset.t = ''; el2.textContent = ''; } return; }
    if (!c || !c.length) return;
    // From the last cue shown: forwards as it plays, back to the start after a seek back.
    var i = p.subAt || 0;
    if (c[i] && c[i].s > pos) i = 0;
    while (i < c.length - 1 && c[i].e < pos) i++;
    p.subAt = i;
    var text = c[i] && c[i].s <= pos && pos <= c[i].e ? c[i].t : '';
    if (el2.dataset.t !== text) { el2.dataset.t = text; el2.textContent = text; }
  }

  // Intro and credits, where Plex marked them. Skip Intro; Skip Credits, which goes to the
  // scene after them (a mid- or post-credits scene: Plex marks the credits around it in parts)
  // or, at the last part, to what's next (the next episode, or the end). Up Next (with its
  // countdown) when the last part starts, instead of in the last 25 seconds; not before a
  // scene that's still to come.
  function skipNow(p, pos) {
    if (p.pre) return { label: 'Skip', go: function () { endPreroll(p); } };
    var ms = pos * 1000;
    var k = (p.info.markers || []).filter(function (m) { return ms >= m.start && ms < m.end - 1500; })[0];
    if (!k) return null;
    if (k.type === 'intro') return { label: 'Skip Intro', go: function () { seek(p, k.end / 1000); } };
    if (!k.final) return { label: 'Skip Credits', go: function () { seek(p, k.end / 1000); } };
    if (p.ui.up) return null; // Up Next is up: its own buttons
    return { label: 'Skip Credits', go: function () { if (p.info.next && !p.cancelNext) playNext(p); else ended(p); } };
  }
  function markerTick(p, pos, durS) {
    var s = skipNow(p, pos);
    p.ui.skipIntro.classList.toggle('hidden', !s);
    if (s && p.ui.skipLabel.textContent !== s.label) p.ui.skipLabel.textContent = s.label;
    var last = (p.info.markers || []).filter(function (m) { return m.type === 'credits' && m.final; })[0];
    if (last && p.info.next && !p.upShown && !p.cancelNext && pos * 1000 >= last.start && durS - pos > 10) showUpNext(p, true);
  }

  // The screen kept on while the canvas plays: a playing <video> keeps it on by itself,
  // a canvas doesn't, and a phone that went to sleep stopped the sound under the player.
  // The browser lets it go when the page is hidden; asked for again when it's back.
  var wake = null, waking = false, wakeFailed = 0, wakeState = navigator.wakeLock ? 'off' : 'unsupported';
  function keepAwake(on) {
    if (!navigator.wakeLock) return;
    if (on && !wake && !waking && document.visibilityState === 'visible' && Date.now() - wakeFailed > 10000) {
      waking = true;
      navigator.wakeLock.request('screen').then(function (w) {
        waking = false; wake = w; wakeState = 'on';
        w.addEventListener('release', function () { if (wake === w) { wake = null; wakeState = 'released'; } });
      }, function (e) { waking = false; wakeFailed = Date.now(); wakeState = 'refused: ' + ((e && e.name) || 'error'); });
    } else if (!on && wake) { wake.release().catch(noop); wake = null; wakeState = 'off'; }
  }

  function report(p, state, posOverride) {
    if (!p.info || p.pre) return;
    if (S.role === 'follower') return; // (the primary's is the progress, once, in Plex and Tautulli)
    p.reported = Date.now();
    var pos = posOverride != null ? posOverride : position(p);
    var sent = api('/api/progress', { method: 'POST', keepalive: true, body: {
      id: p.id, state: state, time: Math.round(pos * 1000), duration: p.info.duration, device: DEVICE
    } }).catch(noop);
    if (state === 'stopped') p.stopped = sent; // the view behind redraws once Plex has it
    return sent;
  }

  function togglePlay(p) {
    if (!p.info || p.ended || locked()) return;
    sayNow();
    if (p.native) {
      if (!p.playing) return p.hlsQ === p.q ? nPlay(p) : nStart(p, p.offset);
      p.ui.video.pause();
      p.playing = false;
      p.offset = position(p);
      setIcon(p.ui.playBtn, 'play');
      buffering(p, false);
      report(p, 'paused');
      return showUI(p);
    }
    if (p.playing) {
      p.offset = position(p);
      p.seekTarget = null;
      clearTimeout(p.seekTimer);
      p.playing = false;
      stopStreams(p, true);
      buffering(p, false);
      setIcon(p.ui.playBtn, 'play');
      report(p, 'paused');
      showUI(p);
    } else {
      start(p, p.offset);
    }
  }

  // Seeks are debounced so several taps on ±30 restart the streams once.
  function seek(p, sec) {
    if (locked()) return;
    sayNow();
    var durS = p.info ? p.info.duration / 1000 : 0;
    sec = Math.max(0, durS ? Math.min(sec, durS - 2) : sec);
    hideUpNext(p);
    if (p.native) {
      p.offset = sec;
      if (p.hlsQ) p.ui.video.currentTime = sec;
      paintScrub(p, sec, durS);
      return showUI(p);
    }
    if (!p.playing) { p.offset = sec; paintScrub(p, sec, durS); return; }
    p.seekTarget = sec;
    paintScrub(p, sec, durS);
    clearTimeout(p.seekTimer);
    p.seekTimer = setTimeout(function () { p.seekTarget = null; start(p, sec); }, 600);
    showUI(p);
  }
  function skip(p, delta) { if (p.info) seek(p, position(p) + delta); }

  // Picked by hand: kept for this car. From the hint (once): this session only.
  function setQuality(p, q, once) {
    if (!once) store(p.native ? 'pd_qv' : 'pd_q', q);
    p.q = q;
    if (!p.native && p.codec === 'mpeg1' && p.backend && (p.info.codecs || []).indexOf('h264') >= 0) {
      p.codec = 'h264'; // a quality picked by hand: try H.264 again
    }
    if (!p.native) p.q = Math.min(q, H264.maxQ(p.codec)); // MPEG-1 still stops at 720p
    markQuality(p);
    if (p.playing) start(p, position(p));
  }
  function markQuality(p) {
    [].forEach.call(p.ui.seg.children, function (b) { b.classList.toggle('on', b.dataset.q === String(p.q)); });
  }

  function paintScrub(p, pos, durS) {
    var f = durS ? Math.min(1, Math.max(0, pos / durS)) : 0;
    p.ui.fill.style.width = f * 100 + '%';
    p.ui.knob.style.left = f * 100 + '%';
    p.ui.cur.textContent = clock(pos);
  }

  function bindScrub(p) {
    var s = p.ui.scrub, last = null;
    function at(e) {
      var r = s.getBoundingClientRect();
      var f = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      return { f: f, sec: f * (p.info ? p.info.duration / 1000 : 0) };
    }
    // Plex's scrub pictures, when it made them: one each 5 s, the newest asked for once
    // the last has loaded (dragging asks for dozens otherwise).
    var img = el('img', { alt: '' }), label = el('span'), want = null, loading = false;
    img.onload = img.onerror = function () { loading = false; if (want && img.dataset.src !== want) load(want); };
    function load(src) { loading = true; img.dataset.src = src; img.src = src; }
    function show(v) {
      p.ui.fill.style.width = v.f * 100 + '%';
      p.ui.knob.style.left = v.f * 100 + '%';
      p.ui.tip.style.left = v.f * 100 + '%';
      p.ui.cur.textContent = clock(v.sec);
      label.textContent = clock(v.sec);
      if (!p.ui.tip.firstChild) add(p.ui.tip, [p.info && p.info.preview ? img : null, label]);
      if (p.info && p.info.preview) {
        p.ui.tip.classList.add('pic');
        want = thumb(p.info.preview + Math.floor(v.sec / 5) * 5000, 320, 180);
        if (!loading && img.dataset.src !== want) load(want);
      }
    }
    s.addEventListener('pointerdown', function (e) {
      if (!p.info) return;
      p.dragging = true; s.classList.add('drag');
      try { s.setPointerCapture(e.pointerId); } catch (err) { /* old browsers */ }
      last = at(e); show(last); showUI(p);
    });
    s.addEventListener('pointermove', function (e) { if (p.dragging) { last = at(e); show(last); } });
    function end() {
      if (!p.dragging) return;
      p.dragging = false; s.classList.remove('drag');
      if (last) seek(p, last.sec);
      showUI(p);
    }
    s.addEventListener('pointerup', end);
    s.addEventListener('pointercancel', end);
  }

  function showUpNext(p, countdown) {
    var n = p.info.next;
    p.upShown = true;
    hideUpNext(p);
    var playNow = el('button', { class: 'btn btn-gold', onclick: function () { playNext(p); } }, icon('next'), el('span', { text: 'Play Now' }));
    p.ui.up = el('div', { class: 'upnext' },
      el('div', { class: 'eyebrow' }, icon('next'), 'Up Next'),
      el('div', { class: 't', text: epCode(n) + ' — ' + n.title }),
      el('div', { class: 'row-btns' }, playNow,
        el('button', { class: 'btn btn-glass', onclick: function () { p.cancelNext = true; hideUpNext(p); } }, 'Not Now')));
    p.ui.stage.appendChild(p.ui.up);
    if (countdown) {
      var left = 8;
      playNow.lastChild.textContent = 'Play Now · ' + left;
      p.nextTimer = setInterval(function () {
        if (P !== p) return clearInterval(p.nextTimer);
        if (--left <= 0) { clearInterval(p.nextTimer); playNext(p); return; }
        playNow.lastChild.textContent = 'Play Now · ' + left;
      }, 1000);
    }
  }
  function hideUpNext(p) {
    clearInterval(p.nextTimer);
    if (p.ui.up) { p.ui.up.remove(); p.ui.up = null; }
  }
  function playNext(p) { if (locked()) return; location.replace('#/play/' + p.info.next.id + '?t=0'); }

  function ended(p) {
    if (p.pre) return endPreroll(p);
    if (p.ended) return;
    p.ended = true;
    var durS = p.info.duration / 1000;
    stopStreams(p, true);
    p.playing = false;
    p.offset = 0;
    setIcon(p.ui.playBtn, 'play');
    report(p, 'stopped', durS);
    showUI(p);
    sayNow();
    if (S.role === 'follower') return;
    if (p.info.next && !p.cancelNext) showUpNext(p, true);
    else message(p, "That's a Wrap", 'Watch Again', function () { p.ended = false; start(p, 0); });
  }

  // byRoute: the person left the player (not another title opening in it)
  function closePlayer(byRoute) {
    var p = P;
    if (!p) return;
    P = null;
    if (byRoute) screenClosed();
    var pos = position(p);
    clearInterval(p.tick); clearTimeout(p.uiTimer); clearTimeout(p.seekTimer); clearTimeout(p.levelTimer); clearTimeout(p.trimTimer); clearInterval(p.nextTimer);
    keepAwake(false);
    document.removeEventListener('keydown', p.keys);
    stopStreams(p, false);
    if (p.native) {
      nDetach(p);
      api('/api/hls', { method: 'DELETE', keepalive: true }).catch(noop); // let Plex stop converting
    }
    if (!p.ended) report(p, 'stopped', pos);
    p.ui.root.remove();
    document.body.style.overflow = '';
    return p.stopped || Promise.resolve();
  }

  // ---------- car note ----------
  // So the per-car defaults can be checked without anyone running the car check page:
  // after the first minute of each title (every 20 min at most) and if it ever falls behind, the canvas
  // player saves a short note. It records the graphics chip, the decoder, the codec and
  // quality, the frame rate it managed against the source's, and whether sound is
  // playing. FSP keeps these in data/probe-reports.

  function carNote(p, why) {
    if (p.native || !p.info || TEST_CAR) return;
    // After the first minute of each title, at most every 20 minutes (the Car check page
    // then shows what a car is playing now, and how it's going).
    if (why === 'first minute' && Date.now() - (Number(store('pd_carnote')) || 0) < 20 * 60 * 1000) return;
    var note = H264.carNote(why, { codec: p.codec, backend: p.backend, q: p.q, fps: p.info.fps, frames: p.frames, since: p.noteStart, player: p.jsm, title: p.info.title, soundMode: p.sound, trim: p.trim });
    fetch('/api/probe-report', { method: 'POST', body: JSON.stringify(note), credentials: 'same-origin', keepalive: true }).catch(noop);
    if (why === 'first minute') store('pd_carnote', String(Date.now()));
  }

  // ---------- phone/computer player: Plex's HLS in a <video> ----------
  // Plex repackages the file (or transcodes on the server's iGPU when the device can't
  // play it) and FSP relays it (server/hls.js); pause and seek are the video's own.

  var hlsReady = null;
  function loadHls() {
    hlsReady = hlsReady || new Promise(function (resolve, reject) {
      var sc = document.createElement('script');
      sc.src = '/vendor/hls.min.js';
      sc.onload = resolve;
      sc.onerror = function () { hlsReady = null; reject(new Error("Couldn't load the video player. Try again.")); };
      document.head.appendChild(sc);
    });
    return hlsReady;
  }

  function nPlay(p) {
    p.playing = true;
    p.ended = false;
    setIcon(p.ui.playBtn, 'pause');
    showUI(p);
    var pr = p.ui.video.play();
    if (pr && pr.catch) pr.catch(function (e) {
      if (P !== p || !e || e.name !== 'NotAllowedError') return;
      p.playing = false;
      setIcon(p.ui.playBtn, 'play');
      buffering(p, false);
      message(p, 'Tap to play', 'Play', function () { nPlay(p); });
    });
  }

  function nDetach(p) {
    if (p.hls) { try { p.hls.destroy(); } catch (e) { /* gone */ } p.hls = null; }
    var v = p.ui.video;
    if (v) { v.pause(); v.removeAttribute('src'); try { v.load(); } catch (e) { /* ignore */ } }
    p.hlsQ = null;
  }

  function nStart(p, sec) {
    hideMessage(p);
    p.offset = sec;
    p.ended = false;
    if (p.hlsQ === p.q) { // same stream: just move and play
      p.ui.video.currentTime = sec;
      return nPlay(p);
    }
    nDetach(p);
    buffering(p, true);
    showUI(p);
    var v = p.ui.video;
    api('/api/hls/start', { method: 'POST', body: { id: p.id, q: p.q, device: DEVICE } }).then(function (r) {
      if (P !== p) return;
      p.hlsQ = p.q;
      if (v.canPlayType('application/vnd.apple.mpegurl')) { // iPhone, iPad, Safari
        v.addEventListener('loadedmetadata', function () { v.currentTime = sec; }, { once: true });
        v.src = r.src;
        return nPlay(p);
      }
      return loadHls().then(function () {
        if (P !== p) return;
        if (!window.Hls.isSupported()) throw new Error("This browser can't play this video.");
        var h = p.hls = new window.Hls({ enableWorker: false, startPosition: sec });
        var retries = 0;
        h.on(window.Hls.Events.ERROR, function (_, d) {
          if (!d.fatal || p.hls !== h) return;
          if (retries++ < 3 && d.type === window.Hls.ErrorTypes.NETWORK_ERROR) return h.startLoad();
          if (retries <= 3 && d.type === window.Hls.ErrorTypes.MEDIA_ERROR) return h.recoverMediaError();
          message(p, "Couldn't play this", 'Try again', function () { p.hlsQ = null; nStart(p, position(p)); }, d.details);
        });
        h.on(window.Hls.Events.FRAG_LOADED, function () { retries = 0; });
        h.loadSource(r.src);
        h.attachMedia(v);
        nPlay(p);
      });
    }).catch(function (e) {
      if (P === p) message(p, "Couldn't start this", 'Try again', function () { nStart(p, sec); }, e.message);
    });
  }

  window.addEventListener('pagehide', function () { if (P && !P.ended) report(P, 'stopped'); });

  // ---------- your screens in step ----------
  // Each open page is a screen. The same person's screens (the car's other seat after the
  // browser opened again, a phone) can follow one that's playing: Home offers it ("Playing
  // on Another Screen"). A follower plays what that one (the primary) plays, where it is in
  // it and paused or not: the primary says each change at once, and the server passes it on
  // (server/screens.js, shared with BuxTV). A follower starts muted, its controls are locked,
  // its progress isn't sent to Plex, and a bar at the top makes it the primary (the sound
  // moves with the lead) or stops following. The car's player restarts its stream at the
  // primary's place only when nothing else will do: it plays a little faster or slower until
  // it's level, and stands still when the primary does (public/follow.js decides).
  var SCREEN_ID = (function () {
    try {
      var id = sessionStorage.getItem('fsp_screen');
      if (!id || !/^[\w-]{8,40}$/.test(id)) sessionStorage.setItem('fsp_screen', (id = 's' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36)));
      return id;
    } catch (e) { return 's' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36); }
  })();
  var S = {
    role: null, primary: null, device: '', others: [], lag: 0, slot: null, bar: null,
    internal: false, opening: null, quiet: false, closed: false,
    clock: new Follow.Clock(), f: new Follow.Follower(), sayTimer: null, timer: null, es: null,
  };
  var LOCKED = 'This screen is following another. Tap Stop Following to choose your own.';
  function locked() {
    if (S.role !== 'follower' || S.internal) return false;
    toast(LOCKED);
    return true;
  }
  function asFollow(f) { S.internal = true; try { f(); } finally { S.internal = false; } }
  function screenName(device) {
    return device === 'Tesla' ? 'Your Car' : /^(iPhone|iPad|Mac)$/.test(device) ? 'Your ' + device : device === 'Android' ? 'Your Android'
      : /^(Linux|Windows|Computer)$/.test(device) ? 'Your Computer' : 'Another Screen';
  }
  function titleOf(p) { return p.info ? (p.info.type === 'episode' ? p.info.grandparentTitle + ' · ' + epCode(p.info) : p.info.title) : ''; }

  // Where this screen is, for keeping in step: by the car player's own clock (the sound's
  // place in the stream). position() counts pictures, which is off by any that were lost.
  function place(p) {
    var j = p.jsm, v = j && j.video, t = j && j.steady && j.steady.time();
    if (p.native || p.seekTarget != null || !p.playing || !p.frames || t == null || !v || v.firstPts == null) return position(p);
    return p.vOff + t - v.firstPts;
  }

  // What this screen plays, to the server (and from there to its followers).
  function say() {
    clearTimeout(S.sayTimer);
    var p = P, closed = S.closed;
    S.closed = false;
    var shown = document.visibilityState !== 'hidden';
    // (During a preroll: the title it's about to play, held at its start, so followers move to it)
    var playing = !p || !p.info || !shown ? null : p.pre ? {
      ch: p.pre.id, name: titleOf(p.pre), pos: p.pre.offset || 0, paused: true, muted: !!p.muted, video: !!p.native,
    } : {
      ch: p.id, name: titleOf(p), pos: +place(p).toFixed(3) + (S.clock.known() ? 0 : S.lag),
      paused: !p.playing || !!p.ended || (S.role === 'follower' && !!(S.f.last && S.f.last.paused)), muted: !!p.muted, video: !!p.native,
      waiting: !!p.playing && !p.native && !(p.frames && p.jsm && (!p.jsm.steady || p.jsm.steady.moving())), // (starting, or run dry)
      at: S.clock.known() ? S.clock.toServer(Date.now()) : null,
    };
    fetch('/api/screens/now', {
      method: 'POST', keepalive: true, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ screen: SCREEN_ID, car: IS_TESLA, dname: DEVICE.name, build: build || '', closed: closed, playing: playing }),
    }).catch(noop);
  }
  // (Soon, not at once: a seek or a start settles first)
  function sayNow() { clearTimeout(S.sayTimer); S.sayTimer = setTimeout(say, 150); }
  function screenClosed() {
    if (S.quiet) { S.quiet = false; return; } // (closed because the primary closed its own)
    if (S.role === 'follower') return stopFollowing();
    if (S.role === 'primary') { S.closed = true; sayNow(); }
  }

  function look() {
    if (!me || document.visibilityState === 'hidden') return;
    var sent = Date.now();
    api('/api/screens?screen=' + SCREEN_ID).then(function (r) {
      S.clock.heard(r.now, sent, Date.now());
      S.lag = Math.min(1, (Date.now() - sent) / 2000);
      S.others = r.screens.map(function (o) { o.at = S.clock.toLocal(r.now); return o; });
      // (An event missed: the server's word on this screen's place)
      if (r.me && (r.me.role !== S.role || (r.me.role === 'follower' && r.me.primary !== S.primary))) applyRole(r.me);
      followCard();
      var f = S.role === 'follower' && S.others.filter(function (o) { return o.screen === S.primary; })[0];
      if (f) followTo(f);
    }).catch(noop);
  }
  // Every 5 s while playing or in a group (the other side needs a fresh time to go by), every
  // 15 s otherwise (a page left open in the car for days).
  var ticks = 0;
  function every() {
    clearInterval(S.timer);
    S.timer = setInterval(function () { if (S.role || P || ++ticks % 3 === 0) { say(); look(); } }, 5000);
  }

  // This screen's place in a group, said once when it changes; the sound moves with the lead.
  // why: 'gone' or 'left' (the primary is no longer there), or the device that made it so.
  function applyRole(m, why) {
    var was = S.role;
    // Nothing new (the event stream opened again, as it does on the road): leave the player be
    if (m.role && m.role === was && (m.role !== 'follower' || m.primary === S.primary)) return;
    S.role = m.role;
    S.primary = m.role === 'follower' ? m.primary : null;
    if (m.device) S.device = m.device;
    if (m.role !== 'follower') letGo();
    S.f.reset();
    if (m.role === 'follower' && was !== 'follower') {
      if (P) { P.muted = true; applySound(P); }
      toast(was === 'primary' ? 'Another screen leads now, so this one follows it, muted.' : 'Following another screen. This one is muted; only the screen it follows has its controls.');
    } else if (m.role === 'primary' && was === 'follower') {
      if (P) { P.muted = false; applySound(P); }
      toast(why === 'gone' || why === 'left' ? 'The screen this one followed is gone, so this one leads now.' : 'This screen leads now. The others follow it.');
      sayNow();
    } else if (m.role === 'primary' && !was) {
      toast('Another screen is following this one.');
      sayNow();
    } else if (!m.role && was === 'follower') {
      if (P) { P.muted = false; applySound(P); }
      toast('This screen stopped following.');
    }
    followBar();
    followCard();
    every();
    if (m.role) setTimeout(look, 300); // (who's with it, for the player's chip)
  }

  // The primary's state: o = { ch, name, pos, paused, waiting, at (when that was so, this
  // clock) }. Opens what it plays; from then on keepLevel does the rest.
  function followTo(o) {
    if (!o || !o.ch) return;
    var f = S.f, p = P;
    f.hear({ ch: String(o.ch), pos: o.pos || 0, at: o.at, paused: !!o.paused, waiting: !!o.waiting });
    if (!p || p.id !== String(o.ch)) {
      if (S.opening === String(o.ch) && p && p.id === S.opening) return;
      S.opening = String(o.ch);
      location.hash = '#/play/' + o.ch + '?t=' + f.startAt(Date.now()).toFixed(1);
      return;
    }
    keepLevel();
  }

  function followStart(p) {
    var at = S.f.startAt(Date.now());
    S.f.settle();
    asFollow(function () { if (p.native && !p.playing && !p.ended) { p.offset = at; togglePlay(p); } else start(p, at); });
  }
  // The film time (a stream's own) as this title's, and how far that is from the primary.
  function alignTo(p, film) {
    var v = p.jsm && p.jsm.video;
    if (S.role !== 'follower' || !S.f.last || S.f.last.ch !== p.id || !v || v.firstPts == null) return 0;
    return S.f.align(Date.now(), p.vOff + film - v.firstPts);
  }
  // No longer following: at normal speed, and playing or paused as the primary was.
  function letGo() {
    var p = P, st = p && p.jsm && p.jsm.steady;
    if (p && p.ui.video) p.ui.video.playbackRate = 1;
    if (!st) return;
    st.setRate(1);
    if (!st.frozen) return;
    if (S.f.last && S.f.last.paused && p.playing) togglePlay(p);
    else st.thaw();
  }
  function moved(did, by, have) {
    api('/api/screens/moved', { method: 'POST', body: { dname: DEVICE.name, did: did, by: +by.toFixed(2), have: +have.toFixed(1) } }).catch(noop);
  }

  // Every second while following, and at each word from the primary.
  function keepLevel() {
    var p = P, f = S.f, o = f.last, now = Date.now();
    if (S.role !== 'follower' || !o || !p || !p.info || p.pre || p.id !== o.ch) return;
    if (p.ended) {
      // (Played to the end here first: back in when the primary went back into it)
      if (!f.still() && f.target(now) < p.info.duration / 1000 - 5) followStart(p);
      return;
    }
    if (p.native) return drift(p, now);
    if (!p.playing) {
      if (o.paused) return;
      // (A stream that failed says so on the screen: tried again, but not over and over)
      if (!p.ui.msg || f.restart(now).restart) followStart(p);
      return;
    }
    var st = p.jsm && p.jsm.steady;
    if (!st) return;
    if (st.frozen) {
      if (f.still()) {
        p.lastFrame = now;
        // Paused for long: the stream (a place on the server) is let go
        if (o.paused && now - S.frozeAt > 300000) return asFollow(function () { togglePlay(p); });
        // It went elsewhere while paused: a new picture from there
        if (o.paused && Math.abs(o.pos - S.frozeFor) > 1.5 && f.restart(now).restart) followStart(p);
        return;
      }
      p.lastFrame = now;
      f.settle();
      return st.thaw(); // (comes in level: alignTo)
    }
    if (!p.frames || !st.moving()) return; // starting, holding still, or run dry: it comes in level by itself
    var at = place(p), have = st.have(), by = f.by(now, at);
    var d = f.step({ now: now, place: at, have: have, muted: p.muted });
    if (d.freeze) { S.frozeAt = now; S.frozeFor = o.pos; st.setRate(1); return st.freeze(); }
    if (d.restart) { moved('restart', by, have); return followStart(p); }
    if (d.skip) {
      st.setRate(1);
      if (st.shift(d.skip)) {
        moved(d.skip > 0 ? 'skip' : 'hold', by, have);
        p.lastFrame = now + Math.max(0, -d.skip) * 1000; // (holding still isn't a stall)
        f.settle();
      }
      return;
    }
    st.setRate(d.rate);
    // Once a minute, how level it is, to check against a real drive
    if (now - (S.notedAt || 0) > 60000) { S.notedAt = now; moved('level', by, have); }
  }
  setInterval(keepLevel, 1000);

  // A phone or computer following: a <video> changes speed by itself (up to 10%; the sound
  // keeps its pitch). Off by more than 3 s (a stall, a lost connection): it jumps there.
  function drift(p, now) {
    var v = p.ui.video, f = S.f;
    if (!v) return;
    var by = f.by(now, position(p));
    if (f.last.paused) {
      if (p.playing) asFollow(function () { togglePlay(p); });
      if (Math.abs(by) > 1) asFollow(function () { seek(p, f.target(now)); });
      return;
    }
    if (!p.playing) return followStart(p);
    if (f.still() || v.paused || v.readyState < 3 || v.seeking) { v.playbackRate = 1; return; }
    if (Math.abs(by) > 3) { v.playbackRate = 1; v.currentTime += by; return; }
    v.playbackRate = Math.abs(by) < 0.05 ? 1 : 1 + Math.max(-0.1, Math.min(0.1, by * 0.2));
  }

  function onSync(d) {
    if (S.role !== 'follower' || d.primary !== S.primary) return look();
    if (d.device && d.device !== S.device) { S.device = d.device; asFollow(followBar); }
    if (d.playing) return followTo({ ch: d.playing.ch, name: d.playing.name, pos: d.playing.pos, paused: d.playing.paused, waiting: d.playing.waiting, at: S.clock.known() ? S.clock.toLocal(d.now) : Date.now() });
    // The primary closed its player
    if (P) {
      S.quiet = true;
      goBack();
      toast('The screen this one follows stopped playing.');
    }
  }

  function follow(o) {
    S.opening = null;
    api('/api/screens/follow', { method: 'POST', body: { screen: SCREEN_ID, target: o.screen, dname: DEVICE.name } }).then(function (r) {
      if (!r.ok || !r.me) return toast('That screen stopped playing.');
      if (!r.me.device) r.me.device = o.device;
      applyRole(r.me);
      if (r.me.playing) followTo({ ch: r.me.playing.ch, name: r.me.playing.name, pos: r.me.playing.pos, paused: r.me.playing.paused, waiting: r.me.playing.waiting, at: Date.now() - S.lag * 1000 });
      setTimeout(look, 4000);
    }).catch(function (e) { toast(e.message); });
  }
  function makePrimary() {
    var fromCar = IS_TESLA && S.device === 'Tesla'; // the car's other seat had the sound
    api('/api/screens/primary', { method: 'POST', body: { screen: SCREEN_ID } }).then(function (r) {
      if (r.me) applyRole(r.me);
      // The car plays one seat's sound, by its own Front/Rear setting, which a page can't change
      if (r.ok && fromCar) toast("This screen leads now. No sound? Switch the car's audio to this seat (Front or Rear, on the car's media card).", 10000);
      say(); // (its followers go by this one's place from now)
    }).catch(function (e) { toast(e.message); });
  }
  function stopFollowing() {
    api('/api/screens/leave', { method: 'POST', keepalive: true, body: { screen: SCREEN_ID } }).catch(noop);
    applyRole({ role: null, primary: null });
  }

  // While following: in the middle of the player, where play and skip were (locked on a
  // follower anyway), and fading with the other controls. Who it follows, its sound (it
  // starts muted), take the lead, or stop.
  function followBar() {
    if (S.bar) { S.bar.remove(); S.bar = null; }
    var p = P;
    if (!p) return;
    var on = S.role === 'follower';
    p.ui.ui.classList.toggle('following', on);
    if (!on) return;
    var mute = el('button', { class: 'icon-btn', 'aria-label': p.muted ? 'Sound On' : 'Mute', onclick: function (e) {
      e.stopPropagation();
      p.muted = !p.muted;
      applySound(p);
      mute.replaceChildren(icon(p.muted ? 'volOff' : 'vol'));
      mute.setAttribute('aria-label', p.muted ? 'Sound On' : 'Mute');
    } }, icon(p.muted ? 'volOff' : 'vol'));
    S.bar = el('div', { class: 'p-follow', role: 'region', 'aria-label': 'Following' },
      el('div', { class: 'pf-who' }, el('small', { text: 'Following' }), el('b', { text: screenName(S.device) })),
      el('div', { class: 'pf-btns' },
        mute,
        el('button', { class: 'btn btn-gold', onclick: function (e) { e.stopPropagation(); makePrimary(); } }, 'Make This Primary'),
        el('button', { class: 'btn btn-glass', onclick: function (e) { e.stopPropagation(); stopFollowing(); } }, 'Stop Following')));
    p.ui.mid.appendChild(S.bar);
    showUI(p);
  }

  // Home's card: the newest of the person's other screens playing, that this one isn't with.
  // In the player too: a screen on its own (never in a group, or back after its group went
  // on without it) can follow another that's playing without leaving what it watches.
  function playerFollow() {
    var p = P, slot = p && p.ui.followIn;
    if (!slot) return;
    slot.innerHTML = '';
    if (S.role === 'follower') return; // (its card is in the middle)
    if (S.role === 'primary') {
      // Leading: which screens follow, and a way to stop (they carry on, on their own)
      var with_ = S.others.filter(function (x) { return x.joined; });
      var names = with_.length === 1 ? screenName(with_[0].device) : with_.length ? with_.length + ' Screens' : 'Another Screen';
      slot.appendChild(el('span', { class: 'pfi-lead' },
        el('span', { class: 'pfi-dot' }),
        el('span', { class: 'pfi-long', text: 'In Sync with ' + names }), el('span', { class: 'pfi-short', text: 'In Sync' }),
        el('button', { class: 'pfi-x', 'aria-label': 'Stop Syncing', onclick: function (e) { e.stopPropagation(); stopFollowing(); toast('Stopped syncing. ' + names + ' plays on by itself.'); } }, icon('close'))));
      return;
    }
    var o = S.others.filter(function (x) { return x.ch && !x.paused && !x.joined; })[0];
    if (!o) return;
    slot.appendChild(el('button', { class: 'btn btn-glass', 'aria-label': 'Follow ' + screenName(o.device), onclick: function (e) { e.stopPropagation(); follow(o); } },
      icon('play'), el('span', { class: 'pfi-long', text: 'Follow ' + screenName(o.device) }), el('span', { class: 'pfi-short', text: 'Follow' })));
  }

  function followCard() {
    playerFollow();
    var slot = S.slot;
    if (!slot || !slot.isConnected) return;
    slot.innerHTML = '';
    var o = S.others.filter(function (x) { return x.ch && !x.paused && !x.joined; })[0];
    if (!o) return;
    slot.appendChild(el('div', { class: 'follow-card' },
      el('span', { class: 'lib-mark' }, icon('play')),
      el('div', { class: 'fc-text' },
        el('small', { text: 'Playing on Another Screen' }),
        el('b', { text: o.name || 'Something' }),
        el('span', { text: screenName(o.device) })),
      el('button', { class: 'btn btn-gold', onclick: function () { follow(o); } }, icon('play'), 'Follow')));
  }

  // Once signed in: the event stream, and what this screen plays now and then.
  function startScreens() {
    if (S.es || typeof EventSource === 'undefined') return;
    var es = S.es = new EventSource('/api/screens/events?screen=' + SCREEN_ID + '&dname=' + DEVICE.name);
    function on(name, f) { es.addEventListener(name, function (e) { try { f(JSON.parse(e.data)); } catch (err) { /* bad event */ } }); }
    es.addEventListener('screens', look);
    on('sync', onSync);
    on('role', function (d) { applyRole({ role: d.role, primary: d.primary }, d.by); });
    document.addEventListener('visibilitychange', function () { say(); look(); });
    window.addEventListener('pagehide', say);
    say();
    look();
    every();
  }

  // ---------- router ----------

  var lastView = null;

  function route() {
    navCount++;
    var h = location.hash.replace(/^#\/?/, '');
    var qi = h.indexOf('?');
    var path = (qi >= 0 ? h.slice(0, qi) : h).split('/');
    var params = new URLSearchParams(qi >= 0 ? h.slice(qi + 1) : '');
    var closed = path[0] !== 'play' ? closePlayer(true) : null;
    [].forEach.call(document.querySelectorAll('.scrim'), function (x) { x.remove(); }); // close the account menu
    if (path[0] === 'play') stopTheme();
    else if (path[0] !== 'item') stopTheme(true); // (from one title to another: playTheme decides)
    if (!me) return;
    var key = path[0] === 'play' ? lastView : h;
    if (path[0] === 'play' && S.role === 'follower' && path[1] !== S.opening && !(P && P.id === path[1])) {
      toast('This screen is following another. Tap Stop Following to choose your own.');
      history.replaceState(null, '', P ? '#/play/' + P.id : '#/' + (lastView || ''));
      return;
    }
    if (path[0] === 'play') {
      if (!lastView) { lastView = ''; viewHome(); } // deep link: give the player something behind it
      return openPlayer(path[1], parseFloat(params.get('t')) || 0, params.get('ask') === '1');
    }
    if (key === lastView && viewEl && viewEl.childNodes.length) { // returning from the player
      var redraw = refreshProgress;
      if (closed && redraw) closed.then(function () { redraw(); });
      return;
    }
    lastView = key;
    if (path[0] === 'item' && path[1]) return viewItem(path[1]);
    if (path[0] === 'search') return viewSearch(params.get('q') || '');
    if (path[0] === 'hub') return viewHub(params.get('key') || '', params.get('t') || '');
    if (path[0] === 'lib' && path[1]) return viewLibrary(path[1]);
    if (path[0] === 'playlists') return viewPlaylists();
    return viewHome();
  }

  window.addEventListener('hashchange', route);

  // A page left open (the car's browser keeps it for days) reloads itself once a new
  // version of FSP is live, but never in the middle of something playing.
  var build = null;
  function checkBuild() {
    fetch('/version', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (v) {
      if (!build) { build = v.build; return; }
      if (v.build !== build && !P && !/^#\/play/.test(location.hash)) location.reload();
    }).catch(noop);
  }
  checkBuild();
  setInterval(checkBuild, 5 * 60000);
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') checkBuild(); });
  window.addEventListener('hashchange', function () { if (!P) checkBuild(); });

  // ---------- boot ----------

  (function boot() {
    var err = new URLSearchParams(location.search).get('error');
    if (err) history.replaceState(null, '', '/' + location.hash);
    api('/api/me').then(function (m) {
      me = m;
      renderShell();
      loadProfiles();
      route();
      startScreens();
    }).catch(function (e) {
      // Signed out: api() has shown the sign-in already (showing it twice started two
      // car codes, and the one on screen wasn't always the one being checked).
      if (!me && (err || e.message !== 'Signed out')) showLogin(err || e.message);
    });
  })();
})();
