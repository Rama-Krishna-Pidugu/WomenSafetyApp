/* Incident analytics panel. Aggregates only. window.AegisAdminPanels.analytics.open(host, ctx) */
(function () {
  "use strict";
  var P = (window.AegisAdminPanels = window.AegisAdminPanels || {});

  function dur(sec) {
    if (sec == null) { return "—"; }
    if (sec < 90) { return sec + " s"; }
    if (sec < 5400) { return Math.round(sec / 60) + " min"; }
    return (sec / 3600).toFixed(1) + " h";
  }
  function pct(r) { return r == null ? "—" : Math.round(r * 100) + "%"; }

  P.analytics = {
    open: function (host, ctx) {
      var el = ctx.el, days = 14;
      function render() {
        ctx.guard(ctx.api("/admin/analytics/incidents?days=" + days).then(function (d) {
          ctx.clear(host);
          var bar = el("div", null, "row");
          var sel = el("select");
          sel.setAttribute("aria-label", "Range");
          [[7, "Last 7 days"], [14, "Last 14 days"], [30, "Last 30 days"], [90, "Last 90 days"]].forEach(function (o) {
            var op = el("option", o[1]);
            op.value = o[0];
            if (o[0] === days) { op.selected = true; }
            sel.appendChild(op);
          });
          sel.addEventListener("change", function () { days = parseInt(sel.value, 10); render(); });
          bar.appendChild(sel);
          host.appendChild(bar);

          var tiles = el("div", null, "tiles");
          [["Incidents", d.total], ["Avg time to first response", dur(d.avg_time_to_first_response_seconds)],
            ["Median", dur(d.median_time_to_first_response_seconds)], ["Resolution rate", pct(d.resolution_rate)],
            ["Still active", d.status_counts.active]].forEach(function (t) { tiles.appendChild(ctx.tile(t[1], t[0])); });
          host.appendChild(tiles);

          var card = el("div", null, "card panel");
          card.appendChild(el("h2", "Incidents per day"));
          window.AegisAdminCharts.bars(card, d.daily.map(function (x) { return { label: x.day, value: x.incident_count }; }),
            { title: "Incidents per day" });
          host.appendChild(card);

          var types = el("div", null, "card panel");
          types.appendChild(el("h2", "By trigger type"));
          var max = Math.max.apply(null, d.by_type.map(function (t) { return t.incident_count; }).concat([1]));
          if (!d.by_type.length) { types.appendChild(el("p", "No incidents in this range.", "muted")); }
          d.by_type.forEach(function (t) {
            var r = el("div", null, "hbar");
            r.appendChild(el("span", t.type, "hbar-l"));
            var track = el("span", null, "hbar-t"), fill = el("span", null, "hbar-f");
            fill.style.width = Math.round(100 * t.incident_count / max) + "%";
            track.appendChild(fill);
            r.appendChild(track);
            r.appendChild(el("span", t.incident_count, "hbar-n"));
            types.appendChild(r);
          });
          types.appendChild(el("p", "First response is the first of: contacts notified, a contact acknowledging, or the safety team responding, measured from the SOS trigger ("
            + d.responded_incidents + " incidents with a response).", "muted small"));
          host.appendChild(types);
        }));
      }
      render();
    },
    close: function () {}
  };
})();
