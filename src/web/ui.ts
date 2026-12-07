/**
 * Self-contained offline HTML5 + SVG + Vanilla JS visualizer for tutor-from-hell.
 * Zero external CDN dependencies, zero framework runtime.
 */
export function renderDashboardHtml(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>tutor-from-hell — Knowledge Radar & Graph</title>
<style>
  :root {
    --bg: #0b0f17;
    --panel: #121826;
    --panel-alt: #182032;
    --border: #253047;
    --text: #e6edf7;
    --muted: #8b9bb4;
    --accent: #38bdf8;
    --emerald: #10b981;
    --amber: #f59e0b;
    --crimson: #ef4444;
    --violet: #a855f7;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%;
    background: var(--bg); color: var(--text);
    font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    font-size: 13px;
  }
  .app {
    display: grid;
    grid-template-rows: 54px 1fr;
    height: 100vh;
    overflow: hidden;
  }
  header {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 0 16px; background: var(--panel); border-bottom: 1px solid var(--border);
  }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 15px; }
  .pill {
    padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 600;
    background: var(--panel-alt); border: 1px solid var(--border); color: var(--muted);
  }
  .pill.warn { color: var(--amber); border-color: rgba(245,158,11,.45); }
  .pill.danger { color: var(--crimson); border-color: rgba(239,68,68,.45); }
  .pill.ok { color: var(--emerald); border-color: rgba(16,185,129,.45); }
  .controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  select, button {
    background: var(--panel-alt); color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 5px 9px; font-size: 12px; cursor: pointer;
  }
  button:hover { border-color: var(--accent); }
  main {
    display: grid;
    grid-template-columns: 340px 1fr 340px;
    min-height: 0;
  }
  aside {
    background: var(--panel); overflow-y: auto; padding: 14px;
    display: flex; flex-direction: column; gap: 14px;
  }
  aside.left { border-right: 1px solid var(--border); }
  aside.right { border-left: 1px solid var(--border); }
  .card {
    background: var(--panel-alt); border: 1px solid var(--border);
    border-radius: 8px; padding: 12px;
  }
  .card h2 {
    margin: 0 0 10px; font-size: 12px; text-transform: uppercase;
    letter-spacing: 0.06em; color: var(--muted);
  }
  .canvas-wrap {
    position: relative; overflow: hidden; background: radial-gradient(circle at center, #121928 0%, #0b0f17 85%);
  }
  #graph-svg { width: 100%; height: 100%; display: block; cursor: grab; }
  #graph-svg:active { cursor: grabbing; }
  .canvas-toolbar {
    position: absolute; top: 12px; left: 12px; right: 12px;
    display: flex; justify-content: space-between; align-items: center; gap: 8px; pointer-events: none;
  }
  .toolbar-group {
    display: flex; gap: 6px; align-items: center; flex-wrap: wrap;
    background: rgba(18,24,38,.9); border: 1px solid var(--border);
    padding: 6px 10px; border-radius: 8px; pointer-events: auto;
  }
  label.rel-toggle { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--muted); cursor: pointer; }
  .radar-box { display: flex; justify-content: center; }
  #radar-svg { width: 100%; max-width: 310px; height: auto; }
  .list-item {
    padding: 8px; border-radius: 6px; background: rgba(11,15,23,.55);
    border: 1px solid var(--border); margin-bottom: 6px; cursor: pointer;
  }
  .list-item:hover { border-color: var(--accent); }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .bar-track { height: 6px; background: #0b0f17; border-radius: 999px; overflow: hidden; margin-top: 4px; }
  .bar-fill { height: 100%; background: var(--accent); }
  .bar-fill.ok { background: var(--emerald); }
  .bar-fill.warn { background: var(--amber); }
  .bar-fill.danger { background: var(--crimson); }
  .muted { color: var(--muted); }
  .btn-approve { border-color: rgba(16,185,129,.5); color: var(--emerald); }
  .btn-reject { border-color: rgba(239,68,68,.5); color: var(--crimson); }
  .chunk-box {
    font-size: 12px; line-height: 1.45; color: #cbd5e1;
    background: rgba(11,15,23,.7); border: 1px solid var(--border);
    border-radius: 6px; padding: 8px; margin-top: 6px; max-height: 160px; overflow-y: auto;
    white-space: pre-wrap;
  }
  .legend {
    position: absolute; bottom: 12px; left: 12px;
    background: rgba(18,24,38,.9); border: 1px solid var(--border);
    border-radius: 8px; padding: 6px 10px; display: flex; gap: 12px; font-size: 11px; color: var(--muted);
  }
  .dot { width: 9px; height: 9px; border-radius: 50%; display: inline-block; margin-right: 4px; }
  @media (max-width: 1100px) {
    main { grid-template-columns: 1fr; grid-template-rows: auto 420px auto; overflow-y: auto; }
    .app { height: auto; overflow: visible; }
  }
</style>
</head>
<body>
<div class="app">
  <header>
    <div class="brand">
      <span>tutor-from-hell</span>
      <span id="kpi-topics" class="pill">0 topics</span>
      <span id="kpi-attempts" class="pill">0 attempts</span>
      <span id="kpi-due" class="pill warn">0 due</span>
      <span id="kpi-bottlenecks" class="pill danger">0 bottlenecks</span>
    </div>
    <div class="controls">
      <select id="filter-doc"><option value="">All documents</option></select>
      <select id="filter-domain"><option value="">All domains</option></select>
      <button id="btn-refresh" type="button">Refresh</button>
    </div>
  </header>

  <main>
    <aside class="left">
      <div class="card">
        <h2>Career Skill Radar</h2>
        <div class="radar-box">
          <svg id="radar-svg" viewBox="0 0 340 320" aria-label="Career Skill Radar"></svg>
        </div>
        <div id="radar-legend" class="muted" style="font-size:11px; text-align:center; margin-top:4px;">
          Dashed: target · Solid: current · Click axis to filter
        </div>
      </div>

      <div id="diagnostics" class="card">
        <h2>Diagnostics &amp; FSRS Due</h2>
        <div id="diag-body" class="muted">Loading...</div>
      </div>
    </aside>

    <section class="canvas-wrap">
      <div class="canvas-toolbar">
        <div class="toolbar-group">
          <label class="rel-toggle"><input type="checkbox" data-rel="prerequisite_of" checked /> prerequisite_of</label>
          <label class="rel-toggle"><input type="checkbox" data-rel="part_of" checked /> part_of</label>
          <label class="rel-toggle"><input type="checkbox" data-rel="related_to" checked /> related_to</label>
          <label class="rel-toggle"><input type="checkbox" data-rel="contrasts_with" checked /> contrasts_with</label>
          <label class="rel-toggle"><input type="checkbox" data-rel="deepens" checked /> deepens</label>
          <label class="rel-toggle"><input type="checkbox" data-rel="suggested" checked /> suggested</label>
        </div>
        <div class="toolbar-group">
          <button id="zoom-in" type="button">+</button>
          <button id="zoom-out" type="button">-</button>
          <button id="zoom-fit" type="button">Fit</button>
        </div>
      </div>

      <svg id="graph-svg" viewBox="-500 -100 1000 720">
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
          </marker>
          <marker id="arrow-prereq" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8" />
          </marker>
          <marker id="arrow-suggested" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#f59e0b" />
          </marker>
        </defs>
        <g id="graph-viewport"></g>
      </svg>

      <div class="legend">
        <span><span class="dot" style="background:#475569"></span>Not started</span>
        <span><span class="dot" style="background:#38bdf8"></span>In progress</span>
        <span><span class="dot" style="background:#10b981"></span>Consolidated</span>
        <span><span class="dot" style="background:none;border:2px solid #ef4444"></span>Bottleneck</span>
        <span><span class="dot" style="background:none;border:2px solid #f59e0b"></span>FSRS Due</span>
      </div>
    </section>

    <aside class="right">
      <div id="inspector" class="card">
        <h2>Inspector</h2>
        <div id="inspector-body" class="muted">Select any topic node or review suggested links below.</div>
      </div>
    </aside>
  </main>
</div>

<script>
const state = {
  overview: null,
  graph: null,
  selectedTopicId: null,
  filters: { doc: "", domain: "" },
  visibleRelations: new Set(["prerequisite_of", "part_of", "related_to", "contrasts_with", "deepens", "suggested"]),
  transform: { x: 0, y: 120, k: 0.9 },
};

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const pct = (v) => Math.round((Number(v) || 0) * 100);

async function apiJson(url, opts) {
  const res = await fetch(url, opts);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
  return data;
}

function renderRadar() {
  const svg = document.getElementById("radar-svg");
  const geom = state.overview && state.overview.radar_geometry;
  if (!geom || !geom.axes || geom.axes.length === 0) {
    svg.innerHTML = '<text x="170" y="160" text-anchor="middle" fill="#8b9bb4">No radar goals</text>';
    return;
  }
  const parts = [];
  for (const ring of geom.rings) {
    parts.push('<polygon points="' + ring.polygon + '" fill="none" stroke="#253047" stroke-width="1" />');
  }
  for (const ax of geom.axes) {
    const active = state.filters.domain === ax.domain_area;
    parts.push('<line x1="' + geom.cx + '" y1="' + geom.cy + '" x2="' + ax.endX + '" y2="' + ax.endY + '" stroke="#253047" stroke-width="1" />');
    parts.push(
      '<text data-domain="' + esc(ax.domain_area) + '" x="' + ax.labelX + '" y="' + ax.labelY + '" text-anchor="middle" dominant-baseline="middle" ' +
      'fill="' + (active ? "#38bdf8" : "#cbd5e1") + '" font-size="10" font-weight="' + (active ? "700" : "500") + '" style="cursor:pointer">' +
      esc(ax.label.split("&")[0].trim()) + ' (' + pct(ax.current_score) + '%)</text>'
    );
  }
  parts.push('<polygon points="' + geom.targetPolygon + '" fill="rgba(56,189,248,0.06)" stroke="#38bdf8" stroke-dasharray="4 3" stroke-width="1.5" />');
  parts.push('<polygon points="' + geom.currentPolygon + '" fill="rgba(16,185,129,0.28)" stroke="#10b981" stroke-width="2" />');
  for (const ax of geom.axes) {
    parts.push('<circle cx="' + ax.currentX + '" cy="' + ax.currentY + '" r="3.5" fill="#10b981" />');
  }
  svg.innerHTML = parts.join("");
  svg.querySelectorAll("text[data-domain]").forEach((el) => {
    el.addEventListener("click", () => {
      const dom = el.getAttribute("data-domain") || "";
      state.filters.domain = state.filters.domain === dom ? "" : dom;
      document.getElementById("filter-domain").value = state.filters.domain;
      refreshGraph();
    });
  });
}

function renderDiagnostics() {
  const ov = state.overview;
  if (!ov) return;
  document.getElementById("kpi-topics").textContent = ov.total_topics + " topics";
  document.getElementById("kpi-attempts").textContent = ov.total_attempts + " attempts";
  document.getElementById("kpi-due").textContent = ov.due_count + " due";
  document.getElementById("kpi-bottlenecks").textContent = ov.bottlenecks.length + " bottlenecks";

  const chunks = [];
  chunks.push('<div style="margin-bottom:10px"><strong>Due FSRS Reviews (' + ov.due_count + ')</strong>');
  if (ov.due_reviews.length === 0) {
    chunks.push('<div class="muted" style="margin-top:4px">All caught up.</div>');
  } else {
    for (const d of ov.due_reviews.slice(0, 6)) {
      chunks.push('<div class="list-item" data-focus-topic="' + esc(d.topic_id) + '"><div class="row"><span>' + esc(d.title) + '</span><span class="pill warn">' + d.fsrs.overdue_days + 'd overdue</span></div></div>');
    }
  }
  chunks.push("</div>");

  chunks.push('<div style="margin-bottom:10px"><strong>Study Modes</strong>');
  for (const m of ov.mode_stats) {
    const failPct = pct(m.fail_rate);
    chunks.push('<div style="margin-top:6px"><div class="row"><span>' + esc(m.mode_id) + '</span><span class="muted">' + m.attempt_count + ' tries · ' + failPct + '% fail</span></div><div class="bar-track"><div class="bar-fill ' + (failPct > 40 ? "danger" : "ok") + '" style="width:' + Math.max(4, 100 - failPct) + '%"></div></div></div>');
  }
  chunks.push("</div>");

  if (ov.overconfident_topics.length > 0) {
    chunks.push('<div><strong>Calibration Alerts</strong>');
    for (const o of ov.overconfident_topics.slice(0, 4)) {
      chunks.push('<div class="list-item" data-focus-topic="' + esc(o.topic_id) + '"><div class="row"><span>' + esc(o.title) + '</span><span class="pill danger">+' + pct(o.calibration_gap) + '% gap</span></div></div>');
    }
    chunks.push("</div>");
  }

  const box = document.getElementById("diag-body");
  box.innerHTML = chunks.join("");
  box.querySelectorAll("[data-focus-topic]").forEach((el) => {
    el.addEventListener("click", () => selectTopic(el.getAttribute("data-focus-topic")));
  });
}

function applyTransform() {
  const vp = document.getElementById("graph-viewport");
  const t = state.transform;
  vp.setAttribute("transform", "translate(" + t.x + "," + t.y + ") scale(" + t.k + ")");
}

function renderGraph() {
  const vp = document.getElementById("graph-viewport");
  const g = state.graph;
  if (!g || g.nodes.length === 0) {
    vp.innerHTML = '<text x="0" y="0" text-anchor="middle" fill="#8b9bb4">No topics match current filter.</text>';
    applyTransform();
    return;
  }

  const nodeMap = new Map(g.nodes.map((n) => [n.id, n]));
  const parts = [];

  for (const e of g.edges) {
    const isSuggested = e.status === "suggested";
    if (e.status === "rejected") continue;
    if (isSuggested && !state.visibleRelations.has("suggested")) continue;
    if (!isSuggested && !state.visibleRelations.has(e.relation_type)) continue;
    const s = nodeMap.get(e.source_topic_id);
    const t = nodeMap.get(e.target_topic_id);
    if (!s || !t) continue;
    const highlighted = state.selectedTopicId && (s.id === state.selectedTopicId || t.id === state.selectedTopicId);
    const color = isSuggested ? "#f59e0b" : e.relation_type === "prerequisite_of" ? "#38bdf8" : e.relation_type === "contrasts_with" ? "#a855f7" : "#475569";
    const marker = isSuggested ? "url(#arrow-suggested)" : e.relation_type === "prerequisite_of" ? "url(#arrow-prereq)" : "url(#arrow)";
    parts.push(
      '<line x1="' + s.x + '" y1="' + s.y + '" x2="' + t.x + '" y2="' + t.y + '" ' +
      'stroke="' + color + '" stroke-width="' + (highlighted ? 2.4 : 1.3) + '" ' +
      'stroke-opacity="' + (state.selectedTopicId && !highlighted ? 0.22 : 0.8) + '" ' +
      (isSuggested ? 'stroke-dasharray="5 4" ' : '') +
      'marker-end="' + marker + '" />'
    );
  }

  for (const n of g.nodes) {
    const fill = n.status === "consolidated" ? "#10b981" : n.status === "in_progress" ? "#0284c7" : "#334155";
    const selected = state.selectedTopicId === n.id;
    const stroke = selected ? "#ffffff" : n.is_bottleneck ? "#ef4444" : n.fsrs && n.fsrs.is_due ? "#f59e0b" : "#64748b";
    const strokeWidth = selected ? 3 : (n.is_bottleneck || (n.fsrs && n.fsrs.is_due)) ? 2.5 : 1.2;
    const label = n.title.length > 24 ? n.title.slice(0, 22) + "..." : n.title;
    parts.push(
      '<g data-node-id="' + esc(n.id) + '" transform="translate(' + n.x + ',' + n.y + ')" style="cursor:pointer">' +
      '<rect x="-78" y="-22" width="156" height="44" rx="10" fill="' + fill + '" fill-opacity="0.22" stroke="' + stroke + '" stroke-width="' + strokeWidth + '" />' +
      '<text x="0" y="-2" text-anchor="middle" fill="#e6edf7" font-size="11" font-weight="600">' + esc(label) + '</text>' +
      '<text x="0" y="13" text-anchor="middle" fill="#94a3b8" font-size="9.5">' + pct(n.mastery.overall_score) + '%' + (n.fsrs && n.fsrs.is_due ? ' · DUE' : n.is_bottleneck ? ' · BOTTLENECK' : '') + '</text>' +
      '</g>'
    );
  }

  vp.innerHTML = parts.join("");
  vp.querySelectorAll("g[data-node-id]").forEach((el) => {
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      selectTopic(el.getAttribute("data-node-id"));
    });
  });
  applyTransform();
}

function renderDefaultInspector() {
  const g = state.graph;
  const ov = state.overview;
  if (!g || !ov) return;
  const nodeMap = new Map(g.nodes.map((n) => [n.id, n]));
  const suggested = g.edges.filter((e) => e.status === "suggested");
  const out = [];

  out.push('<div style="margin-bottom:12px"><strong>Pending Cross-Book / Suggested Links (' + suggested.length + ')</strong>');
  if (suggested.length === 0) {
    out.push('<div class="muted" style="margin-top:4px">No suggested links awaiting review.</div>');
  } else {
    for (const rel of suggested) {
      const s = nodeMap.get(rel.source_topic_id);
      const t = nodeMap.get(rel.target_topic_id);
      out.push(
        '<div class="list-item">' +
        '<div><strong>' + esc(s ? s.title : rel.source_topic_id) + '</strong> <span class="muted">--[' + esc(rel.relation_type) + ']--&gt;</span> <strong>' + esc(t ? t.title : rel.target_topic_id) + '</strong></div>' +
        (rel.rationale ? '<div class="muted" style="font-size:11px;margin:4px 0">' + esc(rel.rationale) + '</div>' : '') +
        '<div style="display:flex;gap:6px;margin-top:6px">' +
        '<button class="btn-approve" data-rel-action="approved" data-rel-id="' + esc(rel.id) + '" type="button">Approve</button>' +
        '<button class="btn-reject" data-rel-action="rejected" data-rel-id="' + esc(rel.id) + '" type="button">Reject</button>' +
        '</div></div>'
      );
    }
  }
  out.push("</div>");

  out.push('<div><strong>Top Roadmap Next Steps</strong>');
  for (const rec of ov.recommendations.slice(0, 5)) {
    out.push('<div class="list-item" data-focus-topic="' + esc(rec.topic.id) + '"><div class="row"><span>' + esc(rec.topic.title) + '</span><span class="pill">' + rec.priority_score + '</span></div></div>');
  }
  out.push("</div>");

  const body = document.getElementById("inspector-body");
  body.innerHTML = out.join("");
  bindInspectorActions(body);
}

async function selectTopic(topicId) {
  state.selectedTopicId = topicId;
  renderGraph();
  if (!topicId) {
    renderDefaultInspector();
    return;
  }
  const detail = await apiJson("/api/topics/" + encodeURIComponent(topicId));
  const m = detail.mastery;
  const out = [];
  out.push('<div class="row"><strong style="font-size:14px">' + esc(detail.topic.title) + '</strong><button id="clear-sel" type="button">Back</button></div>');
  out.push('<div class="muted" style="margin:6px 0">' + esc(detail.topic.summary || "No summary.") + '</div>');
  out.push('<div style="margin:8px 0">' + detail.domains.map((d) => '<span class="pill">' + esc(d.domain_area) + '</span>').join(" ") + '</div>');

  if (m) {
    for (const [lbl, val] of [["Comprehension", m.comprehension_score], ["Retention", m.retention_score], ["Transfer", m.transfer_score]]) {
      out.push('<div style="margin-top:6px"><div class="row"><span>' + lbl + '</span><span>' + pct(val) + '%</span></div><div class="bar-track"><div class="bar-fill ok" style="width:' + pct(val) + '%"></div></div></div>');
    }
  }

  if (detail.fsrs) {
    out.push('<div class="list-item" style="margin-top:10px"><div><strong>FSRS-6 Schedule</strong> · ' + (detail.fsrs.is_due ? '<span style="color:#f59e0b">DUE NOW</span>' : 'Next: ' + esc(detail.fsrs.due_at.slice(0, 10))) + '</div><div class="muted" style="font-size:11px">Reps: ' + detail.fsrs.reps + ' · Lapses: ' + detail.fsrs.lapses + ' · Previews: 1=' + esc(detail.fsrs_previews["1"]) + ' 2=' + esc(detail.fsrs_previews["2"]) + ' 3=' + esc(detail.fsrs_previews["3"]) + ' 4=' + esc(detail.fsrs_previews["4"]) + '</div></div>');
  }

  const suggested = detail.relations.filter((r) => r.status === "suggested");
  if (suggested.length > 0) {
    out.push('<div style="margin-top:10px"><strong>Suggested Relations</strong>');
    for (const rel of suggested) {
      out.push('<div class="list-item"><div>' + esc(rel.source_title) + ' --[' + esc(rel.relation_type) + ']--&gt; ' + esc(rel.target_title) + '</div><div style="display:flex;gap:6px;margin-top:6px"><button class="btn-approve" data-rel-action="approved" data-rel-id="' + esc(rel.id) + '" type="button">Approve</button><button class="btn-reject" data-rel-action="rejected" data-rel-id="' + esc(rel.id) + '" type="button">Reject</button></div></div>');
    }
    out.push("</div>");
  }

  if (detail.chunks.length > 0) {
    out.push('<div style="margin-top:10px"><strong>Textbook Evidence (' + detail.chunks.length + ')</strong>');
    for (const c of detail.chunks.slice(0, 3)) {
      out.push('<div class="muted" style="font-size:11px;margin-top:6px">' + esc(c.section_ref) + ' (pp. ' + c.page_start + '-' + c.page_end + ')</div><div class="chunk-box">' + esc(c.content) + '</div>');
    }
    out.push("</div>");
  }

  if (detail.recent_attempts.length > 0) {
    out.push('<div style="margin-top:10px"><strong>Recent Attempts (' + detail.recent_attempts.length + ')</strong>');
    for (const a of detail.recent_attempts.slice(0, 5)) {
      out.push('<div class="list-item"><div class="row"><span>' + esc(a.mode_id) + '</span><span>rating ' + a.self_rating + '/4' + (a.ai_score !== null ? ' · AI ' + pct(a.ai_score) + '%' : '') + '</span></div>' + (a.ai_feedback ? '<div class="muted" style="font-size:11px;margin-top:3px">' + esc(a.ai_feedback) + '</div>' : '') + '</div>');
    }
    out.push("</div>");
  }

  const body = document.getElementById("inspector-body");
  body.innerHTML = out.join("");
  const backBtn = document.getElementById("clear-sel");
  if (backBtn) backBtn.addEventListener("click", () => selectTopic(null));
  bindInspectorActions(body);
}

function bindInspectorActions(container) {
  container.querySelectorAll("[data-focus-topic]").forEach((el) => {
    el.addEventListener("click", () => selectTopic(el.getAttribute("data-focus-topic")));
  });
  container.querySelectorAll("[data-rel-action]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-rel-id");
      const status = btn.getAttribute("data-rel-action");
      try {
        await apiJson("/api/relations/" + encodeURIComponent(id) + "/status", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ status }),
        });
        await refreshAll();
        if (state.selectedTopicId) await selectTopic(state.selectedTopicId);
      } catch (err) {
        alert(err.message);
      }
    });
  });
}

async function refreshGraph() {
  const qs = new URLSearchParams();
  if (state.filters.doc) qs.set("doc", state.filters.doc);
  if (state.filters.domain) qs.set("domain", state.filters.domain);
  state.graph = await apiJson("/api/graph" + (qs.toString() ? "?" + qs.toString() : ""));
  renderGraph();
  if (!state.selectedTopicId) renderDefaultInspector();
}

async function refreshAll() {
  state.overview = await apiJson("/api/overview");
  const docSel = document.getElementById("filter-doc");
  const prevDoc = docSel.value;
  docSel.innerHTML = '<option value="">All documents</option>' + state.overview.documents.map((d) => '<option value="' + esc(d.id) + '">' + esc(d.title) + '</option>').join("");
  docSel.value = prevDoc;

  const domSel = document.getElementById("filter-domain");
  const prevDom = domSel.value;
  domSel.innerHTML = '<option value="">All domains</option>' + state.overview.radar.map((r) => '<option value="' + esc(r.domain_area) + '">' + esc(r.label) + '</option>').join("");
  domSel.value = prevDom;

  renderRadar();
  renderDiagnostics();
  await refreshGraph();
}

function wireEvents() {
  document.getElementById("filter-doc").addEventListener("change", (e) => {
    state.filters.doc = e.target.value;
    refreshGraph();
  });
  document.getElementById("filter-domain").addEventListener("change", (e) => {
    state.filters.domain = e.target.value;
    renderRadar();
    refreshGraph();
  });
  document.getElementById("btn-refresh").addEventListener("click", refreshAll);

  document.querySelectorAll("input[data-rel]").forEach((cb) => {
    cb.addEventListener("change", () => {
      const rel = cb.getAttribute("data-rel");
      if (cb.checked) state.visibleRelations.add(rel);
      else state.visibleRelations.delete(rel);
      renderGraph();
    });
  });

  const svg = document.getElementById("graph-svg");
  let dragging = null;
  svg.addEventListener("pointerdown", (e) => {
    if (e.target === svg) {
      dragging = { x: e.clientX, y: e.clientY, tx: state.transform.x, ty: state.transform.y };
    }
  });
  window.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    state.transform.x = dragging.tx + (e.clientX - dragging.x);
    state.transform.y = dragging.ty + (e.clientY - dragging.y);
    applyTransform();
  });
  window.addEventListener("pointerup", () => { dragging = null; });
  svg.addEventListener("wheel", (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    state.transform.k = Math.max(0.25, Math.min(2.5, state.transform.k * factor));
    applyTransform();
  }, { passive: false });

  document.getElementById("zoom-in").addEventListener("click", () => {
    state.transform.k = Math.min(2.5, state.transform.k * 1.2);
    applyTransform();
  });
  document.getElementById("zoom-out").addEventListener("click", () => {
    state.transform.k = Math.max(0.25, state.transform.k * 0.82);
    applyTransform();
  });
  document.getElementById("zoom-fit").addEventListener("click", () => {
    state.transform = { x: 0, y: 120, k: 0.9 };
    applyTransform();
  });
}

wireEvents();
refreshAll().catch((err) => {
  document.getElementById("diag-body").textContent = "Failed to load: " + err.message;
});
</script>
</body>
</html>`;
}
