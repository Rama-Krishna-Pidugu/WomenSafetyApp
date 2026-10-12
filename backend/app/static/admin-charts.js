/* Tiny inline-SVG charts for the admin console. DOM APIs only (no innerHTML), no libraries, CSP-safe:
   colours come from CSS classes, never style attributes. window.AegisAdminCharts = {svg, bars, heat} */
(function () {
  "use strict";
  var NS = "http://www.w3.org/2000/svg";

  function svg(tag, attrs, text) {
    var n = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach(function (k) { n.setAttribute(k, String(attrs[k])); });
    if (text != null) { n.textContent = String(text); }
    return n;
  }

  /* Vertical bars. data = [{label, value}], opts = {title, cls}. */
  function bars(host, data, opts) {
    opts = opts || {};
    if (!data.length || !data.some(function (d) { return d.value > 0; })) {
      var empty = document.createElement("p");
      empty.className = "muted";
      empty.textContent = opts.empty || "No data in this range yet.";
      host.appendChild(empty);
      return;
    }
    var axis = opts.axis || function (l) { return String(l).slice(5); };
    var W = 640, H = 220, L = 34, B = 26, T = 14, R = 8;
    var max = Math.max(1, Math.max.apply(null, data.map(function (d) { return d.value; })));
    var root = svg("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "class": "chart",
      "aria-label": opts.title || "Bar chart" });
    root.appendChild(svg("title", {}, opts.title || "Bar chart"));
    [0, 0.5, 1].forEach(function (f) {
      var y = T + (H - T - B) * (1 - f);
      root.appendChild(svg("line", { x1: L, x2: W - R, y1: y, y2: y, "class": "chart-grid" }));
      root.appendChild(svg("text", { x: L - 6, y: y + 4, "text-anchor": "end", "class": "chart-axis" }, Math.round(max * f)));
    });
    var slot = (W - L - R) / Math.max(1, data.length), bw = Math.max(2, slot * 0.7);
    var every = Math.ceil(data.length / 7);
    data.forEach(function (d, i) {
      var h = (H - T - B) * (d.value / max), x = L + i * slot + (slot - bw) / 2;
      var bar = svg("rect", { x: x, y: H - B - h, width: bw, height: Math.max(h, d.value ? 1 : 0), rx: 2,
        "class": "chart-bar" + (opts.cls ? " " + opts.cls : "") });
      bar.appendChild(svg("title", {}, d.label + ": " + d.value));
      root.appendChild(bar);
      if (i % every === 0) {
        root.appendChild(svg("text", { x: x + bw / 2, y: H - 8, "text-anchor": "middle", "class": "chart-axis" },
          axis(d.label)));
      }
      if (data.length <= 12 && d.value) {
        root.appendChild(svg("text", { x: x + bw / 2, y: H - B - h - 4, "text-anchor": "middle", "class": "chart-val" }, d.value));
      }
    });
    host.appendChild(root);
  }

  /* Heat grid over coarse 0.01-degree cells. cells = [{lat, lng, count}], max = largest count. */
  function heat(host, cells, max, opts) {
    opts = opts || {};
    var W = 640, H = 420, P = 24;
    var root = svg("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "class": "chart heat",
      "aria-label": opts.title || "Incident density grid" });
    root.appendChild(svg("title", {}, opts.title || "Incident density grid"));
    if (!cells.length) {
      root.appendChild(svg("text", { x: W / 2, y: H / 2, "text-anchor": "middle", "class": "chart-axis" },
        "No area has enough reports yet"));
      host.appendChild(root);
      return;
    }
    var lats = cells.map(function (c) { return Math.round(c.lat * 100); });
    var lngs = cells.map(function (c) { return Math.round(c.lng * 100); });
    var minLa = Math.min.apply(null, lats), maxLa = Math.max.apply(null, lats);
    var minLo = Math.min.apply(null, lngs), maxLo = Math.max.apply(null, lngs);
    var cols = maxLo - minLo + 1, rows = maxLa - minLa + 1;
    var size = Math.max(6, Math.min(60, Math.floor(Math.min((W - 2 * P) / cols, (H - 2 * P) / rows))));
    var offX = (W - cols * size) / 2, offY = (H - rows * size) / 2;
    root.appendChild(svg("rect", { x: offX, y: offY, width: cols * size, height: rows * size, "class": "heat-bg" }));
    cells.forEach(function (c, i) {
      var cx = Math.round(c.lng * 100) - minLo, cy = maxLa - Math.round(c.lat * 100);
      var r = svg("rect", { x: offX + cx * size, y: offY + cy * size, width: size - 1, height: size - 1, rx: 2,
        "class": "heat-cell", "fill-opacity": (0.2 + 0.8 * (c.count / Math.max(1, max))).toFixed(2), tabindex: 0 });
      r.appendChild(svg("title", {}, "~" + c.lat.toFixed(2) + ", " + c.lng.toFixed(2) + ": " + c.count));
      root.appendChild(r);
    });
    root.appendChild(svg("text", { x: W / 2, y: H - 4, "text-anchor": "middle", "class": "chart-axis" },
      "North is up. Each square is about 1 km."));
    host.appendChild(root);
  }

  window.AegisAdminCharts = { svg: svg, bars: bars, heat: heat };
})();
