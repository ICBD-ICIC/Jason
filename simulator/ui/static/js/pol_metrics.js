// pol_metrics.js — pure polarization maths (no DOM access).

// ── Tree helpers ──────────────────────────────────────────────────────────────
function buildTree(msgs) {
  const vById = {}, vKids = {};
  for (const m of msgs) { vById[m.message.id] = m; vKids[m.message.id] = []; }

  const roots = [];
  for (const m of msgs) {
    const rel = +(m.variables?.public?.relation ?? 0);
    const pid = m.message.original;
    if (rel === 0 || pid == null || !vById[pid]) roots.push(m);
    else vKids[pid].push(m);
  }
  const byTs = (a, b) => (a.message.timestamp || 0) - (b.message.timestamp || 0);
  roots.sort(byTs);
  for (const id in vKids) vKids[id].sort(byTs);
  return { roots, kids: vKids, byId: vById };
}

function calcDepths(roots, kids) {
  const depth = {};
  function visit(m, d) { depth[m.message.id] = d; (kids[m.message.id] || []).forEach(c => visit(c, d + 1)); }
  roots.forEach(r => visit(r, 0));
  return depth;
}

function collectSubtree(rootId, msgs) {
  const vById = {}, vKids = {};
  for (const m of msgs) { vById[m.message.id] = m; vKids[m.message.id] = []; }
  for (const m of msgs) {
    const pid = m.message.original;
    if (pid != null && vById[pid]) vKids[pid].push(m);
  }
  const result = new Set();
  (function visit(id) {
    result.add(id);
    for (const c of (vKids[id] || [])) visit(c.message.id);
  })(rootId);
  return result;
}

// ── Score helpers ─────────────────────────────────────────────────────────────
// The root is worth +1.
const getRelAbs = m => {
  const rel = +(m.variables?.public?.relation ?? 0);
  if (rel === 0) return 1;
  const v = m.variables?.public?.relation_abs;
  return (v !== undefined && v !== null && v !== '') ? +v : null;
};

// Vote-weighted mean in [0, 4].
const getImpact = m => {
  const votes = m.variables?.public?.votes;
  if (!Array.isArray(votes)) return null;
  const total = votes.reduce((s, v) => s + v, 0);
  return total === 0 ? 0 : votes.reduce((s, v, k) => s + k * v, 0) / total;
};
const getImpactNorm = m => { const i = getImpact(m); return i === null ? null : i / 4; };

const normDepth = (m, depths, maxDepth) => ((depths[m.message.id] || 0) + 1) / (maxDepth + 1);

// score = impact × depth × relation_abs
function getArgScore(m, depths, maxDepth) {
  const rel = getRelAbs(m), imp = getImpactNorm(m);
  if (rel === null || imp === null) return null;
  return imp * normDepth(m, depths, maxDepth) * rel;
}

const muMaxFor = (n, maxDepth) => n > 0 ? 1 - (1 / n) * (maxDepth / (maxDepth + 1)) : 1;

/** (value, weight) per argument for each "individuals" variant. */
function indValuesFn(metric) {
  switch (metric) {
    case 'continuous_ind_relabs':
      return m => { const r = getRelAbs(m); return r !== null ? { val: r, w: 1 } : null; };
    case 'continuous_ind_score':
      return (m, d, x) => { const s = getArgScore(m, d, x); return s !== null ? { val: s, w: 1 } : null; };
    case 'continuous_ind_impact':
      return (m, d, x) => {
        const s = getArgScore(m, d, x), w = getImpactNorm(m);
        return (s !== null && w !== null) ? { val: s, w } : null;
      };
    case 'continuous_ind_depth':
      return (m, d, x) => {
        const s = getArgScore(m, d, x);
        return s !== null ? { val: s, w: normDepth(m, d, x) } : null;
      };
  }
}

// ── Shared pieces ─────────────────────────────────────────────────────────────
const fixed = (v, n = 3) => v !== null ? v.toFixed(n) : '—';

/** Polarization stats from a list of signed values. */
function polarizationStats(values) {
  const n       = values.length;
  const pos     = values.filter(v => v > 0);
  const neg     = values.filter(v => v < 0);
  const Aplus   = pos.length / n;
  const Aminus  = neg.length / n;
  const deltaA  = Math.abs(Aplus - Aminus);
  const mean    = list => list.reduce((s, v) => s + v, 0) / list.length;
  const gcPlus  = pos.length ? mean(pos) : null;
  const gcMinus = neg.length ? mean(neg) : null;
  const d       = (gcPlus !== null && gcMinus !== null) ? Math.abs(gcPlus - gcMinus) / 2 : 0;
  const mu      = (gcPlus !== null && gcMinus !== null) ? (1 - deltaA) * d : 0;
  return { n, Aplus, Aminus, deltaA, gcPlus, gcMinus, d, mu };
}

/** Ids of every entry tied for the largest |value|. */
function tiedForMaxAbs(entries) {
  let max = -Infinity;
  for (const [, v] of entries) max = Math.max(max, Math.abs(v));
  return new Set(entries.filter(([, v]) => Math.abs(Math.abs(v) - max) < 1e-9).map(([k]) => k));
}

function componentRows(countLabel, posLabel, negLabel, s, muMax, muNorm, muNormLabel) {
  return [
    { key: countLabel,          val: s.n },
    { key: posLabel,            val: s.Aplus.toFixed(3),  cls: 'pos' },
    { key: negLabel,            val: s.Aminus.toFixed(3), cls: 'neg' },
    { key: 'ΔA',                val: s.deltaA.toFixed(3) },
    { key: 'gc⁺',               val: fixed(s.gcPlus),  cls: 'pos' },
    { key: 'gc⁻',               val: fixed(s.gcMinus), cls: 'neg' },
    { key: 'd (pole distance)', val: s.d.toFixed(3) },
    { key: 'μ_max',             val: fixed(muMax, 4) },
    { key: muNormLabel,         val: fixed(muNorm, 4) },
  ];
}

// ── Metric: discrete ──────────────────────────────────────────────────────────
function metricDiscrete(msgs) {
  const valid = msgs.filter(m => getRelAbs(m) !== null);
  if (!valid.length) return null;
  const n      = valid.length;
  const Aplus  = valid.filter(m => getRelAbs(m) === 1).length / n;
  const Aminus = 1 - Aplus;
  const deltaA = Math.abs(Aplus - Aminus);
  const mu     = 1 - deltaA;

  return {
    mu, muMax: 1, muNorm: mu, d: 1, deltaA, Aplus, Aminus,
    gcPlus:  Aplus  > 0 ? 1  : null,
    gcMinus: Aminus > 0 ? -1 : null,          
    highestNodeIds:   new Set(),
    highestXiAuthors: new Set(),
    scoreMap: Object.fromEntries(valid.map(m => [m.message.id, getRelAbs(m)])),
    breakdown: valid.map(m => ({
      id: m.message.id, author: m.message.author, value: getRelAbs(m),
      label: `#${m.message.id} (${m.message.author})`,
    })),
    breakdownType: 'argument',
    components: [
      { key: 'n (total args)',    val: n },
      { key: 'A⁺ (PRO fraction)', val: Aplus.toFixed(3),  cls: 'pos' },
      { key: 'A⁻ (CON fraction)', val: Aminus.toFixed(3), cls: 'neg' },
      { key: 'ΔA',                val: deltaA.toFixed(3) },
      { key: 'gc⁺',               val: '1.000',  cls: 'pos' },
      { key: 'gc⁻',               val: '−1.000', cls: 'neg' },
      { key: 'd (pole distance)', val: '1.000' },
      { key: 'μ_max',             val: '1.000' },
      { key: 'μ_norm',            val: mu.toFixed(4) },
    ],
  };
}

// ── Metric: continuous (arguments) ────────────────────────────────────────────
function metricContinuousArgs(msgs, depths, maxDepth) {
  const valid = [];
  for (const m of msgs) {
    const score = getArgScore(m, depths, maxDepth);
    if (score !== null) valid.push({ m, score });
  }
  if (!valid.length) return null;

  const s      = polarizationStats(valid.map(x => x.score));
  const muMax  = muMaxFor(s.n, maxDepth);
  const muNorm = muMax > 0 ? s.mu / muMax : 0;
  const { mu, d, deltaA, Aplus, Aminus, gcPlus, gcMinus } = s;

  return {
    mu, muMax, muNorm, d, deltaA, Aplus, Aminus, gcPlus, gcMinus,
    highestNodeIds:   tiedForMaxAbs(valid.map(({ m, score }) => [m.message.id, score])),
    highestXiAuthors: new Set(),
    scoreMap: Object.fromEntries(valid.map(({ m, score }) => [m.message.id, score])),
    breakdown: valid.map(({ m, score }) => ({
      id: m.message.id, author: m.message.author, value: score,
      label: `#${m.message.id} (${m.message.author})`, extra: null,
    })),
    breakdownType: 'argument',
    components: componentRows('n (total args)', 'A⁺ (score>0)', 'A⁻ (score<0)',
                              s, muMax, muNorm, 'μ_norm= μ / μ_max'),
  };
}

// ── Metric: continuous (individuals) ──────────────────────────────────────────
function metricContinuousInd(msgs, depths, maxDepth, valuesFn, muMax = null) {
  const authorOf = m => m.message.author || '(unknown)';

  const authorArgCount = {};
  for (const m of msgs) authorArgCount[authorOf(m)] = (authorArgCount[authorOf(m)] || 0) + 1;

  const byAuthor = {};
  for (const m of msgs) {
    const entry = valuesFn(m, depths, maxDepth);
    if (entry) (byAuthor[authorOf(m)] ||= []).push(entry);
  }

  const individuals = Object.entries(byAuthor).map(([author, items]) => {
    const wSum = items.reduce((s, x) => s + x.w, 0);
    const xi   = wSum > 0 ? items.reduce((s, x) => s + x.val * x.w, 0) / wSum : 0;
    return { author, xi, count: authorArgCount[author] || items.length };
  });
  if (!individuals.length) return null;

  const s      = polarizationStats(individuals.map(i => i.xi));
  const muNorm = (muMax !== null && muMax > 0) ? s.mu / muMax : null;
  const { mu, d, deltaA, Aplus, Aminus, gcPlus, gcMinus } = s;

  const xiMap = Object.fromEntries(individuals.map(i => [i.author, i.xi]));
  const highestXiAuthors = tiedForMaxAbs(individuals.map(i => [i.author, i.xi]));

  const scoreMap = {};
  for (const m of msgs) {
    const xi = xiMap[authorOf(m)];
    if (xi !== undefined) scoreMap[m.message.id] = xi;
  }
  const highestNodeIds = new Set([...tiedForMaxAbs(Object.entries(scoreMap))].map(Number));

  return {
    mu, muMax, muNorm, d, deltaA, Aplus, Aminus, gcPlus, gcMinus,
    xiMap, highestXiAuthors, highestNodeIds, scoreMap,
    breakdown: individuals.sort((a, b) => a.xi - b.xi).map(i => ({
      id: null, author: i.author, value: i.xi, label: i.author,
      extra: `${i.count} arg${i.count !== 1 ? 's' : ''}`,
      isHighestXi: highestXiAuthors.has(i.author),
    })),
    breakdownType: 'individual',
    components: componentRows('N (individuals)', 'A⁺ (xi > 0)', 'A⁻ (xi < 0)',
                              s, muMax, muNorm, 'μ_norm = μ / μ_max'),
  };
}

// ── Dispatcher ────────────────────────────────────────────────────────────────
function computePolarization(msgs, metric, depths, maxDepth) {
  if (metric === 'discrete')        return metricDiscrete(msgs);
  if (metric === 'continuous_args') return metricContinuousArgs(msgs, depths, maxDepth);
  if (metric.startsWith('continuous_ind')) {
    const muMax = metric === 'continuous_ind_relabs' ? 1
                : metric === 'continuous_ind_score'  ? muMaxFor(msgs.length, maxDepth)
                : null;
    return metricContinuousInd(msgs, depths, maxDepth, indValuesFn(metric), muMax);
  }
  return null;
}
