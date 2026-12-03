// baf.js — bipolar argumentation framework with abstract support.
// Supports are kept as structure only; acceptability uses the attack relation.
// Debate trees are acyclic, so grounded = complete = preferred = stable.

/** Returns { nodes, attacks, supports }. Both edge kinds go from an argument to its parent. */
function buildFramework(msgs) {
  const ids      = new Set(msgs.map(m => m.message.id));
  const nodes    = {};
  const attacks  = [];
  const supports = [];

  for (const m of msgs) {
    const id = m.message.id;
    nodes[id] = {
      id,
      rel: +(m.variables?.public?.relation ?? 0),
      content: m.message.content,
      original: m.message.original,
    };
  }

  for (const { id, rel, original } of Object.values(nodes)) {
    if (!original || !ids.has(original)) continue;
    if (rel === -1)     attacks.push({ from: id, to: original });
    else if (rel === 1) supports.push({ from: id, to: original });
  }

  return { nodes, attacks, supports };
}

/** Counts accepted (IN) arguments per side; the root always counts as PRO. */
function computeWinner(nodes, status) {
  let proScore = 0, conScore = 0;
  for (const [id, node] of Object.entries(nodes)) {
    if (node.rel === 0) proScore++;
    if (status[id] !== 'in') continue;
    if (node.rel ===  1) proScore++;
    if (node.rel === -1) conScore++;
  }
  return { proScore, conScore };
}

/**
 * Grounded labelling: IN if every attacker is OUT, OUT if some attacker is IN.
 * 'undecided' can only appear when the graph has cycles.
 */
function computeGrounded(nodes, attacks) {
  const ids = Object.keys(nodes).map(Number);
  const attackedBy = Object.fromEntries(ids.map(id => [id, []]));
  for (const { from, to } of attacks) if (attackedBy[to]) attackedBy[to].push(from);

  const inSet = new Set(), outSet = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of ids) {
      if (inSet.has(id) || outSet.has(id)) continue;
      const atts = attackedBy[id];
      if (atts.every(a => outSet.has(a)))    { inSet.add(id);  changed = true; }
      else if (atts.some(a => inSet.has(a))) { outSet.add(id); changed = true; }
    }
  }

  const status = {};
  for (const id of ids) status[id] = inSet.has(id) ? 'in' : outSet.has(id) ? 'out' : 'undecided';
  return status;
}
