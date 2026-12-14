"""
Simulation Configurator - Flask backend.
Run from the simulator/ directory: python ui/server.py
"""

import ast
import csv
import io
import json
import re
from io import StringIO
from pathlib import Path

from flask import Flask, jsonify, render_template, request

app = Flask(__name__, static_folder="static", template_folder="templates")

# ── Paths & constants ────────────────────────────────────────────────────────
BASE_DIR  = Path(__file__).parent.parent
AGT_DIR   = BASE_DIR / "agt"
ARCH_DIR  = BASE_DIR / "arch"
BB_DIR    = BASE_DIR / "bb"
ENV_DIR   = BASE_DIR / "env"
ENV_CLASS = "env.Env"

DEFAULT_OUTPUT_FOLDER = "simulation_output"
DEFAULT_MAS_NAME      = "simulation_example"

INITIALIZER_SCHEMAS = {
    "messages.csv":        ["id", "author", "content", "reactions", "original", "topics", "variables"],
    "network.csv":         ["from", "to", "weight"],
    "public_profiles.csv": ["agent", "attribute", "value"],
}

MAX_MEAN_STEPS = 300
MSG_LOG_RE     = re.compile(r'^messages(?:_[\w\-.]+)?\.jsonl$')
NAME_RE        = re.compile(r'^[\w\-. ]+$')
IDENT_RE       = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')


# ── Discovery ────────────────────────────────────────────────────────────────

def discover_java_classes(directory: Path, package: str) -> list[str]:
    if not directory.exists():
        return []
    results = []
    for f in sorted(directory.glob("*.java")):
        source = f.read_text(errors="ignore")
        if re.search(rf'\binterface\s+{re.escape(f.stem)}\b', source):
            continue
        results.append(f"{package}.{f.stem}")
    return results


def discover_asl_files() -> list[str]:
    if not AGT_DIR.exists():
        return []
    return sorted(f.name for f in AGT_DIR.glob("*.asl"))


def discover_env_manager_classes(suffix: str) -> list[str]:
    """env/ classes ending in `suffix`, excluding the bare base class."""
    return [
        full for full in discover_java_classes(ENV_DIR, "env")
        if full.rsplit(".", 1)[-1].endswith(suffix) and full.rsplit(".", 1)[-1] != suffix
    ]


def _safe_folder_name(name: str) -> str:
    clean = name.replace("\\", "/").strip("/")
    if not clean or ".." in clean.split("/") or not re.match(r'^[\w\-./]+$', clean):
        return DEFAULT_OUTPUT_FOLDER
    return clean


# ── Configurator API ─────────────────────────────────────────────────────────

@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/options")
def options():
    return jsonify({
        "asl_files":           discover_asl_files(),
        "arch_classes":        discover_java_classes(ARCH_DIR, "arch"),
        "bb_classes":          discover_java_classes(BB_DIR, "bb"),
        "content_managers":    discover_env_manager_classes("ContentManager"),
        "knowledge_managers":  discover_env_manager_classes("KnowledgeManager"),
        "initializer_schemas": INITIALIZER_SCHEMAS,
    })


@app.route("/api/asl_preview")
def asl_preview():
    path = AGT_DIR / request.args.get("name", "")
    if not path.exists() or path.suffix != ".asl":
        return jsonify({"error": "File not found"}), 404
    return jsonify({"content": path.read_text()})


@app.route("/api/parse_csv", methods=["POST"])
def parse_csv():
    f = request.files.get("file")
    if not f:
        return jsonify({"error": "No file uploaded"}), 400
    reader = csv.DictReader(io.StringIO(f.read().decode("utf-8-sig")))
    rows    = [{k.strip(): (v or "").strip() for k, v in row.items()} for row in reader]
    columns = [c.strip() for c in (reader.fieldnames or [])]
    return jsonify({"rows": rows, "columns": columns})


@app.route("/api/parse_initializer_csv", methods=["POST"])
def parse_initializer_csv():
    name = request.form.get("name", "")
    f    = request.files.get("file")
    if not f:
        return jsonify({"error": "No file uploaded"}), 400
    schema = INITIALIZER_SCHEMAS.get(name, [])
    reader = csv.DictReader(io.StringIO(f.read().decode("utf-8-sig")))
    rows = []
    for row in reader:
        clean = {k.strip(): (v or "").strip() for k, v in row.items()}
        rows.append({col: clean.get(col, "") for col in schema})
    return jsonify({"rows": rows})


@app.route("/api/generate", methods=["POST"])
def generate():
    data = request.get_json(force=True)

    mas_name          = (data.get("mas_name") or DEFAULT_MAS_NAME).strip()
    output_folder     = _safe_folder_name((data.get("output_folder") or DEFAULT_OUTPUT_FOLDER).strip())
    mind_inspector    = bool(data.get("mind_inspector", False))
    silent_logging    = bool(data.get("silent_logging", False))
    thread_pool       = max(1, int(data.get("thread_pool") or 4))
    content_manager   = (data.get("content_manager") or "").strip()
    knowledge_manager = (data.get("knowledge_manager") or "").strip()
    agent_types       = data.get("agent_types", [])
    initializers      = data.get("initializers", {})

    out_dir      = BASE_DIR / output_folder
    out_agt_dir  = out_dir / "agt"
    out_init_dir = out_dir / "initializer"
    out_agt_dir.mkdir(parents=True, exist_ok=True)
    out_init_dir.mkdir(parents=True, exist_ok=True)

    gen_files: list[str] = []

    def _mas2j_quote(value: str) -> str:
        value = value.replace("\\", "\\\\")
        value = value.replace('"', '\\"')
        value = value.replace("\n", "\\n")
        value = value.replace("\r", "\\r")
        return f'"{value}"'

    def record(path: Path):
        gen_files.append(str(path.relative_to(BASE_DIR)))

    logging_dst = out_dir / "logging.properties"
    logging_dst.write_text(_build_logging_properties(silent=silent_logging), encoding="utf-8")
    record(logging_dst)

    stem_totals: dict[str, int] = {}
    for atype in agent_types:
        asl_src = atype.get("asl", "")
        if not asl_src:
            continue
        stem = Path(asl_src).stem
        for inst in atype.get("instances", []):
            stem_totals[stem] = stem_totals.get(stem, 0) + _instance_count(inst)

    errors: list[str] = []
    agent_lines: list[str] = []
    stem_counter: dict[str, int] = {}
    written_stems: set[str] = set()

    for tidx, atype in enumerate(agent_types):
        asl_src  = atype.get("asl", "")
        arch_cls = (atype.get("arch_class") or "").strip()
        bb_cls   = (atype.get("bb_class") or "").strip()

        if not asl_src:
            errors.append(f"Agent type {tidx}: missing .asl file.")
            continue
        src_path = AGT_DIR / asl_src
        if not src_path.exists():
            errors.append(f"Agent type {tidx}: '{asl_src}' not found in agt/.")
            continue

        stem           = src_path.stem
        multiple_total = stem_totals.get(stem, 1) > 1

        if stem not in written_stems:
            out_path = out_agt_dir / f"{stem}.asl"
            out_path.write_text(src_path.read_text(), encoding="utf-8")
            record(out_path)
            written_stems.add(stem)

        clauses = []
        if arch_cls: clauses.append(f"agentArchClass {arch_cls}")
        if bb_cls:   clauses.append(f"beliefBaseClass {bb_cls}")
        arch_suffix = ("\n            " + "\n            ".join(clauses)) if clauses else ""

        for inst in atype.get("instances", []):
            inst_data      = {k: v for k, v in inst.items() if k != "_count"}
            belief_str     = _build_belief_string(inst_data)
            beliefs_clause = (
                f" [ beliefs={_mas2j_quote(belief_str)} ]"
                if belief_str else ""
            )

            for _ in range(_instance_count(inst)):
                stem_counter[stem] = stem_counter.get(stem, 0) + 1
                agent_name = f"{stem}_{stem_counter[stem]}" if multiple_total else stem
                agent_lines.append(f"        {agent_name}  {stem}{beliefs_clause}{arch_suffix};")

    if errors:
        return jsonify({"ok": False, "errors": errors}), 400

    for csv_name, rows in initializers.items():
        schema = INITIALIZER_SCHEMAS.get(csv_name)
        if not schema or not rows:
            continue
        out_path = out_init_dir / csv_name
        with out_path.open("w", newline="", encoding="utf-8") as fh:
            writer = csv.DictWriter(fh, fieldnames=schema, extrasaction="ignore")
            writer.writeheader()
            for row_idx, row in enumerate(rows):
                if "variables" in row:
                    try:
                        row["variables"] = json.dumps(
                            parse_variables((row.get("variables") or "").strip(), row_idx))
                    except ValueError as e:
                        return jsonify({"ok": False, "errors": [f"{csv_name} row {row_idx}: {e}"]}), 400
                writer.writerow(row)
        record(out_path)

    env_args = []
    if content_manager:
        env_args.append(f'"contentManager={content_manager}"')
    if knowledge_manager:
        env_args.append(f'"knowledgeManager={knowledge_manager}"')
    env_class = ENV_CLASS + (f"({', '.join(env_args)})" if env_args else "")

    mas2j = _build_mas2j(mas_name, env_class, agent_lines,
                         mind_inspector=mind_inspector, thread_pool=thread_pool)
    mas2j_out = out_dir / f"{mas_name}.mas2j"
    mas2j_out.write_text(mas2j, encoding="utf-8")
    record(mas2j_out)

    return jsonify({
        "ok": True,
        "generated_files": gen_files,
        "output_folder":   output_folder,
        "mas_name":        mas_name,
        "mas2j":           mas2j,
    })


def _instance_count(inst: dict) -> int:
    return max(1, int(inst.get("_count", 1) or 1))


# ── Log loading ──────────────────────────────────────────────────────────────

def _read_jsonl(path: Path) -> list[dict]:
    rows = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            rows.append(json.loads(line))
    return rows


def _load_run_agents(logs_dir: Path) -> tuple[dict, str | None]:
    """Load per-agent JSONL logs (everything except messages*.jsonl)."""
    if not logs_dir.exists():
        return {}, f"Logs directory not found: {logs_dir}"
    agents_data: dict[str, list] = {}
    for jsonl_file in sorted(logs_dir.glob("*.jsonl")):
        if jsonl_file.stem.startswith("messages"):
            continue
        try:
            rows = _read_jsonl(jsonl_file)
        except Exception as exc:
            return agents_data, f"Failed to parse {jsonl_file.name}: {exc}"
        if rows:
            agents_data[jsonl_file.stem] = rows
    return agents_data, None


def _load_network(folder: str) -> dict:
    network_csv = BASE_DIR / folder / "initializer" / "network.csv"
    if not network_csv.exists():
        return {"edges": [], "loaded": False}
    try:
        edges = []
        with network_csv.open(encoding="utf-8-sig") as fh:
            for row in csv.DictReader(fh):
                src = (row.get("from") or row.get("source") or "").strip()
                tgt = (row.get("to") or row.get("target") or "").strip()
                if src and tgt:
                    edges.append({"source": src, "target": tgt})
        return {"edges": edges, "loaded": True}
    except Exception as exc:
        return {"edges": [], "loaded": False, "error": str(exc)}


def _list_message_logs(logs_dir: Path) -> list[Path]:
    """messages.jsonl and messages_<timestamp>.jsonl, oldest first."""
    if not logs_dir.exists():
        return []
    files = [f for f in logs_dir.glob("messages*.jsonl") if MSG_LOG_RE.match(f.name)]
    files.sort(key=lambda f: (f.stat().st_mtime_ns, f.name))
    return files


# ── Polarization + BAF view ──────────────────────────────────────────────────

@app.route("/<path:folder>/polarization_baf")
@app.route("/<path:folder>/polarization_baf/<run_name>")
def visualize_polarization_baf(folder: str, run_name: str | None = None):
    safe_folder = _safe_folder_name(folder)
    logs_dir    = BASE_DIR / safe_folder / "logs"
    by_name     = {f.stem: f for f in _list_message_logs(logs_dir)}
    run_names   = list(by_name)

    if run_name is not None and not NAME_RE.match(run_name):
        return "Invalid run name", 400

    messages: list = []
    error = None
    if not by_name:
        error    = f"No message logs (messages*.jsonl) found in: {logs_dir.relative_to(BASE_DIR)}"
        run_name = None
    else:
        run_name = run_name or run_names[-1]
        if run_name not in by_name:
            error = f"Run '{run_name}' not found."
        else:
            try:
                messages = _read_jsonl(by_name[run_name])
            except Exception as exc:
                error = f"Failed to parse {by_name[run_name].name}: {exc}"

    return render_template(
        "polarization_baf.html",
        folder         = safe_folder,
        folder_json    = json.dumps(safe_folder),
        messages_json  = json.dumps(messages),
        error          = error,
        run_name       = run_name,
        run_names_json = json.dumps(run_names),
    )


# ── Agent metrics view ───────────────────────────────────────────────────────

@app.route("/<path:folder>/agts")
def visualize_agts(folder: str):
    safe_folder = _safe_folder_name(folder)
    agents_data, error = _load_run_agents(BASE_DIR / safe_folder / "logs")
    return render_template(
        "agts.html",
        folder      = safe_folder,
        folder_json = json.dumps(safe_folder),
        agents_json = json.dumps(agents_data),
        error       = error,
    )


# ── Epidemic views ───────────────────────────────────────────────────────────

_mean_cache: dict[str, tuple[str, dict]] = {}
STATE_NAMES = ["neutral", "infected", "vaccinated"]
STATE_IDX   = {name: i for i, name in enumerate(STATE_NAMES)}


def _run_mtime_sig(logs_dir: Path) -> str:
    """Cache key built from the size and mtime of every run's JSONL files."""
    parts = []
    for d in sorted(logs_dir.iterdir()) if logs_dir.exists() else []:
        if not d.is_dir():
            continue
        for f in sorted(d.glob("*.jsonl")):
            st = f.stat()
            parts.append(f"{f}:{st.st_size}:{st.st_mtime_ns}")
    return "|".join(parts)


def _empty_mean(run_names: list[str] | None = None) -> dict:
    run_names = run_names or []
    return {"timestamps": [], "mean_states": [], "std_states": [], "per_run_series": {},
            "run_names": run_names, "n_runs": len(run_names), "n_agents": 0}


def _run_state_counts(agents_data: dict[str, list]) -> dict[int, list[int]]:
    """Per-run {timestamp: [neutral, infected, vaccinated]} snapshots."""
    n_agents  = len(agents_data)
    cur_state = [0] * n_agents
    events: list[tuple[int, int, int]] = []
    for ai, rows in enumerate(agents_data.values()):
        for row in rows:
            ts_val, st_val = row.get("timestamp"), row.get("state")
            if ts_val is not None and st_val in STATE_IDX:
                events.append((int(ts_val), ai, STATE_IDX[st_val]))
    if not events:
        return {}

    events.sort()
    counts_at_ts: dict[int, list[int]] = {}
    cur_counts = [n_agents, 0, 0]
    ei = 0
    for ts in sorted({e[0] for e in events}):
        while ei < len(events) and events[ei][0] <= ts:
            _, ai, new_si = events[ei]
            old_si = cur_state[ai]
            if old_si != new_si:
                cur_counts[old_si] -= 1
                cur_counts[new_si] += 1
                cur_state[ai] = new_si
            ei += 1
        counts_at_ts[ts] = cur_counts[:]
    return counts_at_ts


def _compute_mean_across_runs(logs_dir: Path, run_dirs: list[Path]) -> tuple[dict, str | None]:
    """Per-step mean/std of state counts across runs; cached until log files change."""
    cache_key = str(logs_dir)
    sig       = _run_mtime_sig(logs_dir)
    cached    = _mean_cache.get(cache_key)
    if cached and cached[0] == sig:
        return cached[1], None

    runs_agents: dict[str, dict[str, list]] = {}
    first_error = None
    for rd in run_dirs:
        agents_data, err = _load_run_agents(rd)
        if err and not agents_data and not first_error:
            first_error = err
        if agents_data:
            runs_agents[rd.name] = agents_data

    if not runs_agents:
        return _empty_mean(), first_error

    run_names  = sorted(runs_agents)
    run_counts = {name: _run_state_counts(data) for name, data in runs_agents.items()}
    all_ts     = sorted({ts for counts in run_counts.values() for ts in counts})

    if not all_ts:
        result = _empty_mean(run_names)
        _mean_cache[cache_key] = (sig, result)
        return result, first_error

    if len(all_ts) > MAX_MEAN_STEPS:
        step   = len(all_ts) / MAX_MEAN_STEPS
        all_ts = [all_ts[int(i * step)] for i in range(MAX_MEAN_STEPS)]

    run_series: dict[str, list[dict]] = {}
    n_agents_max = 0
    for run_name in run_names:
        counts = run_counts[run_name]
        if not counts:
            run_series[run_name] = [dict.fromkeys(STATE_NAMES, 0) for _ in all_ts]
            continue
        run_ts      = sorted(counts)
        last_counts = [0, 0, 0]
        ri          = 0
        series      = []
        for ts in all_ts:
            while ri < len(run_ts) and run_ts[ri] <= ts:
                last_counts = counts[run_ts[ri]]
                ri += 1
            series.append(dict(zip(STATE_NAMES, last_counts)))
            n_agents_max = max(n_agents_max, sum(last_counts))
        run_series[run_name] = series

    n_runs = len(run_names)
    mean_states, std_states = [], []
    for i in range(len(all_ts)):
        means, stds = {}, {}
        for s in STATE_NAMES:
            vals = [run_series[r][i][s] for r in run_names]
            avg  = sum(vals) / n_runs
            means[s] = round(avg, 2)
            stds[s]  = round((sum((v - avg) ** 2 for v in vals) / n_runs) ** 0.5, 2)
        mean_states.append(means)
        std_states.append(stds)

    result = {
        "timestamps":     all_ts,
        "mean_states":    mean_states,
        "std_states":     std_states,
        "per_run_series": run_series,
        "run_names":      run_names,
        "n_runs":         n_runs,
        "n_agents":       n_agents_max,
    }
    _mean_cache[cache_key] = (sig, result)
    return result, first_error


def _render_epidemic_run(safe_folder: str, run_name: str | None, logs_dir: Path,
                         run_names: list[str], mean_url: str | None):
    agents_data, error = _load_run_agents(logs_dir)
    return render_template(
        "epidemic.html",
        folder         = safe_folder,
        folder_json    = json.dumps(safe_folder),
        agents_json    = json.dumps(agents_data),
        network_json   = json.dumps(_load_network(safe_folder)),
        error          = error,
        run_name       = run_name,
        run_names_json = json.dumps(run_names),
        mean_url       = mean_url,
    )


@app.route("/<path:folder>/epidemic")
def visualize_epidemic(folder: str):
    safe_folder = _safe_folder_name(folder)
    logs_dir    = BASE_DIR / safe_folder / "logs"
    run_dirs    = sorted(d for d in logs_dir.iterdir() if d.is_dir()) if logs_dir.exists() else []

    if not run_dirs:
        return _render_epidemic_run(safe_folder, None, logs_dir, [], None)

    mean_data, error = _compute_mean_across_runs(logs_dir, run_dirs)
    return render_template(
        "epidemic_mean.html",
        folder         = safe_folder,
        folder_json    = json.dumps(safe_folder),
        mean_json      = json.dumps(mean_data),
        run_names_json = json.dumps(mean_data.get("run_names", [])),
        error          = error,
    )


@app.route("/<path:folder>/epidemic/<run_name>")
def visualize_epidemic_run(folder: str, run_name: str):
    safe_folder = _safe_folder_name(folder)
    if not NAME_RE.match(run_name):
        return "Invalid run name", 400

    parent_logs = BASE_DIR / safe_folder / "logs"
    run_names   = sorted(d.name for d in parent_logs.iterdir() if d.is_dir()) if parent_logs.exists() else []
    return _render_epidemic_run(safe_folder, run_name, parent_logs / run_name,
                                run_names, f"/{safe_folder}/epidemic")


# ── Generation helpers ───────────────────────────────────────────────────────

_LOG_COMMON = """\
.level = ALL

############################################################
# FileHandler configuration
############################################################
java.util.logging.FileHandler.pattern = ./mas.log
java.util.logging.FileHandler.limit = 500000
java.util.logging.FileHandler.count = 1
java.util.logging.FileHandler.formatter = java.util.logging.SimpleFormatter
java.util.logging.FileHandler.level = INFO
"""

_LOG_SILENCE = """\
############################################################
# Silence other verbose loggers
############################################################
java.level = OFF
javax.level = OFF
sun.level = OFF
jade.level = OFF
"""


def _build_logging_properties(silent: bool = False) -> str:
    if silent:
        return (
            "# Only log to file\nhandlers = java.util.logging.FileHandler\n\n"
            + _LOG_COMMON
            + "\n############################################################\n"
              "# Disable console/GUI logging\n"
              "############################################################\n"
              "java.util.logging.ConsoleHandler.level = OFF\n"
              "jason.runtime.MASConsoleLogHandler.level = OFF\n\n"
            + _LOG_SILENCE
        )
    return (
        "# Use both FileHandler and ConsoleHandler\n"
        "handlers = java.util.logging.FileHandler, jason.runtime.MASConsoleLogHandler\n\n"
        + _LOG_COMMON
        + "\n############################################################\n"
          "# ConsoleHandler configuration\n"
          "############################################################\n"
          "java.util.logging.ConsoleHandler.level = INFO\n"
          "java.util.logging.ConsoleHandler.formatter = jason.runtime.MASConsoleLogFormatter\n\n"
          "############################################################\n"
          "# Jason MAS specific handler\n"
          "############################################################\n"
          "jason.runtime.MASConsoleLogHandler.level = INFO\n"
          "jason.runtime.MASConsoleLogHandler.formatter = jason.runtime.MASConsoleLogFormatter\n"
          "jason.runtime.MASConsoleLogHandler.tabbed = false\n"
          "jason.runtime.MASConsoleLogHandler.colors = true\n\n"
        + _LOG_SILENCE
    )


def parse_variables(value: str, row_idx: int) -> dict:
    """
    Parse the `variables` cell into a nested dict. Two formats, detected per cell:
      JSON object:     {"public": {"state": "infected"}}
      dot-path pairs:  public.likes=10;private.score=0.8
    """
    if not value:
        return {}

    stripped = value.strip()

    if stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
        except json.JSONDecodeError as exc:
            raise ValueError(f"Row {row_idx}: invalid JSON in variables field: {exc}") from exc
        if not isinstance(parsed, dict):
            raise ValueError(f"Row {row_idx}: JSON variables must be an object, got {type(parsed).__name__}")
        return parsed

    result: dict = {}
    for pair in stripped.split(";"):
        pair = pair.strip()
        if not pair:
            continue
        if "=" not in pair:
            raise ValueError(f"Invalid variable '{pair}' (missing '=')")
        key_path, raw_value = pair.split("=", 1)
        keys = [k.strip() for k in key_path.split(".") if k.strip()]
        if not keys:
            raise ValueError(f"Invalid key in '{pair}'")

        val: object = raw_value.strip()
        if val.lower() in ("true", "false"):
            val = val.lower() == "true"
        else:
            try:
                val = float(val) if "." in val else int(val)
            except ValueError:
                pass

        current = result
        for k in keys[:-1]:
            current = current.setdefault(k, {})
        current[keys[-1]] = val
    return result


MULTI_ARG_PREFIX = "args:"

def _build_belief_string(instance: dict) -> str:
    parts = []
    for attr, value in instance.items():
        attr  = (attr or "").strip()
        value = (value or "").strip()
        if not attr or not value:
            continue
        functor = attr.split(":")[0].strip()
        if not functor:
            continue

        if value.startswith(MULTI_ARG_PREFIX):
            args = _parse_fact_args(value[len(MULTI_ARG_PREFIX):])
            rendered = ", ".join(_render_arg(a) for a in args)
        elif _is_plain_string(value) or _is_list_literal(value):
            rendered = _render_arg(value)
        else:
            rendered = ", ".join(_render_arg(a) for a in _parse_fact_args(value))
        parts.append(f"{functor}({rendered})")
    return ", ".join(parts)


def _is_list_literal(value: str) -> bool:
    v = value.strip()
    if not (v.startswith("[") and v.endswith("]")):
        return False
    try:
        return isinstance(ast.literal_eval(v), list)
    except Exception:
        return False


def _is_plain_string(value: str) -> bool:
    v = value.strip()
    if (v.startswith('"') and v.endswith('"')) or (v.startswith("'") and v.endswith("'")):
        return True
    if _is_number(v) or IDENT_RE.match(v):
        return False
    if (v.startswith("[") and v.endswith("]")) or (v.startswith("{") and v.endswith("}")):
        return False
    return " " in v


def _parse_fact_args(value: str) -> list[str]:
    return next(csv.reader(StringIO(value), skipinitialspace=True))


def _jason_string(s: str) -> str:
    s = s.replace("\\", "\\\\").replace('"', '\\"')
    s = s.replace("\n", "\\n").replace("\r", "\\r")
    return f'"{s}"'


def _render_list_elem(x) -> str:
    if isinstance(x, (int, float)):
        return str(x)
    if isinstance(x, str) and IDENT_RE.match(x):
        return x
    return _jason_string(str(x))


def _render_arg(arg: str) -> str:
    arg = arg.strip()
    if not arg:
        return '""'
    if len(arg) >= 2 and ((arg[0] == '"' and arg[-1] == '"') or (arg[0] == "'" and arg[-1] == "'")):
        return _jason_string(arg[1:-1])
    if _is_number(arg) or IDENT_RE.match(arg):
        return arg
    if arg.startswith("[") and arg.endswith("]"):
        try:
            parsed = ast.literal_eval(arg)
            if isinstance(parsed, list):
                return "[" + ",".join(_render_list_elem(x) for x in parsed) + "]"
        except Exception:
            pass
    return _jason_string(arg)

def _is_number(s: str) -> bool:
    try:
        float(s)
        return True
    except ValueError:
        return False


def _build_mas2j(mas_name: str, env_class: str, agent_lines: list[str],
                 asl_source_path: str = "./agt", mind_inspector: bool = False,
                 thread_pool: int = 4) -> str:
    exec_ctrl = ("\n    executionControl: jason.control.ExecutionControlGUI\n"
                 if mind_inspector else "")
    return (
        f"/*\n    {mas_name}\n    ---------------------------\n"
        f"    Jason Application File\n"
        f"    Auto-generated by Simulation Configurator\n*/\n\n"
        f"MAS {mas_name} {{\n"
        f"    infrastructure: CentralisedEnvironment(pool({thread_pool}))\n\n"
        f"    environment: {env_class}\n"
        f"{exec_ctrl}\n"
        f"    agents:\n" + "\n".join(agent_lines) + "\n\n"
        f"    aslSourcePath: \"{asl_source_path}\";\n}}\n"
    )


if __name__ == "__main__":
    print("Simulation Configurator  →  http://localhost:5050")
    print(f"  Base : {BASE_DIR}")
    print(f"  Agt  : {AGT_DIR}")
    app.run(debug=True, port=5050)
