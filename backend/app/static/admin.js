/* Aegis admin console. No framework; all data is written to the page as text, never as markup. */
(function () {
  "use strict";

  var API = "/api/v1";
  var TOKEN_KEY = "aegis.admin.token";
  var EXP_KEY = "aegis.admin.expires";
  var THEME_KEY = "aegis.admin.theme";
  var STALE_MS = 30 * 60 * 1000;   // an "active" incident with no activity for this long is treated as stale
  var LIVE_MS = 60 * 1000;         // a position newer than this counts as a live signal
  var POLL_MS = 5000;
  var MODULES = {
    1: "Account", 2: "Contacts", 3: "SOS", 4: "Location", 8: "Live sharing", 9: "Assistant", 12: "Reports",
    13: "Safety circle", 14: "Notifications", 17: "Evidence", 18: "Monitoring", 19: "Journey", 20: "Admin",
    21: "Watchdog", 22: "Face", 23: "Profile", 24: "Privacy"
  };
  var TABS = ["overview", "incidents", "response", "analytics", "hotspots", "contacts", "users", "health", "logs"];
  var PANELS = { response: 1, analytics: 1, hotspots: 1, contacts: 1, health: 1 };

  // ---------- Sentry (errors only; never tokens, photo links or user data) ----------
  function meta(name) {
    var el = document.querySelector('meta[name="' + name + '"]');
    var v = el ? el.getAttribute("content") : "";
    return v && v.indexOf("__") !== 0 ? v : "";
  }
  var dsn = meta("sentry-dsn");
  if (dsn && window.Sentry) {
    window.Sentry.init({
      dsn: dsn,
      environment: meta("sentry-env") || "production",
      sendDefaultPii: false,
      tracesSampleRate: 0,
      beforeBreadcrumb: function (crumb) {
        // Fetch/XHR breadcrumbs carry URLs; presigned photo links must never leave the browser.
        return crumb.category === "fetch" || crumb.category === "xhr" ? null : crumb;
      },
      beforeSend: function (event) {
        if (event.request) { delete event.request.headers; delete event.request.cookies; delete event.request.data; }
        if (event.request && event.request.url) { event.request.url = event.request.url.split("?")[0]; }
        return event;
      }
    });
    window.Sentry.setTag("app", "admin-web");
  }
  function report(err) {
    if (window.Sentry && dsn) { window.Sentry.captureException(err); }
  }

  // ---------- helpers ----------
  function $(id) { return document.getElementById(id); }
  function el(tag, text, cls) {
    var n = document.createElement(tag);
    if (text != null) { n.textContent = String(text); }
    if (cls) { n.className = cls; }
    return n;
  }
  function clear(node) { while (node.firstChild) { node.removeChild(node.firstChild); } }
  function fmt(iso) {
    if (!iso) { return "—"; }
    var d = new Date(iso);
    return isNaN(d) ? "—" : d.toLocaleString();
  }
  function clock(ms) { return new Date(ms).toLocaleTimeString(); }
  /* 5 -> "just now", 75 -> "1 min", 8040 -> "2 h 14 min", 200000 -> "2 d 7 h". */
  function humanAge(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    if (sec < 10) { return "just now"; }
    if (sec < 60) { return sec + " s"; }
    var m = Math.floor(sec / 60);
    if (m < 60) { return m + " min"; }
    var h = Math.floor(m / 60);
    if (h < 24) { return h + " h" + (m % 60 ? " " + (m % 60) + " min" : ""); }
    var d = Math.floor(h / 24);
    return d + " d" + (h % 24 ? " " + (h % 24) + " h" : "");
  }
  function ago(sec) { var a = humanAge(sec); return a === "just now" ? a : a + " ago"; }
  function setError(msg) { $("appError").textContent = msg || ""; }
  var toastTimer = null;
  function toast(msg) {
    var t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    if (toastTimer) { clearTimeout(toastTimer); }
    toastTimer = setTimeout(function () { t.hidden = true; }, 5000);
  }

  // ---------- theme (system by default, manual override remembered) ----------
  function currentTheme() {
    var t = document.documentElement.getAttribute("data-theme");
    if (t) { return t; }
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  try {
    var savedTheme = localStorage.getItem(THEME_KEY);
    if (savedTheme === "light" || savedTheme === "dark") { document.documentElement.setAttribute("data-theme", savedTheme); }
  } catch (e) { /* storage unavailable */ }
  $("themeToggle").addEventListener("click", function () {
    var next = currentTheme() === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* ignore */ }
  });

  var token = null;
  var expiresAt = 0; // epoch seconds
  var expiryTimer = null;
  try {
    token = sessionStorage.getItem(TOKEN_KEY);
    expiresAt = parseInt(sessionStorage.getItem(EXP_KEY), 10) || 0;
  } catch (e) { token = null; }
  if (token && expiresAt && expiresAt * 1000 <= Date.now()) { token = null; expiresAt = 0; }

  function api(path, opts) {
    opts = opts || {};
    var headers = { Accept: "application/json" };
    if (opts.body) { headers["Content-Type"] = "application/json"; }
    if (token) { headers.Authorization = "Bearer " + token; }
    return fetch(API + path, {
      method: opts.method || "GET", headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: "no-store", credentials: "omit"
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var detail = data && data.detail;
          if (detail && typeof detail !== "string") { detail = Array.isArray(detail) && detail[0] && detail[0].msg ? detail[0].msg : null; }
          var e = new Error(detail || ("Request failed (" + res.status + ")"));
          e.status = res.status;
          e.retryAfter = parseInt(res.headers.get("Retry-After"), 10) || 0;
          throw e;
        }
        return data;
      });
    }, function (netErr) {
      var e = new Error("Network error: the server could not be reached.");
      e.status = 0;
      e.network = true;
      e.cause = netErr;
      throw e;
    });
  }

  function friendly(err) {
    if (err.network) { return "Cannot reach the server. Check your connection and try again."; }
    return err.message || "Something went wrong";
  }
  function guard(promise) {
    return promise.catch(function (err) {
      if (err.status === 401) { expireSession(); return; }
      if (err.status === 403) { setError("This account does not have admin access."); return; }
      setError(friendly(err));
      if (!err.status || err.status >= 500) { report(err); }
    });
  }

  // ---------- auth ----------
  function showApp(on) {
    $("login").hidden = on;
    $("app").hidden = !on;
    $("who").hidden = !on;
    if (!on) { $("connBanner").hidden = true; }
  }
  function signOut() {
    token = null;
    expiresAt = 0;
    if (expiryTimer) { clearInterval(expiryTimer); expiryTimer = null; }
    if (sosTimer) { clearInterval(sosTimer); sosTimer = null; }
    closePanels();
    $("sessionInfo").textContent = "";
    try { sessionStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(EXP_KEY); } catch (e) { /* ignore */ }
    showApp(false);
  }
  function expireSession() {
    signOut();
    $("loginError").textContent = "Your session has expired. Please sign in again.";
  }
  function startSession(accessToken, exp) {
    token = accessToken;
    expiresAt = exp;
    try {
      sessionStorage.setItem(TOKEN_KEY, token);
      sessionStorage.setItem(EXP_KEY, String(exp));
    } catch (e) { /* ignore */ }
    if (expiryTimer) { clearInterval(expiryTimer); }
    expiryTimer = setInterval(tickSession, 15000);
    tickSession();
  }
  function tickSession() {
    var left = expiresAt - Math.floor(Date.now() / 1000);
    if (left <= 0) { expireSession(); return; }
    $("sessionInfo").textContent = "Session ends in " + Math.ceil(left / 60) + " min";
  }

  var lockTimer = null;
  function lockLogin(seconds) {
    var btn = $("loginBtn");
    if (lockTimer) { clearInterval(lockTimer); }
    var until = Date.now() + seconds * 1000;
    btn.disabled = true;
    function tick() {
      var left = Math.ceil((until - Date.now()) / 1000);
      if (left <= 0) {
        clearInterval(lockTimer); lockTimer = null; btn.disabled = false; btn.textContent = "Sign in";
        $("loginError").textContent = "";
        return;
      }
      btn.textContent = "Try again in " + humanAge(left);
      $("loginError").textContent = "Too many attempts. Please wait " + humanAge(left) + " before trying again.";
    }
    tick();
    lockTimer = setInterval(tick, 1000);
  }
  function loginMessage(err) {
    if (err.status === 401) { return "Invalid credentials. Check your email or phone and password."; }
    if (err.status === 403) { return "This account does not have admin access."; }
    if (err.status === 400 || err.status === 422) { return err.message || "Enter your email or phone and your password."; }
    if (err.status === 429) { return "Too many attempts."; }
    return "Service temporarily unavailable, try again in a moment.";
  }

  $("loginForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var btn = $("loginBtn");
    var ident = $("identifier").value.trim();
    if (!ident || !$("password").value) {
      $("loginError").textContent = "Enter your email or phone and your password.";
      return;
    }
    btn.disabled = true;
    $("loginError").textContent = "";
    var locked = false;
    api("/admin/auth/login", { method: "POST", body: { identifier: ident, password: $("password").value } })
      .then(function (data) {
        startSession(data.access_token, data.expires_at);
        $("password").value = "";
        return start();
      })
      .catch(function (err) {
        signOut();
        if (err.status === 429) {
          locked = true;
          lockLogin(err.retryAfter > 0 ? err.retryAfter : 60);
        } else {
          $("loginError").textContent = loginMessage(err);
        }
        if (!err.status || err.status >= 500) { report(err); }
      })
      .then(function () { if (!locked) { btn.disabled = false; } });
  });
  $("pwToggle").addEventListener("click", function () {
    var pw = $("password"), show = pw.type === "password";
    pw.type = show ? "text" : "password";
    this.textContent = show ? "Hide" : "Show";
    this.setAttribute("aria-pressed", show ? "true" : "false");
  });
  $("logout").addEventListener("click", signOut);

  // ---------- table + small builders ----------
  function table(node, headers, rows, emptyText) {
    clear(node);
    var thead = el("thead"), hr = el("tr");
    headers.forEach(function (h) { var th = el("th", h); th.scope = "col"; hr.appendChild(th); });
    thead.appendChild(hr);
    node.appendChild(thead);
    var tb = el("tbody");
    if (!rows.length) {
      var tr = el("tr"), td = el("td", emptyText || "Nothing to show", "empty"); td.colSpan = headers.length;
      tr.appendChild(td); tb.appendChild(tr);
    }
    rows.forEach(function (cells) {
      var tr2 = el("tr");
      cells.forEach(function (c) {
        var td2 = el("td");
        if (c instanceof Node) { td2.appendChild(c); } else { td2.textContent = c == null || c === "" ? "—" : String(c); }
        tr2.appendChild(td2);
      });
      tb.appendChild(tr2);
    });
    node.appendChild(tb);
  }
  function pill(text, kind) { return el("span", text, "pill" + (kind ? " " + kind : "")); }
  function tile(value, label) {
    var t = el("div", null, "tile");
    t.appendChild(el("div", value == null ? "—" : value, "n"));
    t.appendChild(el("div", label, "l"));
    return t;
  }
  function errorState(err, retry) {
    var box = el("div", null, "state error");
    box.setAttribute("role", "alert");
    box.appendChild(el("strong", "Could not load this section"));
    box.appendChild(el("span", friendly(err)));
    if (retry) {
      var b = el("button", "Try again", "btn ghost small");
      b.type = "button";
      b.addEventListener("click", retry);
      box.appendChild(b);
    }
    return box;
  }
  /* Load JSON into a host with skeleton / error / retry states. render(data) fills the host. */
  function loadInto(host, path, render) {
    clear(host);
    host.appendChild(el("div", null, "skeleton"));
    return api(path).then(function (data) {
      clear(host);
      render(data || {});
    }).catch(function (err) {
      if (err.status === 401) { expireSession(); return; }
      clear(host);
      host.appendChild(errorState(err, function () { loadInto(host, path, render); }));
      if (!err.status || err.status >= 500) { report(err); }
    });
  }

  // ---------- tabs ----------
  var loaded = {};
  var openPanel = null;
  function closePanels() {
    var P = window.AegisAdminPanels || {};
    Object.keys(PANELS).forEach(function (k) { if (P[k] && P[k].close) { P[k].close(); } });
    openPanel = null;
  }
  var ctx = { el: el, clear: clear, fmt: fmt, pill: pill, api: api, guard: guard, table: table, tile: tile, load: loadInto, toast: toast, humanAge: humanAge };
  function openTab(name, focus) {
    TABS.forEach(function (t) { $("view-" + t).hidden = t !== name; });
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (b) {
      var on = b.getAttribute("data-tab") === name;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
      b.tabIndex = on ? 0 : -1;
      if (on && focus) { b.focus(); }
    });
    setError("");
    if (openPanel && openPanel !== name) { var P0 = window.AegisAdminPanels || {}; if (P0[openPanel] && P0[openPanel].close) { P0[openPanel].close(); } openPanel = null; }
    if (PANELS[name]) { openPanelTab(name); return; }
    if (!loaded[name]) { loaded[name] = true; loadTab(name); }
  }
  function openPanelTab(name) {
    var P = window.AegisAdminPanels || {}, host = $("panel-" + name);
    openPanel = name;
    if (!P[name]) {
      clear(host);
      host.appendChild(errorState(new Error("This panel script did not load."), function () { openPanelTab(name); }));
      return;
    }
    try { P[name].open(host, ctx); } catch (e) { clear(host); host.appendChild(errorState(e, function () { openPanelTab(name); })); report(e); }
  }
  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (b) {
    b.addEventListener("click", function () { openTab(b.getAttribute("data-tab")); });
    b.addEventListener("keydown", function (e) {
      var i = TABS.indexOf(b.getAttribute("data-tab")), n = null;
      if (e.key === "ArrowRight") { n = (i + 1) % TABS.length; } else if (e.key === "ArrowLeft") { n = (i + TABS.length - 1) % TABS.length; }
      else if (e.key === "Home") { n = 0; } else if (e.key === "End") { n = TABS.length - 1; }
      if (n != null) { e.preventDefault(); openTab(TABS[n], true); }
    });
  });
  function loadTab(name) {
    if (name === "overview") { loadOverview(); }
    if (name === "incidents") { loadIncidents(); }
    if (name === "users") { loadUsers(); }
    if (name === "logs") { loadLogs(); }
  }

  // ---------- overview ----------
  var TILES = [
    ["total_users", "Users"], ["active_users_7d", "Active (7d)"], ["active_incidents", "Active incidents"],
    ["incidents_24h", "Incidents (24h)"], ["active_journeys", "Active journeys"], ["notifications_24h", "Notifications (24h)"]
  ];
  function loadOverview() {
    guard(api("/admin/overview").then(function (data) {
      var o = data.overview || {};
      var host = $("tiles");
      clear(host);
      TILES.forEach(function (t) { host.appendChild(tile(o[t[0]], t[1])); });
    }));
    guard(api("/admin/health").then(function (data) {
      var p = $("healthPill");
      p.textContent = data.status === "ok" ? "All systems normal" : "Degraded";
      p.className = "pill " + (data.status === "ok" ? "ok" : "bad");
    }));
  }

  // ---------- incidents + time-boxed photos ----------
  function closeIncident(id, label) {
    return askReason({ title: "Close incident " + String(id).slice(0, 8), text: "Close this incident" + (label ? " for " + label : "") +
      "? Only do this once you have confirmed the person is safe or the alert was abandoned. The action is logged.",
      ok: "Close incident", required: false, danger: true })
      .then(function (reason) {
        if (reason === null) { return false; }
        return api("/admin/incidents/" + encodeURIComponent(id) + "/close", { method: "POST", body: reason ? { reason: reason } : {} })
          .then(function () { toast("Incident closed."); return true; })
          .catch(function (err) {
            if (err.status === 401) { expireSession(); return false; }
            if (err.status === 404 || err.status === 405) { toast("Closing incidents is not available on this server yet."); }
            else { toast("Could not close the incident: " + friendly(err)); }
            return false;
          });
      });
  }
  function loadIncidents() {
    var status = $("incidentStatus").value;
    guard(api("/admin/incidents" + (status ? "?status=" + encodeURIComponent(status) : "")).then(function (data) {
      var rows = (data.incidents || []).map(function (i) {
        var actions = el("div", null, "actions");
        var tl = el("button", "Timeline", "btn ghost small");
        tl.type = "button";
        tl.addEventListener("click", function () {
          if (window.AegisAdminTimeline) { window.AegisAdminTimeline.open(i.id, api, ctx); }
        });
        var ph = el("button", "Photos", "btn ghost small");
        ph.type = "button";
        ph.addEventListener("click", function () { openPhotos(i.id); });
        actions.appendChild(tl);
        actions.appendChild(ph);
        if (i.status === "active") {
          var cl = el("button", "Close", "btn ghost small");
          cl.type = "button";
          cl.addEventListener("click", function () { closeIncident(i.id).then(function (ok) { if (ok) { loadIncidents(); pollSos(); } }); });
          actions.appendChild(cl);
        }
        var kind = i.status === "active" ? "bad" : i.status === "resolved" ? "ok" : "";
        return [String(i.id).slice(0, 8), pill(i.status, kind), i.severity, fmt(i.started_at),
          i.lat != null ? i.lat + ", " + i.lng : "—", actions];
      });
      table($("incidentTable"), ["Incident", "Status", "Severity", "Started", "Location", ""], rows, "No incidents match this filter.");
    }));
  }
  $("incidentStatus").addEventListener("change", loadIncidents);
  $("refreshIncidents").addEventListener("click", loadIncidents);
  $("closePhotos").addEventListener("click", function () { $("photoPanel").hidden = true; clear($("photoGrid")); });

  function openPhotos(incidentId) {
    var panel = $("photoPanel");
    panel.hidden = false;
    clear($("photoGrid"));
    $("photoTitle").textContent = "Emergency photos";
    $("photoMsg").textContent = "Checking for an active emergency window…";
    panel.scrollIntoView({ block: "nearest" });
    api("/admin/incidents/" + encodeURIComponent(incidentId) + "/photos")
      .then(function (data) {
        var photos = data.photos || [];
        $("photoMsg").textContent = photos.length
          ? "Window closes at " + fmt(data.expires_at) + ". This view has been logged to the user."
          : "Window is open until " + fmt(data.expires_at) + " but no photos have been uploaded yet.";
        photos.forEach(function (p) {
          var img = document.createElement("img");
          img.alt = "Emergency photo taken " + fmt(p.taken_at);
          img.referrerPolicy = "no-referrer";
          img.src = p.url;
          $("photoGrid").appendChild(img);
        });
      })
      .catch(function (err) {
        if (err.status === 403) {
          $("photoMsg").textContent = "No active emergency window for this incident. Photos are only available when the monitor escalates a journey to SOS, and only for 15 minutes.";
        } else if (err.status === 401) { expireSession(); } else {
          $("photoMsg").textContent = friendly(err) || "Could not load photos";
          if (!err.status || err.status >= 500) { report(err); }
        }
      });
  }

  // ---------- reason dialog (suspend / close) ----------
  function askReason(o) {
    var dlg = $("reasonDialog");
    if (!dlg || typeof dlg.showModal !== "function") {
      var r = window.prompt(o.text + (o.required ? " Reason:" : " Reason (optional):"), "");
      if (r === null) { return Promise.resolve(null); }
      r = r.trim();
      return Promise.resolve(o.required && r.length < 3 ? null : r);
    }
    $("reasonTitle").textContent = o.title;
    $("reasonText").textContent = o.text;
    $("reasonInput").value = "";
    $("reasonInput").required = !!o.required;
    $("reasonError").textContent = "";
    $("reasonOk").textContent = o.ok;
    $("reasonOk").className = "btn " + (o.danger ? "danger" : "primary");
    return new Promise(function (resolve) {
      function onOk(ev) {
        if (o.required && $("reasonInput").value.trim().length < 3) {
          ev.preventDefault();
          $("reasonError").textContent = "Enter a reason of at least 3 characters.";
          $("reasonInput").focus();
        }
      }
      function onClose() {
        $("reasonOk").removeEventListener("click", onOk);
        dlg.removeEventListener("close", onClose);
        resolve(dlg.returnValue === "ok" ? $("reasonInput").value.trim() : null);
      }
      $("reasonOk").addEventListener("click", onOk);
      dlg.addEventListener("close", onClose);
      dlg.returnValue = "cancel";
      dlg.showModal();
      $("reasonInput").focus();
    });
  }

  // ---------- users ----------
  var USER_PAGE = 25, userOffset = 0, userTotal = 0;
  function loadUsers(reset) {
    if (reset) { userOffset = 0; }
    var qs = ["limit=" + USER_PAGE, "offset=" + userOffset];
    var q = $("userSearch").value.trim(), st = $("userStatus").value;
    if (q) { qs.push("q=" + encodeURIComponent(q)); }
    if (st) { qs.push("status=" + encodeURIComponent(st)); }
    guard(api("/admin/users?" + qs.join("&")).then(function (data) {
      var users = data.users || [];
      userTotal = data.total != null ? data.total : userOffset + users.length;
      var rows = users.map(function (u) {
        var suspended = u.status === "suspended";
        var btn = el("button", suspended ? "Reactivate" : "Suspend", "btn ghost small");
        btn.type = "button";
        btn.addEventListener("click", function () {
          var name = u.full_name || "this user";
          var go = suspended
            ? Promise.resolve("")
            : askReason({ title: "Suspend account", text: "Suspend " + name + "? They will be signed out and unable to use the app until reactivated.", ok: "Suspend", required: true, danger: true });
          go.then(function (reason) {
            if (reason === null) { return; }
            var body = { status: suspended ? "active" : "suspended" };
            if (reason) { body.reason = reason; }
            guard(api("/admin/users/" + encodeURIComponent(u.id), { method: "PATCH", body: body })
              .then(function () { toast(suspended ? "Account reactivated." : "Account suspended."); loadUsers(); }));
          });
        });
        var nameCell = el("span", u.full_name || "—");
        if (u.is_admin) { nameCell.appendChild(document.createTextNode(" ")); nameCell.appendChild(pill("Admin", "warn")); }
        return [nameCell, u.phone || "—", pill(u.status, suspended ? "bad" : "ok"), fmt(u.created_at), fmt(u.last_active_at), btn];
      });
      table($("userTable"), ["Name", "Phone (masked)", "Status", "Joined", "Last active", ""], rows, "No users found.");
      var from = users.length ? userOffset + 1 : 0;
      $("usersPage").textContent = users.length ? from + "–" + (userOffset + users.length) + " of " + userTotal : "0 users";
      $("usersPrev").disabled = userOffset <= 0;
      $("usersNext").disabled = data.has_more === false || userOffset + users.length >= userTotal;
    }));
  }
  $("searchUsers").addEventListener("click", function () { loadUsers(true); });
  $("userStatus").addEventListener("change", function () { loadUsers(true); });
  $("userSearch").addEventListener("keydown", function (e) { if (e.key === "Enter") { loadUsers(true); } });
  $("usersPrev").addEventListener("click", function () { userOffset = Math.max(0, userOffset - USER_PAGE); loadUsers(); });
  $("usersNext").addEventListener("click", function () { userOffset += USER_PAGE; loadUsers(); });

  // ---------- logs ----------
  (function fillModules() {
    var sel = $("logModule");
    Object.keys(MODULES).forEach(function (k) {
      var o = el("option", MODULES[k]); o.value = k; sel.appendChild(o);
    });
  })();
  function loadLogs() {
    var qs = [];
    if ($("logModule").value) { qs.push("module=" + encodeURIComponent($("logModule").value)); }
    if ($("logLevel").value) { qs.push("level=" + encodeURIComponent($("logLevel").value)); }
    guard(api("/admin/logs" + (qs.length ? "?" + qs.join("&") : "")).then(function (data) {
      var rows = (data.logs || []).map(function (l) {
        var kind = l.level === "ERROR" ? "bad" : l.level === "WARN" ? "warn" : "";
        return [fmt(l.created_at), MODULES[l.module] || l.module, pill(l.level, kind), l.event,
          l.user_id ? String(l.user_id).slice(0, 8) : "—"];
      });
      table($("logTable"), ["Time", "Module", "Level", "Event", "User"], rows, "No log entries match.");
    }));
  }
  $("refreshLogs").addEventListener("click", loadLogs);
  $("logModule").addEventListener("change", loadLogs);
  $("logLevel").addEventListener("change", loadLogs);

  // ---------- live SOS board: ONE map, people grouped, stale incidents collapsed ----------
  var sosTimer = null, sosMap = null, sosLayer = null, sosMarkers = {}, sosLive = {}, sosSelected = null;
  var lastAlerts = [], lastOk = 0, fitKey = "", polling = false, pollCount = 0;

  function ensureMap() {
    if (sosMap || !window.L) { return; }
    sosMap = L.map("sosMap", { scrollWheelZoom: true }).setView([20.59, 78.96], 5);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap" }).addTo(sosMap);
    sosLayer = L.layerGroup().addTo(sosMap);
  }
  // Latest position comes from the public live relay (the phone posts a fix every few seconds).
  function livePos(a) {
    var id = encodeURIComponent(a.incident_id);
    return fetch(API + "/tracking/live/" + id, { cache: "no-store", credentials: "omit" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (d && typeof d.lat === "number" && typeof d.lng === "number") {
          sosLive[a.incident_id] = { lat: d.lat, lng: d.lng, at: Number(d.updatedAt) || null };
        }
      }).catch(function () { /* keep the last known position */ });
  }
  function posOf(a) {
    var l = sosLive[a.incident_id];
    if (l) { return l; }
    return a.lat != null && a.lng != null ? { lat: a.lat, lng: a.lng, at: null } : null;
  }
  function parseMs(v) { var t = v ? Date.parse(v) : NaN; return isNaN(t) ? null : t; }

  /* View model for one alert. `live` only when a fresh position is arriving; ACTIVE alone never means live. */
  function describe(a, now, receivedAt) {
    var pos = posOf(a);
    var age = a.age_seconds != null ? a.age_seconds : a.active_seconds;
    var started = parseMs(a.started_at) || (receivedAt - (Number(age) || 0) * 1000);
    var activity = Math.max(started, parseMs(a.last_activity_at) || 0, pos && pos.at ? pos.at : 0);
    var signalAge = pos && pos.at ? now - pos.at : null;
    var stale;
    if (signalAge != null && signalAge <= STALE_MS) { stale = false; }
    else if (typeof a.stale === "boolean") { stale = a.stale; }
    else { stale = now - activity > STALE_MS; }
    var state = stale ? "stale" : (signalAge != null && signalAge <= LIVE_MS ? "live" : "nosignal");
    return { a: a, pos: pos, started: started, activity: activity, signalAge: signalAge, stale: stale, state: state };
  }
  function groupByUser(items) {
    var map = {}, order = [];
    items.forEach(function (v) {
      var u = v.a.user || {};
      var key = u.id || u.phone || ("inc:" + v.a.incident_id);
      if (!map[key]) { map[key] = { user: u, items: [], newest: 0 }; order.push(key); }
      map[key].items.push(v);
      map[key].newest = Math.max(map[key].newest, v.started);
    });
    var groups = order.map(function (k) { return map[k]; });
    groups.forEach(function (g) { g.items.sort(function (x, y) { return y.started - x.started; }); });
    groups.sort(function (x, y) { return y.newest - x.newest; });
    return groups;
  }
  function contactChip(c) {
    var chip = el("span", null, "chip" + (c.primary ? " primary" : ""));
    var label = c.phone ? el("a", c.name || "Contact") : el("span", c.name || "Contact");
    if (c.phone) { label.href = "tel:" + String(c.phone).replace(/[^+\d]/g, ""); label.title = "Call " + c.phone; label.addEventListener("click", function (e) { e.stopPropagation(); }); }
    chip.appendChild(label);
    if (c.relationship) { chip.appendChild(el("span", c.relationship, "rel")); }
    if (c.primary) { chip.appendChild(el("span", "Primary", "pri")); }
    return chip;
  }
  function renderIncident(v, now) {
    var a = v.a;
    var row = el("div", null, "inc" + (v.stale ? " is-stale" : ""));
    row.setAttribute("data-id", a.incident_id);
    row.addEventListener("click", function () { selectSos(a.incident_id); });
    var top = el("div", null, "inc-top");
    if (v.state === "live") { top.appendChild(pill("LIVE", "bad live")); }
    else if (v.state === "nosignal") { top.appendChild(pill("NO SIGNAL", "warn")); }
    else { top.appendChild(pill("STALE", "mute")); }
    top.appendChild(el("span", (a.trigger || "SOS") + " · started " + ago((now - v.started) / 1000)));
    row.appendChild(top);
    var sig;
    if (v.pos && v.pos.at) { sig = "Last location " + ago((now - v.pos.at) / 1000); }
    else if (v.pos) { sig = "Only the first location fix is known"; }
    else { sig = "No location yet"; }
    row.appendChild(el("div", sig + " · last activity " + ago((now - v.activity) / 1000), "inc-meta"));
    var acts = el("div", null, "inc-actions");
    if (v.pos) {
      var loc = el("button", "Locate", "btn ghost small");
      loc.type = "button";
      loc.addEventListener("click", function (e) { e.stopPropagation(); selectSos(a.incident_id, true); });
      acts.appendChild(loc);
      var link = el("a", "Open in Maps", "btn ghost small");
      link.href = "https://maps.google.com/?q=" + encodeURIComponent(v.pos.lat + "," + v.pos.lng);
      link.target = "_blank"; link.rel = "noopener noreferrer";
      link.addEventListener("click", function (e) { e.stopPropagation(); });
      acts.appendChild(link);
    }
    if (v.stale) {
      var close = el("button", "Close incident", "btn danger small");
      close.type = "button";
      close.addEventListener("click", function (e) {
        e.stopPropagation();
        closeIncident(a.incident_id, (a.user && a.user.full_name) || "").then(function (ok) { if (ok) { pollSos(); } });
      });
      acts.appendChild(close);
    }
    if (acts.children.length) { row.appendChild(acts); }
    return row;
  }
  function renderGroups(host, groups, now) {
    clear(host);
    groups.forEach(function (g) {
      var card = el("div", null, "sos-user");
      card.setAttribute("data-ids", g.items.map(function (v) { return v.a.incident_id; }).join(","));
      var head = el("header");
      head.appendChild(el("span", g.user.full_name || "Unknown user", "who-name"));
      if (g.user.phone) {
        var tel = el("a", g.user.phone, "tel");
        tel.href = "tel:" + String(g.user.phone).replace(/[^+\d]/g, "");
        head.appendChild(tel);
      } else { head.appendChild(el("span", "no phone", "muted small")); }
      card.appendChild(head);
      var contacts = null;
      g.items.forEach(function (v) { if (!contacts && v.a.contacts && v.a.contacts.length) { contacts = v.a.contacts; } });
      if (contacts) {
        var chips = el("div", null, "chips");
        chips.setAttribute("aria-label", "Emergency contacts");
        contacts.forEach(function (c) { chips.appendChild(contactChip(c)); });
        card.appendChild(chips);
      }
      g.items.forEach(function (v) { card.appendChild(renderIncident(v, now)); });
      host.appendChild(card);
    });
    markSelected();
  }
  function markSelected() {
    Array.prototype.forEach.call(document.querySelectorAll(".sos-user"), function (c) {
      var ids = (c.getAttribute("data-ids") || "").split(",");
      c.classList.toggle("sel", sosSelected != null && ids.indexOf(sosSelected) !== -1);
    });
  }
  function updateMarkers(views) {
    if (!sosMap) { return; }
    var seen = {}, fresh = [];
    views.forEach(function (v) {
      var id = v.a.incident_id;
      if (!v.pos) { return; }
      seen[id] = true;
      var color = v.state === "live" ? "#c4162f" : v.state === "nosignal" ? "#d68a00" : "#6b7280";
      var style = { radius: v.stale ? 7 : 10, color: "#ffffff", weight: 2, fillColor: color, fillOpacity: v.stale ? 0.7 : 1 };
      var m = sosMarkers[id];
      var name = (v.a.user && v.a.user.full_name) || "Unknown user";
      if (!m) {
        m = L.circleMarker([v.pos.lat, v.pos.lng], style).addTo(sosLayer);
        m.on("click", function () { selectSos(id); });
        m.bindTooltip(name, { direction: "top", offset: [0, -8] });
        sosMarkers[id] = m;
      } else { m.setLatLng([v.pos.lat, v.pos.lng]); m.setStyle(style); m.setTooltipContent(name); }
      if (!v.stale) { fresh.push([v.pos.lat, v.pos.lng]); }
    });
    Object.keys(sosMarkers).forEach(function (id) {
      if (!seen[id]) { sosLayer.removeLayer(sosMarkers[id]); delete sosMarkers[id]; delete sosLive[id]; }
    });
    var key = views.filter(function (v) { return v.pos && !v.stale; }).map(function (v) { return v.a.incident_id; }).sort().join("|");
    if (key !== fitKey && fresh.length) {
      fitKey = key;
      sosMap.invalidateSize();
      if (fresh.length === 1) { sosMap.setView(fresh[0], 16); } else { sosMap.fitBounds(fresh, { padding: [40, 40], maxZoom: 16 }); }
    } else if (!fresh.length) { fitKey = ""; }
  }
  function renderSosAlerts(alerts, receivedAt) {
    var now = Date.now();
    var views = alerts.map(function (a) { return describe(a, now, receivedAt); });
    var fresh = views.filter(function (v) { return !v.stale; });
    var stale = views.filter(function (v) { return v.stale; });
    $("sosEmpty").hidden = views.length > 0;
    $("sosBody").hidden = views.length === 0;
    var cnt = $("sosCount");
    cnt.hidden = fresh.length === 0;
    cnt.textContent = fresh.length + " active";
    $("sosBoard").classList.toggle("quiet", fresh.length === 0);
    if (views.length) { ensureMap(); }
    var list = $("sosList");
    if (fresh.length) { renderGroups(list, groupByUser(fresh), now); }
    else { clear(list); var none = el("div", null, "state ok"); none.appendChild(el("strong", "No live SOS alerts")); none.appendChild(el("span", "Only stale incidents remain; see below.")); list.appendChild(none); }
    var box = $("sosStale");
    box.hidden = stale.length === 0;
    if (stale.length) {
      $("sosStaleSummary").textContent = "Stale / possibly stuck (" + stale.length + ")";
      renderGroups($("sosStaleList"), groupByUser(stale), now);
    }
    markSelected();
    updateMarkers(views);
    $("sosUpdated").textContent = "Updated " + clock(lastOk);
  }
  function selectSos(id, zoom) {
    sosSelected = id;
    markSelected();
    var m = sosMarkers[id];
    if (sosMap && m) { sosMap.setView(m.getLatLng(), zoom ? 18 : Math.max(sosMap.getZoom(), 16)); }
  }
  function setConn(ok) {
    var b = $("connBanner");
    if (ok) { b.hidden = true; return; }
    b.textContent = "Connection problem — retrying…" + (lastOk ? " Showing the last data received at " + clock(lastOk) + "." : "");
    b.hidden = false;
  }
  function pollSos() {
    if (polling || !token) { return Promise.resolve(); }
    polling = true;
    return api("/admin/sos-alerts?include_stale=true").then(function (d) {
      var alerts = d.alerts || [];
      var receivedAt = Date.now();
      pollCount += 1;
      // Fixes come from the live relay. Alerts the server flags stale are skipped; ones only old by our own
      // clock are re-checked every 6th poll so a revived signal is still noticed without 10 fetches per cycle.
      return Promise.all(alerts.slice(0, 40).map(function (a) {
        if (typeof a.stale === "boolean") { return a.stale ? null : livePos(a); }
        var old = receivedAt - (parseMs(a.started_at) || receivedAt) > STALE_MS;
        return !old || pollCount % 6 === 1 ? livePos(a) : null;
      })).then(function () {
        lastAlerts = alerts; lastOk = Date.now();
        setConn(true);
        renderSosAlerts(lastAlerts, receivedAt);
      });
    }).catch(function (err) {
      if (err.status === 401 || err.status === 403) { expireSession(); return; }
      setConn(false);
      if (!err.status || err.status >= 500) { report(err); }
    }).then(function () { polling = false; });
  }
  function startSosPolling() {
    if (sosTimer) { clearInterval(sosTimer); }
    pollSos();
    sosTimer = setInterval(pollSos, POLL_MS);
  }

  // ---------- boot ----------
  function start() {
    // Validate the admin session before revealing anything.
    return api("/admin/auth/me").then(function (me) {
      if (me.expires_at) { expiresAt = me.expires_at; }
      tickSession();
      showApp(true);
      loaded = { overview: true };
      openTab("overview");
      loadOverview();
      startSosPolling();
    });
  }
  if (token) {
    expiryTimer = setInterval(tickSession, 15000);
    start().catch(function (err) {
      signOut();
      if (err && err.status !== 401 && err.status !== 403) {
        $("loginError").textContent = "Service temporarily unavailable, try again in a moment.";
      }
    });
  }
})();
