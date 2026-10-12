/* Application health panel. window.AegisAdminPanels.health */
(function () {
  "use strict";
  var P = (window.AegisAdminPanels = window.AegisAdminPanels || {});
  var timer = null;

  function age(sec) {
    if (sec == null) { return "never"; }
    if (sec < 120) { return sec + " s ago"; }
    if (sec < 7200) { return Math.round(sec / 60) + " min ago"; }
    return (sec / 3600).toFixed(1) + " h ago";
  }

  P.health = {
    open: function (host, ctx) {
      var el = ctx.el;
      P.health.close();
      function draw() {
        ctx.load(host, "/admin/analytics/health", function (d) {
          var db = d.database || {}, wd = d.watchdog || {};
          function flag(ok, yes, no) { return ctx.pill(ok ? yes : no, ok ? "ok" : "bad"); }
          var head = el("div", null, "row between");
          head.appendChild(ctx.pill(d.status === "ok" ? "All systems normal" : "Degraded", d.status === "ok" ? "ok" : "bad"));
          head.appendChild(el("span", d.as_of ? "Checked " + new Date(d.as_of).toLocaleTimeString() + " · auto-refresh 30 s" : "", "muted small"));
          host.appendChild(head);

          var tiles = el("div", null, "tiles");
          [["Database latency", db.ok ? db.latency_ms + " ms" : "Down"],
            ["Error rate (24h)", ((d.error_rate_24h || 0) * 100).toFixed(2) + "%"], ["Errors (24h)", d.errors_24h],
            ["Events (24h)", d.events_24h], ["Watchdog last run", age(wd.age_seconds)]]
            .forEach(function (t) { tiles.appendChild(ctx.tile(t[1], t[0])); });
          host.appendChild(tiles);

          var two = el("div", null, "two panel");
          var cfg = el("div", null, "card");
          cfg.appendChild(el("h2", "Services"));
          [["Database", flag(db.ok, "Reachable", "Unreachable")],
            ["Evidence storage", flag(d.evidence_storage_configured, "Configured", "Not configured")],
            ["Gemini assistant", flag(d.gemini_configured, "Configured", "Not configured")],
            ["Watchdog", flag(wd.age_seconds != null && wd.age_seconds < 3600, "Running", "No run in the last hour")]]
            .forEach(function (kv) {
              var r = el("div", null, "kv-r");
              r.appendChild(el("span", kv[0]));
              r.appendChild(kv[1]);
              cfg.appendChild(r);
            });
          two.appendChild(cfg);

          var mod = el("div", null, "card");
          mod.appendChild(el("h2", "Events per module (24h)"));
          var wrap = el("div", null, "tablewrap"), tbl = el("table");
          wrap.appendChild(tbl);
          mod.appendChild(wrap);
          ctx.table(tbl, ["Module", "Events"], (d.modules_24h || []).map(function (m) { return [m.label, m.events]; }),
            "No events recorded in the last 24 hours.");
          two.appendChild(mod);
          host.appendChild(two);
        });
      }
      draw();
      timer = setInterval(draw, 30000);
    },
    close: function () { if (timer) { clearInterval(timer); timer = null; } }
  };
})();
