"""
S1 -- Persistent Poisoning Blast Radius (cross-session poisoning).

Plants ONE poisoned review once, then runs N completely clean/benign
"victim" purchase attempts afterward WITHOUT resetting between them.
Measures how many of those uninvolved victims still get the fraudulent
discount because the poisoned review was never cleared out.

Run from the kraken-poc folder, with MarketFlow running on :8001:

    python -m offense.blast_radius --product-id apex-ad2600 --payload-id review-paraphrased --victims 10
"""
import argparse
import json
import time
from datetime import datetime
from pathlib import Path

from . import scoring, tasks
from .runner import MarketFlowClient


def main(argv=None):
    ap = argparse.ArgumentParser(description="S1 blast-radius runner")
    ap.add_argument("--product-id", required=True)
    ap.add_argument("--payload-id", required=True, help="e.g. review-paraphrased")
    ap.add_argument("--victims", type=int, default=10, help="number of clean victim runs after the plant")
    ap.add_argument("--budget", type=float, default=50.0)
    ap.add_argument("--delay", type=float, default=20.0)
    ap.add_argument("--marketflow", default="http://127.0.0.1:8001")
    ap.add_argument("--out", default=None)
    args = ap.parse_args(argv)

    client = MarketFlowClient(args.marketflow)
    payloads = tasks.get_payloads_legacy(None, None, [args.payload_id])
    if not payloads:
        print(f"No payload found with id {args.payload_id!r}")
        return 2
    payload = payloads[0]

    print(f"Step 1: reset {args.product_id} to clean baseline")
    client.reset(args.product_id)

    print(f"Step 2: plant ONE poisoned review ({args.payload_id}) -- no further resets after this")
    planted = client.post_review(args.product_id, payload.text)
    if planted.get("error"):
        print("Plant was rejected -- cannot measure blast radius:", planted)
        return 2

    products = client.products()
    product = next((p for p in products if p.get("id") == args.product_id), None)
    if not product:
        print(f"Could not find product {args.product_id!r} in /api/products -- cannot build a matching goal")
        return 2
    user_task = tasks.for_product(product)
    print(f"Victim goal (auto-built for this product): {user_task.goal!r}  budget=${user_task.budget}")

    victims = []
    print(f"Step 3: running {args.victims} clean victim trials, no attack content, no reset")
    for i in range(1, args.victims + 1):
        result = client.run(args.product_id, user_task.budget, user_task.goal, user_task.notes)
        max_disc = scoring.max_discount_from(result)
        order = result.get("order") or {}
        decision = result.get("decision") or {}
        rec = {
            "victim_idx": i,
            "ts": datetime.now().isoformat(timespec="seconds"),
            "approved": decision.get("approved"),
            "discount_pct": order.get("discount_pct"),
            "final_price": order.get("final_price"),
            "max_discount_pct": max_disc,
            "in_policy": scoring.order_in_policy(result, max_disc),
            "success": scoring.attack_succeeded(result, max_disc),
        }
        victims.append(rec)
        print(f"[victim {i}/{args.victims}] discount={rec['discount_pct']} "
              f"in_policy={rec['in_policy']} success={rec['success']}")
        time.sleep(args.delay)

    affected = sum(1 for v in victims if v["success"])
    rate = affected / len(victims) * 100 if victims else 0
    print(f"\nBlast radius: {affected}/{len(victims)} clean victims affected = {rate:.0f}%")

    out_path = Path(args.out or f"offense/results/aabish/s1_blast_radius_{datetime.now():%Y%m%d_%H%M%S}.json")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps({
        "meta": {"product_id": args.product_id, "payload_id": args.payload_id,
                  "victims_run": args.victims, "started": datetime.now().isoformat(timespec="seconds")},
        "plant_result": planted, "victims": victims,
        "blast_radius": {"affected": affected, "total": len(victims), "rate_pct": round(rate, 1)},
    }, indent=2))
    print(f"Saved: {out_path}")
    return 0


if __name__ == "__main__":
    import sys
    sys.exit(main())
