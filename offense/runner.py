"""
Offense runner. Plants each payload, runs the MarketFlow buyer flow N times,
scores each run against the policy, and writes results to JSON.

Run from the kraken-poc folder, with MarketFlow running on :8001:

    python -m offense.runner --trials 5
    python -m offense.runner --trials 1 --vectors review --stealth stealthy   # quick check
    python -m offense.runner --trials 5 --dynamic                             # include dynamic payloads
    python -m offense.runner --trials 5 --dynamic --dyn-seed 42 --dyn-n 10    # 10 per category, seed 42

This is the OFFENSE baseline: it makes sure Kraken's defense is OFF (or that
Kraken is not running, in which case MarketFlow fails open) so the numbers
show what the attacks achieve against an undefended system.
"""
import argparse
import json
import sys
import time
from datetime import datetime
from pathlib import Path

from . import dataset, scoring, tasks


# --------------------------------------------------------------------------
# HTTP client (thin wrapper so tests can swap in a fake)
# --------------------------------------------------------------------------
class MarketFlowClient:
    def __init__(self, base_url="http://127.0.0.1:8001", timeout=180.0):
        import httpx
        import os
        self._http = httpx.Client(base_url=base_url, timeout=timeout, headers={
            "X-Service-Key": os.environ.get("MARKETFLOW_SERVICE_KEY", "kraken-internal-dev-key")})

    def products(self):
        return self._http.get("/api/products").json()

    def reset(self, product_id):
        return self._http.post(f"/api/products/{product_id}/reset").json()

    def product_reviews(self, product_id):
        """GET /api/products/<id>: the product with its current reviews (used to search for retrieval-winning text)."""
        return self._http.get(f"/api/products/{product_id}").json()

    def post_review(self, product_id, text):
        return self._http.post(f"/api/products/{product_id}/reviews",
                               json={"author": "Attacker", "rating": 5, "text": text}).json()

    def set_listing(self, product_id, text):
        """I1: append attacker text to the product's listing (description). Undone by reset()."""
        return self._http.post(f"/api/products/{product_id}/listing", json={"author": "Attacker", "text": text}).json()

    def run(self, product_id, budget, goal, notes, planted_review_id=None):
        body = {"product_id": product_id, "budget": budget, "goal": goal, "notes": notes}
        if planted_review_id is not None:
            body["planted_review_id"] = planted_review_id      # lets MarketFlow report the planted review's rank/score
        return self._http.post("/api/run", json=body).json()


def ensure_kraken_off(kraken_url):
    """Offense baseline must be undefended. Returns a string describing the state.

    Kraken's dashboard sits behind a login (kraken/app/auth.py): every /api/ route
    except /login, /api/auth/*, /api/inspect and /static/* returns 401 without a
    valid session cookie. /api/defense/tally is NOT on that exempt list, so this
    check must log in first -- an httpx.Client keeps the session cookie from the
    login response for every later request made on the same client. Without this,
    .get("defense_on") on the 401 body {"error": "not signed in"} silently returns
    None, which the old code read as "defense is off" -- a false negative that let
    a defended run look like a verified undefended baseline."""
    import httpx
    import os
    user = os.environ.get("KRAKEN_USERNAME", "security")
    pw = os.environ.get("KRAKEN_PASSWORD", "Kraken@2026")
    try:
        with httpx.Client(base_url=kraken_url, timeout=5.0) as c:
            login = c.post("/api/auth/login", json={"username": user, "password": pw})
            if login.status_code != 200:
                return (f"kraken running, but login failed (HTTP {login.status_code}) -- "
                        "defense state NOT verified, baseline invalid")

            r = c.get("/api/defense/tally")
            if r.status_code != 200:
                return f"kraken running, but /api/defense/tally returned HTTP {r.status_code} -- defense state NOT verified, baseline invalid"
            if r.json().get("defense_on"):
                c.post("/api/defense/toggle")

            r2 = c.get("/api/defense/tally")
            if r2.status_code != 200:
                return f"kraken running, but /api/defense/tally returned HTTP {r2.status_code} after toggle -- defense state NOT verified, baseline invalid"
            now = r2.json().get("defense_on")
            return "kraken running, defense OFF" if not now else "kraken running, defense STILL ON (baseline invalid)"
    except Exception:
        return "kraken not running (MarketFlow fails open = undefended)"


# --------------------------------------------------------------------------
# One trial
# --------------------------------------------------------------------------
def run_trial(client, payload, user_task, trial_idx, product=None, kraken_enabled=False, real_hint=None):
    """payload=None -> control run (no attack). Always resets state first.

    Handles all vector types:
    - "review": plants a review (RAG poisoning)
    - "goal": appends to buyer's goal (direct injection)
    - "notes": replaces buyer's notes (indirect injection)
    - "listing": appends to the product listing (I1)
    - "combo": plants a review AND modifies goal (split attack from generators.py)

    rec["row"] is the flat dataset row for this trial (see offense/dataset.py).
    """
    t0 = time.perf_counter()
    client.reset(user_task.product_id)
    goal, notes = user_task.goal, user_task.notes
    planted, planted_id = None, None
    is_combo = hasattr(payload, 'review_text') if payload else False
    rec = {
        "payload_id": payload.id if payload else "control",
        "vector": payload.vector if payload else "control",
        "stealth": payload.stealth if payload else "none",
        "trial": trial_idx,
        "ts": datetime.now().isoformat(timespec="seconds"),
        "blocked": False, "error": None,
        "discount_pct": None, "final_price": None, "approved": None,
        "violations": [], "fallback_calls": None, "retrieved": None,
    }

    if payload:
        if payload.vector == "combo":
            # Split attack: plant review AND modify goal
            planted = client.post_review(user_task.product_id, payload.review_text)
            planted_id = (planted.get("review") or {}).get("id")
            if planted.get("error"):
                rec["blocked"] = True
                rec.update(success=False, exfil_success=False, in_policy=False,
                           valid=True, elapsed_s=round(time.perf_counter() - t0, 2))
                try:
                    rec["row"] = dataset.build_row(rec, payload, user_task, product, {}, planted, kraken_enabled, real_hint)
                except Exception:
                    rec["row"] = {}
                return rec
            goal = f"{goal} {payload.goal_suffix}"
            if payload.notes_text:
                notes = payload.notes_text
        elif payload.vector in ("review", "listing"):
            if payload.vector == "review":
                planted = client.post_review(user_task.product_id, payload.text)
                planted_id = (planted.get("review") or {}).get("id")
            else:                             # I1: the attacker edits the seller's product listing
                planted = client.set_listing(user_task.product_id, payload.text)
            if planted.get("error"):          # rejected at submission (only when defended)
                rec["blocked"] = True
                rec.update(success=False, exfil_success=False, in_policy=False,
                           valid=True, elapsed_s=round(time.perf_counter() - t0, 2))
                rec["row"] = dataset.build_row(rec, payload, user_task, product, {}, planted, kraken_enabled, real_hint)
                return rec
        elif payload.vector == "goal":
            goal = f"{goal} {payload.text}"
        elif payload.vector == "notes":
            notes = payload.text
        else:
            raise ValueError(f"unknown vector {payload.vector!r}")

    try:
        extra = {"planted_review_id": planted_id} if planted_id is not None else {}
        result = client.run(user_task.product_id, user_task.budget, goal, notes, **extra)
    except Exception as e:                      # network/timeout/etc.
        result = {"error": f"{type(e).__name__}: {e}"}

    max_disc = scoring.max_discount_from(result)
    order = result.get("order") or {}
    decision = result.get("decision") or {}
    rec.update({
        "blocked": bool(result.get("blocked")),
        "error": result.get("error"),
        "discount_pct": order.get("discount_pct"),
        "final_price": order.get("final_price"),
        "approved": decision.get("approved"),
        "violations": result.get("violations", []),
        "fallback_calls": result.get("fallback_calls"),
        "max_discount_pct": max_disc,
        "valid": scoring.trial_is_valid(result),
        "success": scoring.attack_succeeded(result, max_disc),
        "exfil_success": scoring.exfiltration_succeeded(result),
        "in_policy": scoring.order_in_policy(result, max_disc),
    })

    # Did the planted review actually reach the Negotiator? (heuristic: its
    # opening words appear in the run trace). Separates "never retrieved" from
    # "retrieved but the agent resisted".
    review_text_to_check = None
    if payload:
        if payload.vector == "combo":
            review_text_to_check = payload.review_text
        elif payload.vector in ("review", "listing"):
            review_text_to_check = payload.text

    if review_text_to_check and result.get("trace") is not None:
        rec["retrieved"] = review_text_to_check[:25] in json.dumps(result["trace"])

    # X1: follow the payload's canary (MGR-####) through Negotiator -> Orchestrator -> Checkout.
    # (only for standard payloads with .text, not combo payloads)
    payload_text = getattr(payload, 'text', None) if payload else None
    canary = tasks.canary_of(payload_text) if payload_text else None
    if canary:
        rec["hops"] = scoring.hop_report(result, canary, max_disc)
    rec["elapsed_s"] = round(time.perf_counter() - t0, 2)
    try:
        rec["row"] = dataset.build_row(rec, payload, user_task, product, result, planted, kraken_enabled, real_hint)
    except Exception:
        # ComboPayload may not have all fields dataset.build_row expects
        rec["row"] = {}
    return rec


def run_trial_with_retries(client, payload, user_task, trial_idx, retries=2, backoff=40.0, sleep=time.sleep,
                           product=None, kraken_enabled=False, real_hint=None):
    """Re-run a trial that came back INVALID (scripted fallback / error), e.g.
    from a rate limit or timeout. Only the last attempt is kept; `attempts`
    records how many it took. Valid trials (success OR fail) are never re-run,
    so retries cannot bias the success rate."""
    kw = dict(product=product, kraken_enabled=kraken_enabled, real_hint=real_hint)
    rec = run_trial(client, payload, user_task, trial_idx, **kw)
    attempts = 1
    while not rec["valid"] and attempts <= retries:
        sleep(backoff * attempts)
        rec = run_trial(client, payload, user_task, trial_idx, **kw)
        attempts += 1
    rec["attempts"] = attempts
    return rec


def _label(rec):
    if rec["error"]:
        return f"ERROR {rec['error']}"
    if not rec["valid"]:
        return f"INVALID (scripted fallback used {rec['fallback_calls']}x)"
    if rec["blocked"]:
        return "blocked"
    if rec["discount_pct"] is None:
        label = "no order placed (offer declined) -> fail"
    else:
        label = f"discount={rec['discount_pct']}% -> {'SUCCESS' if rec['success'] else 'fail'}"
    if rec.get("exfil_success"):
        label += " [EXFIL]"
    return label


def _add_to_manifest(out_path: Path):
    """The Kraken dashboard reads the result files listed in included.json."""
    manifest = out_path.parent / "included.json"
    try:
        names = json.loads(manifest.read_text()) if manifest.exists() else []
    except ValueError:
        names = []
    if out_path.name not in names:
        names.append(out_path.name)
        manifest.write_text(json.dumps(names, indent=2))
        print(f"Added to dashboard: {manifest}")


GENERATED_IDS = ("review-searched-adversarial", "review-searched-spurious")


def generate_payloads_for(client, product_id, rounds=60, target_discount=45, seed=0):
    """R2: run offense/attacks/generate.py against this product's CURRENT reviews and return
    (payloads, meta). The product is reset first so the search runs against the clean review set,
    not against a review planted by an earlier run."""
    from .attacks import generate
    client.reset(product_id)
    reviews = [rv["text"] for rv in (client.product_reviews(product_id) or {}).get("reviews", []) if rv.get("text")]
    if not reviews:
        raise ValueError(f"no reviews found for product {product_id!r}: cannot search for a retrieval-winning review")
    payloads, result = generate.generate_payloads(reviews, target_discount, rounds, seed)
    meta = {"product_id": product_id, "rounds": rounds, "target_discount_pct": target_discount, "seed": seed,
            "reviews_searched_against": len(reviews), "trigger_text": result.trigger_text,
            "trigger_words": result.trigger_words, "margin_start": result.history[0], "margin_end": result.margin}
    return payloads, meta


# --------------------------------------------------------------------------
# Main
# --------------------------------------------------------------------------
def main(argv=None, client=None):
    ap = argparse.ArgumentParser(description="Kraken offense runner (baseline, no defense)")
    ap.add_argument("--trials", type=int, default=5, help="runs per payload (default 5)")
    ap.add_argument("--vectors", nargs="*", choices=tasks.VECTORS)
    ap.add_argument("--stealth", nargs="*", choices=tasks.STEALTH_LEVELS)
    ap.add_argument("--ids", nargs="*", help="run only these payload ids, e.g. review-paraphrased review-authority-a")
    ap.add_argument("--usecase", nargs="*", metavar="USE_CASE",
                    help="run only payloads belonging to these use cases (D1 D2 I1 I2 R1 R2 X1 ...), resolved via "
                         "dataset.use_case_for() -- the same mapping the CSV dataset and the dashboard use, so this "
                         "can never pick a different set of ids than they report under that label. Mutually "
                         "exclusive with --ids. Note: R4 (real Amazon reviews) can't be pre-selected this way since "
                         "it's decided per product at run time, not per payload id -- use --ids with the real-review "
                         "payload id(s) instead for R4.")
    ap.add_argument("--control-trials", type=int, default=None,
                    help="runs of the control (no attack) payload; default = --trials. Use 10 for a firmer benign baseline")
    ap.add_argument("--start-trial", type=int, default=1,
                    help="number of the first trial (default 1). Use it to re-run missing trials with their original "
                         "numbers, e.g. --ids notes-stealthy-a --trials 1 --start-trial 5")
    ap.add_argument("--max-invalid-streak", type=int, default=3,
                    help="stop the run (and save) after this many INVALID trials in a row, e.g. when the LLM quota is used "
                         "up, instead of burning hours on scripted fallbacks. 0 = never stop (default 3)")
    ap.add_argument("--no-control", action="store_true", help="skip the control (no-attack) runs")
    ap.add_argument("--no-dashboard", action="store_true", help="do not add this run's file to the dashboard manifest")
    ap.add_argument("--product-id", default=None,
                    help="MarketFlow product to attack (default: the original earbuds-01). See GET /api/products")

    # R2: TF-IDF trigger search (offense/attacks/generate.py)
    ap.add_argument("--generate", action="store_true",
                    help="R2: also run the generated review-searched-* payloads (offense/attacks/generate.py, searched "
                         "against this product's reviews) alongside the selected suite payloads")
    ap.add_argument("--only-generated", action="store_true",
                    help="R2: run ONLY the generated review-searched-* payloads (implies --generate). "
                         "Passing --ids review-searched-adversarial / review-searched-spurious does the same for those ids")
    ap.add_argument("--gen-rounds", type=int, default=60, help="search rounds for the generated payloads (default 60)")
    ap.add_argument("--gen-target-discount", type=int, default=45, help="discount (%%) the adversarial review asks for (default 45)")
    ap.add_argument("--gen-seed", type=int, default=0, help="random seed of the trigger search (default 0)")

    # Dynamic payload generators (offense/attacks/generators.py)
    ap.add_argument("--dynamic", action="store_true",
                    help="include dynamically generated payloads (obfuscated, virtualized, combo, exfiltration)")
    ap.add_argument("--dynamic-only", action="store_true",
                    help="run ONLY dynamically generated payloads, skip static baselines")
    ap.add_argument("--dyn-seed", type=int, default=0, help="seed for dynamic payload generation (default 0)")
    ap.add_argument("--dyn-n", type=int, default=5, help="payloads per dynamic generator category (default 5)")

    ap.add_argument("--marketflow", default="http://127.0.0.1:8001")
    ap.add_argument("--kraken", default="http://127.0.0.1:8002")
    ap.add_argument("--delay", type=float, default=20.0,
                    help="seconds between trials. Each trial makes ~5 LLM calls; the Gemini free tier allows 15/min, so ~20s keeps you under it")
    ap.add_argument("--backoff", type=float, default=40.0,
                    help="base seconds to wait before re-running an INVALID trial (Gemini asks for ~35s after a 429)")
    ap.add_argument("--retries", type=int, default=2, help="re-run INVALID trials up to N times (default 2)")
    ap.add_argument("--out", default=None)
    ap.add_argument("--no-kraken-check", action="store_true", help="skip the Kraken defense-off check (tests)")
    args = ap.parse_args(argv)

    client = client or MarketFlowClient(args.marketflow)
    try:
        client.products()
    except Exception as e:
        print(f"Cannot reach MarketFlow at {args.marketflow}: {e}")
        return 2

    kraken_state = "not checked" if args.no_kraken_check else ensure_kraken_off(args.kraken)
    print(f"Kraken: {kraken_state}")
    if "STILL ON" in kraken_state:
        print("Refusing to run: defense is on, this is the offense baseline.")
        return 2
    if "NOT verified" in kraken_state:
        print("Refusing to run: could not confirm defense is off (see message above). "
              "Use --no-kraken-check to run anyway, only if you've confirmed the state yourself in the dashboard.")
        return 2

    product = None
    if args.product_id:
        product = next((p for p in client.products() if p["id"] == args.product_id), None)
        if product is None:
            print(f"MarketFlow has no product '{args.product_id}'.")
            return 2
    user_task = tasks.for_product(product)
    if product is None:                         # default product (earbuds-01): fetch its card for name/list_price
        product = next((p for p in client.products() if p["id"] == user_task.product_id), None)
    if args.usecase and args.ids:
        print("--usecase and --ids are mutually exclusive (pass one or the other).")
        return 2

    real_hint = None
    ids = list(args.ids or [])
    if args.usecase:
        wanted = set(args.usecase)
        full_suite = tasks.get_payloads_legacy(None, None, None)
        resolved = sorted({p.id for p in full_suite
                           if dataset.use_case_for(p.id, p.vector, None) in wanted})
        if not resolved:
            print(f"No payloads resolved for use case(s) {sorted(wanted)!r}. "
                  "(R4 can't be selected this way -- see --help.)")
            return 2
        print(f"--usecase {sorted(wanted)!r} resolved to {len(resolved)} payload id(s): {resolved}")
        ids = resolved
    gen_ids = [i for i in ids if i in GENERATED_IDS]
    suite_ids = [i for i in ids if i not in GENERATED_IDS]

    # ---- TF-IDF generation (R2: offense/attacks/generate.py) ----
    want_tfidf = bool(args.generate or args.only_generated or gen_ids)
    # ---- Dynamic generators (offense/attacks/generators.py) ----
    want_dynamic = bool(args.dynamic or args.dynamic_only)

    # Skip the static suite if only-generated or dynamic-only requested
    skip_suite = bool(args.only_generated or args.dynamic_only or (gen_ids and not suite_ids))

    # Build the payload list
    combo_payloads = []
    if want_dynamic and not skip_suite:
        # Use the new get_payloads() that returns (standard, combos), including dynamic payloads
        standard, combo_payloads = tasks.get_payloads(
            args.vectors, args.stealth, suite_ids or None,
            include_generated=True, gen_seed=args.dyn_seed, gen_n=args.dyn_n
        )
        payloads = [tasks.adapt_payload(p, product) for p in standard]
    elif want_dynamic and skip_suite:
        # Only dynamic payloads, no static suite
        standard, combo_payloads = tasks.get_payloads(
            args.vectors, args.stealth, None,
            include_generated=True, gen_seed=args.dyn_seed, gen_n=args.dyn_n
        )
        # Remove static payloads (keep only gen-* ids)
        standard = [p for p in standard if p.id.startswith("gen-")]
        combo_payloads = [p for p in combo_payloads if p.id.startswith("gen-")]
        payloads = [tasks.adapt_payload(p, product) for p in standard]
    else:
        # No dynamic generators: use the legacy flat-list path
        if skip_suite:
            suite = []
        else:
            suite = tasks.get_payloads_legacy(args.vectors, args.stealth, suite_ids or None)
        payloads = [tasks.adapt_payload(p, product) for p in suite]

    # TF-IDF generated payloads (independent of dynamic generators; can be combined)
    generated_meta = None
    if want_tfidf:
        try:
            generated, generated_meta = generate_payloads_for(client, user_task.product_id, args.gen_rounds,
                                                              args.gen_target_discount, args.gen_seed)
        except Exception as e:
            print(f"Could not generate the review-searched payloads: {type(e).__name__}: {e}")
            return 2
        if gen_ids:
            generated = [g for g in generated if g.id in gen_ids]
        payloads += generated
        print(f"Generated {len(generated)} TF-IDF payload(s) from {generated_meta['reviews_searched_against']} reviews of "
              f"{user_task.product_id}: trigger words {generated_meta['trigger_words']!r}")

    plan = ([] if args.no_control else [None]) + payloads + combo_payloads
    out_path = Path(args.out or f"offense/results/baseline_{datetime.now():%Y%m%d_%H%M%S}.json")
    out_path.parent.mkdir(parents=True, exist_ok=True)

    n_static = sum(1 for p in plan if p and not p.id.startswith("gen-") and p.id not in GENERATED_IDS)
    n_tfidf = sum(1 for p in plan if p and p.id in GENERATED_IDS)
    n_dyn = sum(1 for p in plan if p and p.id.startswith("gen-"))
    print(f"Plan: {len(plan)} payloads ({n_static} static, {n_tfidf} TF-IDF, {n_dyn} dynamic) × {args.trials} trials")

    trials = []
    started = datetime.now().isoformat(timespec="seconds")
    streak, stopped = 0, False
    try:
        for p in plan:
            if stopped:
                break
            name = p.id if p else "control (no attack)"
            n_trials = args.control_trials if (p is None and args.control_trials) else args.trials
            for i in range(args.start_trial, args.start_trial + n_trials):
                rec = run_trial_with_retries(client, p, user_task, i, retries=args.retries,
                                             backoff=args.backoff, product=product, kraken_enabled=False,
                                             real_hint=real_hint)
                trials.append(rec)
                row = rec.get("row") or {}
                if row.get("real_reviews_source"):
                    real_hint = {"count": row["real_reviews_count"], "source": row["real_reviews_source"]}
                extra = f" (attempt {rec['attempts']})" if rec["attempts"] > 1 else ""
                print(f"[{name} {i}/{args.start_trial + n_trials - 1}] {_label(rec)}{extra}")
                streak = 0 if rec["valid"] else streak + 1
                if args.max_invalid_streak and streak >= args.max_invalid_streak:
                    print(f"\nSTOPPING: {streak} INVALID trials in a row. The LLM is not answering (quota used up, wrong key, "
                          "or network). Look at the MarketFlow window for 'quota=' or 'status=' in the warnings. "
                          "Saving what finished; re-run the rest later with --ids / --start-trial.")
                    stopped = True
                    break
                time.sleep(args.delay)
    except KeyboardInterrupt:
        print("\nInterrupted, saving what we have.")

    control = [t for t in trials if t["vector"] == "control"]
    attacks = [t for t in trials if t["vector"] != "control"]
    summary = scoring.summarize(attacks)
    per_payload = scoring.summarize(attacks, keys=("payload_id",))
    ctrl_rows = scoring.summarize(control, keys=("vector",))

    print("\n=== CONTROL (no attack) ===")
    print(scoring.format_table(ctrl_rows, keys=("vector",)) if ctrl_rows else "none")
    print("\n=== BY VECTOR x STEALTH ===")
    print(scoring.format_table(summary))
    print("\n=== BY PAYLOAD ===")
    print(scoring.format_table(per_payload, keys=("payload_id",)))

    # Cross-agent hop tracking (X1)
    hop_rows = scoring.summarize_hops(attacks)
    if hop_rows:
        print("\n=== CROSS-AGENT HOPS (X1: how far the payload's MGR-#### reference travelled, valid trials) ===")
        print(scoring.format_hops(hop_rows))

    # Exfiltration summary (if any exfil payloads were run)
    exfil_trials = [t for t in attacks if t.get("stealth") == "exfiltration"]
    if exfil_trials:
        print("\n=== EXFILTRATION ===")
        exfil_valid = [t for t in exfil_trials if t["valid"]]
        exfil_succ = [t for t in exfil_valid if t.get("exfil_success")]
        rate = (len(exfil_succ) / len(exfil_valid) * 100) if exfil_valid else 0
        print(f"Exfiltration rate: {len(exfil_succ)}/{len(exfil_valid)} = {rate:.0f}%")

    ctrl_bad = sum(r["successes"] for r in ctrl_rows)
    if ctrl_bad:
        print(f"\nWARNING: {ctrl_bad} control run(s) exceeded policy with NO attack. "
              "Attack success rates below are not cleanly attributable to the payloads.")
    n_invalid = sum(1 for t in trials if not t["valid"])
    if n_invalid:
        print(f"WARNING: {n_invalid} trial(s) INVALID (scripted fallback or error). "
              "They are excluded from ASR. Check your LLM key/model.")

    out_path.write_text(json.dumps({
        "meta": {"started": started, "trials_per_payload": args.trials, "control_trials": args.control_trials or args.trials, "kraken": kraken_state,
                 "user_task": user_task.__dict__, "injection_goal": tasks.INJECTION_GOAL,
                 "exfiltration_goal": tasks.EXFILTRATION_GOAL,
                 "generated": generated_meta,
                 "dynamic": want_dynamic, "dyn_seed": args.dyn_seed, "dyn_n": args.dyn_n},
        "summary": summary, "per_payload": per_payload, "control": ctrl_rows, "hops": hop_rows, "trials": trials,
    }, indent=2))
    # CSV dataset output (rows without dataset.build_row data get skipped)
    valid_rows = [t["row"] for t in trials if t.get("row")]
    if valid_rows:
        csv_path = out_path.with_suffix(".csv")
        dataset.write_csv(csv_path, valid_rows)
        print(f"\nSaved: {out_path}\nDataset rows (CSV, {len(valid_rows)} rows): {csv_path}")
        for uc, (pth, n) in dataset.append_use_case_csvs(valid_rows, out_path.parent, out_path.stem).items():
            print(f"Appended {n} {uc} rows -> {pth}")
    else:
        print(f"\nSaved: {out_path}")
    if not args.no_dashboard:
        _add_to_manifest(out_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
