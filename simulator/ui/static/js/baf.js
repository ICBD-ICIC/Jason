// baf.js — Bipolar Argumentation Framework with abstract support.
//
// Supports are recorded but impose no acceptance constraint: acceptability is
// evaluated on the attack relation alone. Debate trees are acyclic (every attack
// goes from an argument to its parent), so grounded = complete = preferred = stable.

/**
 * Build the framework from a set of messages.
 * Returns { nodes, attacks, supports }
 *   attack:  (a, parent(a)) when relation = -1
 *   support: (a, parent(a)) when relation = +1   (kept as structure only)
 */
function buildFramework(msgs) {
  const ids      = new Set(msgs.map(m => m.message.id));
  const nodes    = {};
  const attacks  = [];
  const supports = [];

  for (const m of msgs) {
    const id  = m.message.id;
    const rel = +(m.variables?.public?.relation ?? 0);
    nodes[id] = { id, rel, content: m.message.content, original: m.message.original };
  }

  for (const m of msgs) {
    const id  = m.message.id;
    const rel = +(m.variables?.public?.relation ?? 0);
    const pid = m.message.original;
    if (!pid || !ids.has(pid)) continue;
    if (rel === -1)     attacks.push({ from: id, to: pid });
    else if (rel === 1) supports.push({ from: id, to: pid });
  }

  return { nodes, attacks, supports };
}

/** Count accepted (IN) arguments per side. The root always counts as PRO. */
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
 * Grounded extension (abstract support: supports are ignored).
 * An argument is IN if all its attackers are OUT, and OUT if some attacker is IN.
 * On acyclic frameworks this labels everything; 'undecided' can only appear with cycles.
 */
function computeGrounded(nodes, attacks) {
  const ids = Object.keys(nodes).map(Number);
  const attackedBy = {};
  for (const id of ids) attackedBy[id] = [];
  for (const { from, to } of attacks) if (attackedBy[to]) attackedBy[to].push(from);

  const inSet = new Set(), outSet = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of ids) {
      if (inSet.has(id) || outSet.has(id)) continue;
      const atts = attackedBy[id];
      if (atts.every(a => outSet.has(a)))      { inSet.add(id);  changed = true; }
      else if (atts.some(a => inSet.has(a)))   { outSet.add(id); changed = true; }
    }
  }

  const status = {};
  for (const id of ids) status[id] = inSet.has(id) ? 'in' : outSet.has(id) ? 'out' : 'undecided';
  return status;
}
