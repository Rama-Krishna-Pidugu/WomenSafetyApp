/* Redacted incident timeline for the safety-team console. Self-contained, CSP-safe, textContent only.
   window.AegisAdminTimeline.open(incidentId, api, helpers)  helpers = {el, clear, fmt, pill} */
(function () {
  "use strict";

  var CATS = [
    ["all", "All"], ["sos", "SOS"], ["location", "Location"], ["call", "Calls"],
    ["message", "Messages"], ["recording", "Recordings"], ["response", "Response"], ["journey", "Journey"],
  ];
  var CAT_LABEL = { sos: "SOS", location: "Location", call: "Calls", message: "Messages", recording: "Recordings",
    response: "Response", journey: "Journey", other: "Other" };
  var STEPS = ["Created", "Active", "Escalated", "Resolved"];

  function stepIndex(data) {
    var s = String(data.status || "").toUpperCase();
    if (s === "RESOLVED" || s === "CLOSED" || s === "CANCELLED") { return 3; }
    if (s === "ESCALATED") { return 2; }
    if (s === "ACTIVE") { return 1; }
    return 0;
  }

  function dayKey(iso) {
    var d = new Date(iso);
    return isNaN(d) ? "Unknown date" : d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" });
  }
  function timeOf(iso) {
    var d = new Date(iso);
    return isNaN(d) ? "" : d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
  function duration(sec) {
    sec = Math.max(0, Number(sec) || 0);
    var m = Math.floor(sec / 60), h = Math.floor(m / 60);
    if (h) { return h + "h " + (m % 60) + "m"; }
    return m ? m + "m " + (sec % 60) + "s" : sec + "s";
  }

  function stepper(h, data) {
    var wrap = h.el("ol", null, "tl-steps");
    var cur = stepIndex(data);
    var cancelled = String(data.status || "").toUpperCase() === "CANCELLED";
    STEPS.forEach(function (name, i) {
      var label = i === 3 && cancelled ? "Cancelled" : name;
      var li = h.el("li", label, "tl-step" + (i < cur ? " done" : "") + (i === cur ? " current" : ""));
      wrap.appendChild(li);
    });
    return wrap;
  }

  function fact(h, label, value) {
    var row = h.el("div", null, "tl-fact");
    row.appendChild(h.el("span", label, "muted"));
    row.appendChild(h.el("strong", value));
    return row;
  }

  function sidebar(h, data) {
    var box = h.el("aside", null, "tl-side");
    box.appendChild(h.el("h3", "Key facts"));
    box.appendChild(fact(h, "Status", String(data.status || "—")));
    box.appendChild(fact(h, "Response", data.response_label || data.response_status || "—"));
    box.appendChild(fact(h, "Started", h.fmt(data.started_at)));
    box.appendChild(fact(h, "Duration", duration(data.duration_seconds)));
    box.appendChild(fact(h, "Live", data.live ? "Yes" : "No"));
    var by = (data.counts && data.counts.by_category) || {};
    box.appendChild(h.el("h3", "Activity"));
    box.appendChild(fact(h, "Calls", String((data.counts || {}).calls || 0)));
    box.appendChild(fact(h, "Messages", String((data.counts || {}).messages || 0)));
    box.appendChild(fact(h, "GPS points", String((data.gps || {}).points || 0)));
    var rec = data.recordings || {};
    box.appendChild(fact(h, "Recordings", "audio " + (rec.audio || 0) + ", video " + (rec.video || 0) + ", photo " + (rec.photo || 0)));
    Object.keys(by).forEach(function (k) {
      if (by[k]) { box.appendChild(fact(h, CAT_LABEL[k] || k, String(by[k]))); }
    });
    var note = (data.gps || {}).precision === "exact"
      ? "Exact location is shown only while the incident is live."
      : "Location is approximate (about 1 km) because the incident is not live.";
    box.appendChild(h.el("p", note + " Message text, phone numbers and recordings are never shown here.", "muted tl-note"));
    return box;
  }

  // Consecutive location events collapse into a single "Location updates (n)" row.
  function collapse(events) {
    var out = [];
    events.forEach(function (e) {
      var last = out[out.length - 1];
      if (e.category === "location" && last && last.category === "location") {
        last.count += 1; last.end = e.at; return;
      }
      out.push({ category: e.category, title: e.title, severity: e.severity, at: e.at, end: e.at, count: 1 });
    });
    return out;
  }

  function list(h, events) {
    var box = h.el("div", null, "tl-list");
    if (!events.length) {
      box.appendChild(h.el("p", "Nothing recorded in this category.", "muted"));
      return box;
    }
    var day = null;
    collapse(events).forEach(function (e) {
      var k = dayKey(e.at);
      if (k !== day) { day = k; box.appendChild(h.el("h4", k, "tl-day")); }
      var row = h.el("div", null, "tl-row");
      row.appendChild(h.el("span", timeOf(e.at), "tl-time muted"));
      row.appendChild(h.el("span", null, "tl-node cat-" + e.category + (e.severity === "CRITICAL" ? " crit" : "")));
      var text = e.count > 1 ? "Location updates (" + e.count + ")" : e.title;
      row.appendChild(h.el("span", text, "tl-text"));
      row.appendChild(h.el("span", CAT_LABEL[e.category] || e.category, "tl-cat muted"));
      box.appendChild(row);
    });
    return box;
  }

  function render(panel, h, data) {
    h.clear(panel);
    var head = h.el("div", null, "row between");
    head.appendChild(h.el("h2", "Incident timeline"));
    var close = h.el("button", "Close", "btn ghost small");
    close.addEventListener("click", function () { h.clear(panel); panel.hidden = true; });
    head.appendChild(close);
    panel.appendChild(head);
    var sub = h.el("p", null, "muted");
    sub.appendChild(document.createTextNode("Response: "));
    sub.appendChild(h.pill(data.response_label || data.response_status || "—", data.response_status === "resolved" ? "ok" : (data.live ? "warn" : "")));
    panel.appendChild(sub);
    panel.appendChild(stepper(h, data));

    var layout = h.el("div", null, "tl-layout");
    var main = h.el("div", null, "tl-main");
    var chips = h.el("div", null, "tl-chips");
    var holder = h.el("div");
    var all = data.events || [];
    var active = "all";
    function show() {
      h.clear(holder);
      holder.appendChild(list(h, all.filter(function (e) { return active === "all" || e.category === active; })));
    }
    CATS.forEach(function (c) {
      var n = c[0] === "all" ? all.length : all.filter(function (e) { return e.category === c[0]; }).length;
      var b = h.el("button", c[1] + " " + n, "tl-chip" + (c[0] === active ? " on" : ""));
      b.addEventListener("click", function () {
        active = c[0];
        Array.prototype.forEach.call(chips.children, function (x) { x.className = "tl-chip"; });
        b.className = "tl-chip on";
        show();
      });
      chips.appendChild(b);
    });
    main.appendChild(chips);
    main.appendChild(holder);
    show();
    layout.appendChild(main);
    layout.appendChild(sidebar(h, data));
    panel.appendChild(layout);
  }

  function open(incidentId, api, helpers) {
    var panel = document.getElementById("timelinePanel");
    if (!panel) { return Promise.resolve(); }
    panel.hidden = false;
    helpers.clear(panel);
    panel.appendChild(helpers.el("p", "Loading timeline…", "muted"));
    return api("/admin/incidents/" + encodeURIComponent(incidentId) + "/timeline").then(function (data) {
      render(panel, helpers, data);
    }, function (err) {
      helpers.clear(panel);
      panel.appendChild(helpers.el("p", (err && err.message) || "Could not load the timeline.", "error"));
    });
  }

  window.AegisAdminTimeline = { open: open };
})();
