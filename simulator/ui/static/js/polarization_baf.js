const gid   = id => document.getElementById(id);
const relOf = m => +(m.variables?.public?.relation ?? 0);
const fmt3  = v => (v === null || v === undefined || Number.isNaN(v)) ? '—' : (+v).toFixed(3);
const BAF_LBL = { in: 'IN', out: 'OUT', undecided: '?' };

const byId = {};
for (const m of MSGS) byId[m.message.id] = m;

// ── State ─────────────────────────────────────────────────────────────────────
const S = {
  view: 'text',
  metric: 'discrete',
  collapsed: {},
  deleted: new Set(),
  undo: [],                // [{ removed: Set, label }]
  prev: null,              // snapshot taken just before the last deletion
  changedScore: new Set(),
  changedBaf: new Set(),
  menuId: null,
};
const baf = { active: false, labels: {}, nodes: {}, attacks: 0, winner: null, error: null,
              split: null, critical: new Map() };
let ctx = null;            // { msgs, tree, depths, maxDepth, pol }

const timeline = new Timeline(MSGS, render);

const activeMsgs = () => timeline.visibleMsgs().filter(m => !S.deleted.has(m.message.id));

// ── Compute ───────────────────────────────────────────────────────────────────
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
  baf.split = null; baf.critical = new Map();
  if (!baf.active) return;

  const set = gid('baf-scope').value === 'visible'
    ? visible
    : MSGS.filter(m => !S.deleted.has(m.message.id));

  baf.error = null;
  if (!set.length) { baf.labels = {}; baf.nodes = {}; baf.attacks = 0; baf.winner = null; return; }

  try {
    const { nodes, attacks } = buildFramework(set);
    const status = computeGrounded(nodes, attacks);
    Object.assign(baf, { labels: status, nodes, attacks: attacks.length, winner: computeWinner(nodes, status) });
    baf.split = computeSplit();
    if (gid('baf-critical')?.checked) baf.critical = computeCritical(set, status);
  } catch (e) {
    baf.error = e.message;
  }
}

/** μ over the whole debate, over E (accepted) and over Ē = A \ E, with the active metric.
 *  Raw values: μ_max is derived for complete trees and does not carry over to subsets. */
function computeSplit() {
  const inE  = ctx.msgs.filter(m => baf.labels[m.message.id] === 'in');
  const outE = ctx.msgs.filter(m => baf.labels[m.message.id] !== 'in');
  const run  = list => list.length ? computePolarization(list, S.metric, ctx.depths, ctx.maxDepth) : null;
  return { all: ctx.pol, E: run(inE), Ebar: run(outE) };
}

/** Critical arguments: removing a (and its subtree) changes the label of some thesis.
 *  Returns Map(id -> { root, from, to }). */
function computeCritical(set, status) {
  const crit  = new Map();
  const roots = set.filter(m => relOf(m) === 0).map(m => m.message.id);
  for (const m of set) {
    const id = m.message.id;
    if (relOf(m) === 0) continue;
    const sub  = collectSubtree(id, set);
    const rest = set.filter(x => !sub.has(x.message.id));
    const { nodes, attacks } = buildFramework(rest);
    const st = computeGrounded(nodes, attacks);
    for (const r of roots) {
      if (sub.has(r)) continue;
      if (st[r] !== status[r]) { crit.set(id, { root: r, from: status[r], to: st[r] }); break; }
    }
  }
  return crit;
}

function computeChanges() {
  S.changedScore = new Set();
  S.changedBaf   = new Set();
  if (!S.prev) return;
  for (const [id, v] of Object.entries(ctx.pol?.scoreMap || {})) {
    const p = S.prev.scoreMap?.[id];
    if (p !== undefined && Math.abs(p - v) > 1e-9) S.changedScore.add(+id);
  }
  if (baf.active && S.prev.bafLabels) {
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
  return S.metric.startsWith('continuous_ind')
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
const fillFor = m => valueColor(nodeMetric(m).val);
const isTop   = id => S.metric !== 'discrete' && !!ctx.pol?.highestNodeIds?.has(id);

/** Does this node contribute a value to the active metric?
 *  (Individual metrics: its OWN value, not the author's xᵢ.) */
function isCounted(m) {
  if (S.metric === 'discrete' || S.metric === 'continuous_ind_relabs')
    return getRelAbs(m) !== null;
  return getArgScore(m, ctx.depths, ctx.maxDepth) !== null;
}

function changeNotes(id) {
  const notes = [];
  if (S.changedScore.has(id)) notes.push('score changed');
  if (bafHL() && S.changedBaf.has(id)) notes.push('BAF status changed');
  return notes;
}

// ── Render pipeline ───────────────────────────────────────────────────────────
function render() {
  compute();
  renderMain();
  renderPolPanel();
  renderBafPanel();
  renderDiscPanel();
  renderLegend();
  renderChrome();
}

function renderMain() {
  const tree = gid('tree-root'), svg = gid('pol-svg-container');
  tree.style.display = S.view === 'text'  ? '' : 'none';
  svg.style.display  = S.view === 'nodes' ? '' : 'none';

  if (!ctx.msgs.length) {
    (S.view === 'text' ? tree : svg).innerHTML = '<div class="empty">No messages in the selected range.</div>';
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

  const cr = baf.active ? baf.critical.get(id) : null;
  const chips = [
    `<span class="badge xp-score" title="${mv.label} under the current metric"><i style="background:${fillFor(m)}"></i>${mv.label} ${sgn(mv.val)}</span>`,
    !isCounted(m) ? `<span class="badge xp-nc" title="No value under this metric (e.g. no votes): not counted in μ">∅ not counted</span>` : '',
    bs ? `<span class="badge xb-badge ${bs}" title="BAF status">BAF·${BAF_LBL[bs]}</span>` : '',
    cr ? `<span class="badge xp-crit" title="Removing this subtree flips root #${cr.root}: ${BAF_LBL[cr.from]} → ${BAF_LBL[cr.to]}">◆ critical</span>` : '',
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
const NODE_R = 10, H_GAP = 16, MIN_W_GAP = 8, MAX_ROW_PX = 1400;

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
    (function maxD(list, d) {
      for (const m of list) { rowMaxDepth = Math.max(rowMaxDepth, d); maxD(kids[m.message.id] || [], d + 1); }
    })(rowGroup, 0);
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
  const relColor = r => r === 0 ? '#5b8df6' : r === 1 ? '#2de89a' : '#f5604a';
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
      edges += `<line class="xp-edge"
                      x1="${p.x}" y1="${p.y + NODE_R}" x2="${cp.x}" y2="${cp.y - NODE_R}"/>`;
    }
  }

  for (const m of msgs) {
    const id = m.message.id, p = positions[id]; if (!p) continue;
    const fill   = relColor(relOf(m));   // fill: local relation
    const stance = fillFor(m);           // stroke: stance under the active metric
    const excl   = !isCounted(m);        // no own value -> dashed stroke
    const bs   = bafOf(id);
    const dash = bs === 'in' ? '' : bs === 'out' ? '5 3' : '1.5 3';
    const ring = bs ? `<circle class="xp-ring" cx="${p.x}" cy="${p.y}" r="${NODE_R + 4}" stroke-dasharray="${dash}"/>` : '';
    const delta = changeNotes(id).length
      ? `<circle cx="${p.x + NODE_R}" cy="${p.y - NODE_R}" r="6" fill="#f0c040"/>
          <text x="${p.x + NODE_R}" y="${p.y - NODE_R}" font-size="8" font-weight="700" fill="#1a1500"
                text-anchor="middle" dominant-baseline="central" pointer-events="none">Δ</text>`
      : '';
    const crit = (baf.active && baf.critical.has(id))
      ? `<polygon points="${p.x - NODE_R},${p.y - NODE_R - 6} ${p.x - NODE_R + 6},${p.y - NODE_R} ${p.x - NODE_R},${p.y - NODE_R + 6} ${p.x - NODE_R - 6},${p.y - NODE_R}"
                  fill="#f0a500" stroke="#1a1500" stroke-width="1" pointer-events="none"/>`
      : '';
    nodes += `
      <g class="pol-node${bs === 'out' ? ' dim' : ''}" data-id="${id}"
          onmouseenter="showTip(event,${id})" onmouseleave="hideTip()"
          onclick="openMenu(event,${id})" oncontextmenu="openMenu(event,${id})">
        ${ring}
        <circle cx="${p.x}" cy="${p.y}" r="${NODE_R}" fill="${fill}" fill-opacity=".45"
                stroke="${stance}" stroke-width="3" ${excl ? 'stroke-dasharray="3 2"' : ''}
                ${isTop(id) ? 'filter="url(#xp-glow)"' : ''}/>
        ${delta}
        ${crit}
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
  if (!isCounted(m)) h += `<div style="color:#f0a500">not counted in μ (no value for this metric)</div>`;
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

// ── Deletion ──────────────────────────────────────────────────────────────────
function deleteSubtree(id) {
  const sub = collectSubtree(id, ctx.msgs);
  S.prev = {
    scoreMap:  ctx.pol?.scoreMap || {},
    pol:       ctx.pol,
    bafLabels: baf.active ? { ...baf.labels } : null,
  };
  S.undo.push({ removed: sub, label: `#${id} · ${byId[id]?.message.author || '?'}` });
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

// ── View navigation ───────────────────────────────────────────────────────────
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
  const on = gid('dock-' + which).classList.toggle('on');
  if ((which === 'baf' || which === 'disc') && on) baf.active = true;
  gid('xp-dock').classList.toggle('open', document.querySelector('.xp-sec.on') !== null);
  render();
}

// ── BAF panel ─────────────────────────────────────────────────────────────────
function runBaf()   { baf.active = true; render(); }
function clearBaf() { baf.active = false; baf.labels = {}; baf.error = null; render(); }
function onBafSettings() {
  if (S.prev) S.prev.bafLabels = null;
  render();
}

function snipOf(n, len = 80) {
  return n.content ? esc(n.content.slice(0, len)) + (n.content.length > len ? '…' : '') : '(no content)';
}

function renderBafPanel() {
  const box = gid('baf-results');
  if (!baf.active) { box.innerHTML = '<div class="baf-empty">Press “Run BAF” to evaluate the framework.</div>'; return; }
  if (baf.error)   { box.innerHTML = `<div class="baf-empty">Computation error: ${esc(baf.error)}</div>`; return; }

  const status = baf.labels, nodes = baf.nodes;
  const ids = Object.keys(status).filter(id => nodes[id] && !S.deleted.has(+id)).map(Number);
  if (!ids.length) { box.innerHTML = '<div class="baf-empty">No messages to evaluate.</div>'; return; }

  const by = s => ids.filter(id => status[id] === s);
  const inA = by('in'), outA = by('out'), undA = by('undecided');

  const w = baf.winner || { proScore: 0, conScore: 0 };
  const winner   = w.proScore > w.conScore ? 'pro' : w.conScore > w.proScore ? 'con' : 'tie';
  const winLabel = { pro: '▲ PRO side ahead', con: '▼ CON side ahead', tie: '⚖ Balanced' }[winner];
  const winSub   = winner === 'tie'
    ? 'Neither side has more accepted arguments.'
    : `${Math.max(w.proScore, w.conScore)} accepted ${winner.toUpperCase()} arguments vs ${Math.min(w.proScore, w.conScore)}.`;

  const argItem = id => {
    const n = nodes[id], lbl = status[id];
    const chg = (S.changedBaf.has(id) && S.prev?.bafLabels) ? ' <span class="xp-chg-inline">Δ</span>' : '';
    const cr  = baf.critical.has(id) ? ' <span class="crit-mark" title="critical">◆</span>' : '';
    return `<li class="baf-arg-item" onclick="focusNode(${id})" title="Locate #${id}">
      <div class="baf-dot ${lbl}"></div>
      <div><div class="baf-arg-text">${snipOf(n)}</div>
      <div class="baf-arg-id">#${id} · ${n.rel === 0 ? 'root' : n.rel === 1 ? 'pro' : 'con'}${chg}${cr}</div></div></li>`;
  };
  const section = (label, list) => list.length
    ? `<div class="baf-section-lbl">${label}</div><ul class="baf-arg-list">${list.map(argItem).join('')}</ul>` : '';

  // ── Status of the thesis (λ_root) vs μ
  const rootIds = ids.filter(id => nodes[id].rel === 0);
  const thesis = rootIds.length ? `
    <div class="baf-section-lbl">Status of the thesis (λ_root)</div>
    <ul class="baf-arg-list">${rootIds.map(id => {
      const s = status[id];
      return `<li class="baf-arg-item" onclick="focusNode(${id})">
        <div class="baf-dot ${s}"></div>
        <div><div class="baf-arg-text">${snipOf(nodes[id])}</div>
        <div class="baf-arg-id">#${id} · λ_root = ${BAF_LBL[s]} · ${s === 'in' ? 'accepted' : s === 'out' ? 'rejected' : 'undecided'}</div></div></li>`;
    }).join('')}</ul>
    <div class="xp-muted" style="font-size:.68rem;margin:4px 0 0">
      Compare with μ = ${fmt3(ctx.pol?.mu)}: a thesis can be rejected in a debate mostly in its favour, or accepted in one dominated by defeated opposition.
    </div>` : '';

  // ── μ over A, E and Ē
  let split = '';
  const sp = baf.split;
  if (sp) {
    const nOf  = p => p ? p.components[0].val : 0;   // n (args) o N (individuals) según la métrica
    const cols = [['A', sp.all, nOf(sp.all)], ['E', sp.E, nOf(sp.E)], ['Ē', sp.Ebar, nOf(sp.Ebar)]];
    const keys = [['μ', 'mu'], ['A⁺', 'Aplus'], ['A⁻', 'Aminus'], ['gc⁺', 'gcPlus'], ['gc⁻', 'gcMinus']];
    const cell = (p, k) => p ? fmt3(p[k]) : '—';
    split = `
      <div class="baf-section-lbl">Polarization of accepted (E) vs rejected (Ē)</div>
      <table class="split-tbl">
        <thead><tr><th></th>${cols.map(c => `<th>${c[0]}</th>`).join('')}</tr></thead>
        <tbody>
          <tr><td>${S.metric.startsWith('continuous_ind') ? 'N' : 'n'}</td>${cols.map(c => `<td>${c[2]}</td>`).join('')}</tr>
          ${keys.map(([l, k]) => `<tr><td>${l}</td>${cols.map(c => `<td>${cell(c[1], k)}</td>`).join('')}</tr>`).join('')}
        </tbody>
      </table>
      <div class="xp-muted" style="font-size:.68rem;margin-top:4px">
        Metric: ${esc(S.metric)}. Raw values: μ_max does not carry over to subsets, so compare raw μ, μ_E and μ_Ē.
      </div>`;
  }

  // ── Critical arguments
  let critical = '';
  if (baf.critical.size) {
    critical = `<div class="baf-section-lbl">Critical arguments (${baf.critical.size})</div><ul class="baf-arg-list">` +
      [...baf.critical].map(([id, c]) => `
        <li class="baf-arg-item" onclick="focusNode(${id})" title="Locate #${id}">
          <div class="baf-dot ${status[id] || 'out'}"></div>
          <div><div class="baf-arg-text">${snipOf(nodes[id])}</div>
          <div class="baf-arg-id"><span class="crit-mark">◆</span> #${id} · removing it: root #${c.root} ${BAF_LBL[c.from]} → ${BAF_LBL[c.to]}</div></div></li>`).join('') + `</ul>`;
  } else if (gid('baf-critical')?.checked) {
    critical = `<div class="baf-section-lbl">Critical arguments</div><div class="baf-empty" style="margin-top:6px">None: no single removal changes the thesis.</div>`;
  }

  let flips = '';
  if (S.changedBaf.size && S.prev?.bafLabels) {
    flips = `<div class="baf-section-lbl">Flipped by last deletion</div><ul class="baf-arg-list">` +
      [...S.changedBaf].filter(id => status[id]).map(id =>
        `<li class="baf-arg-item" onclick="focusNode(${id})"><div class="baf-dot ${status[id]}"></div>
         <div class="baf-arg-text">#${id}: ${BAF_LBL[S.prev.bafLabels[id]]} → ${BAF_LBL[status[id]]}</div></li>`).join('') + `</ul>`;
  }

  box.innerHTML = `
    <div class="baf-winner-box ${winner}">
      <div class="baf-winner-title">${winLabel}</div>
      <div>${winSub}</div>
      <div class="xp-muted" style="font-size:.68rem;margin-top:4px">
        Counts IN arguments by their local relation to their parent (PRO supports, CON attacks); the root always counts as PRO.
        It is only a summary: it does not affect acceptability and is not the polarization measure, which uses relation_abs.
      </div>
    </div>
    <div class="baf-stat-row">
      <div class="baf-stat"><div class="baf-stat-n" style="color:var(--baf)">${inA.length}</div><div class="baf-stat-lbl">IN</div></div>
      <div class="baf-stat"><div class="baf-stat-n" style="color:var(--muted)">${outA.length}</div><div class="baf-stat-lbl">OUT</div></div>
      <div class="baf-stat"><div class="baf-stat-n">${undA.length}</div><div class="baf-stat-lbl">Undec.</div></div>
      <div class="baf-stat"><div class="baf-stat-n">${baf.attacks}</div><div class="baf-stat-lbl">Attacks</div></div>
    </div>
    ${thesis}${split}${critical}${flips}${section('Accepted (IN)', inA)}${section('Rejected (OUT)', outA)}${section('Undecided', undA)}`;
}

// ── Discrepancies panel ───────────────────────────────────────────────────────
function discTau() {
  const v = parseFloat(gid('disc-tau')?.value);
  return Number.isFinite(v) ? Math.min(0.49, Math.max(0.01, v)) : 0.25;
}

function renderDiscPanel() {
  const box = gid('disc-results');
  if (!box) return;
  if (!baf.active) { box.innerHTML = '<div class="baf-empty">Run the BAF to compute discrepancies.</div>'; return; }
  if (baf.error)   { box.innerHTML = `<div class="baf-empty">Computation error: ${esc(baf.error)}</div>`; return; }

  const tau  = discTau();
  const rows = ctx.msgs
    .map(m => ({ m, id: m.message.id, st: baf.labels[m.message.id], imp: getImpactNorm(m) }))
    .filter(r => r.st && r.imp !== null);

  const dIn  = rows.filter(r => r.st === 'in'  && r.imp <  tau);
  const dOut = rows.filter(r => r.st !== 'in'  && r.imp >= 1 - tau);

  const card = r => {
    const { m, id, st, imp } = r;
    const rel = relOf(m);
    const relAbs = getRelAbs(m);
    const score  = getArgScore(m, ctx.depths, ctx.maxDepth);
    const votes  = Array.isArray(m.variables?.public?.votes) ? m.variables.public.votes.join('/') : '—';
    return `<div class="disc-card ${st === 'in' ? 'in' : 'out'}" onclick="focusNode(${id})" title="Locate #${id}">
      <div class="disc-meta">
        <span><b>#${id}</b> ${esc(m.message.author || '?')}</span>
        <span>${rel === 0 ? 'root' : rel === 1 ? '▲ pro' : '▼ con'}</span>
        <span>BAF <b>${BAF_LBL[st]}</b></span>
        <span>impact <b>${fmt3(imp)}</b></span>
        <span>votes <b>${esc(votes)}</b></span>
        <span>depth <b>${ctx.depths[id] || 0}</b></span>
        <span>rel_abs <b>${relAbs === null ? '—' : relAbs > 0 ? '+1' : '−1'}</b></span>
        <span>score <b>${fmt3(score)}</b></span>
      </div>
      <div class="disc-text">${esc(m.message.content || '(no content)')}</div>
    </div>`;
  };

  const sect = (title, sub, list) => `
    <div class="baf-section-lbl">${title} (${list.length})</div>
    <div class="xp-muted" style="font-size:.68rem;margin-bottom:6px">${sub}</div>
    ${list.length ? list.map(card).join('') : '<div class="baf-empty" style="margin:6px 0 10px">None.</div>'}`;

  box.innerHTML =
    sect('D<sup>in</sup> — accepted, low impact', `a ∈ E with impact &lt; ${tau}`, dIn.sort((a, b) => a.imp - b.imp)) +
    sect('D<sup>out</sup> — rejected, high impact', `a ∉ E with impact ≥ ${(1 - tau).toFixed(2)}`, dOut.sort((a, b) => b.imp - a.imp)) +
    `<div class="xp-muted" style="font-size:.68rem">Impact = vote-weighted mean normalised to [0,1]. Arguments without votes are skipped.</div>`;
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
        const pv = prevBd[it.id !== null ? it.id : it.author];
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

// ── Legend ────────────────────────────────────────────────────────────────────
function renderLegend() {
  const item  = (icon, text) => `<span class="lg-item">${icon}${text}</span>`;
  const dot   = c => `<span class="lg-dot" style="background:${c}"></span>`;
  const group = (title, items) => `<div class="lg-group"><span class="lg-title">${title}</span>${items.join('')}</div>`;
  const g = [];

  const cont = S.metric !== 'discrete';
  g.push(group(S.view === 'text' ? 'Chip dot' : 'Stroke', [
    item(dot('#2de89a'), 'PRO stance'), item(dot('#f5604a'), 'CON stance'),
    ...(cont ? [`<span class="xp-muted">brighter = larger |value|</span>`] : []),
  ]));

  g.push(S.view === 'text'
    ? group('Left stripe', [
        item('<span class="lg-bar" style="background:var(--accent)"></span>', 'root'),
        item('<span class="lg-bar" style="background:var(--pro)"></span>', 'supports parent'),
        item('<span class="lg-bar" style="background:var(--con)"></span>', 'attacks parent')])
    : group('Fill', [
        item(dot('#5b8df6'), 'root'),
        item(dot('#2de89a'), 'supports parent'),
        item(dot('#f5604a'), 'attacks parent')]));

  if (bafHL()) g.push(group('BAF ring', [
    item('<span class="lg-ring"></span>', 'IN'),
    item('<span class="lg-ring out"></span>', 'OUT'),
    item('<span class="lg-ring und"></span>', 'undecided')]));
  if (ctx.msgs.some(m => !isCounted(m))) g.push(group('Not counted', [
    item('<span class="lg-nc"></span>', S.view === 'nodes' ? 'dashed stroke: no value for this metric (e.g. no votes)'
                                                           : '∅ chip: no value for this metric (e.g. no votes)')]));
  if (baf.active && baf.critical.size) g.push(group('Sensitivity', [
    item('<span class="lg-crit">◆</span>', 'critical: removing it flips the thesis')]));
  if (cont) g.push(group('Polarization', [item('<span class="lg-star">★</span>', 'highest |score|')]));
  if (S.prev) g.push(group('Deletion', [item('<span class="lg-delta">Δ</span>', 'score or BAF status changed')]));

  gid('xp-legend').innerHTML = g.join('');
}

// ── Header / toolbar ──────────────────────────────────────────────────────────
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

  const bb = gid('btn-baf'), pb = gid('btn-pol'), db = gid('btn-disc');
  bb.classList.toggle('active', gid('dock-baf').classList.contains('on'));
  bb.classList.toggle('live', baf.active);
  pb.classList.toggle('active', gid('dock-pol').classList.contains('on'));
  db.classList.toggle('active', gid('dock-disc').classList.contains('on'));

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
  sel.onchange = () => { location.href = `/${FOLDER}/polarization_baf/${encodeURIComponent(sel.value)}`; };
})();

render();
