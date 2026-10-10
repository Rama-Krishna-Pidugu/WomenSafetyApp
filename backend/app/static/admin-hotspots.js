/* Crime hotspot heat grid from aggregated, k-anonymous cells. window.AegisAdminPanels.hotspots */
(function () {
  "use strict";
  var P = (window.AegisAdminPanels = window.AegisAdminPanels || {});

  P.hotspots = {
    open: function (host, ctx) {
      var el = ctx.el;
      ctx.guard(ctx.api("/admin/analytics/hotspots").then(function (d) {
        ctx.clear(host);
        var card = el("div", null, "card panel");
        card.appendChild(el("h2", "Incident and report density, last " + d.days + " days"));
        window.AegisAdminCharts.heat(card, d.cells, d.max_count, { title: "Hotspot density grid" });
        card.appendChild(el("p", "Areas are shown only when at least " + d.min_users_per_cell + " different people are involved ("
          + d.suppressed_cells + " smaller areas hidden). Cells are " + d.cell_size + "; no individual locations are shown.", "muted small"));
        host.appendChild(card);
        var wrap = el("div", null, "tablewrap"), tbl = el("table");
        wrap.appendChild(tbl);
        host.appendChild(wrap);
        ctx.table(tbl, ["Area (lat, lng)", "Events"], d.cells.slice(0, 15).map(function (c) {
          return [c.lat.toFixed(2) + ", " + c.lng.toFixed(2), c.count];
        }));
      }));
    },
    close: function () {}
  };
})();
