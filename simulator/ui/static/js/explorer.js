// explorer.js — arg tree + BAF + polarization in one view
// Requires: utils.js (esc), timeline.js, baf.js, pol_metrics.js
// Globals injected by the template: MSGS, FOLDER, RUN_NAME, RUN_NAMES
//
// Visual channels (kept separate so they never collide):
//   fill / chip dot ...... stance, from the active polarization metric (green + / red −)
//   ring / outline ....... BAF status (violet: solid IN, dashed+faded OUT, dotted undecided)
//   white halo / ★ ....... highest |score| (polarization)
//   gold Δ badge ......... changed since the last deletion (score or BAF status)
//   stripe / edge style .. reply type (pro = supports parent, con = attacks parent)

const gid   = id => document.getElementById(id);
const relOf = m => +(m.variables?.public?.relation ?? 0);
const fmt3  = v => (v === null || v === undefined || Number.isNaN(v)) ? '—' : (+v).toFixed(3);
const BAF_LBL = { in: 'IN', out: 'OUT', undecided: '?' };

const byId = {};
for (const m of MSGS) byId[m.message.id] = m;

// ── State ─────────────────────────────────────────────────────────────────────
const S = {
  view: 'text',            // 'text' | 'nodes'
  metric: 'discrete',
  collapsed: {},
  deleted: new Set(),
  undo: [],                // [{ removed:Set, label }]
  prev: null,              // snapshot taken just before the last deletion
  changedScore: new Set(),
  changedBaf: new Set(),
  menuId: null,
};
const baf = { active: false, stale: false, force: false, labels: {}, nodes: {}, attacks: 0, winner: null, error: null };
let ctx = null;            // { msgs, tree, depths, maxDepth, pol }

const timeline = new Timeline(MSGS, render);

function activeMsgs() {
  return timeline.visibleMsgs().filter(m => !S.deleted.has(m.message.id));
}

// ── Compute pipeline ──────────────────────────────────────────────────────────
function compute() {
  const msgs     = activeMsgs();
  const tree     = buildTree(msgs);
  const depths   = calcDepths(tree.roots, tree.kids);
  const maxDepth = Math.max(0, ...Object.values(depths));
  const pol      = msgs.length ? computePolarization(msgs, S.metric, depths, maxDepth) : null;
  ctx = { msgs, tree, depths, maxDepth, pol };
  computeBaf(msgs);
  computeChanges();
}

function computeBaf(visible) {
  if (!baf.active) return;
  const force = baf.force; baf.force = false;

  const scope = gid('baf-scope').value;
  const set   = scope === 'visible' ? visible : MSGS.filter(m => !S.deleted.has(m.message.id));
  const semantics = gid('baf-semantics').value;

  // preferred / stable / complete are exponential: don't re-run them on every timeline drag
  if (semantics !== 'grounded' && set.length > 12 && !force) { baf.stale = true; return; }

  baf.error = null;
  if (!set.length) { baf.labels = {}; baf.nodes = {}; baf.attacks = 0; baf.winner = null; baf.stale = false; return; }

  try {
    const { nodes, attacks, supports } = buildFramework(set, gid('baf-weight').value, gid('baf-pro-role').value);
    const status = runSemantics(semantics, nodes, attacks, supports, gid('baf-roots-in').checked);
    baf.labels  = status;
    baf.nodes   = nodes;
    baf.attacks = attacks.length;
    baf.winner  = computeWinner(nodes, status);
    baf.stale   = false;
  } catch (e) {
    baf.error = e.message;
  }
}

function computeChanges() {
  S.changedScore = new Set();
  S.changedBaf   = new Set();
  if (!S.prev) return;
  for (const [id, v] of Object.entries(ctx.pol?.scoreMap || {})) {
    const p = S.prev.scoreMap?.[id];
    if (p !== undefined && Math.abs(p - v) > 1e-9) S.changedScore.add(+id);
  }
  if (baf.active && !baf.stale && S.prev.bafLabels) {
    for (const [id, s] of Object.entries(baf.labels)) {
      const p = S.prev.bafLabels[id];
      if (p !== undefined && p !== s) S.changedBaf.add(+id);
    }
  }
}

// ── Per-node helpers ──────────────────────────────────────────────────────────
const bafHL = () => baf.active && (gid('baf-highlight')?.checked ?? true);
const bafOf = id => bafHL() ? baf.labels[id] : undefined;

function nodeMetric(m) {
  const isInd = S.metric.startsWith('continuous_ind');
  return isInd
    ? { label: 'xᵢ', val: ctx.pol?.xiMap?.[m.message.author] }
    : { label: 'xₐ', val: ctx.pol?.scoreMap?.[m.message.id] };
}
const sgn = v => (v === undefined || v === null) ? '—'
  : (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(S.metric === 'discrete' ? 0 : 2);

function lerpColor(c1, c2, t) {
  const parse = c => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
  const [a, b] = [parse(c1), parse(c2)];
  return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * t)).join(',')})`;
}
function valueColor(v) {
  if (v === undefined || v === null || v === 0) return '#7a82a0';
  if (S.metric === 'discrete') return v > 0 ? '#2de89a' : '#f5604a';
  return v > 0 ? lerpColor('#3dffd0', '#2de89a', Math.min(1, v))
               : lerpColor('#f5604a', '#cc2200', Math.min(1, -v));
}
const fillFor  = m => valueColor(nodeMetric(m).val);
const isTop    = id => S.metric !== 'discrete' && !!ctx.pol?.highestNodeIds?.has(id);
function changeNotes(id) {
  const n = [];
  if (S.changedScore.has(id)) n.push('score changed');
  if (bafHL() && S.changedBaf.has(id)) n.push('BAF status changed');
  return n;
}

// ── Render pipeline ───────────────────────────────────────────────────────────
function render() {
  compute();
  renderMain();
  renderPolPanel();
  renderBafPanel();
  renderLegend();
  renderChrome();
}

function renderMain() {
  const tree = gid('tree-root'), svg = gid('pol-svg-container');
  tree.style.display = S.view === 'text'  ? '' : 'none';
  svg.style.display  = S.view === 'nodes' ? '' : 'none';
  const target = S.view === 'text' ? tree : svg;

  if (!ctx.msgs.length) {
    target.innerHTML = '<div class="empty">No messages in the selected range.</div>';
    return;
  }
  S.view === 'text' ? renderTextView() : renderNodesView();
}

// ── Text view ─────────────────────────────────────────────────────────────────
function renderTextView() {
  const { roots, kids } = ctx.tree;
  gid('tree-root').innerHTML =
    `<div class="tree-list">${roots.map(r => `<div class="thread">${renderNode(r, kids)}</div>`).join('')}</div>`;
}

function renderNode(m, kids) {
  const id     = m.message.id;
  const rel    = relOf(m);
  const ck     = kids[id] || [];
  const isColl = S.collapsed[id] ?? false;
  const relCls = rel === 0 ? 'root' : rel === 1 ? 'pro' : 'con';
  const relLbl = rel === 0 ? 'ROOT' : rel === 1 ? '▲ PRO' : '▼ CON';
  const relTip = rel === 0 ? 'root argument' : rel === 1 ? 'reply that supports its parent' : 'reply that attacks its parent';
  const ts     = m.message.timestamp ? new Date(m.message.timestamp).toLocaleString([],
    { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
  const proC   = ck.filter(c => relOf(c) === 1).length;
  const conC   = ck.filter(c => relOf(c) === -1).length;

  const reactions = (m.message.reactions || []).map(r => `<span class="reaction">${esc(String(r))}</span>`).join('');
  const topics    = (m.topics || []).map(t => `<span class="topic">${esc(String(t))}</span>`).join('');
  const vars      = renderVars(m.variables);

  const bs  = bafOf(id);
  const mv  = nodeMetric(m);
  const chg = changeNotes(id);

  const chips = [
    `<span class="badge xp-score" title="${mv.label} under the current metric"><i style="background:${fillFor(m)}"></i>${mv.label} ${sgn(mv.val)}</span>`,
    bs ? `<span class="badge xb-badge ${bs}" title="BAF status">BAF·${BAF_LBL[bs]}</span>` : '',
    isTop(id) ? `<span class="badge xp-top" title="highest |score|">★</span>` : '',
    chg.length ? `<span class="badge xp-chg" title="${esc(chg.join(' + '))} after deletion">Δ</span>` : '',
  ].join('');

  const foot = `
    <div class="node-foot">
      ${ck.length ? `<span class="child-cnt">
        ${proC ? `<span class="p">▲${proC}</span>` : ''}
        ${conC ? `<span class="c">▼${conC}</span>` : ''}
        ${!proC && !conC ? `<span>${ck.length} repl.</span>` : ''}
      </span>` : ''}
      ${reactions ? `<span class="reactions">${reactions}</span>` : ''}
      ${vars ? `<button class="foot-btn" onclick="toggleVars(${id},event)">⬡ vars</button>` : ''}
      ${ck.length ? `<button class="foot-btn" onclick="toggleNode(${id},event)">${isColl ? '▸ expand' : '▾ collapse'}</button>` : ''}
      <button class="foot-btn" onclick="focusIn('nodes',${id})" title="Locate in node view">⬡ graph</button>
      <button class="foot-btn danger" onclick="deleteSubtree(${id})" title="Remove this argument and all its replies">🗑 subtree</button>
    </div>`;

  const card = `
    <div class="node-card ${relCls}${bs ? ' xb-' + bs : ''}" id="card-${id}">
      <div class="node-meta">
        <span class="badge ${relCls}" title="${relTip}">${relLbl}</span>
        ${m.variables?.generated ? `<span class="badge">GENERATED</span>` : ''}
        ${chips}
        <span class="author">${esc(m.message.author)}</span>
        <span class="msg-id">#${id}</span>
        ${ts ? `<span class="ts">${esc(ts)}</span>` : ''}
      </div>
      <div class="node-body">${esc(m.message.content)}</div>
      ${topics ? `<div class="topics">${topics}</div>` : ''}
      ${vars ? `<div class="vars-panel" id="vp-${id}"><div class="vars-grid">${vars}</div></div>` : ''}
      ${foot}
    </div>`;

  const children = (ck.length && !isColl)
    ? `<div class="children">${ck.map(c => `<div class="child-item">${renderNode(c, kids)}</div>`).join('')}</div>`
    : '';

  return `<div class="node-wrap" data-id="${id}" data-rel="${rel}">${card}${children}</div>`;
}

function renderVars(variables) {
  if (!variables) return '';
  return Object.entries(variables)
    .filter(([k]) => k !== 'relation')
    .map(([k, v]) => {
      const display = (v !== null && typeof v === 'object') ? JSON.stringify(v, null, 2) : String(v);
      return `<span class="var-kv"><span class="var-k">${esc(k)}: </span>` +
             (display.includes('\n') ? `<pre class="var-v var-v-block">${esc(display)}</pre>`
                                     : `<span class="var-v">${esc(display)}</span>`) + `</span>`;
    }).join('');
}

function toggleNode(id, e) { e.stopPropagation(); S.collapsed[id] = !S.collapsed[id]; renderMain(); }
function toggleVars(id, e) { e.stopPropagation(); gid(`vp-${id}`)?.classList.toggle('open'); }
function expandAll()   { S.collapsed = {}; renderMain(); }
function collapseAll() {
  for (const id in ctx.tree.kids) if ((ctx.tree.kids[id] || []).length) S.collapsed[id] = true;
  renderMain();
}

// ── Nodes view (SVG) ──────────────────────────────────────────────────────────
const NODE_R = 10, H_GAP = 34, MIN_W_GAP = 22, MAX_ROW_PX = 1400;

function layoutTree(roots, kids) {
  const subtreeW = {};
  function computeW(m) {
    const ch = kids[m.message.id] || [];
    if (!ch.length) { subtreeW[m.message.id] = NODE_R * 2; return; }
    ch.forEach(computeW);
    subtreeW[m.message.id] = Math.max(NODE_R * 2,
      ch.reduce((s, c) => s + subtreeW[c.message.id], 0) + MIN_W_GAP * (ch.length - 1));
  }
  roots.forEach(computeW);

  const TREE_GAP = MIN_W_GAP * 4;
  const rows = [];
  let rowRoots = [], rowWidth = 0;
  for (const r of roots) {
    const w = subtreeW[r.message.id];
    if (rowRoots.length > 0 && rowWidth + TREE_GAP + w > MAX_ROW_PX) {
      rows.push(rowRoots); rowRoots = [r]; rowWidth = w;
    } else {
      rowRoots.push(r);
      rowWidth += (rowRoots.length > 1 ? TREE_GAP : 0) + w;
    }
  }
  if (rowRoots.length) rows.push(rowRoots);

  const positions = {};
  let yOffset = 0;
  for (const rowGroup of rows) {
    let rowMaxDepth = 0;
    (function maxD(list, d) { for (const m of list) { rowMaxDepth = Math.max(rowMaxDepth, d); maxD(kids[m.message.id] || [], d + 1); } })(rowGroup, 0);
    const rowH = (rowMaxDepth + 1) * (NODE_R * 2 + H_GAP);

    function place(m, left, depth) {
      const ch = kids[m.message.id] || [];
      const y  = yOffset + depth * (NODE_R * 2 + H_GAP) + NODE_R + 16;
      let x;
      if (!ch.length) x = left + subtreeW[m.message.id] / 2;
      else {
        let cursor = left;
        ch.forEach(c => { place(c, cursor, depth + 1); cursor += subtreeW[c.message.id] + MIN_W_GAP; });
        x = (positions[ch[0].message.id].x + positions[ch[ch.length - 1].message.id].x) / 2;
      }
      positions[m.message.id] = { x, y };
    }
    let cursor = 0;
    for (const r of rowGroup) { place(r, cursor, 0); cursor += subtreeW[r.message.id] + TREE_GAP; }
    yOffset += rowH + H_GAP * 2.5;
  }
  return positions;
}

function renderNodesView() {
  const { msgs, tree } = ctx;
  const { roots, kids } = tree;
  const positions = layoutTree(roots, kids);
  const xs = Object.values(positions).map(p => p.x);
  const ys = Object.values(positions).map(p => p.y);
  const svgW = Math.max(600, (xs.length ? Math.max(...xs) : 0) + NODE_R + 24);
  const svgH = Math.max(300, (ys.length ? Math.max(...ys) : 0) + NODE_R + 24);

  let edges = '', nodes = '';
  for (const m of msgs) {
    const p = positions[m.message.id]; if (!p) continue;
    for (const c of kids[m.message.id] || []) {
      const cp = positions[c.message.id]; if (!cp) continue;
      const y1 = p.y + NODE_R, y2 = cp.y - NODE_R;
      const cy1 = y1 + (y2 - y1) * .4, cy2 = y1 + (y2 - y1) * .6;
      edges += `<path class="xp-edge${relOf(c) === -1 ? ' atk' : ''}" d="M${p.x},${y1} C${p.x},${cy1} ${cp.x},${cy2} ${cp.x},${y2}"/>`;
    }
  }

  for (const m of msgs) {
    const id = m.message.id, p = positions[id]; if (!p) continue;
    const fill = fillFor(m);
    const bs   = bafOf(id);
    const dash = bs === 'in' ? '' : bs === 'out' ? '5 3' : '1.5 3';
    const ring = bs ? `<circle class="xp-ring" cx="${p.x}" cy="${p.y}" r="${NODE_R + 4}" stroke-dasharray="${dash}"/>` : '';
    const delta = changeNotes(id).length
      ? `<circle cx="${p.x + NODE_R}" cy="${p.y - NODE_R}" r="6" fill="#f0c040"/>
         <text x="${p.x + NODE_R}" y="${p.y - NODE_R}" font-size="8" font-weight="700" fill="#1a1500"
               text-anchor="middle" dominant-baseline="central" pointer-events="none">Δ</text>`
      : '';
    nodes += `
      <g class="pol-node${bs === 'out' ? ' dim' : ''}" data-id="${id}"
         onmouseenter="showTip(event,${id})" onmouseleave="hideTip()"
         onclick="openMenu(event,${id})" oncontextmenu="openMenu(event,${id})">
        ${ring}
        <circle cx="${p.x}" cy="${p.y}" r="${NODE_R}" fill="${fill}" fill-opacity=".9"
                stroke="${fill}" stroke-width="2" ${isTop(id) ? 'filter="url(#xp-glow)"' : ''}/>
        ${delta}
      </g>`;
  }

  const box = gid('pol-svg-container');
  box.style.width = svgW + 'px';
  box.style.minWidth = '100%';
  box.innerHTML = `
    <svg id="pol-svg" viewBox="0 0 ${svgW} ${svgH}" xmlns="http://www.w3.org/2000/svg"
         width="${svgW}" height="${svgH}" style="display:block;min-width:100%">
      <defs>
        <filter id="xp-glow" x="-60%" y="-60%" width="220%" height="220%">
          <feGaussianBlur stdDeviation="3.5" result="blur"/>
          <feFlood flood-color="white" flood-opacity="0.7" result="color"/>
          <feComposite in="color" in2="blur" operator="in" result="glow"/>
          <feMerge><feMergeNode in="glow"/><feMergeNode in="SourceGraphic"/></feMerge>
        </filter>
      </defs>
      <g>${edges}</g><g>${nodes}</g>
    </svg>`;
}

// ── Tooltip ───────────────────────────────────────────────────────────────────
const tooltip = gid('pol-tooltip');

function showTip(e, id) {
  const m = byId[id]; if (!m || !ctx) return;
  const { depths, maxDepth } = ctx;
  const rel = relOf(m), relAbs = getRelAbs(m), mv = nodeMetric(m);
  const row = (k, v, sub = '') =>
    `<div>${k}: <b>${esc(String(v))}</b>${sub ? ` <span class="xp-muted">${esc(sub)}</span>` : ''}</div>`;

  const content = m.message.content || '';
  let h = `<div class="pol-tooltip-title">#${id} · ${esc(m.message.author)}</div>
           <div class="pol-tooltip-text">${esc(content.slice(0, 160))}${content.length > 160 ? '…' : ''}</div>`;
  h += row('reply type', rel === 0 ? 'root' : rel === 1 ? 'pro (supports parent)' : 'con (attacks parent)');
  h += row('relation_abs', relAbs === null ? '—' : relAbs > 0 ? '+1' : '−1');
  if (S.metric !== 'discrete' && S.metric !== 'continuous_ind_relabs') {
    h += row('depth', depths[id] || 0, `norm ${fmt3(normDepth(m, depths, maxDepth))}`);
    h += row('impact', fmt3(getImpact(m)), `norm ${fmt3(getImpactNorm(m))}`);
    h += row('score', fmt3(getArgScore(m, depths, maxDepth)));
  }
  h += `<div class="xp-sep">${mv.label}: <b style="color:var(--accent2)">${sgn(mv.val)}</b></div>`;
  if (baf.active && baf.labels[id]) h += `<div>BAF: <b class="xp-baf-c">${BAF_LBL[baf.labels[id]]}</b></div>`;

  const flags = [
    isTop(id) ? '<div>★ highest |score|</div>' : '',
    ...changeNotes(id).map(n => `<div style="color:#f0c040">Δ ${n} after deletion</div>`),
  ].join('');
  if (flags) h += `<div class="xp-flags">${flags}</div>`;
  h += `<div class="pol-tooltip-hint">click for actions</div>`;

  tooltip.innerHTML = h;
  tooltip.style.display = 'block';
  moveTip(e);
}
function moveTip(e) {
  const tw = tooltip.offsetWidth || 260, th = tooltip.offsetHeight || 120;
  tooltip.style.left = ((e.clientX + 14 + tw > window.innerWidth)  ? e.clientX - tw - 14 : e.clientX + 14) + 'px';
  tooltip.style.top  = ((e.clientY + 14 + th > window.innerHeight) ? e.clientY - th - 14 : e.clientY + 14) + 'px';
}
function hideTip() { tooltip.style.display = 'none'; }
document.addEventListener('mousemove', e => { if (tooltip.style.display === 'block') moveTip(e); });

// ── Deletion (shared by both views; BAF + polarization recompute in render()) ─
function deleteSubtree(id) {
  const sub = collectSubtree(id, ctx.msgs);
  S.prev = {
    scoreMap:  ctx.pol?.scoreMap || {},
    pol:       ctx.pol,
    bafLabels: (baf.active && !baf.stale) ? { ...baf.labels } : null,
  };
  const m = byId[id];
  S.undo.push({ removed: sub, label: `#${id} · ${m?.message.author || '?'}` });
  sub.forEach(x => S.deleted.add(x));
  closeMenu();
  hideTip();
  render();
}
function undo() {
  if (!S.undo.length) return;
  S.undo.pop();
  S.deleted = new Set();
  for (const e of S.undo) e.removed.forEach(x => S.deleted.add(x));
  S.prev = null;
  render();
}
function undoAll() { S.undo = []; S.deleted = new Set(); S.prev = null; render(); }

// ── Node menu ─────────────────────────────────────────────────────────────────
function openMenu(e, id) {
  e.preventDefault(); e.stopPropagation();
  hideTip();
  S.menuId = id;
  const m = byId[id];
  gid('pol-menu-title').textContent = m ? `#${id} · ${m.message.author || '?'}` : `#${id}`;
  gid('pol-menu-del').textContent = `🗑 Delete subtree (${collectSubtree(id, ctx.msgs).size})`;
  const menu = gid('pol-node-menu');
  menu.classList.add('open');
  menu.style.left = (e.clientX + 4) + 'px';
  menu.style.top  = (e.clientY + 4) + 'px';
}
function closeMenu() { gid('pol-node-menu')?.classList.remove('open'); S.menuId = null; }
function menuDelete() { const id = S.menuId; closeMenu(); if (id !== null) deleteSubtree(id); }
function menuFocus()  { const id = S.menuId; closeMenu(); if (id !== null) focusIn('text', id); }
document.addEventListener('click', closeMenu);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeMenu(); });

// ── Navigation between views ──────────────────────────────────────────────────
function focusIn(view, id) { S.view = view; focusNode(id); }

function focusNode(id) {
  let p = byId[id]?.message.original;
  while (p != null && byId[p]) { S.collapsed[p] = false; p = byId[p].message.original; }
  render();
  requestAnimationFrame(() => {
    const t = S.view === 'text' ? gid('card-' + id) : document.querySelector(`.pol-node[data-id="${id}"]`);
    if (!t) return;
    t.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
    t.classList.add('xp-flash');
    setTimeout(() => t.classList.remove('xp-flash'), 1400);
  });
}

function setView(v) { S.view = v; render(); }

// ── Docks ─────────────────────────────────────────────────────────────────────
function togglePanel(which) {
  const sec = gid('dock-' + which);
  const on  = sec.classList.toggle('on');
  if (which === 'baf' && on && !baf.active) { baf.active = true; baf.force = true; }
  gid('xp-dock').classList.toggle('open', document.querySelector('.xp-sec.on') !== null);
  render();
}

// ── BAF ───────────────────────────────────────────────────────────────────────
function runBaf()   { baf.active = true; baf.force = true; render(); }
function clearBaf() { baf.active = false; baf.labels = {}; baf.stale = false; baf.error = null; render(); }
function onBafSettings() {
  if (S.prev) S.prev.bafLabels = null;     // old and new settings aren't comparable
  if (baf.active) baf.force = true;
  render();
}

function renderBafPanel() {
  const box = gid('baf-results');
  if (!baf.active)  { box.innerHTML = '<div class="baf-empty">Press “Run BAF” to evaluate the framework.</div>'; return; }
  if (baf.error)    { box.innerHTML = `<div class="baf-empty">Computation error: ${esc(baf.error)}</div>`; return; }

  const status = baf.labels, nodes = baf.nodes;
  const ids = Object.keys(status).filter(id => nodes[id] && !S.deleted.has(+id)).map(Number);
  if (!ids.length) { box.innerHTML = '<div class="baf-empty">No messages to evaluate.</div>'; return; }

  const by = s => ids.filter(id => status[id] === s);
  const inA = by('in'), outA = by('out'), undA = by('undecided');

  const w = baf.winner || { proScore: 0, conScore: 0 };
  const winner = w.proScore > w.conScore ? 'pro' : w.conScore > w.proScore ? 'con' : 'tie';
  const winLabel = { pro: '▲ PRO side ahead', con: '▼ CON side ahead', tie: '⚖ Balanced' }[winner];
  const winSub = winner === 'tie'
    ? 'Neither side has a dominant accepted cluster.'
    : `Accepted ${winner.toUpperCase()} weight ${Math.max(w.proScore, w.conScore).toFixed(2)} vs ${Math.min(w.proScore, w.conScore).toFixed(2)}.`;

  const argItem = id => {
    const n = nodes[id], lbl = status[id];
    const snip = n.content ? esc(n.content.slice(0, 80)) + (n.content.length > 80 ? '…' : '') : '(no content)';
    const chg = (S.changedBaf.has(id) && S.prev?.bafLabels) ? ' <span class="xp-chg-inline">Δ</span>' : '';
    return `<li class="baf-arg-item" onclick="focusNode(${id})" title="Locate #${id}">
      <div class="baf-dot ${lbl}"></div>
      <div><div class="baf-arg-text">${snip}</div>
      <div class="baf-arg-id">#${id} · ${n.rel === 0 ? 'root' : n.rel === 1 ? 'pro' : 'con'}${chg}</div></div></li>`;
  };
  const section = (label, list) => list.length
    ? `<div class="baf-section-lbl">${label}</div><ul class="baf-arg-list">${list.map(argItem).join('')}</ul>` : '';

  let flips = '';
  if (S.changedBaf.size && S.prev?.bafLabels) {
    flips = `<div class="baf-section-lbl">Flipped by last deletion</div><ul class="baf-arg-list">` +
      [...S.changedBaf].filter(id => status[id]).map(id =>
        `<li class="baf-arg-item" onclick="focusNode(${id})"><div class="baf-dot ${status[id]}"></div>
         <div class="baf-arg-text">#${id}: ${BAF_LBL[S.prev.bafLabels[id]]} → ${BAF_LBL[status[id]]}</div></li>`).join('') + `</ul>`;
  }

  const stale = baf.stale
    ? `<div class="xp-note">Showing an older result: ${gid('baf-semantics').value} semantics are exponential on large frameworks.
       <button class="btn-sm accent" onclick="runBaf()">Recompute</button></div>` : '';

  box.innerHTML = `
    ${stale}
    <div class="baf-winner-box ${winner}"><div class="baf-winner-title">${winLabel}</div><div>${winSub}</div></div>
    <div class="baf-stat-row">
      <div class="baf-stat"><div class="baf-stat-n" style="color:var(--baf)">${inA.length}</div><div class="baf-stat-lbl">IN</div></div>
      <div class="baf-stat"><div class="baf-stat-n" style="color:var(--muted)">${outA.length}</div><div class="baf-stat-lbl">OUT</div></div>
      <div class="baf-stat"><div class="baf-stat-n">${undA.length}</div><div class="baf-stat-lbl">Undec.</div></div>
      <div class="baf-stat"><div class="baf-stat-n">${baf.attacks}</div><div class="baf-stat-lbl">Attacks</div></div>
    </div>
    ${flips}${section('Accepted (IN)', inA)}${section('Rejected (OUT)', outA)}${section('Undecided', undA)}`;
}

// ── Polarization panel ────────────────────────────────────────────────────────
function onMetricChange() {
  S.metric = gid('metric-select').value;
  S.prev = null;
  render();
}

function renderPolPanel() {
  const result = ctx.pol;
  if (!result) {
    gid('scalar-value').textContent = '—';
    gid('scalar-bar').style.width = '0%';
    gid('pol-components').innerHTML = '<div class="pol-no-data">No data.</div>';
    gid('breakdown-list').innerHTML = '<div class="pol-no-data">No data.</div>';
    return;
  }
  const sv = gid('scalar-value');
  sv.textContent = result.mu.toFixed(4);
  sv.style.color = result.mu < 0.25 ? 'var(--pro)' : result.mu < 0.5 ? '#f0a500' : 'var(--con)';
  gid('scalar-bar').style.width = (result.mu * 100).toFixed(1) + '%';

  const prevMu = S.prev?.pol?.mu ?? null;
  const pm = gid('pol-prev-mu');
  if (prevMu !== null) {
    const diff = result.mu - prevMu;
    const clr  = diff > 0 ? 'var(--con)' : diff < 0 ? 'var(--pro)' : 'var(--muted)';
    pm.innerHTML = `before deletion: <span style="color:var(--muted)">${prevMu.toFixed(4)}</span> <span style="color:${clr}">(${diff >= 0 ? '+' : ''}${diff.toFixed(4)})</span>`;
  } else pm.textContent = '';

  const prevComp = {};
  for (const c of (S.prev?.pol?.components || [])) prevComp[c.key] = c.val;
  let anyComp = false;
  gid('pol-components').innerHTML = result.components.map(c => {
    const pv = prevComp[c.key];
    const ch = pv !== undefined && String(pv) !== String(c.val);
    if (ch) anyComp = true;
    return `<div class="pol-comp-row${ch ? ' score-changed' : ''}">
      <span class="pol-comp-key">${esc(c.key)}</span>
      <span class="pol-comp-val ${c.cls || ''}">${esc(String(c.val))}${ch ? `<span class="pol-comp-was">was ${esc(String(pv))}</span>` : ''}</span></div>`;
  }).join('');
  gid('pol-components').classList.toggle('score-changed', anyComp);

  const isInd = result.breakdownType === 'individual';
  gid('breakdown-label').textContent = isInd ? 'Per-individual breakdown' : 'Per-argument breakdown';
  gid('breakdown-head').textContent  = isInd ? 'Author · xᵢ · args' : 'Argument · score';

  const prevBd = {};
  for (const it of (S.prev?.pol?.breakdown || [])) prevBd[it.id !== null ? it.id : it.author] = it.value;

  let anyBd = false;
  gid('breakdown-list').innerHTML = !result.breakdown?.length ? '<div class="pol-no-data">No data.</div>'
    : [...result.breakdown].sort((a, b) => b.value - a.value).map(it => {
        const color = it.value > 0 ? '#2de89a' : it.value < 0 ? '#f5604a' : '#7a82a0';
        const key = it.id !== null ? it.id : it.author;
        const pv = prevBd[key];
        const ch = pv !== undefined && Math.abs(+pv - +it.value) > 1e-9;
        if (ch) anyBd = true;
        const click = it.id !== null ? ` onclick="focusNode(${it.id})" style="cursor:pointer"` : '';
        const top = isInd && it.isHighestXi;
        return `<div class="pol-breakdown-item${ch ? ' score-changed' : ''}"${click}>
          <div class="pol-bd-dot" style="background:${color}"></div>
          <div class="pol-bd-name" title="${esc(it.label)}">${esc(it.label)}${top ? ' <span style="color:#fff">★</span>' : ''}</div>
          <div class="pol-bd-val">${it.value.toFixed(3)}${ch ? `<span class="pol-bd-was">was ${(+pv).toFixed(3)}</span>` : ''}${(isInd && it.extra) ? `<br><span class="xp-muted">${esc(it.extra)}</span>` : ''}</div>
        </div>`;
      }).join('');
  gid('pol-breakdown').classList.toggle('score-changed', anyBd);
}

// ── Legend (adapts to what is currently visible) ──────────────────────────────
function renderLegend() {
  const item = (icon, text) => `<span class="lg-item">${icon}${text}</span>`;
  const dot  = c => `<span class="lg-dot" style="background:${c}"></span>`;
  const group = (title, items) => `<div class="lg-group"><span class="lg-title">${title}</span>${items.join('')}</div>`;
  const g = [];

  const cont = S.metric !== 'discrete';
  g.push(group(S.view === 'text' ? 'Chip dot' : 'Fill', [
    item(dot('#2de89a'), 'PRO stance'), item(dot('#f5604a'), 'CON stance'),
    ...(cont ? [`<span class="xp-muted">brighter = larger |value|</span>`] : []),
  ]));

  g.push(S.view === 'text'
    ? group('Left stripe', [
        item('<span class="lg-bar" style="background:var(--accent)"></span>', 'root'),
        item('<span class="lg-bar" style="background:var(--pro)"></span>', 'supports parent'),
        item('<span class="lg-bar" style="background:var(--con)"></span>', 'attacks parent')])
    : group('Edge', [
        item('<span class="lg-edge"></span>', 'supports parent'),
        item('<span class="lg-edge atk"></span>', 'attacks parent')]));

  if (bafHL()) g.push(group('BAF ring', [
    item('<span class="lg-ring"></span>', 'IN'),
    item('<span class="lg-ring out"></span>', 'OUT'),
    item('<span class="lg-ring und"></span>', 'undecided')]));

  if (cont) g.push(group('Polarization', [item('<span class="lg-star">★</span>', 'highest |score|')]));
  if (S.prev) g.push(group('Deletion', [item('<span class="lg-delta">Δ</span>', 'score or BAF status changed')]));

  gid('xp-legend').innerHTML = g.join('');
}

// ── Header / toolbar state ────────────────────────────────────────────────────
function renderChrome() {
  const msgs = ctx.msgs;
  const rs = msgs.filter(m => relOf(m) === 0).length;
  const pr = msgs.filter(m => relOf(m) === 1).length;
  const cn = msgs.filter(m => relOf(m) === -1).length;
  const authors = new Set(msgs.map(m => m.message.author)).size;
  gid('hdr-stats').innerHTML = `
    <span class="stat"><span class="stat-dot" style="background:var(--accent)"></span>${rs} root${rs !== 1 ? 's' : ''}</span>
    <span class="stat"><span class="stat-dot" style="background:var(--pro)"></span>${pr} pro</span>
    <span class="stat"><span class="stat-dot" style="background:var(--con)"></span>${cn} con</span>
    <span class="stat" style="color:var(--muted)">${msgs.length} total · depth ${ctx.maxDepth} · ${authors} authors</span>`;

  document.querySelectorAll('.xp-seg button').forEach(b => b.classList.toggle('active', b.dataset.view === S.view));
  gid('xp-tree-ctrls').style.display = S.view === 'text' ? '' : 'none';

  const bb = gid('btn-baf'), pb = gid('btn-pol');
  bb.classList.toggle('active', gid('dock-baf').classList.contains('on'));
  bb.classList.toggle('live', baf.active);
  pb.classList.toggle('active', gid('dock-pol').classList.contains('on'));

  const u = gid('xp-undo');
  u.style.display = S.undo.length ? '' : 'none';
  if (S.undo.length) {
    gid('xp-undo-label').textContent = `${S.deleted.size} node${S.deleted.size !== 1 ? 's' : ''} excluded`;
    gid('xp-undo-label').title = S.undo.map(e => `${e.label} (${e.removed.size})`).join('\n');
  }
}

// ── Boot ──────────────────────────────────────────────────────────────────────
(function initRunSelect() {
  const sel = gid('run-select');
  if (!sel) return;
  if (!RUN_NAMES.length) { sel.style.display = 'none'; return; }
  sel.innerHTML = RUN_NAMES.map(n => `<option ${n === RUN_NAME ? 'selected' : ''}>${esc(n)}</option>`).join('');
  sel.onchange = () => { location.href = `/${FOLDER}/explorer/${encodeURIComponent(sel.value)}`; };
})();

render();
