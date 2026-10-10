/* Application health panel. window.AegisAdminPanels.health */
(function () {
  "use strict";
  var P = (window.AegisAdminPanels = window.AegisAdminPanels || {});

  function age(sec) {
    if (sec == null) { return "never"; }
    if (sec < 120) { return sec + " s ago"; }
    if (sec < 7200) { return Math.round(sec / 60) + " min ago"; }
    return (sec / 3600).toFixed(1) + " h ago";
  }

  P.health = {
    open: function (host, ctx) {
      var el = ctx.el;
      ctx.guard(ctx.api("/admin/analytics/health").then(function (d) {
        ctx.clear(host);
        function flag(ok, yes, no) { return ctx.pill(ok ? yes : no, ok ? "ok" : "bad"); }
        var tiles = el("div", null, "tiles");
        [["Database latency", d.database.ok ? d.database.latency_ms + " ms" : "Down"],
          ["Error rate (24h)", (d.error_rate_24h * 100).toFixed(2) + "%"], ["Errors (24h)", d.errors_24h],
          ["Watchdog last run", age(d.watchdog.age_seconds)]]
          .forEach(function (t) { tiles.appendChild(ctx.tile(t[1], t[0])); });
        host.appendChild(tiles);

        var cfg = el("div", null, "card panel");
        cfg.appendChild(el("h2", "Services"));
        [["Database", flag(d.database.ok, "Reachable", "Unreachable")],
          ["Evidence storage", flag(d.evidence_storage_configured, "Configured", "Not configured")],
          ["Gemini assistant", flag(d.gemini_configured, "Configured", "Not configured")],
          ["Watchdog", flag(d.watchdog.age_seconds != null && d.watchdog.age_seconds < 3600, "Running", "No run in the last hour")]]
          .forEach(function (kv) {
            var r = el("div", null, "kv-r");
            r.appendChild(el("span", kv[0], "muted"));
            r.appendChild(kv[1]);
            cfg.appendChild(r);
          });
        host.appendChild(cfg);

        var mod = el("div", null, "card panel");
        mod.appendChild(el("h2", "Events per module (24h)"));
        var wrap = el("div", null, "tablewrap"), tbl = el("table");
        wrap.appendChild(tbl);
        mod.appendChild(wrap);
        ctx.table(tbl, ["Module", "Events"], d.modules_24h.map(function (m) { return [m.label, m.events]; }));
        host.appendChild(mod);
      }));
    },
    close: function () {}
  };
})();
