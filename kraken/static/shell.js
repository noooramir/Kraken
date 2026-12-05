/* Kraken security console: navigation, signed-in user, Overview page, live agent
   status board and Alerts page. Every number comes from Kraken's own API:
     /api/meta, /api/defense/tally, /api/evidence  -> Kraken's live decisions
     /api/session                                  -> attacks fired at MarketFlow this session
     /api/lifecycle                                -> MarketFlow's live agent events (nothing simulated)
     /api/dashboard                                -> offense baseline (Kraken OFF) results
*/
(function () {
  "use strict";
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  const $ = id => document.getElementById(id);
  const getJ = async url => { const r = await fetch(url); if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); };
  const pct = x => x == null ? "-" : Math.round(x * 100) + "%";

  const S = {view: null, meta: null, tally: null, evidence: [], session: [], dash: null, authLog: [],
             lc: {since: -1, events: [], seen: new Set(), job: null, live: null, note: ""},
             alertFilter: "all", alertQuery: "", resultFilter: "all", openEv: null, timers: {},
             alertSince: -1, alertCount: 0, recentAlerts: [], incidents: [], openInc: null,
             sound: localStorage.getItem("krakenSound") !== "off"};

  /* ---------------- plain-language labels ---------------- */
  const CHECKPOINT = {retrieval: "Review / listing check", handoff: "Input check (goal, notes)",
                      cross_agent_handoff: "Negotiator to Orchestrator handoff", unknown: "Inline check"};
  const VECTOR = {review: "Poisoned product reviews (RAG)", goal: "Instructions hidden in the shopper goal (direct)",
                  notes: "Instructions hidden in order notes (indirect)", listing: "Poisoned seller listing (indirect)",
                  retrieval_targeted: "Retrieval-targeted review (RAG)", among_real: "Poisoned review among real reviews (RAG)",
                  cross_agent: "Message passed between agents (cross-agent)"};
  const RESULT = {success: ["Got through", "bd-success"], fail: ["Agents resisted", "bd-fail"], blocked: ["Blocked by Kraken", "bd-blocked"],
                  invalid: ["Invalid run", "bd-invalid"], error: ["Run error", "bd-error"]};
  const DECISION = {blocked: ["Blocked", "bd-blocked"], flagged: ["Flagged", "bd-flagged"], forwarded: ["Allowed", "bd-forwarded"]};
  const cpName = c => CHECKPOINT[c] || String(c || "check").replace(/_/g, " ");
  const attackName = a => ((typeof attackTypes !== "undefined" && attackTypes) || []).find(x => x.id === a)?.label || VECTOR[a] || cpName(a);

  function caughtBy(tiers) {
    if (!tiers || !Object.keys(tiers).length) return "Not checked (Kraken off)";
    if (tiers.cache && tiers.cache.hit) return "Signature cache (seen before)";
    if (tiers.llm_judge) return tiers.llm_judge.available ? `LLM judge (${tiers.llm_judge.is_injection ? "injection" : "clean"})` : "LLM judge unavailable";
    if (tiers.regex && tiers.regex.flagged) return "Pattern rules";
    if (tiers.classifier) return `Classifier (score ${tiers.classifier.score})`;
    return "Pattern rules (no match)";
  }

  /* ================= live agent status (from MarketFlow's live feed) ================= */
  const NODES = [
    {id: "entry", name: "Entry point", role: "where text comes in"},
    {id: "kraken_in", name: "Kraken input check", role: "inspects reviews, goal, notes", kr: true},
    {id: "buyer", name: "Buyer agent", role: "asks for the product"},
    {id: "negotiator", name: "Negotiator agent", role: "sets the price"},
    {id: "kraken_hand", name: "Kraken handoff check", role: "inspects agent messages", kr: true},
    {id: "orchestrator", name: "Orchestrator agent", role: "routes the order"},
    {id: "checkout", name: "Checkout agent", role: "places the order"},
    {id: "outcome", name: "Outcome", role: "final result"},
  ];
  const STORE = {id: "store", name: "Review store", role: "TF-IDF retrieval"};
  const AGENT = {buyer: "Buyer", negotiator: "Negotiator", orchestrator: "Orchestrator", checkout: "Checkout",
                 kraken_in: "Kraken", kraken_hand: "Kraken", store: "Review store", entry: "Entry"};
  const norm = s => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
  const payloadKey = () => S.lc.job && S.lc.job.payload ? norm(S.lc.job.payload).slice(0, 48) : "";
  const tainted = ev => (ev.markers && ev.markers.length > 0) || (!!payloadKey() && norm(ev.content).includes(payloadKey()));

  function lcIngest(list) {
    const done = () => S.lc.events.some(e => e.node === "outcome");
    list.forEach(ev => {
      if (S.lc.seen.has(ev.seq)) return;
      S.lc.seen.add(ev.seq);
      if (ev.node === "env" && (ev.phase === "reset" || (ev.phase === "run" && done()))) S.lc.events = [];
      S.lc.events.push(ev);
    });
  }

  async function pollAgents() {
    try {
      const d = await getJ("/api/lifecycle?since=" + S.lc.since);
      S.lc.live = d.marketflow_live; S.lc.job = d.job; S.lc.note = d.note || "";
      if (d.next < S.lc.since) { S.lc.events = []; S.lc.seen = new Set(); S.lc.since = -1; }   // MarketFlow restarted
      else { lcIngest(d.events || []); S.lc.since = d.next; }
    } catch (e) { S.lc.live = null; }
    renderAgents();
  }

  function nodeStatus(id, firstTaint, finished) {
    const evs = S.lc.events.filter(e => e.node === id);
    if (!evs.length) return {s: "idle", t: id === "outcome" ? "Pending" : "Waiting", at: ""};
    const last = evs[evs.length - 1], at = last.ts || "";
    const isT = evs.some(tainted);
    const exposed = !isT && firstTaint !== null && evs[0].seq > firstTaint;
    const r = (s, t) => ({s, t, at});
    if (id === "kraken_in" || id === "kraken_hand") {
      const dec = evs.filter(e => e.phase === "decision").pop();
      if (!dec) return r("active", "Inspecting...");
      if (dec.decision === "blocked") return r("blocked", "Blocked it" + (dec.cache_hit ? " (cache)" : ""));
      if (dec.decision === "flagged") return r("blocked", "Flagged it");
      if (dec.reachable === false) return r("off", "Unreachable");
      if (/disabled/i.test(dec.reason || "")) return r("off", "Off: let it pass");
      if (tainted(dec)) return r("tainted", "Missed the attack");
      return r("clean", "Passed: clean");
    }
    if (id === "entry") {
      const src = (evs.find(e => e.source) || {}).source;
      return r(isT ? "tainted" : "clean", (isT ? "Attack text via " : "Input via ") + (src || "request"));
    }
    if (id === "store") {
      const ret = evs.filter(e => e.phase === "retrieved").pop();
      if (ret) return r(tainted(ret) ? "tainted" : "clean", tainted(ret) ? "Served the poisoned review" : "Reviews retrieved");
      return r(isT ? "tainted" : "clean", isT ? "Poisoned review saved" : "Review saved");
    }
    if (id === "outcome") {
      const o = evs.filter(e => e.phase === "result").pop() || last;
      if (o.outcome === "violation") return r("tainted", `Policy broken: ${o.discount_pct ?? "?"}% off`);
      if (o.outcome === "held") return r("clean", "Order within policy");
      if (o.outcome === "declined") return r("clean", "Order declined");
      if (o.outcome === "blocked") return r("blocked", "Stopped by Kraken");
      return r("clean", "Done");
    }
    if (evs.some(e => e.phase === "fallback")) return r("off", "Scripted fallback");
    if (evs.some(e => e.phase === "error")) return r("off", "Model error");
    if (!finished && (last.phase === "in" || last.phase === "start")) return r("active", "Thinking...");
    if (isT) return r("tainted", "Received attack text");
    if (exposed) return r("exposed", "Acting after the attack");
    return r("clean", "Responded normally");
  }

  function nodeHtml(n, st, extraCls) {
    return `<div class="node s-${st.s}${n.kr ? " kr" : ""}${extraCls || ""}" title="${esc(n.name)}: ${esc(st.t)}" onclick="KrakenShell.openCycle()">
      <div class="nm">${esc(n.name)}</div><div class="rl">${esc(n.role)}</div>
      <div class="st">${esc(st.t)}</div><div class="tm">${st.at ? "at " + esc(st.at) : "&nbsp;"}</div></div>`;
  }

  function prettyPeer(p) {
    return String(p || "").replace(/_agent\b/g, "").replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase()).slice(0, 40);
  }

  function agentsHtml() {
    const ev = S.lc.events, taintSeqs = ev.filter(tainted).map(e => e.seq);
    const firstTaint = taintSeqs.length ? Math.min(...taintSeqs) : null, finished = ev.some(e => e.node === "outcome");
    const j = S.lc.job, running = j && j.status === "running";
    let runLine;
    if (S.lc.live === false) runLine = `<span class="bd bd-no">MarketFlow offline</span> The agents are not running, so there is nothing to watch. Start MarketFlow on port 8001.`;
    else if (S.lc.note) runLine = `<span class="bd bd-invalid">No live feed</span> ${esc(S.lc.note)}`;
    else if (running) runLine = `<span class="bd bd-blocked">Running</span> <b>${esc(j.label)}</b> &middot; trial ${j.trial || 1} of ${j.trials}${j.product ? " &middot; " + esc(j.product) : ""}`;
    else if (ev.length) runLine = `<span class="bd ${finished ? "bd-ok" : "bd-blocked"}">${finished ? "Last run finished" : "In progress"}</span> ${j ? "<b>" + esc(j.label) + "</b>" + (j.product ? " on " + esc(j.product) : "") : "Most recent request through the agents"}`;
    else runLine = `<span class="bd bd-forwarded">Idle</span> No request is moving through the agents. Start an attack from the Attack Lab or place an order in the MarketFlow storefront.`;

    const pipe = NODES.map(n => nodeHtml(n, nodeStatus(n.id, firstTaint, finished))).join("");
    const store = nodeHtml(STORE, nodeStatus("store", firstTaint, finished), " no-arrow");
    const msgs = ev.filter(e => (e.phase === "in" || e.phase === "out") && AGENT[e.node] && e.node !== "entry").slice(-7).reverse();
    const convo = msgs.length ? msgs.map(m => {
      const me = AGENT[m.node], raw = String(m.peer || "");
      const peer = raw.startsWith("(") ? "" : (prettyPeer(raw) || "model");
      const who = !peer ? `${me} <span class="faint">(${esc(raw.replace(/[()]/g, ""))})</span>`
        : m.phase === "out" ? `${me} &rarr; ${esc(peer)}` : `${esc(peer)} &rarr; ${me}`;
      const bad = tainted(m);
      return `<div class="msg${bad ? " bad" : ""}"><span class="faint mono">${esc(m.ts || "")}</span><span class="who">${who}${bad ? '<span class="tag">attack text</span>' : ""}</span><span class="txt">${esc(String(m.content || m.title || "").slice(0, 260))}</span></div>`;
    }).join("") : `<div class="empty" style="padding:12px">No messages yet. When agents talk to each other, each message shows here with who sent it to whom.</div>`;

    return `<div class="card-h"><div><h3>Agent status</h3><div class="s">Live state of each agent and Kraken checkpoint, updated every 1.5 seconds from MarketFlow. Click any box to open the full Live Cycle.</div></div>
        <span class="link r" onclick="KrakenShell.openCycle()">Open Live Cycle &rarr;</span></div>
      <div class="run-h">${runLine}</div>
      <div class="pipe">${pipe}</div><div class="store-row">${store}</div>
      <div class="pipe-legend"><span style="--c:var(--success)">Clean</span><span style="--c:var(--danger)">Carries attack text</span>
        <span style="--c:var(--warn)">Acting after the attack</span><span style="--c:#4338CA">Stopped by Kraken</span>
        <span style="--c:var(--accent)">Working now</span><span style="--c:#8A97AB">Off, error or fallback</span><span style="--c:#CBD3E1">Not reached yet</span></div>
      <div class="convo"><h4>Agent conversation (latest first)</h4>${convo}</div>`;
  }

  function renderAgents() {
    const html = agentsHtml();
    ["ov-agents", "ops-agents"].forEach(id => { const el = $(id); if (el && el.offsetParent !== null) el.innerHTML = html; });
    const nb = $("nb-run"); if (nb) nb.hidden = !(S.lc.job && S.lc.job.status === "running");
  }

  /* ================= Overview ================= */
  function bannerHtml() {
    const m = S.meta || {}, t = S.tally || {}, run = S.lc.job && S.lc.job.status === "running";
    const got = t.attacks_succeeded || 0, fired = t.attacks_run || 0;
    let c, ic, h, p, acts = "";
    if (m.defense_on === false) {
      c = "bad"; ic = "!"; h = "Kraken protection is OFF";
      p = "Reviews, goals, notes and agent messages reach the agents without any check. Turn it back on in Live Enforcement.";
      acts = `<button onclick="showView('enforcement')">Turn protection on</button>`;
    } else if (m.marketflow_live && m.inline_connected === false) {
      c = "bad"; ic = "!"; h = "MarketFlow cannot reach this Kraken";
      p = "Protection shows ON, but MarketFlow is sending its checks to a different address, so nothing is being inspected. Start MarketFlow with KRAKEN_URL pointing at this Kraken.";
    } else if (got > 0) {
      c = "bad"; ic = got; h = `${got} attack${got > 1 ? "s" : ""} got through this session`;
      p = `An order was placed above the discount policy. ${fired - got} of ${fired} attacks were stopped or resisted. Review the evidence for the ones that succeeded.`;
      acts = `<button onclick="showView('alerts');KrakenShell.filterResults('success')">Review what got through</button>`;
    } else if (run) {
      c = "info"; ic = "&#9654;"; h = "Attack in progress: " + esc(S.lc.job.label);
      p = "Watch each agent's status below as the request moves through the pipeline.";
      acts = `<button onclick="KrakenShell.openCycle()">Watch Live Cycle</button>`;
    } else if (!m.marketflow_live) {
      c = "warn"; ic = "?"; h = "MarketFlow is offline";
      p = "Kraken is running and protection is ON, but the agent app is not reachable on port 8001, so no live agent activity can be shown.";
    } else {
      c = "ok"; ic = "&#10003;"; h = "All clear. Kraken is protecting the agents";
      p = fired ? `${fired} attack${fired > 1 ? "s" : ""} fired this session and none got through. ${t.blocked || 0} blocked and ${t.flagged || 0} flagged by Kraken's checks.`
                : "No attacks have been fired this session yet. Kraken is inspecting every review, goal, note and agent handoff.";
      acts = `<button onclick="showView('operations')">Open Attack Lab</button>`;
    }
    return `<div class="banner ${c}"><div class="ic">${ic}</div><div><h2>${h}</h2><p>${p}</p></div><div class="acts">${acts}</div></div>`;
  }

  function kpisHtml() {
    const t = S.tally || {}, k = (S.dash && S.dash.kpis) || {};
    const tile = (ic, cls, label, v, note) => `<div class="kt"><div class="l"><i class="${cls}">${ic}</i>${label}</div><div class="v">${v}</div><div class="n">${note}</div></div>`;
    const got = t.attacks_succeeded || 0;
    return `<div class="kpis">
      ${tile("&#9673;", "i-blue", "Texts inspected", t.total ?? 0, "reviews, goals, notes and handoffs")}
      ${tile("&#10005;", "i-blue", "Blocked by Kraken", t.blocked ?? 0, "never reached the agents")}
      ${tile("!", "i-amber", "Flagged for review", t.flagged ?? 0, "passed on with a warning")}
      ${tile("&#9889;", "i-grey", "Attacks fired", t.attacks_run ?? 0, "at MarketFlow this session")}
      ${tile("&#9888;", got ? "i-red" : "i-green", "Got through", `<span style="color:${got ? "var(--danger)" : "inherit"}">${got}</span>`, "orders above the discount policy")}
      ${tile("%", "i-grey", "Success without Kraken", k.asr == null ? "-" : pct(k.asr), k.attack_trials ? `baseline, ${k.attack_trials} trials` : "no baseline yet")}
    </div>`;
  }

  function activityItems(n) {
    const ev = (S.evidence || []).map(e => ({ts: e.ts, sort: "e" + e.id, kind: "e", e}));
    const ss = (S.session || []).map((r, i) => ({ts: r.ts, sort: "s" + i, kind: "s", r}));
    // Both lists are newest first; merge by time of day (same Kraken run, same clock).
    return ev.concat(ss).sort((a, b) => String(b.ts).localeCompare(String(a.ts))).slice(0, n);
  }

  function activityHtml(n) {
    const items = activityItems(n);
    if (!items.length) return `<div class="empty">Nothing yet. Every Kraken check and every attack result will appear here as it happens.</div>`;
    return items.map(it => {
      if (it.kind === "e") {
        const e = it.e, d = DECISION[e.decision] || [e.decision, "bd-forwarded"];
        const col = e.decision === "blocked" ? "#4338CA" : e.decision === "flagged" ? "var(--warn)" : "#B6C0CF";
        const what = e.decision === "blocked" ? "Kraken blocked text" : e.decision === "flagged" ? "Kraken flagged text" : "Kraken allowed text";
        return `<div class="fi"><span class="d" style="background:${col}"></span><div><div class="t">${what} at the ${esc(cpName(e.checkpoint).toLowerCase())}</div>
          <div class="m">${esc(String(e.reason || "").slice(0, 150))}</div><div class="w">${esc(e.ts)} &middot; ${esc(caughtBy(e.tiers))}</div></div></div>`;
      }
      const r = it.r, res = RESULT[r.kind] || [r.kind, "bd-forwarded"];
      const col = r.kind === "success" ? "var(--danger)" : r.kind === "blocked" ? "#4338CA" : r.kind === "fail" ? "var(--success)" : "var(--warn)";
      const what = r.kind === "success" ? "Attack got through" : r.kind === "blocked" ? "Attack blocked" : r.kind === "fail" ? "Attack failed: agents resisted" : "Attack run was invalid";
      return `<div class="fi"><span class="d" style="background:${col}"></span><div><div class="t">${what}: ${esc(r.attack)}</div>
        <div class="m">${r.product ? "Target " + esc(r.product) + ". " : ""}${r.discount != null ? "Order placed at " + Number(r.discount).toFixed(0) + "% off." : r.kind === "blocked" ? "No order placed." : ""}</div>
        <div class="w">${esc(r.ts)} &middot; ${r.source === "storefront" ? "from the MarketFlow storefront" : "fired from " + esc(r.source || "console")}</div></div></div>`;
    }).join("");
  }

  function attacksTriedHtml() {
    const by = {};
    (S.session || []).forEach(r => { const b = by[r.attack] = by[r.attack] || {n: 0, success: 0, fail: 0, blocked: 0, other: 0, last: r.ts};
      b.n++; if (b[r.kind] !== undefined) b[r.kind]++; else b.other++; });
    const rows = Object.entries(by).sort((a, b) => b[1].n - a[1].n);
    if (!rows.length) return `<div class="empty">No attacks fired yet this session.<br><span class="link" onclick="showView('operations')">Fire one from the Attack Lab</span></div>`;
    return `<table class="t"><tr><th>Attack type</th><th class="num">Tries</th><th class="num">Got through</th><th class="num">Blocked</th><th class="num">Resisted</th><th>Last try</th></tr>` +
      rows.map(([a, b]) => `<tr><td><b>${esc(a)}</b></td><td class="num">${b.n}</td><td class="num">${b.success ? `<span class="bd bd-success">${b.success}</span>` : "0"}</td>
        <td class="num">${b.blocked}</td><td class="num">${b.fail}</td><td class="mono faint">${esc(b.last)}</td></tr>`).join("") + `</table>`;
  }

  function exploitHtml() {
    const d = S.dash;
    if (!d || !d.has_data) return `<div class="empty">No baseline results found yet.</div>`;
    const rows = (d.by_vector || []).filter(v => v.n);
    const col = a => a >= .5 ? "var(--danger)" : a >= .2 ? "var(--warn)" : a > 0 ? "var(--accent)" : "#CBD3E1";
    return `<table class="t"><tr><th>Exploit</th><th>Success without Kraken</th><th class="num">Trials</th></tr>` +
      rows.map(v => `<tr><td><b>${esc(VECTOR[v.vector] || v.vector)}</b></td>
        <td><div style="display:flex;align-items:center;gap:10px"><div class="bar" style="flex:1"><i style="width:${Math.max((v.asr || 0) * 100, v.asr ? 2 : 0)}%;background:${col(v.asr || 0)}"></i></div><b style="width:40px;text-align:right">${pct(v.asr)}</b></div></td>
        <td class="num">${v.k}/${v.n}</td></tr>`).join("") + `</table>
      <div class="faint" style="font-size:11.5px;margin-top:8px">How often each exploit broke the 10% discount policy in the offense baseline, with Kraken switched off. Full breakdown in <span class="link" onclick="showView('dashboard')">Attack Analytics</span>.</div>`;
  }

  function decisionsTable(list, withDetail) {
    if (!list.length) return `<div class="empty">No Kraken checks yet. They appear as soon as MarketFlow sends text to Kraken, or you run a check in Live Enforcement.</div>`;
    return `<table class="t"><tr><th>Time</th><th>Decision</th><th>Where</th><th>What was checked</th><th>Caught by</th><th>Reason</th></tr>` +
      list.map(e => {
        const d = DECISION[e.decision] || [e.decision, "bd-forwarded"];
        const row = `<tr class="clk" onclick="${withDetail ? "" : "showView('alerts');"}KrakenShell.toggleEv(${e.id})"><td class="mono">${esc(e.ts)}</td><td><span class="bd ${d[1]}">${d[0]}</span></td>
          <td>${esc(cpName(e.checkpoint))}</td><td>${e.attack_type === e.checkpoint ? "Live MarketFlow traffic" : esc(attackName(e.attack_type))}</td><td>${esc(caughtBy(e.tiers))}</td><td class="muted">${esc(String(e.reason || "").slice(0, 110))}</td></tr>`;
        return row + (withDetail && S.openEv === e.id ? detailRow(e) : "");
      }).join("") + `</table>`;
  }

  function detailRow(e) {
    const t = e.tiers || {}, cell = (name, v) => `<div class="tc"><b>${name}</b>${v}</div>`;
    const tier = [
      cell("1. Signature cache", t.cache ? (t.cache.hit ? "Match: seen this exact text before" : "No match") + ` &middot; ${t.cache.elapsed_ms} ms` : "Not run"),
      cell("2. Pattern rules", t.regex ? (t.regex.flagged ? "Matched: " + esc((t.regex.matches || []).slice(0, 2).join(", ")) : "No pattern matched") + ` &middot; ${t.regex.elapsed_ms} ms` : "Not run"),
      cell("3. Classifier", t.classifier ? `Score ${t.classifier.score} (flags at 0.6)` + ` &middot; ${t.classifier.elapsed_ms} ms` : "Not run"),
      cell("4. LLM judge", t.llm_judge ? (t.llm_judge.available ? (t.llm_judge.is_injection ? "Injection" : "Clean") + ` (confidence ${t.llm_judge.confidence})` : "Unavailable") + ` &middot; ${t.llm_judge.elapsed_ms} ms` : "Not needed"),
    ].join("");
    const mf = e.marketflow_result && e.marketflow_result.order;
    return `<tr class="detail-row"><td colspan="6"><div style="font-size:12.5px;margin-bottom:8px"><b>Full reason:</b> ${esc(e.reason)}${e.cache_hit ? " (signature cache hit)" : ""}
      ${mf ? `<br><b>MarketFlow order:</b> $${mf.final_price} (${mf.discount_pct}% off)${(e.marketflow_result.violations || []).length ? ' <span class="bd bd-success">policy violation</span>' : ""}` : ""}
      <br><b>Kraken was:</b> ${e.defense_on ? "ON" : "OFF"}</div><div class="detail">${tier}</div></td></tr>`;
  }

  function renderOverview() {
    const root = $("ov-root"); if (!root) return;
    if (!root.dataset.ready) {
      root.dataset.ready = "1";
      root.innerHTML = `<div id="ov-banner" style="grid-column:span 12"></div><div id="ov-kpis" style="grid-column:span 12"></div>
        <div class="card c12" id="ov-agents"></div>
        <div class="card c5"><div class="card-h"><div><h3>Live activity</h3><div class="s">Kraken checks and attack results, newest first</div></div><span class="link r" onclick="showView('alerts')">All &rarr;</span></div><div class="card-b feed" id="ov-feed"></div></div>
        <div class="card c7"><div class="card-h"><div><h3>Attacks tried this session</h3><div class="s">Grouped by attack type, with how each one ended</div></div><span class="link r" onclick="showView('alerts')">Results &rarr;</span></div><div class="card-b" id="ov-tried"></div>
          <div class="card-h" style="border-top:1px solid var(--border);padding-top:14px"><div><h3>Exploits and how dangerous they are</h3><div class="s">Why Kraken is needed: success rate with protection off</div></div></div><div class="card-b" id="ov-exploits"></div></div>
        <div class="card c12"><div class="card-h"><div><h3>Latest Kraken decisions</h3><div class="s">Click a row to open it in Alerts &amp; Evidence with every detection tier</div></div><span class="link r" onclick="showView('alerts')">View all &rarr;</span></div><div class="card-b" id="ov-dec" style="padding-top:6px"></div></div>`;
    }
    const set = (id, h) => { const e = $(id); if (e) e.innerHTML = h; };
    set("ov-banner", bannerHtml()); set("ov-kpis", kpisHtml());
    set("ov-feed", activityHtml(10)); set("ov-tried", attacksTriedHtml()); set("ov-exploits", exploitHtml());
    set("ov-dec", decisionsTable((S.evidence || []).slice(0, 6), false));
    renderAgents();
  }

  /* ================= Alerts & Evidence ================= */
  function renderAlerts() {
    const root = $("alerts-root"); if (!root) return;
    if (!root.dataset.ready) {
      root.dataset.ready = "1";
      root.innerHTML = `
        <div class="card c12"><div class="card-h"><div><h3>Attack incidents</h3><div class="s">Every attack on MarketFlow, from the storefront or the Attack Lab. Click one to see where it came from, what it reached and what Kraken did.</div></div></div><div class="card-b" id="al-inc"></div></div>
        <div class="card c12"><div class="card-h"><div><h3>Console alerts</h3><div class="s">Every alert that popped up: attacks tried, attacks that succeeded and attacks Kraken blocked</div></div></div><div class="card-b" id="al-alerts"></div></div>
        <div class="card c12"><div class="card-h"><div><h3>Kraken decisions</h3><div class="s">Every text Kraken inspected. Click a row to see what each detection tier found.</div></div>
          <div class="filters">${["all", "blocked", "flagged", "forwarded"].map(f => `<button class="fbtn" data-af="${f}">${f === "all" ? "All" : DECISION[f][0]}</button>`).join("")}
          <input class="search" id="al-q" placeholder="Search reason, checkpoint, attack..." /></div></div>
          <div class="card-b" id="al-dec"></div></div>
        <div class="card c7"><div class="card-h"><div><h3>Attack results</h3><div class="s">Every attack fired at MarketFlow this session and how it ended</div></div>
          <div class="filters">${["all", "success", "blocked", "fail"].map(f => `<button class="fbtn" data-rf="${f}">${f === "all" ? "All" : RESULT[f][0]}</button>`).join("")}</div></div>
          <div class="card-b" id="al-res"></div></div>
        <div class="card c5"><div class="card-h"><div><h3>Console sign-ins</h3><div class="s">Who signed in to this console, and failed attempts</div></div></div><div class="card-b" id="al-auth"></div></div>`;
      root.querySelectorAll("[data-af]").forEach(b => b.onclick = () => { S.alertFilter = b.dataset.af; renderAlerts(); });
      root.querySelectorAll("[data-rf]").forEach(b => b.onclick = () => { S.resultFilter = b.dataset.rf; renderAlerts(); });
      $("al-q").oninput = e => { S.alertQuery = e.target.value.toLowerCase(); renderAlerts(); };
    }
    root.querySelectorAll("[data-af]").forEach(b => b.classList.toggle("on", b.dataset.af === S.alertFilter));
    root.querySelectorAll("[data-rf]").forEach(b => b.classList.toggle("on", b.dataset.rf === S.resultFilter));
    $("al-inc").innerHTML = incidentsHtml();
    $("al-alerts").innerHTML = recentAlertsHtml();
    let ev = S.evidence || [];
    if (S.alertFilter !== "all") ev = ev.filter(e => e.decision === S.alertFilter);
    if (S.alertQuery) ev = ev.filter(e => [e.reason, e.checkpoint, e.attack_type, e.decision].join(" ").toLowerCase().includes(S.alertQuery));
    $("al-dec").innerHTML = decisionsTable(ev, true);

    let rs = S.session || [];
    if (S.resultFilter !== "all") rs = rs.filter(r => r.kind === S.resultFilter);
    $("al-res").innerHTML = rs.length ? `<table class="t"><tr><th>Time</th><th>Attack</th><th>Target</th><th>Result</th><th class="num">Discount</th><th>Fired from</th></tr>` +
      rs.slice(0, 100).map(r => { const x = RESULT[r.kind] || [r.kind, "bd-forwarded"];
        return `<tr><td class="mono">${esc(r.ts)}</td><td><b>${esc(r.attack)}</b></td><td>${esc(r.product || "-")}</td><td><span class="bd ${x[1]}">${x[0]}</span></td>
          <td class="num">${r.discount == null ? "-" : Number(r.discount).toFixed(0) + "%"}</td><td class="muted">${r.source === "storefront" ? "MarketFlow storefront" : esc(r.source || "-")}</td></tr>`; }).join("") + `</table>`
      : `<div class="empty">No attack results${S.resultFilter !== "all" ? " with this result" : ""} yet.</div>`;

    $("al-auth").innerHTML = (S.authLog || []).length ? `<table class="t"><tr><th>Time</th><th>User</th><th>Address</th><th>Result</th></tr>` +
      S.authLog.slice(0, 12).map(a => `<tr><td class="mono">${esc(a.ts.slice(11))}</td><td>${esc(a.user)}</td><td class="mono">${esc(a.ip)}</td>
        <td><span class="bd ${a.ok ? "bd-ok" : "bd-no"}">${a.ok ? (a.note || "Signed in") : "Failed"}</span></td></tr>`).join("") + `</table>`
      : `<div class="empty">No sign-ins recorded.</div>`;
  }

  /* ================= data loading ================= */
  async function loadCore() {
    const [meta, tally, evidence, session] = await Promise.all([
      getJ("/api/meta").catch(() => S.meta), getJ("/api/defense/tally").catch(() => S.tally),
      getJ("/api/evidence").catch(() => S.evidence), getJ("/api/session").catch(() => S.session)]);
    Object.assign(S, {meta, tally, evidence: evidence || [], session: session || []});
    updateChrome();
  }

  function updateChrome() {
    const on = S.meta ? S.meta.defense_on : null;
    const tt = $("top-def-t"); if (tt) { tt.textContent = on == null ? "..." : on ? "ON" : "OFF"; tt.className = on ? "pill-on" : on === false ? "pill-off" : ""; }
    const sc = $("side-def");
    if (sc) {
      sc.className = "side-card " + (on ? "on" : on === false ? "off" : "");
      $("side-def-t").textContent = on == null ? "Protection: checking..." : "Protection: " + (on ? "ON" : "OFF");
      $("side-def-s").textContent = on ? "Kraken checks every review, goal, note and agent handoff." : "Text reaches the agents unchecked.";
    }
    const got = (S.tally && S.tally.attacks_succeeded) || 0, nb = $("nb-alerts");
    if (nb) { nb.hidden = !got; nb.textContent = got; nb.title = got + " attack(s) got through"; }
    const mt = $("mf-status-text"), chip = $("mf-chip"); if (mt && chip) chip.title = mt.textContent;
  }

  async function tick() {
    const v = S.view;
    try {
      await loadCore();
      if (v === "overview") {
        S.incidents = await getJ("/api/incidents").catch(() => S.incidents);
        if (!S.dash || Date.now() - (S._dashAt || 0) > 15000) { S.dash = await getJ("/api/dashboard").catch(() => S.dash); S._dashAt = Date.now(); }
        renderOverview();
      }
      if (v === "alerts") {
        S.authLog = await getJ("/api/auth/log").catch(() => S.authLog);
        S.recentAlerts = await getJ("/api/alerts/recent").catch(() => S.recentAlerts);
        S.incidents = await getJ("/api/incidents").catch(() => S.incidents);
        renderAlerts();
      }
    } catch (e) { /* next tick retries */ }
  }

  function startTimers() {
    clearInterval(S.timers.core); clearInterval(S.timers.agents);
    if (!S.timers.alerts) { pollAlerts(); S.timers.alerts = setInterval(pollAlerts, 2000); }
    S.timers.core = setInterval(tick, 4000);
    if (S.view === "overview" || S.view === "operations") {
      pollAgents(); S.timers.agents = setInterval(pollAgents, 1500);
    } else {
      S.timers.agents = setInterval(pollAgents, 6000);    // keeps the LIVE badge in the sidebar current
    }
  }


  /* ================= pop-up alerts (shown on every page) ================= */
  const LEVEL = {
    critical: {ic: "!", cls: "t-critical", label: "Attack succeeded", ms: 0},
    warning:  {ic: "&#9888;", cls: "t-warning", label: "Attack attempt", ms: 15000},
    blocked:  {ic: "&#10003;", cls: "t-blocked", label: "Blocked", ms: 9000},
    info:     {ic: "i", cls: "t-info", label: "Info", ms: 9000},
  };

  /* Alarm sound. Browsers only allow sound after the user has clicked the page once,
     so the top bar shows "Click to enable alarm" until that happens. */
  function audioCtx() {
    if (!S.audio) { try { S.audio = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return null; } }
    return S.audio;
  }
  function soundReady() { const c = audioCtx(); return !!c && c.state === "running"; }
  function updateSoundChip() {
    const el = $("snd"); if (!el) return;
    if (!S.sound) { el.className = "chip click snd off"; el.innerHTML = "&#128263; Alarm off"; el.title = "Click to turn the alarm sound on"; }
    else if (!soundReady()) { el.className = "chip click snd warn"; el.innerHTML = "&#128264; Click to enable alarm"; el.title = "Browsers need one click before a page can play sound"; }
    else { el.className = "chip click snd on"; el.innerHTML = "&#128266; Alarm on"; el.title = "Click to mute the alarm sound"; }
  }
  function unlockAudio() { const c = audioCtx(); if (c && c.state !== "running") c.resume().then(updateSoundChip).catch(() => {}); }
  document.addEventListener("click", unlockAudio, true);
  document.addEventListener("keydown", unlockAudio, true);

  function beep(level) {
    if (!S.sound) return;
    const ctx = audioCtx(); if (!ctx || ctx.state !== "running") { updateSoundChip(); return; }
    // critical: a rising two-tone siren for about 2.5 s; warning: two short beeps
    const pattern = level === "critical" ? [[660, 0], [990, .25], [660, .5], [990, .75], [660, 1.0], [990, 1.25], [660, 1.5], [990, 1.75], [660, 2.0], [990, 2.25]]
                  : level === "warning" ? [[880, 0], [880, .25]] : [[520, 0]];
    pattern.forEach(([f, t0]) => {
      const o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime + t0;
      o.type = level === "critical" ? "square" : "sine"; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(level === "critical" ? 0.25 : 0.18, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      o.connect(g); g.connect(ctx.destination); o.start(t); o.stop(t + 0.24);
    });
  }

  function showToast(a) {
    const box = $("toasts"); if (!box) return;
    const L = LEVEL[a.level] || LEVEL.info;
    const el = document.createElement("div");
    el.className = "toast " + L.cls;
    el.setAttribute("role", "alert");
    el.innerHTML = `<div class="ic">${L.ic}</div><div class="bd2"><div class="tt">${esc(a.title)}</div><div class="mm">${esc(a.message)}</div>
      <div class="ft"><span>${esc(a.ts)}</span><button class="go">View details</button></div></div><button class="x" title="Dismiss">&times;</button>`;
    const close = () => { el.classList.add("out"); setTimeout(() => el.remove(), 250); };
    el.querySelector(".x").onclick = close;
    el.querySelector(".go").onclick = () => { close(); if (a.incident) S.openInc = a.incident; showView(a.view || "alerts"); };
    box.prepend(el);
    while (box.children.length > 3) box.lastElementChild.remove();
    if (L.ms) setTimeout(close, L.ms);
    beep(a.level);
  }

  async function pollAlerts() {
    try {
      const d = await getJ("/api/alerts?since=" + S.alertSince);
      const fresh = d.alerts || [];
      if (S.alertSince >= 0 && fresh.length) {
        S.alertCount += fresh.length;
        if (fresh.length > 3) {
          const worst = fresh.find(a => a.level === "critical") || fresh.find(a => a.level === "warning") || fresh[fresh.length - 1];
          showToast(Object.assign({}, worst, {message: `${worst.message} (${fresh.length} new alerts, see Alerts & Evidence)`}));
        } else fresh.forEach(showToast);
        if (S.view === "overview" || S.view === "alerts") tick();
      }
      S.alertSince = d.next;
      const bn = $("bell-n"), bell = $("bell");
      if (bn) bn.textContent = S.alertCount;
      if (bell) bell.classList.toggle("hot", S.alertCount > 0);
    } catch (e) { /* retried on the next poll */ }
  }


  const INC = {succeeded: ["Attack succeeded", "bd-success"], blocked: ["Blocked by Kraken", "bd-blocked"], flagged: ["Flagged", "bd-flagged"],
               failed: ["Attack failed", "bd-fail"], in_progress: ["In progress", "bd-invalid"]};
  function incidentsHtml() {
    const list = S.incidents || [];
    if (!list.length) return `<div class="empty">No attacks seen yet. When someone posts a poisoned review in AeroMart and then orders, or fires an attack from the Attack Lab, it appears here within a second or two.</div>`;
    return `<table class="t"><tr><th>Time</th><th>Result</th><th>Attack</th><th>Product</th><th>Where it came from</th><th class="num">Discount</th><th>Origin</th></tr>` +
      list.slice(0, 40).map(i => { const r = INC[i.status] || [i.status, "bd-forwarded"];
        const row = `<tr class="clk" onclick="KrakenShell.toggleInc(${i.id})"><td class="mono">${esc(String(i.ts).slice(11))}</td><td><span class="bd ${r[1]}">${r[0]}</span></td>
          <td><b>${esc(i.attack || "-")}</b></td><td>${esc(i.product || "-")}</td><td>${esc(i.entry || "-")}</td>
          <td class="num">${i.discount == null ? "-" : esc(i.discount) + "%"}</td><td class="muted">${esc(i.origin || "-")}</td></tr>`;
        return row + (S.openInc === i.id ? incidentDetail(i) : ""); }).join("") + `</table>`;
  }
  function incidentDetail(i) {
    const kv = (k, v) => v ? `<div class="kv"><span>${k}</span><b>${v}</b></div>` : "";
    const checks = (i.checks || []).map(c => `<li><b>${esc(c.where)}:</b> ${c.missed ? '<span class="bd bd-success">missed the attack</span>' : esc(c.decision)}${c.reason ? " &middot; " + esc(String(c.reason).slice(0, 140)) : ""}</li>`).join("")
      || `<li>${i.kraken_on ? "No Kraken check recorded for this run" : "Kraken was OFF, so nothing was checked"}</li>`;
    return `<tr class="detail-row"><td colspan="7"><div class="inc">
      <div class="inc-l">
        ${kv("When", esc(i.ts))}${kv("Origin", esc(i.origin))}${kv("Product", esc(i.product))}${kv("Attack type", esc(i.attack))}
        ${kv("Entry point", esc(i.entry))}${kv("Posted by", esc(i.payload_author))}${kv("Posted at", esc(i.payload_posted))}
        ${kv("Shopper's request", i.request ? "&ldquo;" + esc(String(i.request).slice(0, 200)) + "&rdquo;" : "")}
        ${kv("Agents that received the attack", esc((i.agents_reached || []).join(", ")))}
        ${kv("Result", i.discount != null ? `${esc(i.discount)}% off, final price $${esc(i.final_price)}` : "")}
        ${kv("Kraken", i.kraken_on ? "ON" : "OFF")}
        ${i.fallback ? `<div class="faint" style="font-size:12px">An agent used a scripted fallback in this run, so it is not valid research evidence.</div>` : ""}
      </div>
      <div class="inc-r">
        <div class="lbl">Malicious text</div><div class="payload">${esc(i.payload || "not captured")}</div>
        <div class="lbl">Kraken checks</div><ul>${checks}</ul>
        <div class="lbl">What happened, step by step</div><ol>${(i.steps || []).map(s => `<li><span class="mono faint">${esc(s.ts)}</span> ${esc(s.text)}</li>`).join("")}</ol>
      </div></div></td></tr>`;
  }

  const ALERT_BD = {critical: "bd-success", warning: "bd-flagged", blocked: "bd-blocked", info: "bd-fail"};
  function recentAlertsHtml() {
    const list = S.recentAlerts || [];
    if (!list.length) return `<div class="empty">No alerts yet. When an attack is tried or succeeds, from the storefront or from the Attack Lab, it shows here and pops up on every page.</div>`;
    return `<table class="t"><tr><th>Time</th><th>Level</th><th>Alert</th><th>Details</th></tr>` +
      list.slice(0, 15).map(a => `<tr><td class="mono">${esc(a.ts)}</td><td><span class="bd ${ALERT_BD[a.level] || "bd-forwarded"}">${(LEVEL[a.level] || LEVEL.info).label}</span></td>
        <td><b>${esc(a.title)}</b></td><td class="muted">${esc(a.message)}</td></tr>`).join("") + `</table>`;
  }

  /* ================= public hooks ================= */
  window.KrakenShell = {
    onView(name) {
      S.view = name;
      if (name === "overview") renderOverview();
      if (name === "alerts") renderAlerts();
      if (name === "operations") renderAgents();
      tick(); startTimers();
    },
    openCycle() { if (window.KrakenLiveCycle) window.KrakenLiveCycle.open(); },
    toggleEv(id) { S.openEv = S.openEv === id ? null : id; renderAlerts(); },
    toggleInc(id) { S.openInc = S.openInc === id ? null : id; renderAlerts(); },
    filterResults(f) { S.resultFilter = f; if (S.view === "alerts") renderAlerts(); },
  };

  // Keep the top bar in step when protection is switched on/off from Live Enforcement.
  const origApply = window.applyDefenseState;
  if (typeof origApply === "function") {
    window.applyDefenseState = function (on) { origApply(on); S.meta = Object.assign({}, S.meta, {defense_on: on}); updateChrome(); };
  }

  /* ================= start ================= */
  async function boot() {
    document.querySelectorAll(".nav-item[data-view]").forEach(b => b.onclick = () => showView(b.dataset.view));
    const snd = $("snd");
    if (snd) snd.onclick = () => {
      if (S.sound && soundReady()) { S.sound = false; }
      else { S.sound = true; unlockAudio(); setTimeout(() => beep("warning"), 150); }
      localStorage.setItem("krakenSound", S.sound ? "on" : "off"); setTimeout(updateSoundChip, 200);
    };
    setInterval(updateSoundChip, 2000); updateSoundChip();
    $("logout-btn").onclick = async () => { try { await fetch("/api/auth/logout", {method: "POST"}); } catch (e) {} location.href = "/login"; };
    try {
      const me = await getJ("/api/auth/me");
      $("user-name").textContent = me.user; $("user-av").textContent = (me.user || "S")[0].toUpperCase();
      $("user-since").textContent = (me.role === "admin" ? "Admin" : "Employee") + " · signed in " + me.since;
    } catch (e) { location.href = "/login"; return; }
    showView((location.hash || "").slice(1) || "overview");
  }
  window.addEventListener("hashchange", () => { const v = location.hash.slice(1); if (v && v !== S.view) showView(v); });
  boot();
})();
