/* Response monitoring: live active incidents, refreshed every 15 s while open.
   Uses GET /admin/monitoring/active and POST /admin/incidents/{id}/response. window.AegisAdminPanels.response */
(function () {
  "use strict";
  var P = (window.AegisAdminPanels = window.AegisAdminPanels || {});
  var timer = null;

  function age(sec) {
    sec = Number(sec) || 0;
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
      var head = el("div", null, "toolbar");
      var stamp = el("span", "Loading…", "muted small grow");
      var refresh = el("button", "Refresh now", "btn ghost");
      refresh.type = "button";
      head.appendChild(stamp);
      head.appendChild(refresh);
      var body = el("div");
      ctx.clear(host);
      host.appendChild(head);
      host.appendChild(body);
      host.appendChild(el("p", "Live incidents only. Location and contact details are not shown here; open the timeline for the redacted event history.", "muted small"));

      function load() {
        return ctx.api("/admin/monitoring/active").then(function (d) {
          var list = d.incidents || [];
          var wrap = el("div", null, "tablewrap"), tbl = el("table");
          wrap.appendChild(tbl);
          ctx.clear(body);
          body.appendChild(wrap);
          var rows = list.map(function (i) {
            var acts = el("div", null, "actions");
            ACTIONS.forEach(function (a) {
              var b = el("button", a[1], "btn ghost small");
              b.type = "button";
              b.addEventListener("click", function () {
                b.disabled = true;
                ctx.api("/admin/incidents/" + encodeURIComponent(i.id) + "/response", { method: "POST", body: { status: a[0] } })
                  .then(function () { ctx.toast(a[1] + " recorded."); return load(); })
                  .catch(function (err) { ctx.toast("Could not record: " + (err.message || "error")); })
                  .then(function () { b.disabled = false; });
              });
              acts.appendChild(b);
            });
            var tl = el("button", "Timeline", "btn ghost small");
            tl.type = "button";
            tl.addEventListener("click", function () {
              if (window.AegisAdminTimeline) { window.AegisAdminTimeline.open(i.id, ctx.api, ctx); }
            });
            acts.appendChild(tl);
            return [String(i.id).slice(0, 8), age(i.age_seconds),
              ctx.pill(LABEL[i.response_status] || i.response_status || "—", i.acknowledged ? "ok" : "bad"),
              i.last_event || "—", ctx.pill(i.acknowledged ? "Yes" : "No", i.acknowledged ? "ok" : "warn"), acts];
          });
          ctx.table(tbl, ["Incident", "Age", "Response", "Last event", "Acknowledged", ""], rows, "No live incidents. Nothing needs a response.");
          stamp.textContent = list.length + " live · updated " + new Date(d.as_of || Date.now()).toLocaleTimeString() + " · auto-refresh 15 s";
        }).catch(function (err) {
          if (err.status === 401) { return ctx.guard(Promise.reject(err)); }
          stamp.textContent = "Connection problem — retrying…";
          if (!body.firstChild || body.querySelector(".skeleton")) {
            ctx.clear(body);
            var st = el("div", null, "state error");
            st.appendChild(el("strong", "Could not load live incidents"));
            st.appendChild(el("span", err.message || "Try again."));
            body.appendChild(st);
          }
        });
      }
      body.appendChild(el("div", null, "skeleton"));
      refresh.addEventListener("click", load);
      load();
      timer = setInterval(load, 15000);
    },
    close: function () { if (timer) { clearInterval(timer); timer = null; } }
  };
})();
