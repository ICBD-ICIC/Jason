import csv
import heapq
import io
import os
import pickle
import sys
from collections import Counter

file_path  = sys.argv[1] if len(sys.argv) > 1 else 'datasets/kialo-selected/8337.pkl'
agent_name = sys.argv[2] if len(sys.argv) > 2 else 'kialo_replicator'   # must match the .asl stem
max_nodes  = int(sys.argv[3]) if len(sys.argv) > 3 else None            # e.g. 100 for a quick test
UNKNOWN_AUTHOR = '__unknown__'


class CompatUnpickler(pickle.Unpickler):
    def find_class(self, module, name):
        if name in ('_CachedPropertyResetterNode', '_CachedPropertyResetterAdj'):
            class Stub:
                def __set_name__(self, owner, name): pass
                def __set__(self, obj, value): pass
                def __get__(self, obj, objtype=None): return {}
            return Stub
        return super().find_class(module, name)


def local_relation(node_id):
    try:
        rel = int(raw_nodes[node_id].get('relation'))
        return rel if rel in (-1, 1) else 1
    except (TypeError, ValueError):
        return 1


def compute_abs(node_id):
    chain, cur = [], node_id
    while cur is not None and cur not in relation_abs_map:
        chain.append(cur)
        cur = parent_map.get(cur)
    for n in reversed(chain):
        p = parent_map.get(n)
        relation_abs_map[n] = 1 if p is None else local_relation(n) * relation_abs_map[p]
    return relation_abs_map[node_id]


def root_of(n):
    while parent_map.get(n) is not None:
        n = parent_map[n]
    return n


def fact_args(values):
    buf = io.StringIO()
    csv.writer(buf, lineterminator='').writerow(values)
    return 'args:' + buf.getvalue()


def clean(s):
    return (s or '').replace('\\', '').replace('\n', ' ').replace('\r', ' ') \
                    .replace("'", "’").replace('"', '”').strip()


# ── Load ─────────────────────────────────────────────────────────────────────
with open(file_path, 'rb') as f:
    data = CompatUnpickler(f).load()

raw_nodes  = data.__dict__.get('node', {})
raw_succ   = data.__dict__.get('succ', {})
parent_map = {n: (next(iter(nb)) if nb else None) for n, nb in raw_succ.items()}

# ── Keep a single tree ───────────────────────────────────────────────────────
roots = Counter(root_of(n) for n in raw_nodes)
print("Trees found:")
for r, size in roots.most_common():
    print(f"  root {r}: {size} nodes, text={raw_nodes[r].get('text', '')[:50]!r}")
main_root = roots.most_common(1)[0][0]

# ── Topological order: parent always before child, creation time as tiebreak ─
children = {}
for n in raw_nodes:
    if root_of(n) == main_root and n != main_root:
        children.setdefault(parent_map.get(n), []).append(n)

heap = [(raw_nodes[c].get('created', ''), c) for c in children.get(main_root, [])]
heapq.heapify(heap)
sorted_nodes = []
while heap:
    _, n = heapq.heappop(heap)
    sorted_nodes.append((n, raw_nodes[n]))
    for c in children.get(n, []):
        heapq.heappush(heap, (raw_nodes[c].get('created', ''), c))

total_nodes = len(sorted_nodes)
if max_nodes:
    sorted_nodes = sorted_nodes[:max_nodes]     # a prefix of a topological order is a valid subtree

node_to_index = {node_id: i for i, (node_id, _) in enumerate(sorted_nodes, start=1)}

# sanity check
bad = [n for n, _ in sorted_nodes
       if parent_map.get(n) in node_to_index and node_to_index[parent_map[n]] > node_to_index[n]]
assert not bad, f"{len(bad)} nodes appear before their parent"

relation_abs_map = {}
for node_id in raw_nodes:
    compute_abs(node_id)

# ── Author -> replicator (only authors present in the selected nodes) ────────
author_map = {}
for _, attrs in sorted_nodes:
    author = attrs.get('author') or UNKNOWN_AUTHOR
    if author not in author_map:
        author_map[author] = f'{agent_name}_{len(author_map) + 1}'

# ── Orchestrator row ─────────────────────────────────────────────────────────
row = {}
for node_id, attrs in sorted_nodes:
    idx       = node_to_index[node_id]
    author    = attrs.get('author') or UNKNOWN_AUTHOR
    neighbors = raw_succ.get(node_id, {})
    parent    = node_to_index.get(next(iter(neighbors)), '') if neighbors else ''
    row[f'debate:{idx}'] = fact_args([
        idx, author_map[author], f'"{clean(attrs.get("text"))}"',
        parent, attrs.get('votes', ''), attrs.get('relation', ''),
        relation_abs_map.get(node_id, ''),
    ])

suffix = f"_{max_nodes}" if max_nodes else ""
base = os.path.join(os.path.dirname(file_path),
                    f"debate_{os.path.splitext(os.path.basename(file_path))[0]}{suffix}")
columns = [f'debate:{i}' for i in range(1, len(sorted_nodes) + 1)]

with open(base + '_orchestrator.csv', 'w', newline='', encoding='utf-8') as f:
    w = csv.DictWriter(f, fieldnames=columns)
    w.writeheader()
    w.writerow(row)

with open(base + '_replicators.csv', 'w', newline='', encoding='utf-8') as f:
    f.write(f"_count\n{len(author_map)}\n")

print(f"\n{len(sorted_nodes)} of {total_nodes} debate nodes")
print(f"-> {os.path.basename(base)}_orchestrator.csv  (kialo_orchestrator.asl, 1 instance)")
print(f"-> create {len(author_map)} replicators: {agent_name}_1 .. {agent_name}_{len(author_map)}")