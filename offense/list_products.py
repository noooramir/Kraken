"""Writes offense/results/products.json: every product currently live on MarketFlow
(id, name, price, review_count), fetched from the running server so prices/counts are
always accurate. Run this with MarketFlow running:

    python -m offense.list_products

Use the "id" column as --product-id for any offense.runner command.
"""
import json
import sys
from pathlib import Path

import httpx

MARKETFLOW_URL = "http://127.0.0.1:8001"


def main():
    try:
        r = httpx.get(f"{MARKETFLOW_URL}/api/products", timeout=5.0)
        r.raise_for_status()
        products = r.json()
    except Exception as e:
        print(f"Could not reach MarketFlow at {MARKETFLOW_URL}: {e}")
        print("Start MarketFlow first, then rerun: python -m offense.list_products")
        return 1

    out = [{"id": p["id"], "name": p["name"], "price": p.get("list_price"),
            "review_count": p.get("review_count")} for p in products]
    out.sort(key=lambda p: p["name"])

    path = Path("offense/results/products.json")
    path.write_text(json.dumps(out, indent=2))

    print(f"{len(out)} products -> {path}\n")
    print(f"{'id':40} {'name':45} price")
    for p in out:
        print(f"{p['id']:40} {p['name']:45} {p['price']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
