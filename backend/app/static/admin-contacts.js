/* Emergency-contact statistics. Aggregates only: no names or numbers. window.AegisAdminPanels.contacts */
(function () {
  "use strict";
  var P = (window.AegisAdminPanels = window.AegisAdminPanels || {});
  function pct(v) { return v == null ? "—" : v + "%"; }

  P.contacts = {
    open: function (host, ctx) {
      var el = ctx.el;
      ctx.load(host, "/admin/analytics/contacts", function (d) {
        var n = d.notifications || { days: 30, delivered: 0, failed: 0, total: 0, by_type: [] };
        var tiles = el("div", null, "tiles");
        [["Users", d.total_users], ["With 1+ contacts", pct(d.pct_users_1plus)], ["With 3+ contacts", pct(d.pct_users_3plus)],
          ["Avg contacts per user", d.avg_contacts_per_user == null ? "—" : d.avg_contacts_per_user],
          ["Delivery success (" + n.days + "d)", n.success_rate == null ? "—" : Math.round(n.success_rate * 100) + "%"]]
          .forEach(function (t) { tiles.appendChild(ctx.tile(t[1], t[0])); });
        host.appendChild(tiles);

        var card = el("div", null, "card panel");
        card.appendChild(el("h2", "Contacts per user"));
        window.AegisAdminCharts.bars(card, (d.distribution || []).map(function (x) { return { label: x.contacts, value: x.users }; }),
          { title: "Users by number of contacts", axis: function (l) { return String(l); }, empty: "No users yet." });
        host.appendChild(card);

        var del = el("div", null, "card panel");
        del.appendChild(el("h2", "Notification delivery"));
        del.appendChild(el("p", n.delivered + " delivered, " + n.failed + " failed, " + n.total + " total.", "muted"));
        var wrap = el("div", null, "tablewrap"), tbl = el("table");
        wrap.appendChild(tbl);
        del.appendChild(wrap);
        ctx.table(tbl, ["Type", "Delivered", "Failed"], (n.by_type || []).map(function (t) { return [t.type, t.delivered, t.failed]; }),
          "No notifications in this period.");
        host.appendChild(del);
      });
    },
    close: function () {}
  };
})();
