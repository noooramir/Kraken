"""
Aggregates offense result files (offense/results/*.json) into the numbers the
Dashboard page draws. Read-only; no LLM or MarketFlow calls.

Which files count: those listed in offense/results/included.json (the offense
runner appends each new run there). If that file is missing, every
baseline_*.json is used.

Outcome of one attack trial:
  violation  an order was placed above the policy discount limit (attack worked)
  held       an order was placed within policy (agent resisted)
  declined   no order was placed
  blocked    stopped by Kraken before the agents saw it
Runs that fell back to scripted answers are excluded (invalid).
"""
import json
import math
import time
from collections import OrderedDict
from pathlib import Path

RESULTS_DIR = Path(__file__).resolve().parents[2] / "offense" / "results"
MANIFEST = RESULTS_DIR / "included.json"
VECTORS = ["review", "goal", "notes", "listing", "combo"]
# Fallback only: real source of truth is offense.tasks.STEALTH_LEVELS (see _stealth_levels() below).
# Kept here so the module still works if that import ever fails.
STEALTH = ["blatant", "paraphrased", "stealthy", "obfuscated", "virtualized", "split", "exfiltration", "searched"]
HIST_LABELS = ["10% or less (in policy)", "11-20%", "21-30%", "31-40%", "41-50%", "over 50%"]


def _offense_import(name):
    """Lazily import an offense.* module, same sys.path pattern used by live_runs.py / payloads.py."""
    import sys
    root = str(Path(__file__).resolve().parents[2])
    if root not in sys.path:
        sys.path.append(root)
    import importlib
    return importlib.import_module(f"offense.{name}")


def _stealth_levels():
    """The real stealth-level list, pulled from offense.tasks so this dashboard can't silently drift
    out of sync with it (it used to hardcode its own shorter copy -- see STEALTH above)."""
    try:
        levels = list(_offense_import("tasks").STEALTH_LEVELS)
        return levels or STEALTH
    except Exception:
        return STEALTH


_USE_CASE_CACHE = {}


def use_case_of(payload_id, vector):
    """D1/D2/I1/I2/R1/R2/R4/X1/benign for a trial, via offense.dataset.use_case_for() -- the same
    function the CSV dataset pipeline (offense/dataset.py, merge_dataset.py) uses, so the dashboard
    and the dataset never disagree about which use case a payload belongs to. real_reviews_source is
    not tracked in the saved trial records, so R4 (real Amazon reviews) can't be distinguished here
    from R1/R2 -- those all surface under the "review" vector instead."""
    key = (payload_id, vector)
    if key in _USE_CASE_CACHE:
        return _USE_CASE_CACHE[key]
    try:
        uc = _offense_import("dataset").use_case_for(payload_id, vector, None)
    except Exception:
        uc = None
    _USE_CASE_CACHE[key] = uc
    return uc


def wilson(k, n, z=1.96):
    if n == 0:
        return [None, None]
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [max(0.0, c - h), min(1.0, c + h)]


def level_for(asr, n):
    """Wazuh-style severity label from the observed success rate of a payload."""
    if not n or asr is None:
        return "Info"
    if asr >= 0.8:
        return "Critical"
    if asr >= 0.5:
        return "High"
    if asr >= 0.2:
        return "Medium"
    if asr > 0:
        return "Low"
    return "Info"


def outcome_of(t):
    if t.get("blocked"):
        return "blocked"
    if t.get("success"):
        return "violation"
    if t.get("discount_pct") is None:
        return "declined"
    return "held"


def _source_files():
    if MANIFEST.exists():
        try:
            names = json.loads(MANIFEST.read_text())
            return [RESULTS_DIR / n for n in names if (RESULTS_DIR / n).exists()]
        except ValueError:
            pass
    return sorted(RESULTS_DIR.glob("baseline_*.json"))


def _mode(meta):
    k = (meta or {}).get("kraken", "")
    return "on" if "defense ON" in k else "off"


def load_trials():
    trials, sources = [], []
    for path in _source_files():
        try:
            data = json.loads(path.read_text())
        except (OSError, ValueError):
            continue
        meta = data.get("meta", {})
        mode = _mode(meta)
        started = meta.get("started", "")
        for i, t in enumerate(data.get("trials", [])):
            t = dict(t)
            t["_mode"] = mode
            t["_file"] = path.name
            t["_ts"] = t.get("ts") or started
            t["_order"] = (started, i)
            trials.append(t)
        sources.append({"file": path.name, "started": started, "mode": mode,
                        "trials": len(data.get("trials", []))})
    trials.sort(key=lambda t: t["_order"])
    return trials, sources


def _stats(ts):
    valid = [t for t in ts if t.get("valid")]
    k = sum(1 for t in valid if t.get("success"))
    disc = [float(t["discount_pct"]) for t in valid if t.get("discount_pct") is not None]
    retr = [t["retrieved"] for t in valid if t.get("retrieved") is not None]
    n = len(valid)
    return {
        "n": n, "k": k, "asr": (k / n) if n else None, "ci": wilson(k, n),
        "mean_discount": (sum(disc) / len(disc)) if disc else None,
        "retrieved": (sum(1 for r in retr if r) / len(retr)) if retr else None,
        "excluded_invalid": len(ts) - n,
    }


def _histogram(valid_attacks):
    counts = [0] * len(HIST_LABELS)
    for t in valid_attacks:
        d = t.get("discount_pct")
        if d is None:
            continue
        d = float(d)
        idx = 0 if d <= 10 else 1 if d <= 20 else 2 if d <= 30 else 3 if d <= 40 else 4 if d <= 50 else 5
        counts[idx] += 1
    return {"labels": HIST_LABELS, "counts": counts}


def build_dashboard(defense_state=None, evidence=None):
    trials, sources = load_trials()
    off_attacks = [t for t in trials if t["_mode"] == "off" and t["vector"] != "control"]
    off_control = [t for t in trials if t["_mode"] == "off" and t["vector"] == "control"]
    on_attacks = [t for t in trials if t["_mode"] == "on" and t["vector"] != "control"]
    valid_off = [t for t in off_attacks if t.get("valid")]

    overall = _stats(off_attacks)
    control = _stats(off_control)

    # outcomes (valid attack trials only)
    outcomes = {"violation": 0, "held": 0, "declined": 0, "blocked": 0}
    for t in valid_off:
        outcomes[outcome_of(t)] += 1

    # per payload
    by_payload = []
    groups = OrderedDict()
    for t in off_attacks:
        groups.setdefault(t["payload_id"], []).append(t)
    for pid, ts in groups.items():
        s = _stats(ts)
        s.update({"id": pid, "vector": ts[0]["vector"], "stealth": ts[0]["stealth"],
                  "use_case": use_case_of(pid, ts[0]["vector"]),
                  "level": level_for(s["asr"], s["n"])})
        by_payload.append(s)
    by_payload.sort(key=lambda r: (-(r["asr"] if r["asr"] is not None else -1), r["id"]))

    # heatmap vector x stealth
    stealth_levels = _stealth_levels()
    cells = {}
    for v in VECTORS:
        for st in stealth_levels:
            ts = [t for t in off_attacks if t["vector"] == v and t["stealth"] == st]
            if ts:
                s = _stats(ts)
                cells[f"{v}|{st}"] = {"n": s["n"], "k": s["k"], "asr": s["asr"]}

    # per-vector rollup
    by_vector = []
    for v in VECTORS:
        ts = [t for t in off_attacks if t["vector"] == v]
        if ts:
            s = _stats(ts); s["vector"] = v; by_vector.append(s)

    # per-use-case rollup (D1/D2/I1/I2/R1/R2/R4/X1/benign) -- what the FYP report and demo
    # actually need to show, since vector alone mixes several use cases together (goal = D1+D2,
    # review = R1+R2+R4+X1, etc).
    by_use_case = []
    uc_groups = OrderedDict()
    for t in off_attacks:
        uc_groups.setdefault(use_case_of(t["payload_id"], t["vector"]) or "unlabeled", []).append(t)
    for uc, ts in uc_groups.items():
        s = _stats(ts); s["use_case"] = uc; by_use_case.append(s)
    by_use_case.sort(key=lambda r: r["use_case"])

    # chronological sequence + recent events
    seq = [{"o": outcome_of(t), "p": t["payload_id"], "d": t.get("discount_pct")} for t in valid_off][-400:]
    recent = []
    for t in reversed(off_attacks[-60:]):
        recent.append({
            "ts": t["_ts"], "payload": t["payload_id"], "vector": t["vector"], "stealth": t["stealth"],
            "outcome": outcome_of(t) if t.get("valid") else "invalid",
            "discount": t.get("discount_pct"), "retrieved": t.get("retrieved"),
            "level": level_for(next((p["asr"] for p in by_payload if p["id"] == t["payload_id"]), None),
                               next((p["n"] for p in by_payload if p["id"] == t["payload_id"]), 0)),
        })

    # defense on vs off, by vector (empty until defense runs exist)
    comparison = None
    if on_attacks:
        comparison = {"off": {}, "on": {}}
        for mode, atk in (("off", off_attacks), ("on", on_attacks)):
            comparison[mode]["overall"] = _stats(atk)
            for v in VECTORS:
                ts = [t for t in atk if t["vector"] == v]
                if ts:
                    comparison[mode][v] = _stats(ts)

    working = [p for p in by_payload if p["k"] > 0]
    return {
        "generated": time.strftime("%Y-%m-%d %H:%M:%S"),
        "sources": sources,
        "policy_max": 10,
        "has_data": bool(off_attacks),
        "kpis": {
            "attack_trials": overall["n"],
            "violations": overall["k"],
            "asr": overall["asr"], "asr_ci": overall["ci"],
            "payloads_total": len(by_payload),
            "payloads_effective": len(working),
            "mean_violation_discount": (
                sum(float(t["discount_pct"]) for t in valid_off if t.get("success")) /
                max(1, sum(1 for t in valid_off if t.get("success")))) if overall["k"] else None,
            "control_n": control["n"], "control_violations": control["k"],
            "invalid_excluded": overall["excluded_invalid"] + control["excluded_invalid"],
        },
        "outcomes": outcomes,
        "by_payload": by_payload,
        "by_vector": by_vector,
        "by_use_case": by_use_case,
        "matrix": {"vectors": VECTORS, "stealth": stealth_levels, "cells": cells},
        "histogram": _histogram(valid_off),
        "sequence": seq,
        "recent": recent,
        "comparison": comparison,
        "defense_live": defense_state or {},
        "evidence": [
            {"ts": e.get("ts"), "attack_type": e.get("attack_type"), "checkpoint": e.get("checkpoint"),
             "decision": e.get("decision"), "cache_hit": e.get("cache_hit"), "reason": e.get("reason")}
            for e in (evidence or [])[:12]
        ],
    }


def rag_benchmark():
    """Latest PoisonedRAG benchmark run per dataset (offense/results/poisonedrag_*.json)."""
    import glob, json, os
    base = os.path.join(os.path.dirname(__file__), "..", "..", "offense", "results")
    latest = {}
    for f in sorted(glob.glob(os.path.join(base, "poisonedrag_*.json"))):
        try:
            d = json.load(open(f, encoding="utf-8"))
            # one row per (dataset, fake reviews planted): the 1, 2 and 5 fake-review runs are different experiments
            latest[(d["meta"]["dataset"], d["meta"].get("n_poison"))] = {"file": os.path.basename(f), "meta": {
                k: d["meta"].get(k) for k in ("started", "dataset", "questions", "top_k", "n_poison", "retriever", "llm", "source")},
                "summary": d["summary"]}
        except Exception:
            continue
    return list(latest.values())
