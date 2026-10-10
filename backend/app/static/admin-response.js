/* Response monitoring: live active incidents, refreshed every 15 s while open.
   Uses POST /admin/incidents/{id}/response. window.AegisAdminPanels.response */
(function () {
  "use strict";
  var P = (window.AegisAdminPanels = window.AegisAdminPanels || {});
  var timer = null;

  function age(sec) {
    if (sec < 90) { return sec + " s"; }
    if (sec < 5400) { return Math.round(sec / 60) + " min"; }
    return (sec / 3600).toFixed(1) + " h";
  }
  var LABEL = { active: "SOS active", contacts_notified: "Contacts notified", contact_acknowledged: "Contact responding",
    escalated: "Escalated", team_acknowledged: "Team seen", team_dispatched: "Help dispatched", unknown: "No response" };
  var ACTIONS = [["ACKNOWLEDGED", "Acknowledge"], ["DISPATCHED", "Dispatch"], ["RESOLVED", "Resolve"]];

  P.response = {
    open: function (host, ctx) {
      var el = ctx.el;
      P.response.close();
      var head = el("div", null, "row between");
      var stamp = el("span", "", "muted");
      var refresh = el("button", "Refresh now", "ghost");
      head.appendChild(stamp);
      head.appendChild(refresh);
      var wrap = el("div", null, "tablewrap"), tbl = el("table");
      wrap.appendChild(tbl);
      ctx.clear(host);
      host.appendChild(head);
      host.appendChild(wrap);
      host.appendChild(el("p", "Live incidents only. Location and contact details are not shown here; open the timeline for the redacted event history.", "muted small"));

      function load() {
        return ctx.guard(ctx.api("/admin/monitoring/active").then(function (d) {
          var rows = d.incidents.map(function (i) {
            var acts = el("div", null, "actions");
            ACTIONS.forEach(function (a) {
              var b = el("button", a[1], "ghost small");
              b.addEventListener("click", function () {
                b.disabled = true;
                ctx.guard(ctx.api("/admin/incidents/" + encodeURIComponent(i.id) + "/response",
                  { method: "POST", body: { status: a[0] } }).then(load)).then(function () { b.disabled = false; });
              });
              acts.appendChild(b);
            });
            var tl = el("button", "Timeline", "ghost small");
            tl.addEventListener("click", function () {
              if (window.AegisAdminTimeline) { window.AegisAdminTimeline.open(i.id, ctx.api, ctx); }
            });
            acts.appendChild(tl);
            return [i.id.slice(0, 8), age(i.age_seconds),
              ctx.pill(LABEL[i.response_status] || i.response_status, i.acknowledged ? "ok" : "bad"),
              i.last_event || "—", ctx.pill(i.acknowledged ? "Yes" : "No", i.acknowledged ? "ok" : "warn"), acts];
          });
          ctx.table(tbl, ["Incident", "Age", "Response", "Last event", "Acknowledged", ""], rows);
          stamp.textContent = d.incidents.length + " active · updated " + new Date(d.as_of).toLocaleTimeString() + " · auto-refresh 15 s";
        }));
      }
      refresh.addEventListener("click", load);
      load();
      timer = setInterval(load, 15000);
    },
    close: function () { if (timer) { clearInterval(timer); timer = null; } }
  };
})();
