/* Aegis admin console. No framework; all data is written to the page as text, never as markup. */
(function () {
  "use strict";

  var API = "/api/v1";
  var TOKEN_KEY = "aegis.admin.token";
  var EXP_KEY = "aegis.admin.expires";
  var MODULES = {
    1: "Account", 2: "Contacts", 3: "SOS", 4: "Location", 8: "Live sharing", 9: "Assistant", 12: "Reports",
    13: "Safety circle", 14: "Notifications", 17: "Evidence", 18: "Monitoring", 19: "Journey", 20: "Admin",
    21: "Watchdog", 22: "Face", 23: "Profile", 24: "Privacy"
  };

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
  function setError(msg) { $("appError").textContent = msg || ""; }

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
          var e = new Error((data && data.detail) || ("Request failed (" + res.status + ")"));
          e.status = res.status;
          throw e;
        }
        return data;
      });
    });
  }

  function guard(promise) {
    return promise.catch(function (err) {
      if (err.status === 401) { expireSession(); return; }
      if (err.status === 403) { setError("This account does not have admin access."); return; }
      setError(err.message || "Something went wrong");
      if (!err.status || err.status >= 500) { report(err); }
    });
  }

  // ---------- auth ----------
  function showApp(on) {
    $("login").hidden = on;
    $("app").hidden = !on;
    $("who").hidden = !on;
  }
  function signOut() {
    token = null;
    expiresAt = 0;
    if (expiryTimer) { clearInterval(expiryTimer); expiryTimer = null; }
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
    var mins = Math.ceil(left / 60);
    $("sessionInfo").textContent = "Session ends in " + mins + " min";
  }

  $("loginForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var btn = $("loginBtn");
    btn.disabled = true;
    $("loginError").textContent = "";
    api("/admin/auth/login", { method: "POST", body: { identifier: $("identifier").value.trim(), password: $("password").value } })
      .then(function (data) {
        startSession(data.access_token, data.expires_at);
        $("password").value = "";
        return start();
      })
      .catch(function (err) {
        signOut();
        $("loginError").textContent = err.status === 429 ? "Too many attempts. Try again later." : "Invalid credentials";
        if (err.status && err.status >= 500) { report(err); }
      })
      .then(function () { btn.disabled = false; });
  });
  $("logout").addEventListener("click", signOut);

  // ---------- tabs ----------
  var loaded = {};
  function openTab(name) {
    ["overview", "incidents", "users", "logs"].forEach(function (t) {
      $("view-" + t).hidden = t !== name;
    });
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (b) {
      b.classList.toggle("active", b.getAttribute("data-tab") === name);
    });
    setError("");
    if (!loaded[name]) { loaded[name] = true; loadTab(name); }
  }
  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (b) {
    b.addEventListener("click", function () { openTab(b.getAttribute("data-tab")); });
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
      TILES.forEach(function (t) {
        var tile = el("div", null, "tile");
        tile.appendChild(el("div", o[t[0]] == null ? "—" : o[t[0]], "n"));
        tile.appendChild(el("div", t[1], "l"));
        host.appendChild(tile);
      });
    }));
    guard(api("/admin/health").then(function (data) {
      var p = $("healthPill");
      p.textContent = data.status === "ok" ? "All systems normal" : "Degraded";
      p.className = "pill " + (data.status === "ok" ? "ok" : "bad");
    }));
  }

  // ---------- table builder ----------
  function table(node, headers, rows) {
    clear(node);
    var thead = el("thead"), hr = el("tr");
    headers.forEach(function (h) { hr.appendChild(el("th", h)); });
    thead.appendChild(hr);
    node.appendChild(thead);
    var tb = el("tbody");
    if (!rows.length) {
      var tr = el("tr"), td = el("td", "Nothing to show"); td.colSpan = headers.length; td.className = "muted";
      tr.appendChild(td); tb.appendChild(tr);
    }
    rows.forEach(function (cells) {
      var tr2 = el("tr");
      cells.forEach(function (c) {
        var td2 = el("td");
        if (c instanceof Node) { td2.appendChild(c); } else { td2.textContent = c == null ? "—" : String(c); }
        tr2.appendChild(td2);
      });
      tb.appendChild(tr2);
    });
    node.appendChild(tb);
  }
  function pill(text, kind) { return el("span", text, "pill" + (kind ? " " + kind : "")); }

  // ---------- incidents + time-boxed photos ----------
  function loadIncidents() {
    var status = $("incidentStatus").value;
    guard(api("/admin/incidents" + (status ? "?status=" + encodeURIComponent(status) : "")).then(function (data) {
      var rows = (data.incidents || []).map(function (i) {
        var btn = el("button", "Photos", "ghost small");
        btn.addEventListener("click", function () { openPhotos(i.id); });
        var tl = el("button", "Timeline", "ghost small");
        tl.addEventListener("click", function () {
          if (window.AegisAdminTimeline) {
            window.AegisAdminTimeline.open(i.id, api, { el: el, clear: clear, fmt: fmt, pill: pill });
          }
        });
        var actions = el("div");
        actions.appendChild(tl);
        actions.appendChild(btn);
        var kind = i.status === "active" ? "bad" : i.status === "resolved" ? "ok" : "";
        return [i.id.slice(0, 8), pill(i.status, kind), i.severity, fmt(i.started_at),
          i.lat != null ? i.lat + ", " + i.lng : "—", actions];
      });
      table($("incidentTable"), ["Incident", "Status", "Severity", "Started", "Location", ""], rows);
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
          $("photoMsg").textContent = err.message || "Could not load photos";
          if (!err.status || err.status >= 500) { report(err); }
        }
      });
  }

  // ---------- users ----------
  function loadUsers() {
    var q = $("userSearch").value.trim();
    guard(api("/admin/users" + (q ? "?q=" + encodeURIComponent(q) : "")).then(function (data) {
      var rows = (data.users || []).map(function (u) {
        var suspended = u.status === "suspended";
        var btn = el("button", suspended ? "Reactivate" : "Suspend", "ghost small");
        btn.addEventListener("click", function () {
          if (!suspended && !window.confirm("Suspend " + (u.full_name || "this user") + "?")) { return; }
          guard(api("/admin/users/" + encodeURIComponent(u.id), { method: "PATCH", body: { status: suspended ? "active" : "suspended" } })
            .then(loadUsers));
        });
        return [u.full_name || "—", u.phone || "—", pill(u.status, suspended ? "bad" : "ok"), fmt(u.created_at), btn];
      });
      table($("userTable"), ["Name", "Phone (masked)", "Status", "Joined", ""], rows);
    }));
  }
  $("searchUsers").addEventListener("click", loadUsers);
  $("userSearch").addEventListener("keydown", function (e) { if (e.key === "Enter") { loadUsers(); } });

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
      table($("logTable"), ["Time", "Module", "Level", "Event", "User"], rows);
    }));
  }
  $("refreshLogs").addEventListener("click", loadLogs);
  $("logModule").addEventListener("change", loadLogs);
  $("logLevel").addEventListener("change", loadLogs);

  // ---------- boot ----------
  function start() {
    // Validate the admin session before revealing anything.
    return api("/admin/auth/me").then(function (me) {
      if (me.expires_at) { expiresAt = me.expires_at; }
      tickSession();
      showApp(true);
      loaded = { overview: true };
      loadOverview();
    });
  }
  if (token) {
    expiryTimer = setInterval(tickSession, 15000);
    start().catch(function () { signOut(); });
  }
})();
