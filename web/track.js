/* Aegis live trip page. Reads the live relay (GET /api/v1/tracking/live/<id>), no auth, no writes. */
(function () {
  'use strict';

  // ---------- Session id (query ?sessionId= / ?session=, or /track/<id> path) ----------
  var urlParams = new URLSearchParams(window.location.search);
  var pathSegments = window.location.pathname.split('/').filter(Boolean);
  var lastSegment = pathSegments.length ? pathSegments[pathSegments.length - 1] : '';
  var pathSessionId = (!lastSegment || lastSegment.indexOf('.') !== -1) ? null : lastSegment;
  var sessionId = (urlParams.get('sessionId') || urlParams.get('session') || pathSessionId || '').trim();
  var SESSION_ID_OK = /^[A-Za-z0-9_-]{16,128}$/.test(sessionId);

  var STALE_AFTER_MS = 60000;      // no fix for this long: "Connection lost"
  var NOT_FOUND_GRACE_MS = 30000;  // a brand-new link may 404 until the phone's first fix lands
  var ANIM_MS = 1000;
  var ARRIVED_KM = 0.15;
  var THEME_KEY = 'aegis.track.theme';
  var fullShareUrl = window.location.origin + '/track.html?sessionId=' + encodeURIComponent(sessionId);

  function $(id) { return document.getElementById(id); }

  // ---------- Helpers ----------
  function isNum(v) { return typeof v === 'number' && isFinite(v); }
  function haversineKm(a, b) {
    var R = 6371, rad = Math.PI / 180;
    var dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }
  function bearing(a, b) {
    var rad = Math.PI / 180, y = Math.sin((b.lng - a.lng) * rad) * Math.cos(b.lat * rad);
    var x = Math.cos(a.lat * rad) * Math.sin(b.lat * rad) - Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lng - a.lng) * rad);
    return (Math.atan2(y, x) / rad + 360) % 360;
  }
  function ago(ms) {
    var s = Math.max(0, Math.round(ms / 1000));
    if (s < 5) return 'just now';
    if (s < 60) return s + ' s ago';
    var m = Math.round(s / 60);
    if (m < 60) return m + ' min ago';
    var h = Math.floor(m / 60), rem = m % 60;
    if (h < 24) return h + ' h' + (rem ? ' ' + rem + ' min' : '') + ' ago';
    return Math.floor(h / 24) + ' d ago';
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function clockTime(ts) { var d = new Date(ts); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
  function cleanPhone(v) { return (typeof v === 'string' && /^\+?[0-9 ()-]{5,20}$/.test(v.trim())) ? v.trim().replace(/[ ()-]/g, '') : ''; }
  function firstOf(raw, keys) { for (var i = 0; i < keys.length; i++) { if (raw[keys[i]] !== undefined && raw[keys[i]] !== null) return raw[keys[i]]; } return undefined; }
  function setDisabled(el, disabled) { el.setAttribute('aria-disabled', disabled ? 'true' : 'false'); if (disabled) el.setAttribute('href', '#'); }
  function isDark() {
    var t = document.documentElement.getAttribute('data-theme');
    if (t) return t === 'dark';
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  // ---------- State ----------
  var st = {
    received: false, hasFix: false, ended: false, gone: false, arrivedFlag: false, sos: false, follow: true,
    name: '', phone: '', destName: '', originName: '',
    pos: null, dest: null, origin: null, updatedAt: 0, prevFixAt: 0,
    heading: null, speedKmh: null, battery: null, eta: null, distKm: null, accuracy: null,
    route: null, trail: []
  };
  var net = { fails: 0, lastReach: 0, notFoundSince: 0, skew: 0, timer: 0 };

  // ---------- Theme ----------
  try {
    var savedTheme = localStorage.getItem(THEME_KEY);
    if (savedTheme === 'light' || savedTheme === 'dark') document.documentElement.setAttribute('data-theme', savedTheme);
  } catch (e) { /* storage unavailable */ }

  // ---------- Map ----------
  var map = L.map('map', { zoomControl: false, attributionControl: true }).setView([20.59, 78.96], 5);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }).addTo(map);

  var arrowSvg = '<svg viewBox="0 0 44 44" aria-hidden="true"><path d="M22 1 L29 12 L15 12 Z" fill="#0e1424" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>';
  var marker = L.marker([20.59, 78.96], {
    icon: L.divIcon({ className: '', iconSize: [44, 44], iconAnchor: [22, 22],
      html: '<div class="pm" id="pm"><div class="halo"></div><div class="arrow" id="pmArrow">' + arrowSvg + '</div><div class="core" id="pmCore">?</div></div>' }),
    zIndexOffset: 1000, keyboard: false
  });
  var accuracyCircle = L.circle([20.59, 78.96], { radius: 1, stroke: false, fillColor: '#2563eb', fillOpacity: 0.15, interactive: false });
  var traveledLine = L.polyline([], { color: '#98a1b3', weight: 6, opacity: 0.9, lineCap: 'round', interactive: false }).addTo(map);
  var remainingLine = L.polyline([], { color: '#0e1424', weight: 5, opacity: 0.9, lineCap: 'round', interactive: false }).addTo(map);
  var destMarker = null, startMarker = null;
  function applyRouteColors() {
    var dark = isDark();
    remainingLine.setStyle({ color: dark ? '#e8ecf5' : '#0e1424' });
    traveledLine.setStyle({ color: dark ? '#5b6678' : '#98a1b3' });
  }
  applyRouteColors();
  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (mq.addEventListener) mq.addEventListener('change', applyRouteColors);
  }
  $('themeBtn').addEventListener('click', function () {
    var next = isDark() ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* ignore */ }
    applyRouteColors();
  });

  // ---------- Sheet (collapsed / half / expanded) ----------
  var sheet = $('sheet'), grab = $('grab'), snapIndex = 0, snaps = [220, 380, 560];
  function computeSnaps() {
    var vh = window.innerHeight;
    var peekH = $('peek').offsetHeight + 40;
    var expanded = Math.min(vh * 0.92, peekH + $('sheetBody').scrollHeight + 8);
    var half = Math.min(expanded, Math.max(peekH + 150, vh * 0.46));
    snaps = [Math.min(peekH, vh * 0.55), half, Math.max(half, expanded)];
  }
  function setSheetHeight(h) {
    sheet.style.setProperty('--sheet-h', Math.round(h) + 'px');
    document.documentElement.style.setProperty('--sheet-h', Math.round(h) + 'px');
  }
  function applySnap(i) {
    computeSnaps();
    snapIndex = Math.max(0, Math.min(2, i));
    setSheetHeight(snaps[snapIndex]);
    grab.setAttribute('aria-expanded', snapIndex > 0 ? 'true' : 'false');
  }
  (function wireDrag() {
    var startY = 0, startH = 0, dragging = false, lastY = 0, lastT = 0, vel = 0;
    grab.addEventListener('pointerdown', function (e) {
      dragging = true; startY = lastY = e.clientY; lastT = e.timeStamp; vel = 0;
      computeSnaps(); startH = snaps[snapIndex];
      sheet.classList.add('dragging');
      try { grab.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    });
    grab.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      var h = Math.max(snaps[0] * 0.8, Math.min(snaps[2], startH + (startY - e.clientY)));
      setSheetHeight(h);
      var dt = e.timeStamp - lastT; if (dt > 0) vel = (lastY - e.clientY) / dt;
      lastY = e.clientY; lastT = e.timeStamp;
    });
    function end(e) {
      if (!dragging) return;
      dragging = false; sheet.classList.remove('dragging');
      var moved = Math.abs(startY - e.clientY);
      if (moved < 6) { applySnap((snapIndex + 1) % 3); return; }
      var cur = startH + (startY - e.clientY) + vel * 120;
      var best = 0, bestD = Infinity;
      for (var i = 0; i < 3; i++) { var d = Math.abs(snaps[i] - cur); if (d < bestD) { bestD = d; best = i; } }
      applySnap(best);
    }
    grab.addEventListener('pointerup', end);
    grab.addEventListener('pointercancel', end);
    grab.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); applySnap((snapIndex + 1) % 3); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); applySnap(snapIndex + 1); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); applySnap(snapIndex - 1); }
    });
    window.addEventListener('resize', function () { applySnap(snapIndex); });
  })();

  // ---------- Follow / recenter ----------
  // On wide screens the sheet is a side panel (see track.css), so it never covers the bottom of the map.
  function isSidePanel() { return window.matchMedia && window.matchMedia('(min-width: 900px)').matches; }
  function sheetPx() { if (isSidePanel()) return 0; return parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sheet-h'), 10) || 220; }
  function centerOn(latlng, animate) {
    var z = map.getZoom();
    var p = map.project(latlng, z);
    p.y += sheetPx() / 2;
    map.setView(map.unproject(p, z), z, { animate: !!animate, duration: 0.6 });
  }
  function setFollow(on) {
    st.follow = on;
    $('recenterBtn').hidden = on || !st.hasFix;
  }
  map.on('dragstart', function () { setFollow(false); });
  $('recenterBtn').addEventListener('click', function () {
    setFollow(true);
    if (st.pos) centerOn(L.latLng(st.pos.lat, st.pos.lng), true);
  });

  // ---------- Smooth marker movement (~1 s tween between fixes) ----------
  var anim = null, rafId = 0, shown = null;
  function animateTo(lat, lng) {
    if (!shown) { shown = { lat: lat, lng: lng }; renderShown(); return; }
    anim = { from: { lat: shown.lat, lng: shown.lng }, to: { lat: lat, lng: lng }, t0: performance.now() };
    if (!rafId) rafId = requestAnimationFrame(tick);
  }
  function tick(now) {
    if (!anim) { rafId = 0; return; }
    var p = Math.min(1, (now - anim.t0) / ANIM_MS), e = 1 - Math.pow(1 - p, 2);
    shown = { lat: anim.from.lat + (anim.to.lat - anim.from.lat) * e, lng: anim.from.lng + (anim.to.lng - anim.from.lng) * e };
    renderShown();
    if (p < 1) { rafId = requestAnimationFrame(tick); } else { anim = null; rafId = 0; }
  }
  function renderShown() {
    var ll = L.latLng(shown.lat, shown.lng);
    marker.setLatLng(ll);
    accuracyCircle.setLatLng(ll);
    updateLines();
    if (st.follow && st.hasFix) centerOn(ll, false);
  }

  // ---------- Route lines ----------
  function parseRoute(r) {
    if (!Array.isArray(r)) return null;
    var out = [];
    for (var i = 0; i < r.length && i < 3000; i++) {
      var p = r[i];
      if (Array.isArray(p) && isNum(p[0]) && isNum(p[1])) out.push([p[0], p[1]]);
      else if (p && isNum(p.lat) && isNum(p.lng)) out.push([p.lat, p.lng]);
    }
    return out.length > 1 ? out : null;
  }
  function updateLines() {
    if (!shown) return;
    var cur = [shown.lat, shown.lng];
    if (st.route) {
      var best = 0, bestD = Infinity;
      for (var i = 0; i < st.route.length; i++) {
        var d = haversineKm({ lat: shown.lat, lng: shown.lng }, { lat: st.route[i][0], lng: st.route[i][1] });
        if (d < bestD) { bestD = d; best = i; }
      }
      traveledLine.setLatLngs(st.route.slice(0, best + 1).concat([cur]));
      remainingLine.setLatLngs([cur].concat(st.route.slice(best + 1)));
      remainingLine.setStyle({ dashArray: null });
    } else {
      traveledLine.setLatLngs(st.trail.concat([cur]));
      remainingLine.setLatLngs(st.dest ? [cur, [st.dest.lat, st.dest.lng]] : []);
      remainingLine.setStyle({ dashArray: '2 10' });
    }
  }

  // ---------- Payload -> state ----------
  function updateFromPayload(raw) {
    if (!raw) return;
    st.received = true;

    var sos = raw.isSos !== undefined ? raw.isSos : raw.is_sos;
    if (sos !== undefined && sos !== null) st.sos = Boolean(sos);

    var active = raw.active !== undefined ? raw.active : raw.is_active;
    if (active === false) st.ended = true; else if (active === true) st.ended = false;
    if (raw.arrived === true) st.arrivedFlag = true;

    var name = raw.userName || raw.user_name;
    if (name) st.name = String(name);
    var phone = cleanPhone(firstOf(raw, ['phone', 'userPhone', 'user_phone']));
    if (phone) st.phone = phone;

    var dLat = firstOf(raw, ['destination_lat', 'destLat', 'destinationLat']);
    var dLng = firstOf(raw, ['destination_lng', 'destLng', 'destinationLng']);
    var dest = firstOf(raw, ['destination']);
    if (dest && typeof dest === 'object') { if (isNum(dest.lat) && isNum(dest.lng)) { dLat = dest.lat; dLng = dest.lng; } if (dest.name) st.destName = String(dest.name); }
    else if (typeof dest === 'string' && dest) st.destName = dest;
    var dName = firstOf(raw, ['destination_name', 'destinationName', 'destName']);
    if (dName && dName !== 'Safe Destination') st.destName = String(dName);
    if (isNum(dLat) && isNum(dLng)) st.dest = { lat: dLat, lng: dLng };
    var oName = firstOf(raw, ['origin_name', 'originName']);
    if (oName) st.originName = String(oName);
    var oLat = firstOf(raw, ['origin_lat', 'originLat']), oLng = firstOf(raw, ['origin_lng', 'originLng']);
    if (isNum(oLat) && isNum(oLng)) st.origin = { lat: oLat, lng: oLng };
    var route = parseRoute(raw.route);
    if (route) st.route = route;

    var eta = firstOf(raw, ['eta_minutes', 'etaMinutes', 'eta']);
    if (isNum(eta)) st.eta = eta;
    var dist = firstOf(raw, ['distance_remaining_km', 'distanceRemainingKm']);
    if (isNum(dist)) st.distKm = dist;
    var battery = firstOf(raw, ['battery_level', 'batteryLevel']);
    if (isNum(battery)) st.battery = Math.round(battery);
    var acc = raw.accuracy;
    if (isNum(acc) && acc > 0) st.accuracy = acc;
    var spd = firstOf(raw, ['speedKmh', 'speed_kmh']);
    if (isNum(spd)) st.speedKmh = spd;
    if (isNum(raw.heading) && raw.heading >= 0) st.heading = raw.heading;

    var updatedAt = raw.updatedAt || (raw.last_updated_at ? Date.parse(raw.last_updated_at) : 0);
    if (updatedAt) st.updatedAt = Math.max(st.updatedAt, updatedAt);

    var lat = raw.lat !== undefined ? raw.lat : raw.current_lat;
    var lng = raw.lng !== undefined ? raw.lng : raw.current_lng;
    if (isNum(lat) && isNum(lng)) {
      var next = { lat: lat, lng: lng };
      var moved = !st.pos || st.pos.lat !== lat || st.pos.lng !== lng;
      if (moved) {
        if (st.pos) {
          var segKm = haversineKm(st.pos, next);
          if (segKm > 0.003) {
            if (raw.heading === undefined || raw.heading === null) st.heading = bearing(st.pos, next);
            var dtH = (updatedAt && st.prevFixAt ? (updatedAt - st.prevFixAt) : 0) / 3600000;
            if (spd === undefined && dtH > 0) st.speedKmh = Math.min(200, segKm / dtH);
          } else if (spd === undefined) { st.speedKmh = 0; }
          st.trail.push([st.pos.lat, st.pos.lng]);
          if (st.trail.length > 1500) st.trail.shift();
        } else if (!st.origin) {
          st.origin = { lat: lat, lng: lng };
        }
        st.prevFixAt = updatedAt || Date.now();
      }
      st.pos = next;
      var firstFix = !st.hasFix;
      st.hasFix = true;
      if (firstFix) {
        map.addLayer(accuracyCircle); map.addLayer(marker);
        setFollow(true);
      }
      if (moved || firstFix) animateTo(lat, lng);
      if (firstFix) fitInitial();
    }
    ensureEndpointMarkers();
    render();
  }

  function fitInitial() {
    var pts = [[st.pos.lat, st.pos.lng]];
    if (st.dest) pts.push([st.dest.lat, st.dest.lng]);
    var pad = sheetPx();
    if (pts.length > 1) map.fitBounds(pts, { paddingTopLeft: [40, 110], paddingBottomRight: [40, pad + 30], maxZoom: 16, animate: false });
    else { map.setView(pts[0], 16, { animate: false }); centerOn(L.latLng(pts[0][0], pts[0][1]), false); }
  }
  function ensureEndpointMarkers() {
    if (st.dest) {
      if (!destMarker) destMarker = L.marker([st.dest.lat, st.dest.lng], { keyboard: false, icon: L.divIcon({ className: '', html: '<div class="dest-pin"></div>', iconSize: [22, 22], iconAnchor: [11, 11] }) }).addTo(map);
      destMarker.setLatLng([st.dest.lat, st.dest.lng]);
    }
    if (st.origin && !startMarker) {
      startMarker = L.marker([st.origin.lat, st.origin.lng], { keyboard: false, icon: L.divIcon({ className: '', html: '<div class="start-pin"></div>', iconSize: [14, 14], iconAnchor: [7, 7] }) }).addTo(map);
    }
  }

  // ---------- Rendering ----------
  function serverNow() { return Date.now() + net.skew; }
  function fixAge() { return st.updatedAt ? Math.max(0, serverNow() - st.updatedAt) : 0; }
  function currentDistKm() {
    if (st.distKm !== null) return st.distKm;
    if (st.pos && st.dest) return haversineKm(st.pos, st.dest);
    return null;
  }
  function currentEtaMin(distKm) {
    if (st.eta !== null) return Math.round(st.eta);
    if (distKm !== null && st.speedKmh !== null && st.speedKmh >= 3) return Math.max(1, Math.round(distKm / st.speedKmh * 60));
    return null;
  }
  function notFoundNow() {
    return !st.received && net.notFoundSince && (Date.now() - net.notFoundSince > NOT_FOUND_GRACE_MS);
  }
  /* invalid | notfound | gone | waiting | live | stale | ended | arrived */
  function computeMode() {
    if (!SESSION_ID_OK) return 'invalid';
    if (st.gone && !st.hasFix) return 'gone';
    if (notFoundNow()) return 'notfound';
    if (!st.received || !st.hasFix) return st.ended || st.gone ? 'ended' : 'waiting';
    if (st.ended || st.gone) {
      var d = currentDistKm();
      return (st.arrivedFlag || (d !== null && d <= ARRIVED_KM)) ? 'arrived' : 'ended';
    }
    return fixAge() > STALE_AFTER_MS ? 'stale' : 'live';
  }

  var CARDS = {
    invalid: ['Invalid tracking link', 'This link is incomplete or has been changed. Ask the sender to share the tracking link again.', false],
    notfound: ['This tracking link is not available', 'It may have expired, been stopped, or never started. Ask the sender to share a new link.', true],
    gone: ['Sharing has ended', 'The person stopped sharing their location and the live trip is no longer available.', false]
  };

  function render() {
    var mode = computeMode();
    var sosNow = st.sos && (mode === 'live' || mode === 'stale' || mode === 'waiting');
    var terminal = mode === 'arrived' || mode === 'ended' || mode === 'gone';
    document.body.classList.toggle('sos', st.sos && !terminal);
    document.body.classList.toggle('ended', terminal);
    var who = st.name || 'Someone';
    var initial = who.charAt(0).toUpperCase() || '?';
    var age = fixAge();

    $('avatar').textContent = initial;
    $('userName').textContent = st.name || 'Shared trip';
    $('sosBannerName').textContent = who;
    var core = document.getElementById('pmCore'); if (core) core.textContent = initial;
    var pm = document.getElementById('pm');
    if (pm) {
      pm.classList.toggle('sos', sosNow && mode !== 'stale');
      pm.classList.toggle('stale', mode === 'stale' || terminal);
      pm.classList.toggle('has-heading', st.heading !== null && mode === 'live' && st.speedKmh !== 0);
      var arrow = document.getElementById('pmArrow'); if (arrow && st.heading !== null) arrow.style.transform = 'rotate(' + Math.round(st.heading) + 'deg)';
    }
    if (st.accuracy !== null) accuracyCircle.setRadius(Math.min(st.accuracy, 500));

    var dist = currentDistKm(), eta = currentEtaMin(dist);

    // Headline: one clear word for live / lost / ended
    var head = $('headline'), text;
    var cls = mode;
    if (mode === 'live') text = sosNow ? 'SOS — needs help' : (st.dest ? 'Live · on the way' : 'Live · sharing location');
    else if (mode === 'stale') text = sosNow ? 'SOS — connection lost' : 'Connection lost';
    else if (mode === 'arrived') text = 'Arrived safely';
    else if (mode === 'ended') text = 'Sharing ended';
    else if (mode === 'gone') text = 'Sharing ended';
    else if (mode === 'notfound') text = 'Link not available';
    else if (mode === 'invalid') text = 'Invalid link';
    else text = 'Waiting for location';
    if (sosNow && mode === 'live') cls = 'sos';
    if (cls === 'gone' || cls === 'notfound' || cls === 'invalid') cls = 'ended';
    head.className = 'headline ' + cls;
    $('headlineText').textContent = text;
    document.title = 'Aegis · ' + (st.name ? st.name + ' · ' : '') + text;

    // Stats: ETA, battery, honest "last updated"
    var live = mode === 'live';
    $('etaVal').textContent = live && eta !== null ? (eta < 90 ? eta + ' min' : clockTime(Date.now() + eta * 60000)) : '––';
    var bat = $('batteryStat');
    $('batteryVal').textContent = st.battery !== null ? st.battery + '%' : '––';
    bat.classList.toggle('low', st.battery !== null && st.battery <= 20);
    var upd = $('updatedStat');
    if (st.updatedAt && (live || mode === 'stale')) $('updatedVal').textContent = ago(age);
    else if (st.updatedAt) $('updatedVal').textContent = clockTime(st.updatedAt);
    else $('updatedVal').textContent = '––';
    upd.classList.toggle('old', mode === 'stale');

    // Banners
    var sb = $('staleBanner');
    sb.hidden = mode !== 'stale';
    if (mode === 'stale') sb.textContent = 'Connection lost — last seen ' + ago(age) + (st.battery !== null ? ' · battery ' + st.battery + '%' : '');
    $('sosBanner').hidden = !(sosNow && (live || mode === 'stale' || mode === 'waiting'));
    $('connBanner').hidden = !(net.fails >= 2 && Date.now() - net.lastReach > 12000);
    $('brandChip').hidden = !$('backBtn').hidden;

    // Terminal state card
    var card = $('stateCard'), c = CARDS[mode];
    card.hidden = !c;
    if (c) {
      $('stateTitle').textContent = c[0];
      $('stateText').textContent = c[1];
      $('stateRetry').hidden = !c[2];
    }

    // Timeline + progress
    $('originLabel').textContent = st.originName || 'Start of trip';
    $('destLabel').textContent = st.destName || (st.dest ? 'Destination' : 'Destination not shared');
    var pct = null;
    if (st.dest && st.pos) {
      if (mode === 'arrived') pct = 100;
      else {
        var base = st.origin ? haversineKm(st.origin, st.dest) : null;
        var left = haversineKm(st.pos, st.dest);
        if (base && base > 0.05) pct = Math.max(0, Math.min(100, Math.round((1 - left / base) * 100)));
      }
    }
    $('progressBar').style.width = (pct === null ? 0 : pct) + '%';
    $('progressWrap').setAttribute('aria-valuenow', String(pct === null ? 0 : pct));
    $('progressLabel').textContent = pct === null ? 'Route progress unavailable' : pct + '% of route completed';

    // Chips
    var dc = $('distChip');
    if (dist !== null && live) { dc.hidden = false; $('distVal').textContent = dist.toFixed(1) + ' km'; } else dc.hidden = true;
    var sc = $('speedChip');
    if (st.speedKmh !== null && live) { sc.hidden = false; $('speedVal').textContent = Math.round(st.speedKmh) + ' km/h'; } else sc.hidden = true;
    if (st.pos) { $('coordChip').hidden = false; $('coordVal').textContent = st.pos.lat.toFixed(5) + ', ' + st.pos.lng.toFixed(5); }

    // Actions
    var tel = st.phone ? 'tel:' + st.phone : '';
    var callBtn = $('callBtn'), msgBtn = $('msgBtn'), dirBtn = $('dirBtn'), sosCall = $('sosCallPerson');
    if (tel) { callBtn.setAttribute('href', tel); setDisabled(callBtn, false); msgBtn.setAttribute('href', 'sms:' + st.phone); setDisabled(msgBtn, false); sosCall.setAttribute('href', tel); setDisabled(sosCall, false); }
    else { setDisabled(callBtn, true); setDisabled(msgBtn, true); setDisabled(sosCall, true); }
    callBtn.setAttribute('aria-label', tel ? 'Call ' + who : 'Call (number not shared)');
    msgBtn.setAttribute('aria-label', tel ? 'Message ' + who : 'Message (number not shared)');
    sosCall.textContent = 'Call ' + who;
    if (st.pos) {
      dirBtn.setAttribute('href', 'https://www.google.com/maps/dir/?api=1&destination=' + st.pos.lat + ',' + st.pos.lng);
      setDisabled(dirBtn, false);
    } else setDisabled(dirBtn, true);
    dirBtn.setAttribute('aria-label', 'Directions to ' + who);

    $('sessionNote').textContent = mode === 'invalid' ? 'Invalid or missing tracking link' : 'Location is shared by the person you are following and stops when they end the trip.';
    $('recenterBtn').hidden = st.follow || !st.hasFix;
    if (!sheet.classList.contains('dragging')) applySnap(snapIndex);
  }

  // ---------- Live relay polling ----------
  var lastAppliedAt = 0;
  function applyIfNewer(p) {
    var at = Number(p && p.updatedAt) || 0;
    if (at && at < lastAppliedAt) return;
    if (at) lastAppliedAt = at;
    updateFromPayload(p);
  }
  function nextDelay() {
    if (st.gone) return 0;
    if (net.fails) return Math.min(20000, 3000 * Math.pow(2, net.fails - 1));
    if (st.ended) return 15000;
    return document.hidden ? 10000 : 3000;
  }
  function schedule() {
    clearTimeout(net.timer);
    var d = nextDelay();
    if (d) net.timer = setTimeout(pollRelay, d);
  }
  function pollRelay() {
    if (!SESSION_ID_OK) return;
    clearTimeout(net.timer);
    fetch('/api/v1/tracking/live/' + encodeURIComponent(sessionId), { cache: 'no-store', credentials: 'omit' })
      .then(function (r) {
        var dh = r.headers.get('Date');
        if (dh) { var t = Date.parse(dh); if (!isNaN(t)) net.skew = t - Date.now(); }
        if (r.status === 404) { net.fails = 0; net.lastReach = Date.now(); if (!net.notFoundSince) net.notFoundSince = Date.now(); if (st.received) { st.ended = true; st.gone = true; } return null; }
        if (r.status === 410) { net.fails = 0; net.lastReach = Date.now(); st.ended = true; st.gone = true; return null; }
        if (!r.ok) throw new Error('http ' + r.status);
        net.fails = 0; net.lastReach = Date.now(); net.notFoundSince = 0;
        return r.json();
      })
      .then(function (p) { if (p) applyIfNewer(p); render(); schedule(); })
      .catch(function () { net.fails += 1; render(); schedule(); });
  }
  $('stateRetry').addEventListener('click', function () { net.notFoundSince = Date.now(); net.fails = 0; render(); pollRelay(); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden && SESSION_ID_OK) pollRelay(); });
  if (SESSION_ID_OK) pollRelay();

  setInterval(render, 1000);

  // ---------- Share / copy ----------
  var toastTimer = 0;
  function showToast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 3000);
  }
  function copyText(text, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { showToast(okMsg); }, function () { showToast(text); });
    } else { showToast(text); }
  }
  function shareLink() {
    if (navigator.share) {
      navigator.share({ title: 'Aegis Live Trip Status', text: 'Follow this trip live:', url: fullShareUrl }).catch(function () { /* cancelled */ });
    } else { copyText(fullShareUrl, 'Tracking link copied'); }
  }
  $('shareTopBtn').addEventListener('click', shareLink);
  $('shareBtn').addEventListener('click', shareLink);
  $('coordChip').addEventListener('click', function () { if (st.pos) copyText(st.pos.lat.toFixed(5) + ', ' + st.pos.lng.toFixed(5), 'Coordinates copied'); });
  Array.prototype.forEach.call(document.querySelectorAll('.act, .sos-actions a'), function (a) {
    a.addEventListener('click', function (e) { if (a.getAttribute('aria-disabled') === 'true') e.preventDefault(); });
  });

  if (window.history.length > 1 && document.referrer) {
    $('backBtn').hidden = false;
    $('backBtn').addEventListener('click', function () { window.history.back(); });
  }

  // initial layout
  applySnap(0);
  render();
})();
