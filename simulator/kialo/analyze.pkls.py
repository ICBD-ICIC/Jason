import csv, glob, os, pickle

KIALO_DIR = 'datasets/serializedGraphs'
OUT_PATH  = os.path.join(KIALO_DIR, 'topics2.csv')


class CompatUnpickler(pickle.Unpickler):
    def find_class(self, module, name):
        if name in ('_CachedPropertyResetterNode', '_CachedPropertyResetterAdj'):
            class Stub:
                def __set_name__(self, owner, name): pass
                def __set__(self, obj, value): pass
                def __get__(self, obj, objtype=None): return {}
            return Stub
        return super().find_class(module, name)


clean = lambda t: ' '.join(str(t or '').split())


def summarise(path):
    with open(path, 'rb') as f:
        data = CompatUnpickler(f).load()
    nodes = data.__dict__.get('node', {})
    succ  = data.__dict__.get('succ', {})

    parent = {n: (next(iter(succ[n])) if succ.get(n) else None) for n in nodes}
    root   = next(n for n, p in parent.items() if p is None)
    kids   = [n for n, p in parent.items() if p == root]

    # depth
    depth = {}
    def d(n):
        if n not in depth:
            depth[n] = 0 if parent[n] is None else d(parent[n]) + 1
        return depth[n]
    for n in nodes: d(n)

    rels = [nodes[n].get('relation') for n in nodes if n != root]
    ordered = sorted(nodes, key=lambda n: nodes[n].get('created', ''))
    attrs = nodes[root]

    return {
        'num': os.path.splitext(os.path.basename(path))[0],
        'root_keys': ','.join(attrs.keys()),
        'root_text': clean(attrs.get('text')),
        'root_other': clean({k: v for k, v in attrs.items() if k != 'text' and isinstance(v, str)}),
        'first_created_is_root': ordered[0] == root,
        'first_created_parent_is_root': parent[ordered[0]] == root,
        'n_children_of_root': len(kids),
        'top_theses': ' | '.join(clean(nodes[k].get('text'))[:100] for k in kids[:3]),
        'n_nodes': len(nodes),
        'max_depth': max(depth.values()),
        'n_pro': sum(1 for r in rels if str(r) == '1'),
        'n_con': sum(1 for r in rels if str(r) == '-1'),
        'n_other_rel': sum(1 for r in rels if str(r) not in ('1', '-1')),
    }


rows, failed = [], []
for p in sorted(glob.glob(os.path.join(KIALO_DIR, '*.pkl')), key=lambda p: (len(p), p)):
    try: rows.append(summarise(p))
    except Exception as e: failed.append((os.path.basename(p), repr(e)))

with open(OUT_PATH, 'w', newline='', encoding='utf-8') as f:
    w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
    w.writeheader(); w.writerows(rows)

print(f'{len(rows)} written to {OUT_PATH}; failed: {failed}')