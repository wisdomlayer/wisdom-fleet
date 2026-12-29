// Wisdom Fleet board. Vanilla JS: the daemon serves it, no build step.
"use strict";

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let state = null;
// A link can open a task and tab directly: #<task>/<tab>, e.g. #lead/persona.
const [hashSel, hashTab] = decodeURIComponent(location.hash.slice(1)).split("/");
let selected = hashSel || localStorage.getItem("fleet.sel") || null;
let tab = hashTab || null;
let term = null, fit = null, termSource = null, termAttempt = null;
let detailCache = null;

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "content-type": "application/json", "x-fleet-client": "1" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("on");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("on"), 3500);
}

async function act(fn, ok) {
  try {
    const r = await fn();
    if (ok) toast(ok);
    return r;
  } catch (e) {
    toast(e.message);
  }
}

const GROUPS = [
  ["needs_you", "Waiting for the lead"],
  ["running", "Running"],
  ["queued", "Queued"],
  ["held", "Held"],
  ["review", "Ready for review"],
  ["stopped", "Stopped"],
  ["landed", "Landed"],
];

function ago(iso) {
  if (!iso) return "";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.round(s / 3600)}h`;
}

function checkChips(checks) {
  return checks
    .map((c) => {
      const cls = ["fresh", "needs_review"].includes(c.verdict) ? "good" : ["stale", "failing", "open_items", "no_checks"].includes(c.verdict) ? "bad" : "";
      const label = c.kind === "tests_cover_last_edit" ? "tests" : "claims";
      return `<span class="chip ${cls}" title="${esc(c.details?.summary || "")}">${label}: ${esc(c.verdict.replace("_", " "))}</span>`;
    })
    .join("");
}

const HARNESS_LABEL = { claude: "Claude Code", codex: "Codex", pi: "Pi" };
const harnessChip = (h) => `<span class="chip harness h-${esc(h)}">${esc(HARNESS_LABEL[h] || h)}</span>`;
const LIVE = ["starting", "idle", "working"];

function leadCard() {
  const l = state.lead;
  const a = l?.attempt;
  let sub = "Not deployed. One agent that runs the workers for you.";
  if (a) {
    if (l.open.length) sub = l.open[0].kind === "approval" ? `Permission: ${l.open[0].payload.summary}` : l.open[0].kind === "question" ? `Question: ${l.open[0].payload.question}` : l.open[0].payload.message;
    else sub = `${a.last_activity || a.state} · ${ago(a.last_event_at)}`;
  }
  const chips = a ? `${harnessChip(a.harness)}<span class="chip">${esc(a.state)}</span>${!a.connected && LIVE.includes(a.state) ? `<span class="chip warn">not connected</span>` : ""}` : "";
  return `<div class="card lead ${selected === "lead" ? "sel" : ""} ${l?.open.length ? "needs" : ""}" data-id="lead"><div class="t">Lead</div><div class="s">${esc(sub)}</div><div>${chips}</div></div>`;
}

function renderBoard() {
  $("#repo").textContent = state.repo;
  const el = $("#board");
  let html = leadCard();
  for (const [key, label] of GROUPS) {
    const tasks = state.tasks.filter((t) => t.group === key);
    if (!tasks.length) continue;
    html += `<h3 class="${key === "needs_you" ? "needs" : ""}"><span>${label}</span><span>${tasks.length}</span></h3>`;
    for (const t of tasks) {
      const a = t.attempt;
      let sub = t.queuedReason || "";
      if (a) {
        if (t.open.length) sub = t.open[0].kind === "approval" ? `Permission: ${t.open[0].payload.summary}` : t.open[0].kind === "question" ? `Question: ${t.open[0].payload.question}` : t.open[0].payload.message;
        else if (!t.queuedReason) sub = `${a.last_activity || a.state} · ${ago(a.last_event_at)}`;
      }
      const chips = [
        t.persona ? `<span class="chip good" title="${esc(state.factory?.personas.find((p) => p.id === t.persona)?.summary || "Factory persona")}">${esc(t.persona)}</span>` : "",
        harnessChip(t.harness || "claude"),
        t.created_by === "lead" ? `<span class="chip">by lead</span>` : "",
        a?.sandbox ? `<span class="chip good" title="Runs in a ${esc(a.sandbox)} container: no permission prompts, only its worktree is writable">sandbox</span>` : "",
        a ? `<span class="chip">${esc(a.state)}</span>` : "",
        a && !a.headless && !a.connected && ["starting", "idle", "working"].includes(a.state) ? `<span class="chip warn">unknown: not connected</span>` : "",
        t.report ? `<span class="chip">reported</span>` : "",
        checkChips(t.checks),
        t.messages.some((m) => m.state === "uncertain") ? `<span class="chip warn">message unconfirmed</span>` : "",
      ].join("");
      html += `<div class="card ${t.id === selected ? "sel" : ""}" data-id="${t.id}"><div class="t">${esc(t.title)}</div><div class="s">${esc(sub)}</div><div>${chips}</div></div>`;
    }
  }
  const cands = state.candidates.slice(0, 6);
  if (cands.length) {
    html += `<h3><span>Candidates</span></h3>`;
    for (const c of cands) {
      const cls = c.state === "passed" || c.state === "landed" ? "good" : ["failed", "conflict", "stale"].includes(c.state) ? "bad" : "";
      const canLand = c.state === "passed" || c.state === "unchecked";
      html += `<div class="card cand"><span class="chip ${cls}">${esc(c.state)}</span> ${esc(c.id)} → ${esc(c.target)}<div class="s" title="${esc(c.detail)}">${esc(c.detail || "")}</div>${canLand ? `<button data-approve="${c.id}" data-unchecked="${c.state === "unchecked"}" class="primary">Fast-forward ${esc(c.target)}</button>` : ""}</div>`;
    }
  }
  if (!state.tasks.length) html += `<p class="muted" style="padding:8px">No tasks yet.</p>`;
  el.innerHTML = html;
  el.querySelectorAll(".card[data-id]").forEach((c) => c.addEventListener("click", () => select(c.dataset.id)));
  el.querySelectorAll("button[data-approve]").forEach((b) =>
    b.addEventListener("click", async (e) => {
      e.stopPropagation();
      const unchecked = b.dataset.unchecked === "true";
      if (unchecked && !confirm("This candidate was not checked. Land it anyway after reviewing it by hand?")) return;
      const r = await act(() => api("POST", `/api/candidates/${b.dataset.approve}/approve`, { allowUnchecked: unchecked }));
      if (r) toast(r.detail);
      refresh();
    }),
  );
}

function select(id) {
  selected = id;
  localStorage.setItem("fleet.sel", id);
  renderBoard();
  renderDetail(true);
}

function currentTask() {
  if (selected === "lead") return state?.lead || { id: "lead", lead: true, title: "Lead", open: [], messages: [], checks: [], attempt: null, status: "none" };
  return state?.tasks.find((t) => t.id === selected) || null;
}

const isLead = (t) => t && (t.id === "lead" || t.role === "lead");
const tabsFor = (t) => (isLead(t) ? ["terminal", "intent", "persona", "activity"] : ["output", "diff", "evidence", "intent", "persona", "activity"]);

function inboxHtml(t) {
  // Workers are headless: their questions and permission requests go to the lead, which answers them
  // (asking you first when it needs to). The board shows them, read-only.
  if (!isLead(t)) {
    if (!t.open.length) return "";
    const leadUp = state.lead?.attempt && LIVE.includes(state.lead.attempt.state);
    return `<div class="ask wait"><div class="q">Waiting for the lead</div>${t.open
      .map((i) => `<div>${esc(i.kind === "approval" ? `Permission: ${i.payload.summary || i.payload.tool_name}` : i.kind === "question" ? `Question: ${i.payload.question}` : i.payload.message)}</div>`)
      .join("")}<div class="muted">${leadUp ? "The lead answers this; it asks you when the decision is yours." : "The lead is not running: deploy it to answer."}</div><div class="row"><button data-lead-open>Open the lead</button></div></div>`;
  }
  return t.open
    .map((i) => {
      if (i.kind === "approval") {
        return `<div class="ask" data-i="${i.id}"><div class="q">Allow ${esc(i.payload.tool_name)}?</div><pre>${esc(JSON.stringify(i.payload.tool_input, null, 2))}</pre>
          <div class="row"><button class="primary" data-ans="allow">Allow</button><button data-ans="deny">Deny</button><button data-ans="terminal">Answer in terminal</button></div></div>`;
      }
      if (i.kind === "question") {
        const opts = (i.payload.options || []).map((o) => `<button data-pick="${esc(o)}">${esc(o)}</button>`).join("");
        return `<div class="ask" data-i="${i.id}"><div class="q">${esc(i.payload.question)}</div><div class="row">${opts}<input placeholder="Your answer" data-text><button class="primary" data-ans="text">Answer</button></div></div>`;
      }
      const qs = i.payload.questions ? `<pre>${esc(JSON.stringify(i.payload.questions, null, 2))}</pre>` : "";
      return `<div class="ask" data-i="${i.id}"><div class="q">${esc(i.payload.message)}</div>${qs}<div class="row"><button data-tab="terminal">Open terminal</button></div></div>`;
    })
    .join("");
}

function bindInbox(root) {
  root.querySelectorAll("button[data-lead-open]").forEach((b) => b.addEventListener("click", () => select("lead")));
  root.querySelectorAll(".ask").forEach((box) => {
    const id = box.dataset.i;
    box.querySelectorAll("button[data-ans]").forEach((b) =>
      b.addEventListener("click", async () => {
        const v = b.dataset.ans;
        const body = v === "allow" ? { allow: true } : v === "deny" ? { allow: false } : v === "terminal" ? { terminal: true } : { answer: $("input[data-text]", box).value };
        if (v === "text" && !body.answer.trim()) return toast("Type an answer first");
        await act(() => api("POST", `/api/interactions/${id}/answer`, body), "Answered");
        if (v === "terminal") setTab("terminal");
        refresh();
      }),
    );
    box.querySelectorAll("button[data-pick]").forEach((b) =>
      b.addEventListener("click", async () => {
        await act(() => api("POST", `/api/interactions/${id}/answer`, { answer: b.dataset.pick }), "Answered");
        refresh();
      }),
    );
    box.querySelectorAll("button[data-tab]").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));
  });
}

function renderDetail(full) {
  const el = $("#detail");
  const t = currentTask();
  if (!t) {
    closeTerminal();
    el.innerHTML = `<div class="empty">Select a task, or give the lead work with <b>Ask the lead</b>.</div>`;
    return;
  }
  const a = t.attempt;
  const live = a && LIVE.includes(a.state);
  const ctx = contextText(t);
  if (!tabsFor(t).includes(tab)) tab = tabsFor(t)[0];
  const head = isLead(t) ? leadHead(t, a, live) : `
    <h2>${esc(t.title)}</h2>
    <div class="meta">${esc(t.id)} · ${a ? `attempt ${a.n} · ${esc(a.branch)} · session ${esc(a.session_id.slice(0, 8))}${a.continues ? " (continues an earlier one)" : ""} · ${esc(a.state)}${ctx}` : esc(t.queuedReason || t.status)} · base ${esc(t.base_ref)}@${esc(t.base_commit.slice(0, 8))}</div>
    <div class="ctl">
      ${live ? `<button data-do="stop" class="danger">Stop</button>` : ""}
      ${a && (a.state === "exited" || a.state === "stopped") ? `<button data-do="resume">Resume session</button>` : ""}
      ${t.status === "queued" && !a ? `<button data-do="start">Start</button>` : ""}
      ${a ? `<button data-do="retry">Retry</button><button data-do="retry-fresh">Retry fresh</button><button data-do="verify">Verify with Wisdom</button><button data-do="land">Land…</button>` : ""}
      <button data-do="archive">Archive</button>
    </div>`;
  if (full || !$(".dhead", el)) {
    el.innerHTML = `<div class="dhead"></div><div class="inbox"></div>
      <div class="tabs">${tabsFor(t).map((x) => `<button data-t="${x}" class="${x === tab ? "on" : ""}">${x[0].toUpperCase() + x.slice(1)}</button>`).join("")}</div>
      <div class="pane"></div>
      ${isLead(t)
        ? `<div class="composer"><textarea placeholder="Tell the lead what you want done (saved first, typed when it is ready)" rows="2"></textarea><button class="primary" data-send>Send</button></div>`
        : `<div class="composer note muted">This worker runs headless and takes messages only from the lead. <a href="#" data-lead-open>Tell the lead</a> what you want changed.</div>`}`;
    el.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.t)));
    $("button[data-send]", el)?.addEventListener("click", sendMessage);
    $(".composer textarea", el)?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) sendMessage();
    });
    $("a[data-lead-open]", el)?.addEventListener("click", (e) => {
      e.preventDefault();
      select("lead");
    });
    renderPane();
  }
  if ((el.dataset.kind || "") !== (isLead(t) ? "lead" : "task")) {
    el.dataset.kind = isLead(t) ? "lead" : "task";
    if (!full) return renderDetail(true);
  }
  const dhead = $(".dhead", el);
  // Keep the lead's start form (harness, model, goal) while the developer is filling it in.
  if (!(isLead(t) && !live && dhead.querySelector("[data-leadform]") && dhead.contains(document.activeElement))) {
    const open = [...dhead.querySelectorAll("details[open]")].map((d) => d.dataset.known);
    dhead.innerHTML = head;
    for (const d of dhead.querySelectorAll("details")) d.open = open.includes(d.dataset.known);
    el.querySelectorAll(".ctl button").forEach((b) => b.addEventListener("click", () => control(b.dataset.do)));
  }
  const inbox = $(".inbox", el);
  const ids = t.open.map((i) => i.id).join(",");
  if (inbox.dataset.ids !== ids) {
    inbox.dataset.ids = ids;
    inbox.innerHTML = inboxHtml(t);
    bindInbox(inbox);
  }
  if ((tab === "terminal" || tab === "output") && a && termAttempt !== a.id) renderPane();
  if (tab === "evidence" && !full) renderEvidence(false);
}

const kTokens = (n) => (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`);
function contextText(t) {
  const n = t.attempt?.context_tokens;
  return n ? ` · context ${kTokens(n)}${t.budget ? ` of ${kTokens(t.budget)}` : ""}` : "";
}

function leadHead(t, a, live) {
  const s = state.settings;
  const f = state.factory;
  const def = f?.lead.harness || s.leadHarness || s.defaultHarness || "claude";
  const roster = !f ? "" : f.error
    ? `<div class="meta bad">Factory file problem: ${esc(f.error)}</div>`
    : `<div class="meta">Factory ${esc(f.name)}: ${f.personas.map((p) => `<span class="chip" title="${esc(p.summary)}">${esc(p.id)}${p.max ? ` · max ${p.max}` : ""}</span>`).join("")}</div>`;
  const opts = Object.entries(HARNESS_LABEL).map(([id, label]) => `<option value="${id}" ${id === (a?.harness || def) ? "selected" : ""}>${label}</option>`).join("");
  const meta = a ? `attempt ${a.n} · ${esc(HARNESS_LABEL[a.harness] || a.harness)} · session ${esc(a.session_id.slice(0, 8))} · ${esc(a.state)}${contextText(t)} · runs in the main checkout, cannot edit files` : "Runs in the main checkout. It can see the fleet, create and stop tasks, read workers' sessions through Wisdom, and answer their questions. It cannot edit files or land work.";
  const form = live
    ? `<button data-do="lead-stop" class="danger">Stop lead</button>`
    : `<span data-leadform><select data-lead="harness">${opts}</select><input data-lead="model" placeholder="model (optional)" value="${esc(t.model || f?.lead.model || "")}" size="14"><input data-lead="goal" placeholder="goal (optional)" size="30"><button data-do="lead-start" class="primary">${a ? "Resume lead" : "Deploy lead"}</button>${a ? `<button data-do="lead-fresh">Fresh session</button>` : ""}</span>`;
  const known = (label, list) => !list?.length ? "" : `<details class="meta" data-known="${label}"><summary>${list.length} ${label}</summary><ul>${list.map((e) => `<li>${esc(e.text)}${[e.why && `Why: ${e.why}`, ...e.sources].filter(Boolean).map((x) => `<div class="s">${esc(x)}</div>`).join("")}</li>`).join("")}</ul></details>`;
  const knowledge = known(state.policies?.length === 1 ? "policy" : "policies", state.policies) + known(state.memories?.length === 1 ? "memory" : "memories", state.memories);
  return `<h2>Lead</h2><div class="meta">${meta}</div>${roster}${knowledge}<div class="ctl">${form}</div>`;
}

async function sendMessage() {
  const t = currentTask();
  const ta = $(".composer textarea");
  if (!t || !ta.value.trim()) return;
  const text = ta.value;
  const r = await act(() => api("POST", "/api/lead/message", { text }), "Saved; it will be typed when the lead is ready");
  if (r) ta.value = "";
  refresh();
}

async function control(what) {
  const t = currentTask();
  if (!t) return;
  if (what === "land") return openLand([t.id]);
  if (what === "lead-start" || what === "lead-fresh") {
    const v = (k) => $(`[data-lead="${k}"]`)?.value?.trim() || undefined;
    await act(() => api("POST", "/api/lead/start", { harness: v("harness"), model: v("model") ?? "", goal: v("goal"), fresh: what === "lead-fresh" }), "Starting the lead");
    return refresh().then(() => renderDetail(true));
  }
  if (what === "lead-stop") {
    await act(() => api("POST", "/api/lead/stop"), "Stopping the lead (its session is kept)");
    return refresh();
  }
  if (what === "retry-fresh" && !confirm("Start a new attempt in a fresh worktree? The current worktree is kept, not deleted.")) return;
  const map = {
    stop: ["POST", `/api/tasks/${t.id}/stop`, undefined, "Stopping"],
    resume: ["POST", `/api/tasks/${t.id}/resume`, undefined, "Resuming the session"],
    start: ["POST", `/api/tasks/${t.id}/start`, undefined, "Starting"],
    retry: ["POST", `/api/tasks/${t.id}/retry`, { fresh: false }, "New attempt in the same worktree"],
    "retry-fresh": ["POST", `/api/tasks/${t.id}/retry`, { fresh: true }, "New attempt in a fresh worktree"],
    verify: ["POST", `/api/tasks/${t.id}/verify`, undefined, "Checked against Wisdom's recording"],
    archive: ["POST", `/api/tasks/${t.id}/archive`, undefined, "Archived (nothing deleted)"],
  };
  const [m, p, b, ok] = map[what];
  await act(() => api(m, p, b), ok);
  if (what === "verify") setTab("evidence");
  refresh();
}

function setTab(x) {
  tab = x;
  document.querySelectorAll(".tabs button").forEach((b) => b.classList.toggle("on", b.dataset.t === x));
  renderPane();
}

function closeTerminal() {
  if (termSource) termSource.close();
  termSource = null;
  if (term) term.dispose();
  term = null;
  termAttempt = null;
  window.removeEventListener("resize", onResize);
}

function onResize() {
  if (!fit || !term || !termAttempt) return;
  fit.fit();
  api("POST", `/api/attempts/${termAttempt}/resize`, { cols: term.cols, rows: term.rows }).catch(() => {});
}

function renderPane() {
  const pane = $("#detail .pane");
  const t = currentTask();
  if (!pane || !t) return;
  closeTerminal();
  pane.className = "pane" + (tab === "terminal" ? " term" : tab === "output" ? " out" : "");
  const a = t.attempt;
  if (tab === "output") {
    if (!a) return (pane.innerHTML = `<div class="muted" style="padding:12px">Not started yet.</div>`);
    pane.innerHTML = `<pre class="stream"><span class="muted">No turns yet.</span></pre>`;
    const pre = $("pre.stream", pane);
    let first = true;
    termAttempt = a.id;
    termSource = new EventSource(`/api/attempts/${a.id}/output`);
    termSource.addEventListener("line", (e) => {
      const line = JSON.parse(e.data);
      if (first) (pre.innerHTML = ""), (first = false);
      const stick = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 40;
      const span = document.createElement("span");
      span.className = `k-${line.kind}`;
      span.textContent = line.kind === "turn" ? `\n${line.text}\n` : `${line.text}\n`;
      pre.appendChild(span);
      if (stick) pane.scrollTop = pane.scrollHeight;
    });
    return;
  }
  if (tab === "terminal") {
    if (!a) return (pane.innerHTML = `<div class="muted" style="padding:12px">Not started yet.</div>`);
    pane.innerHTML = `<div id="term"></div>`;
    term = new Terminal({ fontSize: 13, convertEol: false, scrollback: 5000, theme: { background: "#111111" } });
    fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open($("#term"));
    termAttempt = a.id;
    setTimeout(onResize, 50);
    window.addEventListener("resize", onResize);
    term.onData((d) => api("POST", `/api/attempts/${a.id}/input`, { data: d }).catch((e) => toast(e.message)));
    termSource = new EventSource(`/api/attempts/${a.id}/terminal`);
    termSource.addEventListener("out", (e) => {
      const bin = atob(e.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      term?.write(bytes);
    });
    termSource.addEventListener("exit", (e) => {
      term?.write(`\r\n\x1b[2m[the agent's process ended (${JSON.parse(e.data).code}). Resume the session to continue.]\x1b[0m\r\n`);
      termSource?.close();
    });
    return;
  }
  if (tab === "diff") return renderDiff(pane, t);
  if (tab === "evidence") return renderEvidence(true);
  if (tab === "activity") return renderActivity(pane, t);
  if (tab === "intent") return renderIntent(pane, t);
  if (tab === "persona") return renderPersona(pane, t);
}

const KIND_ORDER = ["launch", "instructions", "memory", "skills", "agents", "commands", "rules", "settings", "mcp", "hooks", "plugins", "extensions"];
const KIND_LABEL = {
  instructions: "Instructions", memory: "Memory", skills: "Skills", agents: "Subagents", commands: "Commands and prompts",
  rules: "Rules", settings: "Settings", mcp: "MCP servers", hooks: "Hooks", plugins: "Plugins", extensions: "Extensions", launch: "From the fleet at launch",
};
const size = (n) => (n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

async function renderIntent(pane, t, write) {
  if (!t.attempt) return (pane.innerHTML = `<div class="muted" style="padding:12px">Not started yet.</div>`);
  pane.innerHTML = `<div class="muted">${write ? "Reading the session and writing its intent. This can take a minute…" : "Loading…"}</div>`;
  const r = await act(() => api(write ? "POST" : "GET", `/api/intents/${t.attempt.id}`, write ? {} : undefined), write && "Written");
  if (tab !== "intent" || currentTask()?.id !== t.id || !pane.isConnected) return;
  if (!r) return write ? renderIntent(pane, t) : undefined;
  pane.innerHTML = `<div style="margin-bottom:8px"><button data-write>Write it now</button></div><pre style="white-space:pre-wrap">${esc(r.text)}</pre>`;
  $("button[data-write]", pane).addEventListener("click", () => renderIntent(pane, t, true));
}

async function renderPersona(pane, t) {
  if (!t.attempt) return (pane.innerHTML = `<div class="muted" style="padding:12px">Not started yet: the persona is recorded when the agent launches.</div>`);
  pane.innerHTML = `<div class="muted">Loading…</div>`;
  const p = await act(() => api("GET", `/api/tasks/${t.id}/persona`));
  if (!p || tab !== "persona") return;
  const showAll = pane.dataset.all === "1";
  const items = p.now.filter((i) => showAll || i.exists);
  const kinds = [...new Set(items.map((i) => i.kind))].sort((x, y) => ((KIND_ORDER.indexOf(x) + 99) % 99) - ((KIND_ORDER.indexOf(y) + 99) % 99));
  const counts = kinds.map((k) => `<span class="chip">${esc(KIND_LABEL[k] || k)} ${items.filter((i) => i.kind === k && i.exists).length}</span>`).join("");
  let html = `<div class="persona"><p class="muted">Everything ${esc(HARNESS_LABEL[p.harness] || p.harness)} reads to decide what to do in this session: instructions, memory, skills, settings, MCP servers and hooks. ${p.launch ? `Recorded at launch ${esc(ago(p.launch.created_at))} ago; shown as it is now.` : "No launch snapshot."} Secrets in settings are redacted before anything is stored.</p><div>${counts}</div>`;
  if (p.changes.length) {
    html += `<h4>Changed since launch <span class="chip warn">${p.changes.length}</span></h4><table>${p.changes.map((c) => `<tr><td><span class="chip ${c.change === "removed" ? "bad" : "warn"}">${esc(c.change)}</span></td><td>${esc(KIND_LABEL[c.item.kind] || c.item.kind)}</td><td>${esc(c.item.label)}${c.item.file ? ` / ${esc(c.item.file)}` : ""}</td><td>${c.before?.blob ? `<a href="#" data-blob="${c.before.blob}">before</a> ` : ""}${c.item.blob ? `<a href="#" data-blob="${c.item.blob}">after</a>` : ""}</td></tr>`).join("")}</table>`;
  } else if (p.launch) html += `<p class="muted">Nothing changed since launch.</p>`;
  const row = (i, showPath) => {
    const flags = [i.redacted && "redacted", i.truncated && "truncated", i.binary && "binary", i.note].filter(Boolean).map((f) => `<span class="chip">${esc(f)}</span>`).join("");
    const name = esc(i.file || i.label);
    const sz = !i.exists ? "missing" : i.bytes === undefined ? "" : size(i.bytes);
    return `<tr class="${i.exists ? "" : "missing"}"><td class="muted">${esc(i.scope)}</td><td>${i.blob ? `<a href="#" data-blob="${i.blob}">${name}</a>` : name}${showPath && i.path ? `<div class="muted path">${esc(i.path)}</div>` : ""}</td><td class="muted">${sz}</td><td>${flags}</td></tr>`;
  };
  for (const k of kinds) {
    html += `<h4>${esc(KIND_LABEL[k] || k)}</h4><table>`;
    // Files found inside a folder (skills, plugins, memory) fold under that folder.
    const seen = new Set();
    for (const i of items.filter((x) => x.kind === k)) {
      if (!i.file) {
        html += row(i, true);
        continue;
      }
      const key = `${i.label}|${i.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const files = items.filter((x) => x.kind === k && x.file && `${x.label}|${x.path}` === key);
      const bytes = files.reduce((n, x) => n + (x.bytes || 0), 0);
      html += `<tr><td class="muted">${esc(i.scope)}</td><td colspan="3"><details><summary>${esc(i.label)} <span class="muted">· ${files.length} file${files.length === 1 ? "" : "s"} · ${size(bytes)}</span></summary><div class="muted path">${esc(i.path)}</div><table>${files.map((x) => row(x, false)).join("")}</table></details></td></tr>`;
    }
    html += `</table>`;
  }
  if (p.history.length > 1) html += `<h4>Snapshots</h4><table>${p.history.map((h) => `<tr><td>${esc(h.phase)}</td><td class="muted">${esc(h.created_at.replace("T", " ").slice(0, 19))}</td><td>${h.changes ? `${h.changes} change(s)` : ""}</td></tr>`).join("")}</table>`;
  html += `<p><a href="#" data-allpersona>${showAll ? "Hide" : "Show"} places that were checked but do not exist</a></p><pre class="blob" hidden></pre></div>`;
  pane.innerHTML = html;
  pane.querySelector("[data-allpersona]").addEventListener("click", (e) => {
    e.preventDefault();
    pane.dataset.all = showAll ? "0" : "1";
    renderPersona(pane, t);
  });
  pane.querySelectorAll("a[data-blob]").forEach((link) =>
    link.addEventListener("click", async (e) => {
      e.preventDefault();
      const b = await act(() => api("GET", `/api/blobs/${link.dataset.blob}`));
      if (!b) return;
      const pre = $("pre.blob", pane);
      pre.hidden = false;
      pre.textContent = b.text;
      pre.scrollIntoView({ behavior: "smooth" });
    }),
  );
}

async function renderDiff(pane, t) {
  pane.innerHTML = `<div class="muted">Loading…</div>`;
  const d = await act(() => api("GET", `/api/tasks/${t.id}/diff`));
  if (!d) return;
  if (d.missing) return (pane.innerHTML = `<div class="muted">The worktree is gone.</div>`);
  const files = d.files.map((f) => `<span class="chip">${esc(f.path)} <b class="muted">+${f.added} −${f.removed}</b></span>`).join(" ");
  const body = esc(d.patch || "(no changes)")
    .split("\n")
    .map((l) => (l.startsWith("+") && !l.startsWith("+++") ? `<span class="a">${l}</span>` : l.startsWith("-") && !l.startsWith("---") ? `<span class="r">${l}</span>` : l.startsWith("diff --git") || l.startsWith("@@") ? `<span class="h">${l}</span>` : l))
    .join("\n");
  pane.innerHTML = `<div style="margin-bottom:8px">${files || ""}</div><pre class="diff">${body}</pre>`;
}

async function renderEvidence(loading) {
  const pane = $("#detail .pane");
  const t = currentTask();
  if (!pane || !t) return;
  if (loading) pane.innerHTML = `<div class="muted">Loading…</div>`;
  const d = await act(() => api("GET", `/api/tasks/${t.id}`));
  if (!d || tab !== "evidence") return;
  detailCache = d;
  const stale = d.checks.find((c) => c.kind === "tests_cover_last_edit");
  const claims = d.checks.find((c) => c.kind === "claims_vs_evidence");
  let html = `<div class="ev">`;
  if (!stale && !claims) html += `<p class="muted">Not verified yet. <b>Verify with Wisdom</b> reads this attempt's recorded session and compares it with the report and the diff. It also runs by itself when the worker reports.</p>`;
  if (stale) {
    const s = stale.details;
    html += `<h4>Do the tests cover the last edit? <span class="verdict">${esc(stale.verdict.replace("_", " "))}</span> <span class="muted">· revision ${esc(stale.revision)}</span></h4><p>${esc(s.summary)}</p>`;
    if (s.lastCheck) html += `<p class="muted">Last check: t${s.lastCheck.position.turn}/${esc(s.lastCheck.position.call)} <code>${esc(s.lastCheck.command)}</code> (${esc(s.lastCheck.status)})</p>`;
    if (s.editsAfterCheck?.length) html += `<table><tr><th>Edit after the check</th><th>Files</th></tr>${s.editsAfterCheck.map((e) => `<tr><td>t${e.position.turn}/${esc(e.position.call)} ${esc(e.tool)}</td><td>${esc(e.files.join(", "))}</td></tr>`).join("")}</table>`;
  }
  if (claims) {
    const c = claims.details;
    html += `<h4>Claims vs evidence: <span class="verdict">${esc(claims.verdict.replace("_", " "))}</span></h4><p>${esc(c.summary)}</p>`;
    if (c.criteria.length) html += `<table><tr><th>Criterion</th><th>Worker says</th><th>Evidence</th></tr>${c.criteria.map((x) => `<tr><td>${esc(x.criterion)}</td><td>${esc(x.claim)}${x.workerEvidence ? `<div class="muted">${esc(x.workerEvidence)}</div>` : ""}</td><td><span class="chip ${x.verdict === "supported" ? "good" : "bad"}">${esc(x.verdict)}</span> ${esc(x.note)}</td></tr>`).join("")}</table>`;
    if (c.claimedChecks.length) html += `<h4>Checks the worker says it ran</h4><table>${c.claimedChecks.map((x) => `<tr><td><code>${esc(x.command)}</code></td><td>${x.recorded ? (x.afterLastEdit ? "recorded, after the last edit" : "<b>recorded before the last edit</b>") : "<b>not in the recording</b>"}</td></tr>`).join("")}</table>`;
    if (c.laterInstructions.length) html += `<h4>Later instructions from you</h4><ul>${c.laterInstructions.map((x) => `<li>t${x.turn}: ${esc(x.text.slice(0, 300))}</li>`).join("")}</ul>`;
    if (c.unrecordedFiles.length) html += `<h4>Changed but not observed by Wisdom</h4><p>${esc(c.unrecordedFiles.join(", "))}</p>`;
  }
  if (d.report) html += `<h4>Worker's report</h4><p>${esc(d.report.report.summary || "")}</p>`;
  html += `</div>`;
  pane.innerHTML = html;
}

async function renderActivity(pane, t) {
  const d = await act(() => api("GET", `/api/tasks/${t.id}`));
  if (!d) return;
  const msgs = d.messages.map((m) => `<tr><td>${esc(m.state)}</td><td>${esc(m.text.slice(0, 200))}</td><td class="muted">${esc(m.created_at.slice(11, 19))}</td></tr>`).join("");
  const evs = d.events.slice().reverse().map((e) => `<tr><td class="muted">${esc(e.at.slice(11, 19))}</td><td>${esc(e.type)}</td><td class="muted">${esc(JSON.stringify(e.data)?.slice(0, 160))}</td></tr>`).join("");
  pane.innerHTML = `<h4>Messages</h4><table>${msgs || `<tr><td class="muted">none</td></tr>`}</table><h4>Attempts</h4><table>${d.attempts.map((a) => `<tr><td>${a.n}</td><td>${esc(a.state)}</td><td>${esc(a.branch)}</td><td class="muted">${esc(a.worktree)}</td></tr>`).join("")}</table><h4>Events</h4><table>${evs}</table>`;
}

// ---------------------------------------------------------------- dialogs

// You talk to the lead; it creates the tasks and runs the workers.
$("#btn-new").addEventListener("click", () => {
  select("lead");
  setTimeout(() => ($("#detail .composer textarea") || $('[data-lead="goal"]'))?.focus(), 50);
});

function openLand(preselect) {
  const ready = state.tasks.filter((t) => t.attempt && !["landed", "archived"].includes(t.status));
  $("#land-list").innerHTML = ready.length
    ? ready.map((t) => `<label class="check"><input type="checkbox" value="${t.id}" ${preselect.includes(t.id) ? "checked" : ""}> ${esc(t.title)} <span class="muted">${esc(t.attempt.branch)} · ${esc(t.attempt.state)}</span></label>`).join("")
    : `<p class="muted">No attempts to land yet.</p>`;
  $("#form-land").check.value = state.settings.checkCommand || "";
  $("#dlg-land").showModal();
}
$("#btn-land").addEventListener("click", () => openLand([]));
$("#dlg-land").addEventListener("close", async () => {
  if ($("#dlg-land").returnValue !== "ok") return;
  const tasks = [...document.querySelectorAll("#land-list input:checked")].map((i) => i.value);
  if (!tasks.length) return toast("Choose at least one task");
  const f = new FormData($("#form-land"));
  toast("Building the candidate and running the check…");
  const c = await act(() => api("POST", "/api/land", { tasks, check: f.get("check") || null, target: f.get("target") || undefined }));
  if (c) toast(`Candidate ${c.id}: ${c.state}. ${c.detail || ""}`);
  refresh();
});

const SETTINGS = [
  ["maxParallel", "Workers running at once"],
  ["sandbox", "Sandbox for new workers: docker or podman (blank: run on this machine)"],
  ["sandboxImage", "Sandbox image (build it with fleet sandbox build)"],
  ["sandboxShareLogins", "Copy your harness logins into sandboxes (off or on)"],
  ["sandboxNetwork", "Sandbox network: open (full internet), allowlist (model APIs and the hosts below only) or a network name"],
  ["sandboxAllow", "Extra hosts for allowlist mode, comma separated (e.g. github.com, *.npmjs.org)"],
  ["sandboxCpus", "CPUs per sandboxed worker (blank: no limit; e.g. 2)"],
  ["sandboxMemory", "Memory per sandboxed worker (blank: no limit; e.g. 4g)"],
  ["sandboxPids", "Processes per sandboxed worker (blank: no limit; e.g. 512)"],
  ["defaultHarness", "Default harness for new tasks (claude, codex or pi)"],
  ["intentAfterHours", "Hours a session must be quiet before its intent is written (0: never)"],
  ["intentModel", "Model that writes intents (Claude Code runs it)"],
  ["workerBudget", "Workers' context budget: at this size the work continues in a new session (e.g. 120k; 0: never)"],
  ["leadBudget", "Lead's context budget (e.g. 200k; 0: never)"],
  ["checkCommand", "Check command (run on the combined commit before landing)"],
  ["setupCommand", "Setup command (run in each new worktree, e.g. npm ci)"],
  ["leadHarness", "Lead's harness (blank: the default harness)"],
  ["leadModel", "Lead's model (blank: the harness's model setting)"],
  ["leadAnswersPermissions", "Lead decides workers' permission requests itself (off: it asks you first)"],
  ["model", "Claude Code model (blank: its default)"],
  ["permissionMode", "Claude Code permission mode (blank: your default)"],
  ["claudeBin", "Claude Code executable"],
  ["codexModel", "Codex model (blank: its default)"],
  ["codexSandbox", "Codex sandbox (blank: your default; e.g. workspace-write)"],
  ["codexApproval", "Codex approval policy (blank: your default; e.g. on-request)"],
  ["codexHookTrust", "Codex hook trust: review (trust once in /hooks) or bypass"],
  ["codexBin", "Codex executable (blank: found on PATH)"],
  ["piModel", "Pi model (blank: its default)"],
  ["piBin", "Pi executable (blank: its managed install)"],
];
$("#btn-settings").addEventListener("click", () => {
  $("#settings-fields").innerHTML = SETTINGS.map(([k, label]) => `<label>${esc(label)}<input name="${k}" value="${esc(state.settings[k] ?? "")}"></label>`).join("");
  $("#dlg-settings").showModal();
});
$("#dlg-settings").addEventListener("close", async () => {
  if ($("#dlg-settings").returnValue !== "ok") return;
  const f = new FormData($("#form-settings"));
  await act(() => api("POST", "/api/settings", Object.fromEntries(SETTINGS.map(([k]) => [k, f.get(k) ?? ""]))), "Saved");
  refresh();
});

// ---------------------------------------------------------------- live updates

async function refresh() {
  try {
    state = await api("GET", "/api/state");
  } catch (e) {
    return toast(`Daemon unreachable: ${e.message}`);
  }
  if (selected && !currentTask()) selected = null;
  renderBoard();
  renderDetail(false);
}

const events = new EventSource("/api/events");
events.addEventListener("change", () => refresh());
events.onerror = () => {};
setInterval(refresh, 10_000);
refresh().then(() => renderDetail(true));
