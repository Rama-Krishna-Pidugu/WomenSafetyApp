/* Crime hotspot map from aggregated, k-anonymous ~1 km cells (heat layer on Leaflet; SVG grid fallback).
   window.AegisAdminPanels.hotspots */
(function () {
  "use strict";
  var P = (window.AegisAdminPanels = window.AegisAdminPanels || {});
  var map = null;

  P.hotspots = {
    open: function (host, ctx) {
      var el = ctx.el, days = 90;
      P.hotspots.close();
      var bar = el("div", null, "toolbar");
      var lab = el("label", "Range", "inline");
      var sel = el("select");
      [[30, "Last 30 days"], [90, "Last 90 days"], [180, "Last 180 days"]].forEach(function (o) {
        var op = el("option", o[1]); op.value = o[0]; if (o[0] === days) { op.selected = true; } sel.appendChild(op);
      });
      lab.appendChild(sel);
      bar.appendChild(lab);
      var body = el("div");
      ctx.clear(host);
      host.appendChild(bar);
      host.appendChild(body);
      sel.addEventListener("change", function () { days = parseInt(sel.value, 10); render(); });

      function drawMap(node, cells, max) {
        map = L.map(node, { scrollWheelZoom: false });
        L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 18, attribution: "© OpenStreetMap" }).addTo(map);
        var bounds = [];
        cells.forEach(function (c) {
          var h = 0.005, b = [[c.lat - h, c.lng - h], [c.lat + h, c.lng + h]];
          var r = L.rectangle(b, { stroke: false, fillColor: "#c4162f", fillOpacity: 0.15 + 0.7 * (c.count / Math.max(1, max)) }).addTo(map);
          r.bindTooltip(c.count + " events near " + c.lat.toFixed(2) + ", " + c.lng.toFixed(2));
          bounds.push(b[0], b[1]);
        });
        map.fitBounds(bounds, { padding: [30, 30], maxZoom: 13 });
        setTimeout(function () { if (map) { map.invalidateSize(); } }, 50);
      }

      function render() {
        P.hotspots.close();
        ctx.load(body, "/admin/analytics/hotspots?days=" + days, function (d) {
          var cells = d.cells || [];
          var max = d.max_count || (cells[0] && cells[0].count) || 1;
          var card = el("div", null, "card");
          card.appendChild(el("h2", "Incident and report density, last " + (d.days || days) + " days"));
          body.appendChild(card);
          if (!cells.length) {
            var st = el("div", null, "state");
            st.appendChild(el("strong", "No hotspots yet"));
            st.appendChild(el("span", "No area has at least " + (d.min_users_per_cell || 3) + " different people involved in this period"
              + (d.suppressed_cells ? " (" + d.suppressed_cells + " smaller areas hidden)." : ".")));
            card.appendChild(st);
          } else if (window.L) {
            var mapEl = el("div", null, "hotmap");
            mapEl.setAttribute("role", "img");
            mapEl.setAttribute("aria-label", "Map of incident density; the table below lists the busiest areas");
            card.appendChild(mapEl);
            drawMap(mapEl, cells, max);
            var lg = el("div", null, "legend");
            lg.appendChild(el("span", "Fewer"));
            lg.appendChild(el("i"));
            lg.appendChild(el("span", "More (max " + max + ")"));
            card.appendChild(lg);
          } else {
            window.AegisAdminCharts.heat(card, cells, max, { title: "Hotspot density grid" });
          }
          card.appendChild(el("p", "Areas are shown only when at least " + (d.min_users_per_cell || 3) + " different people are involved ("
            + (d.suppressed_cells || 0) + " smaller areas hidden). Cells are " + (d.cell_size || "about 1 km") + "; no individual locations are shown.", "muted small"));
          var wrap = el("div", null, "tablewrap panel"), tbl = el("table");
          wrap.appendChild(tbl);
          body.appendChild(wrap);
          ctx.table(tbl, ["Area (lat, lng)", "Events"], cells.slice(0, 15).map(function (c) {
            return [c.lat.toFixed(2) + ", " + c.lng.toFixed(2), c.count];
          }), "No hotspot areas to list.");
        });
      }
      render();
    },
    close: function () { if (map) { map.remove(); map = null; } }
  };
})();
