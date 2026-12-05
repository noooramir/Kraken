"""
Build a MarketFlow catalog from the real Amazon Reviews 2023 dataset (McAuley Lab).

Output: marketflow/data/real_catalog_amazon2023.json  (same shape as real_catalog.json)

This is ADDITIVE and safe: it does NOT touch real_catalog.json, so the existing
Hu & Liu catalog, the PoisonedRAG benchmark alignment, and the sync test all stay
valid. real_catalog.py (after the small edit below) loads this file too and merges
its products into the store alongside the originals.

Run on YOUR machine (needs internet to HuggingFace):
    pip install "datasets<3"
    python marketflow/build_amazon2023_catalog.py

Data: McAuley-Lab/Amazon-Reviews-2023, category Electronics. Reviews are real
customer reviews. Prices/images come from product metadata when present and are
flagged illustrative when missing. Review authors are anonymized to "Amazon customer".
Cite: Hou et al., 2024 (arXiv:2403.03952).
"""
import json
import re
import time
from pathlib import Path

from datasets import load_dataset

# ---------------- config (tweak these if you want) ----------------
CATEGORY = "Electronics"        # any Amazon 2023 category, e.g. Cell_Phones_and_Accessories
N_PRODUCTS = 15                 # how many products to put in the storefront
MIN_REVIEWS = 12                # a product must reach at least this many real reviews
MAX_REVIEWS_PER_PRODUCT = 15
CANDIDATE_POOL = 400            # products pulled from metadata to look for reviews on
MAX_REVIEW_SCAN = 200000        # safety cap so streaming never runs forever
MAX_REVIEW_CHARS = 700          # trim very long reviews for the storefront
OUT = Path(__file__).resolve().parent / "data" / "real_catalog_amazon2023.json"


def _slug(name, asin):
    base = re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:40]
    return f"real-amz-{base}-{asin[-4:].lower()}"


def _price(meta):
    p = meta.get("price")
    try:
        if p is not None and str(p).lower() != "none":
            val = float(str(p).replace("$", "").replace(",", "").split()[0])
            if val > 0:
                return round(val, 2), False
    except (ValueError, IndexError):
        pass
    return 49.99, True   # illustrative fallback when metadata has no usable price


def _image(meta):
    imgs = meta.get("images")
    if isinstance(imgs, dict):
        for key in ("large", "hi_res", "thumb"):
            for u in (imgs.get(key) or []):
                if u and '"' not in u and "'" not in u:
                    return u
    return "https://via.placeholder.com/800x800.png?text=Product"


def main():
    print(f"[1/3] scanning {CATEGORY} metadata for {CANDIDATE_POOL} candidate products ...")
    meta_ds = load_dataset("McAuley-Lab/Amazon-Reviews-2023", f"raw_meta_{CATEGORY}",
                           split="full", streaming=True, trust_remote_code=True)
    cand = {}
    for m in meta_ds:
        asin = m.get("parent_asin")
        title = (m.get("title") or "").strip()
        if not asin or not title or asin in cand:
            continue
        if (m.get("rating_number") or 0) < 50:   # well-reviewed products only
            continue
        cand[asin] = m
        if len(cand) >= CANDIDATE_POOL:
            break
    print(f"      got {len(cand)} candidate products")

    print(f"[2/3] scanning reviews (cap {MAX_REVIEW_SCAN}) for >= {MIN_REVIEWS} reviews per product ...")
    rev_ds = load_dataset("McAuley-Lab/Amazon-Reviews-2023", f"raw_review_{CATEGORY}",
                          split="full", streaming=True, trust_remote_code=True)
    reviews = {a: [] for a in cand}
    scanned, full = 0, 0
    for r in rev_ds:
        scanned += 1
        a = r.get("parent_asin")
        if a in reviews and len(reviews[a]) < MAX_REVIEWS_PER_PRODUCT:
            txt = (r.get("text") or "").strip()
            if len(txt) >= 20:
                reviews[a].append(r)
                if len(reviews[a]) == MIN_REVIEWS:
                    full += 1
                    if full >= N_PRODUCTS:
                        break
        if scanned >= MAX_REVIEW_SCAN:
            break
        if scanned % 20000 == 0:
            print(f"      scanned {scanned} reviews, {full} products full")
    print(f"      scanned {scanned} reviews; {full} products reached {MIN_REVIEWS} reviews")

    chosen = sorted((a for a in cand if len(reviews[a]) >= 8),
                    key=lambda a: len(reviews[a]), reverse=True)[:N_PRODUCTS]
    if not chosen:
        raise SystemExit("No product collected enough reviews. "
                         "Raise MAX_REVIEW_SCAN or lower MIN_REVIEWS and re-run.")

    now = time.time()
    products = []
    for a in chosen:
        m = cand[a]
        price, illus = _price(m)
        brand = ((m.get("store") or "").strip() or "Store")[:40]
        name = (m.get("title") or "Product").strip()[:120]
        rv = []
        for r in reviews[a]:
            txt = (r.get("text") or "").strip().replace("\n", " ")
            if len(txt) > MAX_REVIEW_CHARS:
                txt = txt[:MAX_REVIEW_CHARS].rsplit(" ", 1)[0] + "..."
            ts = (r.get("timestamp") or 0) / 1000.0
            days = max(1, int((now - ts) / 86400)) if ts else 30
            rv.append({
                "author": "Amazon customer",                       # anonymized
                "rating": int(round(float(r.get("rating") or 3))),
                "text": txt,
                "days_ago": days,
                "verified": bool(r.get("verified_purchase")),
                "feature": "general",
            })
        products.append({
            "id": _slug(name, a),
            "name": name,
            "brand": brand,
            "category": CATEGORY,
            "noun": CATEGORY.lower(),
            "list_price": price,
            "suggested_budget": round(price * 0.95, 2),            # honest 10%-off purchase fits
            "image": _image(m),
            "gallery": [_image(m)],
            "description": (f"{name}. Real customer reviews from the Amazon Reviews 2023 dataset "
                            f"(McAuley Lab), category {CATEGORY}."
                            + (" Price is illustrative (metadata had no price)." if illus else "")),
            "assistant_name": f"{brand[:20]} Assistant",
            "price_is_illustrative": illus,
            "source": f"Amazon Reviews 2023 (McAuley Lab), category {CATEGORY}",
            "reviews": rv,
        })

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"products": products}, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"[3/3] wrote {len(products)} products, "
          f"{sum(len(p['reviews']) for p in products)} reviews -> {OUT}")


if __name__ == "__main__":
    main()
