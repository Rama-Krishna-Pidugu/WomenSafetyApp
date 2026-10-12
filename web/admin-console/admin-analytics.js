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
      var bar = el("div", null, "toolbar");
      var lab = el("label", "Range", "inline");
      var sel = el("select");
      [[7, "Last 7 days"], [14, "Last 14 days"], [30, "Last 30 days"], [90, "Last 90 days"]].forEach(function (o) {
        var op = el("option", o[1]);
        op.value = o[0];
        if (o[0] === days) { op.selected = true; }
        sel.appendChild(op);
      });
      lab.appendChild(sel);
      bar.appendChild(lab);
      var body = el("div");
      ctx.clear(host);
      host.appendChild(bar);
      host.appendChild(body);
      sel.addEventListener("change", function () { days = parseInt(sel.value, 10); render(); });

      function render() {
        ctx.load(body, "/admin/analytics/incidents?days=" + days, function (d) {
          var sc = d.status_counts || {};
          var tiles = el("div", null, "tiles");
          [["Incidents", d.total], ["Avg time to first response", dur(d.avg_time_to_first_response_seconds)],
            ["Median", dur(d.median_time_to_first_response_seconds)], ["Resolution rate", pct(d.resolution_rate)],
            ["Still active", sc.active]].forEach(function (t) { tiles.appendChild(ctx.tile(t[1], t[0])); });
          body.appendChild(tiles);

          var card = el("div", null, "card panel");
          card.appendChild(el("h2", "Incidents per day"));
          window.AegisAdminCharts.bars(card, (d.daily || []).map(function (x) { return { label: x.day, value: x.incident_count }; }),
            { title: "Incidents per day", empty: "No incidents in this range." });
          body.appendChild(card);

          var types = el("div", null, "card panel");
          types.appendChild(el("h2", "By trigger type"));
          var list = d.by_type || [];
          var max = Math.max.apply(null, list.map(function (t) { return t.incident_count; }).concat([1]));
          if (!list.length) { types.appendChild(el("p", "No incidents in this range.", "muted")); }
          list.forEach(function (t) {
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
            + (d.responded_incidents || 0) + " incidents with a response).", "muted small"));
          body.appendChild(types);
        });
      }
      render();
    },
    close: function () {}
  };
})();
