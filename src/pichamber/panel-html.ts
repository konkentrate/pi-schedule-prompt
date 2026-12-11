/**
 * The Schedules panel page.
 *
 * Plain HTML + one inline script, no network (the frame's CSP forbids it):
 * everything it needs is in `window.pichamber.data`, and every action goes back
 * through `window.pichamber.run('sched', '<action> <jobId>')` so the extension
 * stays the only writer.
 */

export const PANEL_ID = "schedules";

export const PANEL_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>Schedules</title><style>
  :root{
    color-scheme: light dark;
    --bg: var(--pc-bg, #ffffff); --surface: var(--pc-surface, #f5f5f3); --fg: var(--pc-fg, #1c1c1b);
    --muted: var(--pc-muted, #6a6a66); --border: var(--pc-border, #e3e3de); --accent: var(--pc-accent, #2f6feb);
    --good: var(--pc-good, #2b7a4b); --warn: var(--pc-warn, #a3701a); --bad: var(--pc-bad, #bf3b3b);
    --mono: var(--pc-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  }
  @media (prefers-color-scheme: dark) {
    :root{
      --bg: var(--pc-bg, #171717); --surface: var(--pc-surface, #232322); --fg: var(--pc-fg, #e8e8e6);
      --muted: var(--pc-muted, #9a9a94); --border: var(--pc-border, #383836); --accent: var(--pc-accent, #7aa2f7);
      --good: var(--pc-good, #4fb477); --warn: var(--pc-warn, #d6a33c); --bad: var(--pc-bad, #e05c5c);
    }
  }
  html{background:transparent}
  body{margin:0;padding:10px 12px 16px;background:transparent;color:var(--fg);
    font:12.5px/1.45 var(--pc-font, system-ui, -apple-system, Segoe UI, sans-serif)}
  h2{font-size:14px;margin:0;font-weight:600}
  .hdr{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid var(--border)}
  .hdr .sub{color:var(--muted);font-size:11.5px}
  .hdr .right{margin-left:auto;display:flex;gap:8px;align-items:center}
  .pill{font-size:11px;padding:1px 7px;border-radius:999px;border:1px solid var(--border);color:var(--muted);white-space:nowrap}
  .pill.up{color:var(--good);border-color:color-mix(in srgb, var(--good) 45%, var(--border))}
  .pill.down{color:var(--warn);border-color:color-mix(in srgb, var(--warn) 45%, var(--border))}
  .tabs{display:flex;gap:2px;padding:8px 0 2px}
  .tab{padding:2px 9px;border-radius:999px;color:var(--muted);cursor:pointer;font-size:11.5px;border:1px solid transparent;background:none}
  .tab.on{background:var(--surface);border-color:var(--border);color:var(--fg)}
  .grp{display:flex;gap:8px;align-items:center;color:var(--muted);font:11px var(--mono);margin:10px 0 2px}
  .grp:after{content:"";flex:1;height:1px;background:var(--border)}
  .grp .miss{color:var(--warn)}
  .row{display:grid;grid-template-columns:8px minmax(0,1fr) auto;gap:8px;align-items:center;
    padding:6px 4px;border-bottom:1px solid var(--border);cursor:pointer}
  .row:hover{background:var(--surface)}
  .row.open{background:var(--surface)}
  .dot{width:7px;height:7px;border-radius:50%;background:var(--muted)}
  .dot.on{background:var(--good)} .dot.err{background:var(--bad)} .dot.off{background:var(--border);box-shadow:inset 0 0 0 1px var(--muted)}
  .dot.run{background:var(--accent)}
  .nm{font-weight:600;font-size:12.5px;display:flex;gap:6px;align-items:baseline;min-width:0}
  .nm .name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .tag{font:10px var(--mono);border:1px solid var(--border);border-radius:4px;padding:0 4px;color:var(--muted);white-space:nowrap}
  .tag.k{color:var(--accent);border-color:color-mix(in srgb, var(--accent) 40%, var(--border))}
  .sub{color:var(--muted);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .rt{text-align:right;white-space:nowrap}
  .mono{font-family:var(--mono);font-size:11.5px}
  .good{color:var(--good)} .bad{color:var(--bad)} .warn{color:var(--warn)}
  .det{margin:0 0 8px;padding:8px 10px;border:1px solid var(--border);border-radius:8px;background:var(--surface)}
  .acts{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}
  button{font:inherit;font-size:11.5px;padding:3px 9px;border-radius:6px;border:1px solid var(--border);
    background:transparent;color:var(--fg);cursor:pointer}
  button:hover:not(:disabled){border-color:var(--muted)}
  button:disabled{opacity:.45;cursor:not-allowed}
  button.primary{background:color-mix(in srgb, var(--accent) 18%, transparent);border-color:color-mix(in srgb, var(--accent) 45%, var(--border))}
  button.danger:hover{color:var(--bad);border-color:var(--bad)}
  .kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 10px;font-size:11.5px;color:var(--muted)}
  .kv b{font-weight:500;color:var(--fg);font-family:var(--mono);font-size:11px}
  pre{margin:8px 0 0;padding:8px;border-radius:6px;background:var(--bg);border:1px solid var(--border);
    font:11px/1.5 var(--mono);color:var(--muted);white-space:pre-wrap;max-height:120px;overflow:auto}
  .runs{margin-top:8px}
  .run{display:grid;grid-template-columns:12px 62px minmax(0,1fr) auto;gap:6px;align-items:baseline;
    font-size:11px;color:var(--muted);padding:2px 0}
  .run .out{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .empty{color:var(--muted);padding:14px 2px;font-size:11.5px}
  .foot{margin-top:12px;padding-top:8px;border-top:1px solid var(--border);color:var(--muted);font-size:11px;
    display:flex;gap:8px;flex-wrap:wrap}
  a{color:var(--accent)}
</style></head>
<body>
<div id="root"><div class="empty">Loading…</div></div>
<script>
(function () {
  var PC = window.pichamber || {};
  // Two hosts: PiChamber's frame (window.pichamber) or the keeper's own page
  // (plain HTTP). Same markup and actions, different transport.
  var REMOTE = typeof PC.onData !== "function";
  var READ_ONLY = false;
  var filter = "all";
  var openId = null;
  var last = null;
  var root = document.getElementById("root");

  function esc(value) {
    return String(value === null || value === undefined ? "" : value).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  function rel(iso) {
    if (!iso) return "—";
    var ms = new Date(iso).getTime() - Date.now();
    if (isNaN(ms)) return "—";
    var future = ms > 0;
    var s = Math.abs(ms) / 1000;
    var out;
    if (s < 90) out = Math.round(s) + "s";
    else if (s < 5400) out = Math.round(s / 60) + "m";
    else if (s < 172800) out = Math.round(s / 3600) + "h";
    else out = Math.round(s / 86400) + "d";
    return future ? "in " + out : out + " ago";
  }
  function clock(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var now = new Date();
    var sameDay = d.toDateString() === now.toDateString();
    var time = pad(d.getHours()) + ":" + pad(d.getMinutes());
    return sameDay ? time : d.getDate() + "/" + (d.getMonth() + 1) + " " + time;
  }
  function utc(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes()) + "Z";
  }
  function dur(ms) {
    if (!ms && ms !== 0) return "";
    if (ms < 1000) return ms + "ms";
    if (ms < 60000) return Math.round(ms / 1000) + "s";
    return Math.round(ms / 60000) + "m " + Math.round((ms % 60000) / 1000) + "s";
  }
  function dotClass(job) {
    if (job.last && job.last.status === "running") return "dot run";
    if (job.last && (job.last.status === "error" || job.last.status === "killed")) return "dot err";
    if (!job.enabled) return "dot off";
    return "dot on";
  }
  function statusText(job) {
    if (job.last && job.last.status === "running") return '<span class="mono">running</span>';
    var stamp = job.last ? rel(job.last.at) : (job.lastRun ? rel(job.lastRun) : "never");
    var mark = "";
    if (job.last) {
      if (job.last.status === "success") mark = '<span class="good">✓</span> ';
      else if (job.last.status === "error") mark = '<span class="bad">✗</span> ';
      else if (job.last.status === "killed") mark = '<span class="warn">⊘</span> ';
    } else if (job.lastStatus === "error") {
      mark = '<span class="bad">✗</span> ';
    } else if (job.lastStatus === "success") {
      mark = '<span class="good">✓</span> ';
    }
    var count = job.runCount ? " · " + job.runCount + "×" : "";
    return mark + esc(stamp) + count;
  }
  function visible(jobs) {
    return jobs.filter(function (job) {
      if (filter === "chat") return job.mode === "chat";
      if (filter === "keeper") return job.mode === "keeper";
      return true;
    });
  }
  function groups(jobs) {
    var order = [];
    var map = {};
    jobs.forEach(function (job) {
      var key = job.projectPath || "";
      if (!map[key]) { map[key] = { label: job.project || key, path: key, missing: job.projectMissing, jobs: [] }; order.push(key); }
      map[key].jobs.push(job);
      if (job.projectMissing) map[key].missing = true;
    });
    function hasFail(g) {
      return g.jobs.some(function (j) { return j.last && (j.last.status === "error" || j.last.status === "killed"); });
    }
    return order.map(function (k) { return map[k]; }).sort(function (a, b) {
      var f = (hasFail(b) ? 1 : 0) - (hasFail(a) ? 1 : 0);
      return f !== 0 ? f : a.label.localeCompare(b.label);
    });
  }
  function keeperPill(keeper) {
    if (!keeper) return "";
    if (!keeper.enabled) return '<span class="pill" title="No keeper configured: unbound jobs only fire while a session is open">chat only</span>';
    if (keeper.up) return '<span class="pill up" title="pid ' + esc(keeper.pid) + ", heartbeat " + esc(rel(keeper.heartbeatAgoMs ? new Date(Date.now() - keeper.heartbeatAgoMs).toISOString() : "")) + '">keeper up</span>';
    return '<span class="pill down" title="' + esc(keeper.reason || "not running") + '">keeper ' + esc(keeper.reason || "down") + "</span>";
  }
  function row(job) {
    var isOpen = openId === job.id;
    var next = job.nextRun ? rel(job.nextRun) : (job.enabled ? "—" : "paused");
    var html = '<div class="row' + (isOpen ? " open" : "") + '" data-id="' + esc(job.id) + '">' +
      '<span class="' + dotClass(job) + '"></span>' +
      '<div style="min-width:0">' +
        '<div class="nm"><span class="name">' + esc(job.name) + "</span>" +
          (job.mode === "keeper" ? '<span class="tag k">keeper</span>' : "") +
          (job.model ? '<span class="tag">' + esc(job.model.split("/").pop()) + "</span>" : "") +
        "</div>" +
        '<div class="sub">' + esc(job.human) + (job.nextRun ? " · " + esc(clock(job.nextRun)) : "") + "</div>" +
      "</div>" +
      '<div class="rt"><div class="mono">' + esc(next) + '</div><div class="sub">' + statusText(job) + "</div></div>" +
    "</div>";
    if (isOpen) html += detail(job);
    return html;
  }
  function ownerLine(job) {
    if (job.owner === "shared" || job.mode === "keeper") return "keeper — no chat, fires on the clock";
    if (job.owner === "this") return "this chat";
    if (job.ownerMissing) {
      return '<span class="bad">the chat that owned it is gone</span> <span class="mut">— bind it below</span>';
    }
    var where = job.ownerTitle ? "\u201c" + esc(job.ownerTitle) + "\u201d" : esc((job.ownerSession || "").slice(0, 18)) + "\u2026";
    var active = job.ownerLastActiveAt ? " · active " + esc(rel(job.ownerLastActiveAt)) : "";
    return "another chat · " + where + '<span class="mut">' + active + "</span>";
  }
  function detail(job) {
    var runs = (last && last.runs ? last.runs : []).filter(function (r) { return r.jobId === job.id; }).slice(-6).reverse();
    var rows = runs.map(function (r) {
      var mark = r.status === "success" ? '<span class="good">✓</span>'
        : r.status === "error" ? '<span class="bad">✗</span>'
        : r.status === "killed" ? '<span class="warn">⊘</span>' : "•";
      var text = r.error || r.output || "";
      return '<div class="run"><span>' + mark + '</span><span class="mono">' + esc(rel(r.at)) + '</span>' +
        '<span class="out" title="' + esc(text) + '">' + esc(text || "—") + "</span>" +
        '<span class="mono">' + esc(dur(r.durationMs)) + "</span></div>";
    }).join("");
    var offsetMin = new Date().getTimezoneOffset();
    var nexts = (job.nextRuns || []).map(function (iso) {
      return esc(clock(iso)) + (offsetMin === 0 ? "" : " (" + esc(utc(iso)) + ")");
    }).join(" · ");
    var headless = job.mode === "chat" && job.owner === "other";
    return '<div class="det" data-det="' + esc(job.id) + '">' +
      '<div class="acts">' +
        '<button data-act="' + (job.enabled ? "disable" : "enable") + '"' + (job.projectMissing || READ_ONLY ? " disabled" : "") + ">" + (job.enabled ? "Disable" : "Enable") + "</button>" +
        '<button data-act="run" class="primary"' + (job.projectMissing || READ_ONLY ? " disabled" : "") + ">" + (headless ? "Run now (headless)" : "Run now") + "</button>" +
        '<button data-act="remove" class="danger"' + (READ_ONLY ? " disabled" : "") + ">Remove</button>" +
      "</div>" +
      '<div class="acts">' +
        (READ_ONLY ? "" : (job.owner === "this" ? "" : '<button data-act="bind"' + (job.inThisFolder ? ' title="It will fire in the chat you are reading"' : ' disabled title="Open a chat in that folder to bind it there"') + ">Use this chat</button>") +
        (job.mode === "keeper" ? "" : '<button data-act="keeper" title="No chat: it fires on the clock">Keeper mode</button>')) +
      "</div>" +
      '<div class="kv">' +
        "<span>status</span><b>" + (job.enabled ? "enabled" : "disabled") + " · " + esc(job.type) + " · " + esc(job.mode) + "</b>" +
        "<span>schedule</span><b>" + esc(job.human) + " · " + esc(job.schedule) + "</b>" +
        (job.model ? "<span>model</span><b>" + esc(job.model) + "</b>" : "") +
        (job.notify ? "<span>notify</span><b>wakes the chat</b>" : "") +
        "<span>runs in</span><b>" + ownerLine(job) + "</b>" +
        "<span>runs</span><b>" + job.runCount + (job.last ? " · last " + esc(rel(job.last.at)) + (job.last.durationMs ? " in " + esc(dur(job.last.durationMs)) : "") : "") + "</b>" +
        (nexts ? "<span>next</span><b>" + nexts + "</b>" : "") +
        "<span>project</span><b>" + esc(job.projectPath || "—") + (job.projectMissing ? ' <span class="warn">(missing)</span>' : "") + "</b>" +
        (job.description ? "<span>note</span><b>" + esc(job.description) + "</b>" : "") +
      "</div>" +
      "<pre>" + esc(job.prompt) + "</pre>" +
      (rows ? '<div class="runs">' + rows + "</div>" : "") +
    "</div>";
  }
  function render() {
    var d = last;
    if (!d) { root.innerHTML = '<div class="empty">Loading…</div>'; return; }
    var jobs = visible(d.jobs || []);
    var counts = d.counts || {};
    var body = "";
    if (!jobs.length) {
      body = '<div class="empty">No ' + (filter === "all" ? "" : filter + " ") + 'jobs yet. Ask the agent to schedule something, e.g. “remind me to check the deploy in 30 minutes”.</div>';
    } else {
      groups(jobs).forEach(function (g) {
        body += '<div class="grp"><span>' + esc(g.label) + (g.missing ? ' <span class="miss">· folder missing</span>' : "") + "</span></div>";
        g.jobs.forEach(function (job) { body += row(job); });
      });
    }
    var head =
      '<div class="hdr"><h2>Schedules</h2>' +
      '<span class="sub">' + counts.total + (counts.total === 1 ? " job · " : " jobs · ") + counts.enabled + " enabled" +
        (counts.failing ? ' · <span class="bad">' + counts.failing + " failing</span>" : "") +
        (counts.dueSoon ? " · " + counts.dueSoon + " due <1h" : "") + "</span>" +
      '<span class="right">' + keeperPill(d.keeper) + "</span></div>" +
      '<div class="tabs">' +
        tab("all", "All " + counts.total) + tab("chat", "Chat " + counts.chat) + tab("keeper", "Keeper " + counts.keeper) +
      "</div>";
    var here = "";
    try { here = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { here = ""; }
    var foot = '<div class="foot"><span>' + (here && here !== "UTC" ? "your time · " : "") + "schedules fire in UTC · as of " + esc(utc(d.at)) +
      "</span>" + (d.readOnly ? '<span>read-only here · act inside PiChamber</span>' : "") +
      (d.keeper && d.keeper.enabled ? "" : '<span class="warn">no keeper</span>') +
      '<button data-act="refresh">Refresh</button></div>';
    root.innerHTML = head + body + foot;
  }
  function tab(id, label) {
    return '<button class="tab' + (filter === id ? " on" : "") + '" data-filter="' + id + '">' + esc(label) + "</button>";
  }

  root.addEventListener("click", function (event) {
    var el = event.target;
    var tabEl = el.closest("[data-filter]");
    if (tabEl) { filter = tabEl.getAttribute("data-filter"); render(); return; }
    var btn = el.closest("[data-act]");
    if (btn) {
      var act = btn.getAttribute("data-act");
      if (act === "refresh") { send("sched", "refresh"); if (REMOTE) poll(); return; }
      var det = el.closest("[data-det]");
      var id = det ? det.getAttribute("data-det") : null;
      if (!id) return;
      if (act === "remove" && !confirm("Remove job " + id + "?")) return;
      btn.disabled = true; send("sched", act + " " + id);
      return;
    }
    var rowEl = el.closest("[data-id]");
    if (rowEl) {
      var rid = rowEl.getAttribute("data-id");
      openId = openId === rid ? null : rid;
      render();
    }
  });

  function send(command, args) {
    if (!REMOTE) { if (PC.run) PC.run(command, args); return; }
    fetch("action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: command, args: args })
    }).then(function () { poll(); }).catch(function () {});
  }
  function poll() {
    fetch("state.json", { cache: "no-store" }).then(function (r) { return r.json(); }).then(onData).catch(function () {});
  }
  function onData(d) { last = d; READ_ONLY = Boolean(d && d.readOnly); render(); }
  if (!REMOTE) {
    if (PC.onData) PC.onData(onData);
    if (PC.data) onData(PC.data);
  } else {
    poll();
    setInterval(poll, 5000);
  }
  setInterval(function () { if (last) render(); }, 30000);
})();
</script>
</body></html>`;
