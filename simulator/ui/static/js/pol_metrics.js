// pol_metrics.js — pure polarization maths (no DOM access).
// Same formulas as polarization.js, extracted so explorer.js can reuse them.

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
// relation_abs: the root is worth +1
const getRelAbs = m => {
  const rel = +(m.variables?.public?.relation ?? 0);
  if (rel === 0) return 1;
  const v = m.variables?.public?.relation_abs;
  return (v !== undefined && v !== null && v !== '') ? +v : null;
};

// raw impact in [0,4] (vote-weighted mean)
const getImpact = m => {
  const votes = m.variables?.public?.votes;
  if (!Array.isArray(votes)) return null;
  const total = votes.reduce((s, v) => s + v, 0);
  return total === 0 ? 0 : votes.reduce((s, v, k) => s + k * v, 0) / total;
};
const getImpactNorm = m => { const i = getImpact(m); return i === null ? null : i / 4; };

// depth = (distance to root + 1) / (max depth + 1)
const normDepth = (m, depths, maxDepth) =>
  ((depths[m.message.id] || 0) + 1) / (maxDepth + 1);

// score = impact × depth × relation_abs
function getArgScore(m, depths, maxDepth) {
  const rel = getRelAbs(m), imp = getImpactNorm(m);
  if (rel === null || imp === null) return null;
  return imp * normDepth(m, depths, maxDepth) * rel;
}

const muMaxFor = (n, maxDepth) =>
  n > 0 ? 1 - (1 / n) * (maxDepth / (maxDepth + 1)) : 1;

// (value, weight) per argument for each "individuals" variant
function indValuesFn(metric) {
  switch (metric) {
    case 'continuous_ind_relabs':
      return (m) => { const r = getRelAbs(m); return r !== null ? { val: r, w: 1 } : null; };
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

// ── Shared computation from a list of { xi } individuals ──────────────────────
function computeFromXiList(individuals) {
  const N = individuals.length; if (!N) return null;
  const pos     = individuals.filter(i => i.xi > 0);
  const neg     = individuals.filter(i => i.xi < 0);
  const Aplus   = pos.length / N;
  const Aminus  = neg.length / N;
  const deltaA  = Math.abs(Aplus - Aminus);
  const gcPlus  = pos.length ? pos.reduce((s, i) => s + i.xi, 0) / pos.length : null;
  const gcMinus = neg.length ? neg.reduce((s, i) => s + i.xi, 0) / neg.length : null;
  const d       = (gcPlus !== null && gcMinus !== null) ? Math.abs(gcPlus - gcMinus) / 2 : 0;
  const mu      = (gcPlus !== null && gcMinus !== null) ? (1 - deltaA) * d : 0;
  return { N, Aplus, Aminus, deltaA, gcPlus, gcMinus, d, mu };
}

// ── Metric: discrete ──────────────────────────────────────────────────────────
function metricDiscrete(msgs) {
  const valid = msgs.filter(m => getRelAbs(m) !== null);
  if (!valid.length) return null;
  const n      = valid.length;
  const Aplus  = valid.filter(m => getRelAbs(m) === 1).length / n;
  const Aminus = 1 - Aplus;
  const deltaA = Math.abs(Aplus - Aminus);
  const mu     = (1 - deltaA) * 1;

  return {
    mu, muMax: 1, muNorm: mu, d: 1, deltaA, Aplus, Aminus,
    highestNodeIds:   new Set(),
    highestXiAuthors: new Set(),
    scoreMap: Object.fromEntries(valid.map(m => [m.message.id, getRelAbs(m)])),
    breakdown: valid.map(m => ({ id: m.message.id, author: m.message.author, value: getRelAbs(m), label: `#${m.message.id} (${m.message.author})` })),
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
    const rel = getRelAbs(m), impN = getImpactNorm(m);
    if (rel === null || impN === null) continue;
    const dn = normDepth(m, depths, maxDepth);
    valid.push({ m, score: impN * dn * rel });
  }
  if (!valid.length) return null;

  const n       = valid.length;
  const pos     = valid.filter(x => x.score > 0);
  const neg     = valid.filter(x => x.score < 0);
  const Aplus   = pos.length / n;
  const Aminus  = neg.length / n;
  const deltaA  = Math.abs(Aplus - Aminus);
  const gcPlus  = pos.length ? pos.reduce((s, x) => s + x.score, 0) / pos.length : null;
  const gcMinus = neg.length ? neg.reduce((s, x) => s + x.score, 0) / neg.length : null;
  const d       = (gcPlus !== null && gcMinus !== null) ? Math.abs(gcPlus - gcMinus) / 2 : 0;
  const mu      = (gcPlus !== null && gcMinus !== null) ? (1 - deltaA) * d : 0;
  const muMax   = muMaxFor(n, maxDepth);
  const muNorm  = muMax > 0 ? mu / muMax : 0;

  let maxAbs = -Infinity;
  for (const { score } of valid) maxAbs = Math.max(maxAbs, Math.abs(score));
  const highestNodeIds = new Set();
  for (const { m, score } of valid)
    if (Math.abs(Math.abs(score) - maxAbs) < 1e-9) highestNodeIds.add(m.message.id);

  return {
    mu, muMax, muNorm, d, deltaA, Aplus, Aminus, gcPlus, gcMinus,
    highestNodeIds,
    highestXiAuthors: new Set(),
    scoreMap: Object.fromEntries(valid.map(({ m, score }) => [m.message.id, score])),
    breakdown: valid.map(({ m, score }) => ({
      id: m.message.id, author: m.message.author, value: score,
      label: `#${m.message.id} (${m.message.author})`, extra: null,
    })),
    breakdownType: 'argument',
    components: [
      { key: 'n (total args)',    val: n },
      { key: 'A⁺ (score>0)',      val: Aplus.toFixed(3),  cls: 'pos' },
      { key: 'A⁻ (score<0)',      val: Aminus.toFixed(3), cls: 'neg' },
      { key: 'ΔA',                val: deltaA.toFixed(3) },
      { key: 'gc⁺',               val: gcPlus  !== null ? gcPlus.toFixed(3)  : '—', cls: 'pos' },
      { key: 'gc⁻',               val: gcMinus !== null ? gcMinus.toFixed(3) : '—', cls: 'neg' },
      { key: 'd (pole distance)', val: d.toFixed(3) },
      { key: 'μ_max',             val: muMax.toFixed(4) },
      { key: 'μ_norm= μ / μ_max', val: muNorm.toFixed(4) },
    ],
  };
}

// ── Metric: continuous (individuals) ──────────────────────────────────────────
function metricContinuousInd(msgs, depths, maxDepth, valuesFn, muMax = null) {
  const authorArgCount = {};
  for (const m of msgs) {
    const a = m.message.author || '(unknown)';
    authorArgCount[a] = (authorArgCount[a] || 0) + 1;
  }

  const byAuthor = {};
  for (const m of msgs) {
    const entry = valuesFn(m, depths, maxDepth);
    if (!entry) continue;
    (byAuthor[m.message.author || '(unknown)'] ||= []).push(entry);
  }

  const individuals = [];
  for (const [author, items] of Object.entries(byAuthor)) {
    if (!items.length) continue;
    const wSum = items.reduce((s, x) => s + x.w, 0);
    const xi   = wSum > 0 ? items.reduce((s, x) => s + x.val * x.w, 0) / wSum : 0;
    individuals.push({ author, xi, count: authorArgCount[author] || items.length });
  }
  if (!individuals.length) return null;

  const base = computeFromXiList(individuals);
  if (!base) return null;
  const { N, Aplus, Aminus, deltaA, gcPlus, gcMinus, d, mu } = base;
  const muNorm = (muMax !== null && muMax > 0) ? mu / muMax : null;

  const xiMap = Object.fromEntries(individuals.map(i => [i.author, i.xi]));

  let maxXiAbs = -Infinity;
  for (const ind of individuals) maxXiAbs = Math.max(maxXiAbs, Math.abs(ind.xi));
  const highestXiAuthors = new Set();
  for (const ind of individuals)
    if (Math.abs(Math.abs(ind.xi) - maxXiAbs) < 1e-9) highestXiAuthors.add(ind.author);

  // every node carries its author's xi
  const scoreMap = {};
  for (const m of msgs) {
    const a = m.message.author || '(unknown)';
    if (xiMap[a] !== undefined) scoreMap[m.message.id] = xiMap[a];
  }

  let maxScoreAbs = -Infinity;
  for (const s of Object.values(scoreMap)) maxScoreAbs = Math.max(maxScoreAbs, Math.abs(s));
  const highestNodeIds = new Set();
  for (const [id, s] of Object.entries(scoreMap))
    if (Math.abs(Math.abs(s) - maxScoreAbs) < 1e-9) highestNodeIds.add(+id);

  return {
    mu, muMax, muNorm, d, deltaA, Aplus, Aminus, gcPlus, gcMinus,
    xiMap, highestXiAuthors, highestNodeIds, scoreMap,
    breakdown: individuals.sort((a, b) => a.xi - b.xi).map(i => ({
      id: null, author: i.author, value: i.xi, label: i.author,
      extra: `${i.count} arg${i.count !== 1 ? 's' : ''}`,
      isHighestXi: highestXiAuthors.has(i.author),
    })),
    breakdownType: 'individual',
    components: [
      { key: 'N (individuals)',    val: N },
      { key: 'A⁺ (xi > 0)',        val: Aplus.toFixed(3),  cls: 'pos' },
      { key: 'A⁻ (xi < 0)',        val: Aminus.toFixed(3), cls: 'neg' },
      { key: 'ΔA',                 val: deltaA.toFixed(3) },
      { key: 'gc⁺',                val: gcPlus  !== null ? gcPlus.toFixed(3)  : '—', cls: 'pos' },
      { key: 'gc⁻',                val: gcMinus !== null ? gcMinus.toFixed(3) : '—', cls: 'neg' },
      { key: 'd (pole distance)',  val: d.toFixed(3) },
      { key: 'μ_max',              val: muMax !== null ? muMax.toFixed(4) : '—' },
      { key: 'μ_norm = μ / μ_max', val: muNorm !== null ? muNorm.toFixed(4) : '—' },
    ],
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
