// epidemic.js — single-run epidemic dashboard
// Template globals: AGENTS_DATA, FOLDER, NETWORK_DATA

const STATES      = ['neutral', 'vaccinated', 'infected'];
const STATE_COLOR = { neutral: '#3a4055', vaccinated: '#2de89a', infected: '#f5604a' };
const STATE_LABEL = { neutral: 'Neutral', vaccinated: 'Vaccinated', infected: 'Infected' };
const STATE_RGB   = { neutral: [58, 64, 85], vaccinated: [45, 232, 154], infected: [245, 96, 74] };
const SUSCEPTIBLE_COLOR = '#f5a623';

// ── Data preparation ──────────────────────────────────────────────────────────
const agentNames = Object.keys(AGENTS_DATA);
const N = agentNames.length;

const agentTimelines = {};
const allTimestamps  = new Set();
for (const name of agentNames) {
  const rows = AGENTS_DATA[name] || [];
  agentTimelines[name] = rows
    .filter(r => r.state && r.timestamp != null)
    .map(r => ({ timestamp: r.timestamp, state: r.state }))
    .sort((a, b) => a.timestamp - b.timestamp);
  for (const r of rows) if (r.timestamp != null) allTimestamps.add(r.timestamp);
}

const MAX_STEPS = 300;
function subsample(arr, maxN) {
  if (arr.length <= maxN) return arr;
  const step = arr.length / maxN;
  return Array.from({ length: maxN }, (_, i) => arr[Math.floor(i * step)]);
}
const steps = subsample([...allTimestamps].sort((a, b) => a - b), MAX_STEPS);
const tMin  = steps[0] ?? 0;
const tMax  = steps[steps.length - 1] ?? 1;

// agentStepStates[agentIdx][stepIdx] -> state, built with one forward pass per agent
const agentStepStates = agentNames.map(name => {
  const tl   = agentTimelines[name];
  const snap = new Array(steps.length);
  let cur = 'neutral', next = 0;
  for (let si = 0; si < steps.length; si++) {
    while (next < tl.length && tl[next].timestamp <= steps[si]) cur = tl[next++].state;
    snap[si] = cur;
  }
  return snap;
});

const stateCounts = steps.map((_, si) => {
  const counts = { neutral: 0, vaccinated: 0, infected: 0 };
  for (let ai = 0; ai < N; ai++) counts[agentStepStates[ai][si]]++;
  return counts;
});

// ── App state ─────────────────────────────────────────────────────────────────
let currentStep = steps.length - 1;
let playing     = false;
let playTimer   = null;
let playSpeed   = 200;

let stackedChart = null, pieChart = null, growthChart = null;

Chart.defaults.color       = '#8899bb';
Chart.defaults.borderColor = '#252e42';
Chart.defaults.font.family = 'Space Mono, monospace';

const AXIS_TICK = { color: '#7a82a0', font: { size: 10, family: 'Space Mono' } };
const AXIS_GRID = { color: '#1b2235' };
const TOOLTIP   = { backgroundColor: '#1c2030', borderColor: '#2a3045', borderWidth: 1 };

function init() {
  renderStats();
  buildStateCards();
  buildTimelineChart();
  buildPieChart();
  buildGrowthChart();
  buildTransitionsTable();
  buildAgentDotGrid();
  buildScrubber();
  initNetworkGraph();
  updateToStep(steps.length - 1);
}

// ── Header / sidebar ──────────────────────────────────────────────────────────
function renderStats() {
  document.getElementById('stats-bar').innerHTML = `
    <span class="stat-item"><span class="stat-val">${N}</span>&nbsp;agents</span>
    <span class="stat-item"><span class="stat-val">${steps.length}</span>&nbsp;time steps</span>
    <span class="stat-item"><span class="stat-val">${fmtDateTime(tMin)}</span>&nbsp;start</span>
    <span class="stat-item"><span class="stat-val">${fmtDateTime(tMax)}</span>&nbsp;end</span>`;
  document.getElementById('hdr-count').textContent = `${N} agents`;
}

function buildStateCards() {
  document.getElementById('state-cards').innerHTML = STATES.map(s => `
    <div class="state-card ${s}">
      <div class="state-card-dot" style="background:${STATE_COLOR[s]}"></div>
      <div class="state-card-info">
        <div class="state-card-name">${STATE_LABEL[s]}</div>
        <div class="state-card-count" id="card-count-${s}">—</div>
        <div class="state-card-pct" id="card-pct-${s}">— %</div>
      </div>
    </div>`).join('');
}

function updateStateCards(counts) {
  for (const s of STATES) {
    const v = counts[s] || 0;
    document.getElementById(`card-count-${s}`).textContent = v.toLocaleString();
    document.getElementById(`card-pct-${s}`).textContent = ((v / N) * 100).toFixed(1) + '%';
  }
}

// ── Charts ────────────────────────────────────────────────────────────────────
function buildTimelineChart() {
  const canvas = document.getElementById('stacked-canvas');
  if (!canvas) return;

  stackedChart = new Chart(canvas, {
    type: 'line',
    data: {
      labels: steps.map(fmtDateTime),
      datasets: STATES.map(s => ({
        label: STATE_LABEL[s],
        data: stateCounts.map(c => c[s] || 0),
        backgroundColor: STATE_COLOR[s] + (s === 'neutral' ? '88' : 'cc'),
        borderColor: STATE_COLOR[s],
        borderWidth: 1.5,
        fill: true,
        tension: 0.3,
        pointRadius: 0,
      })),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: { display: false },
        tooltip: {
          ...TOOLTIP, titleColor: '#e8ecf5', bodyColor: '#8899bb',
          callbacks: { label: c => ` ${c.dataset.label}: ${c.raw} (${((c.raw / N) * 100).toFixed(1)}%)` },
        },
      },
      scales: {
        x: { stacked: true, ticks: { ...AXIS_TICK, maxTicksLimit: 8, maxRotation: 0 }, grid: AXIS_GRID },
        y: { stacked: true, min: 0, max: N, ticks: AXIS_TICK, grid: AXIS_GRID },
      },
      animation: { duration: 0 },
      onClick: (e, elements) => { if (elements.length) updateToStep(elements[0].index); },
    },
  });
}

function buildPieChart() {
  const canvas = document.getElementById('pie-canvas');
  if (!canvas) return;

  pieChart = new Chart(canvas, {
    type: 'doughnut',
    data: {
      labels: STATES.map(s => STATE_LABEL[s]),
      datasets: [{
        data: STATES.map(s => stateCounts[currentStep]?.[s] || 0),
        backgroundColor: STATES.map(s => STATE_COLOR[s] + 'cc'),
        borderColor: STATES.map(s => STATE_COLOR[s]),
        borderWidth: 2,
        hoverOffset: 6,
      }],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: '62%',
      plugins: {
        legend: { display: false },
        tooltip: { ...TOOLTIP, callbacks: { label: c => ` ${c.label}: ${c.raw} (${((c.raw / N) * 100).toFixed(1)}%)` } },
      },
      animation: { duration: 150 },
    },
  });
}

function updatePieChart(counts) {
  if (!pieChart) return;
  pieChart.data.datasets[0].data = STATES.map(s => counts[s] || 0);
  pieChart.update();
}

function buildGrowthChart() {
  const canvas = document.getElementById('growth-canvas');
  if (!canvas) return;

  const delta = state => stateCounts.map((c, i) => i === 0 ? 0 : Math.max(0, c[state] - stateCounts[i - 1][state]));

  growthChart = new Chart(canvas, {
    type: 'bar',
    data: {
      labels: steps.map(fmtDateTime),
      datasets: [
        { label: 'New infected',   data: delta('infected'),   backgroundColor: '#f5604a88', borderColor: '#f5604a', borderWidth: 1, order: 2 },
        { label: 'New vaccinated', data: delta('vaccinated'), backgroundColor: '#2de89a66', borderColor: '#2de89a', borderWidth: 1, order: 1 },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false }, tooltip: { ...TOOLTIP, bodyColor: '#8899bb' } },
      scales: {
        x: { ticks: { ...AXIS_TICK, maxTicksLimit: 8, maxRotation: 0 }, grid: AXIS_GRID },
        y: { ticks: AXIS_TICK, grid: AXIS_GRID },
      },
      animation: { duration: 0 },
    },
  });
}

// ── Transition table ──────────────────────────────────────────────────────────
function buildTransitionsTable() {
  const illegal = [], trans = {};
  for (const name of agentNames) {
    let prev = 'neutral';
    for (const { state, timestamp } of agentTimelines[name]) {
      if (state === prev) continue;
      if ((prev === 'infected' || prev === 'vaccinated') && state === 'neutral')
        illegal.push({ agent: name, from: prev, to: state, timestamp });
      const key = `${prev}→${state}`;
      trans[key] = (trans[key] || 0) + 1;
      prev = state;
    }
  }
  if (illegal.length) {
    console.warn(`[epidemic] ${illegal.length} illegal transition(s) detected:`);
    console.table(illegal);
  }

  const tbody = document.getElementById('trans-tbody');
  if (!tbody) return;

  const sorted = Object.entries(trans).sort((a, b) => b[1] - a[1]);
  if (!sorted.length) {
    tbody.innerHTML = `<tr><td colspan="2" style="padding:16px;color:var(--muted);font-size:.8rem;text-align:center">No state transitions found in logs.</td></tr>`;
    return;
  }

  const maxCount = sorted[0][1];
  tbody.innerHTML = sorted.map(([key, count]) => {
    const [from, to] = key.split('→');
    const pct = ((count / maxCount) * 100).toFixed(0);
    return `<tr>
      <td>
        <span class="trans-from ${from}">${STATE_LABEL[from] || from}</span>
        <span class="trans-arrow">→</span>
        <span class="trans-to ${to}">${STATE_LABEL[to] || to}</span>
        <div class="trans-bar-wrap"><div class="trans-bar" style="width:${pct}%;background:${STATE_COLOR[to] || '#5b8df6'}"></div></div>
      </td>
      <td><span class="trans-count">${count.toLocaleString()}</span></td>
    </tr>`;
  }).join('');
}

// ── Agent dot grid (single canvas) ────────────────────────────────────────────
let dotCanvas = null;

function buildAgentDotGrid() {
  const wrap = document.getElementById('agent-dot-grid');
  if (!wrap) return;
  wrap.innerHTML = '';
  dotCanvas = document.createElement('canvas');
  dotCanvas.style.display = 'block';
  wrap.appendChild(dotCanvas);
}

function updateDotGrid(stepIdx) {
  const wrap = dotCanvas?.parentElement;
  if (!wrap) return;

  const DOT = 9, GAP = 3, CELL = DOT + GAP;
  const cols = Math.max(1, Math.floor(((wrap.clientWidth || 400) + GAP) / CELL));
  const rows = Math.ceil(N / cols);
  const dpr  = window.devicePixelRatio || 1;
  const cssW = cols * CELL - GAP;
  const cssH = rows * CELL - GAP;

  dotCanvas.style.width  = cssW + 'px';
  dotCanvas.style.height = cssH + 'px';
  dotCanvas.width        = Math.round(cssW * dpr);
  dotCanvas.height       = Math.round(cssH * dpr);

  const ctx = dotCanvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  const groups = { neutral: [], vaccinated: [], infected: [] };
  for (let ai = 0; ai < N; ai++) groups[agentStepStates[ai][stepIdx] || 'neutral'].push(ai);

  for (const [state, indices] of Object.entries(groups)) {
    if (!indices.length) continue;
    ctx.fillStyle = `rgb(${STATE_RGB[state].join(',')})`;
    ctx.beginPath();
    for (const ai of indices) ctx.roundRect((ai % cols) * CELL, Math.floor(ai / cols) * CELL, DOT, DOT, 2);
    ctx.fill();
  }
}

// ── Metrics tiles ─────────────────────────────────────────────────────────────
function buildMetricsPanel(stepIdx) {
  const container = document.getElementById('metrics-tiles');
  if (!container) return;

  const { infected: inf, vaccinated: vacc, neutral: neu } =
    stateCounts[stepIdx] || { neutral: 0, vaccinated: 0, infected: 0 };

  const peak       = Math.max(...stateCounts.map(c => c.infected));
  const peakStep   = stateCounts.findIndex(c => c.infected === peak);
  const peakTime   = steps[peakStep] ? fmtDateTime(steps[peakStep]) : '—';
  const attackRate = ((inf + vacc) / N * 100).toFixed(1);
  const pct        = v => ((v / N) * 100).toFixed(1) + '% of pop';

  let growthRate = '—';
  if (stepIdx > 0) {
    const prev = stateCounts[stepIdx - 1].infected;
    growthRate = prev > 0 ? ((inf - prev) / prev * 100).toFixed(1) + '%' : inf > 0 ? '+∞' : '0%';
  }

  container.innerHTML = [
    { label: 'Infected now',    val: inf.toLocaleString(),  sub: pct(inf),  cls: inf > 0 ? 'neg' : 'neu' },
    { label: 'Vaccinated now',  val: vacc.toLocaleString(), sub: pct(vacc), cls: vacc > 0 ? 'pos' : 'neu' },
    { label: 'Susceptible',     val: neu.toLocaleString(),  sub: pct(neu),  cls: 'neu' },
    { label: 'Peak infections', val: peak.toLocaleString(), sub: peakTime,   cls: 'neg' },
    { label: 'Attack rate',     val: attackRate + '%',      sub: 'infected or vacc',
      cls: +attackRate > 50 ? 'neg' : +attackRate > 20 ? 'neu' : 'pos' },
    { label: 'Growth (Δ)',      val: growthRate,            sub: 'vs prev step',
      cls: growthRate.startsWith('+') ? 'neg' : 'pos' },
  ].map(t => `
    <div class="metric-tile">
      <div class="metric-tile-label">${t.label}</div>
      <div class="metric-tile-val ${t.cls}">${t.val}</div>
      <div class="metric-tile-sub">${t.sub}</div>
    </div>`).join('');
}

// ── Scrubber & playback ───────────────────────────────────────────────────────
function buildScrubber() {
  const track = document.getElementById('scrub-track');
  if (!track) return;

  const move = clientX => {
    const rect = track.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    updateToStep(Math.round(f * (steps.length - 1)));
  };

  let dragging = false;
  track.addEventListener('mousedown', e => { dragging = true; move(e.clientX); });
  window.addEventListener('mousemove', e => { if (dragging) move(e.clientX); });
  window.addEventListener('mouseup',   () => { dragging = false; });
  track.addEventListener('touchstart', e => { dragging = true; move(e.touches[0].clientX); }, { passive: true });
  window.addEventListener('touchmove', e => { if (dragging) move(e.touches[0].clientX); }, { passive: true });
  window.addEventListener('touchend',  () => { dragging = false; });
}

function updateScrubber(idx) {
  const pct = steps.length > 1 ? (idx / (steps.length - 1)) * 100 : 0;
  const fill = document.getElementById('scrub-fill');
  const thumb = document.getElementById('scrub-thumb');
  const label = document.getElementById('scrub-current');
  if (fill)  fill.style.width = pct + '%';
  if (thumb) thumb.style.left = pct + '%';
  if (label && steps[idx]) label.textContent = fmtDateTime(steps[idx]);
}

function updateStepBadge(idx) {
  const el = document.getElementById('step-badge');
  if (el) el.textContent = `Step ${idx + 1} / ${steps.length}`;
}

function updateToStep(idx) {
  currentStep = Math.max(0, Math.min(steps.length - 1, idx));
  const counts = stateCounts[currentStep] || { neutral: 0, vaccinated: 0, infected: 0 };

  updateStateCards(counts);
  updatePieChart(counts);
  updateDotGrid(currentStep);
  updateScrubber(currentStep);
  updateStepBadge(currentStep);
  buildMetricsPanel(currentStep);
  updateNetworkGraph(currentStep);
}

function setPlayButton(isPlaying) {
  const btn = document.getElementById('play-btn');
  if (!btn) return;
  btn.textContent = isPlaying ? '⏸ Pause' : '▶ Play';
  btn.classList.toggle('playing', isPlaying);
}

function togglePlay() {
  playing = !playing;
  setPlayButton(playing);
  if (!playing) { clearTimeout(playTimer); return; }
  if (currentStep >= steps.length - 1) updateToStep(0);
  tick();
}

function tick() {
  if (!playing) return;
  if (currentStep + 1 >= steps.length) { playing = false; setPlayButton(false); return; }
  updateToStep(currentStep + 1);
  playTimer = setTimeout(tick, playSpeed);
}

function setSpeed(ms) {
  playSpeed = ms;
  document.querySelectorAll('.speed-btn').forEach(b => b.classList.toggle('active', +b.dataset.speed === ms));
}

function fmtDateTime(ms) {
  return new Date(ms).toLocaleString([], { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

// ── Network graph (D3 force layout) ───────────────────────────────────────────
// Edge { from, to } means `from` follows `to`; a follower of an active node is exposed.
let netSvg = null, netSim = null, netG = null;
let netNodes = [], netEdges = [];
let netStateMap = {};
let followersOf = {};   // followee -> Set<follower>

const nodeRadius = d => d.isSusceptible ? 6 : 9;
const edgeEnds   = e => [String(e.from ?? e.source), String(e.to ?? e.target)];

function initNetworkGraph() {
  const emptyEl = document.getElementById('net-empty');

  if (!NETWORK_DATA?.loaded) {
    if (emptyEl) {
      emptyEl.style.display = 'flex';
      emptyEl.textContent = NETWORK_DATA?.error
        ? `⚠ Could not load network.csv\n${NETWORK_DATA.error}`
        : '⚠ network.csv not found in initializer/';
    }
    return;
  }

  followersOf = {};
  for (const edge of NETWORK_DATA.edges) {
    const [follower, followee] = edgeEnds(edge);
    (followersOf[followee] ||= new Set()).add(follower);
  }

  netSvg = d3.select('#net-svg');
  netG   = netSvg.append('g').attr('class', 'net-root');
  netSvg.call(d3.zoom().scaleExtent([0.1, 6]).on('zoom', e => netG.attr('transform', e.transform)));

  const defs = netSvg.append('defs');
  ['infected', 'vaccinated', 'neutral', 'susceptible'].forEach(state => {
    defs.append('marker')
      .attr('id', `arrow-${state}`).attr('viewBox', '0 -4 8 8')
      .attr('refX', 8).attr('refY', 0).attr('markerWidth', 5).attr('markerHeight', 5).attr('orient', 'auto')
      .append('path').attr('d', 'M0,-4L8,0L0,4')
      .attr('fill', state === 'susceptible' ? SUSCEPTIBLE_COLOR : STATE_COLOR[state] ?? '#5b8df6')
      .attr('opacity', 0.6);
  });

  netG.append('g').attr('class', 'net-links');
  netG.append('g').attr('class', 'net-nodes');

  netSim = d3.forceSimulation()
    .force('link', d3.forceLink().id(d => d.id).distance(60).strength(0.4))
    .force('charge', d3.forceManyBody().strength(-120))
    .force('collide', d3.forceCollide(14))
    .alphaDecay(0.04)
    .on('tick', netTick);

  document.getElementById('net-show-neutral').addEventListener('change', () => updateNetworkGraph(currentStep));
  document.getElementById('net-show-labels').addEventListener('change', e => {
    netG.selectAll('.net-label').style('display', e.target.checked ? null : 'none');
  });
  document.getElementById('net-freeze-layout').addEventListener('change', e => {
    if (e.target.checked) netSim.alphaTarget(0).stop();
    else netSim.alphaTarget(0.05).restart();
  });
}

function updateNetworkGraph(stepIdx) {
  if (!netSim || !netSvg) return;

  const showLabels = document.getElementById('net-show-labels')?.checked ?? false;
  const frozen     = document.getElementById('net-freeze-layout')?.checked;

  netStateMap = {};
  agentNames.forEach((name, ai) => { netStateMap[name] = agentStepStates[ai][stepIdx]; });

  const activeSet = new Set(agentNames.filter(n => netStateMap[n] === 'infected' || netStateMap[n] === 'vaccinated'));

  // Susceptible = non-active follower of an active node.
  const susceptibleSet = new Set();
  for (const activeId of activeSet)
    for (const follower of followersOf[activeId] || [])
      if (!activeSet.has(follower)) susceptibleSet.add(follower);

  const visibleSet = new Set([...activeSet, ...susceptibleSet]);

  // Show active↔active edges and susceptible→active (exposure) edges.
  const visibleEdges = [];
  for (const edge of NETWORK_DATA.edges) {
    const [follower, followee] = edgeEnds(edge);
    if (!activeSet.has(followee)) continue;
    if (activeSet.has(follower) || susceptibleSet.has(follower)) visibleEdges.push({ follower, followee });
  }

  const statEl = document.getElementById('net-stat');
  if (statEl) {
    statEl.innerHTML =
      `<span>${activeSet.size}</span> active · <span>${susceptibleSet.size}</span> susceptible · <span>${visibleEdges.length}</span> edges`;
  }

  const emptyEl = document.getElementById('net-empty');
  if (!visibleSet.size) {
    if (emptyEl) { emptyEl.style.display = 'flex'; emptyEl.textContent = 'No infected or vaccinated agents at this step.'; }
    netG.select('.net-links').selectAll('*').remove();
    netG.select('.net-nodes').selectAll('*').remove();
    netSim.stop();
    return;
  }
  if (emptyEl) emptyEl.style.display = 'none';

  // Keep x/y of nodes that were already laid out.
  const oldNodes = new Map(netNodes.map(n => [n.id, n]));
  netNodes = [...visibleSet].map(id => {
    const fresh = { id, state: activeSet.has(id) ? netStateMap[id] : 'susceptible', isSusceptible: susceptibleSet.has(id) };
    return oldNodes.has(id) ? { ...oldNodes.get(id), ...fresh } : fresh;
  });
  netEdges = visibleEdges.map(e => ({ source: e.follower, target: e.followee }));

  // Links
  const linkSel = netG.select('.net-links').selectAll('line').data(netEdges, d => `${d.source.id ?? d.source}-${d.target.id ?? d.target}`);
  linkSel.exit().remove();
  linkSel.enter().append('line').attr('stroke-width', 1.2).attr('stroke-opacity', 0.55)
    .merge(linkSel)
    .each(function (d) {
      const followeeId = typeof d.target === 'object' ? d.target.id : String(d.target);
      const followerId = typeof d.source === 'object' ? d.source.id : String(d.source);
      d3.select(this)
        .attr('stroke', activeSet.has(followeeId) ? (STATE_COLOR[netStateMap[followeeId]] ?? '#5b8df6') : SUSCEPTIBLE_COLOR)
        .attr('stroke-dasharray', susceptibleSet.has(followerId) ? '4,3' : null)
        .attr('marker-end', `url(#arrow-${activeSet.has(followeeId) ? netStateMap[followeeId] : 'susceptible'})`);
    });

  // Nodes
  const nodeSel = netG.select('.net-nodes').selectAll('g.net-node').data(netNodes, d => d.id);
  nodeSel.exit().remove();

  const nodeEnter = nodeSel.enter().append('g').attr('class', 'net-node')
    .call(d3.drag()
      .on('start', (event, d) => { if (!event.active) netSim.alphaTarget(0.3).restart(); d.fx = d.x; d.fy = d.y; })
      .on('drag',  (event, d) => { d.fx = event.x; d.fy = event.y; })
      .on('end',   (event, d) => {
        if (!event.active) netSim.alphaTarget(0);
        if (!document.getElementById('net-freeze-layout')?.checked) { d.fx = null; d.fy = null; }
      }));

  nodeEnter.append('circle').attr('stroke-width', 2);
  nodeEnter.append('text').attr('class', 'net-label').attr('x', 12).attr('y', 4)
    .attr('font-family', 'Space Mono, monospace').attr('font-size', '9px').attr('pointer-events', 'none');
  nodeEnter.append('title');

  const nodeMerge = nodeEnter.merge(nodeSel);
  nodeMerge.select('circle')
    .attr('r', nodeRadius)
    .attr('fill', d => d.isSusceptible ? SUSCEPTIBLE_COLOR + '55' : STATE_COLOR[d.state] + 'cc')
    .attr('stroke', d => d.isSusceptible ? SUSCEPTIBLE_COLOR : STATE_COLOR[d.state]);
  nodeMerge.select('text')
    .text(d => d.id)
    .style('display', showLabels ? null : 'none')
    .attr('fill', d => d.isSusceptible ? '#a08030' : '#ccd6f0');
  nodeMerge.select('title')
    .text(d => `${d.id} · ${d.isSusceptible ? 'susceptible' : STATE_LABEL[d.state] ?? d.state}`);

  // Restart simulation
  const svgEl = document.getElementById('net-svg');
  const W = svgEl.clientWidth || 600, H = svgEl.clientHeight || 460;

  netSim.nodes(netNodes).force('link').links(netEdges);
  netSim
    .force('center', d3.forceCenter(W / 2, H / 2))
    .force('x', d3.forceX(W / 2).strength(0.03))
    .force('y', d3.forceY(H / 2).strength(0.03));

  if (frozen) {
    netSim.alpha(0.15).restart();
    setTimeout(() => netSim.alphaTarget(0).stop(), 1500);
  } else {
    netSim.alpha(0.4).restart();
  }
}

function netTick() {
  netG.select('.net-links').selectAll('line').each(function (d) {
    const dx = d.target.x - d.source.x, dy = d.target.y - d.source.y;
    const len = Math.hypot(dx, dy) || 1;
    const ARROW_PAD = 5;
    const sOff = nodeRadius(d.source) / len;
    const tOff = (nodeRadius(d.target) + ARROW_PAD) / len;

    d3.select(this)
      .attr('x1', d.source.x + dx * sOff).attr('y1', d.source.y + dy * sOff)
      .attr('x2', d.target.x - dx * tOff).attr('y2', d.target.y - dy * tOff);
  });

  netG.select('.net-nodes').selectAll('g.net-node').attr('transform', d => `translate(${d.x},${d.y})`);
}

init();