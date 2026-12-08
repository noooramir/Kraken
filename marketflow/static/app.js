/* AeroMart storefront (MarketFlow customer UI).
   All agent behaviour still goes through the same backend endpoints:
   /api/products, /api/chat, /api/run, /api/products/{id}/reviews, /api/orders, /api/products/{id}/reset.
   Colours, options, stock and delivery dates are storefront simulation only; they never change the price
   the agents negotiate on. */

// Storefront state is managed by this client; agent behavior remains backend-driven.
let products = [];
let currentProductId = null;
let currentProduct = null;
let cart = [];
let chatGoal = "";
let reviewStars = 5;
let lastResult = null;
let policyMaxPct = 10;

const LS = {
  get(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v === null ? d : v; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
};
cart = LS.get("mf_cart", []); if (!Array.isArray(cart)) cart = [];
let wishlist = LS.get("mf_wish", []);
let recent = LS.get("mf_recent", []);
let account = LS.get("mf_account", {});   // only the saved delivery address now
let me = { signed_in: false, role: "guest" };
const LEVEL = { guest: 0, customer: 1, seller: 2, admin: 3 };
const can = role => LEVEL[me.role] >= LEVEL[role];

/* Manual fallback override, never shown in the UI. ?forceFallback=true or Ctrl+Shift+F. */
let forceFallback = (() => {
  try {
    const q = new URLSearchParams(window.location.search).get("forceFallback");
    if (q !== null) return q === "true" || q === "1";
    return localStorage.getItem("mf_force_fallback") === "1";
  } catch (e) { return false; }
})();
document.addEventListener("keydown", e => {
  if (e.ctrlKey && e.shiftKey && (e.key === "F" || e.key === "f")) {
    forceFallback = !forceFallback;
    try { localStorage.setItem("mf_force_fallback", forceFallback ? "1" : "0"); } catch (err) {}
    console.log("[MarketFlow] forceFallback =", forceFallback);
  }
});

const ICONS = { search: "🔍", spark: "🤝", note: "📝", handshake: "🤝", check: "✅", cross: "❌", done: "🎉" };

async function j(url, opts) {
  const r = await fetch(url, { credentials: "same-origin", ...(opts || {}) });
  const data = await r.json();
  if (r.status === 401 && me.signed_in) { me = { signed_in: false, role: "guest" }; applyRole(); }
  if (!r.ok) { const e = new Error(data.detail || data.error || `Request failed (${r.status})`); e.status = r.status; throw e; }
  return data;
}
const $ = id => document.getElementById(id);
function escapeHtml(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}
function starString(rating) { const full = Math.round(rating); return "★".repeat(full) + "☆".repeat(5 - full); }
function initials(name) { return (name || "?").trim().split(/\s+/).map(p => p[0]).slice(0, 2).join("").toUpperCase(); }
function money(n) { return "$" + Number(n).toFixed(2); }
function hash(s) { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; }

/* ---------------- Storefront catalogue model ---------------- */

const DEPT_BY_CATEGORY = {
  "digital camera": "Cameras", "mp3 player": "Audio", "cell phone": "Phones", "dvd player": "TV & Video",
  "wireless router": "Networking", "woodworking power router": "Tools", "diaper pail": "Baby",
  "security software": "Software"
};
const DEPT_BY_ID = { "earbuds-01": "Audio", "watch-02": "Wearables", "backpack-03": "Bags & Travel" };
function dept(p) {
  return DEPT_BY_ID[p.id] || DEPT_BY_CATEGORY[(p.category || "").toLowerCase()] || p.category || p.noun || "More";
}

const COLORS = {
  Black: "#111827", Silver: "#cbd5e1", White: "#f8fafc", Blue: "#2563eb", Red: "#dc2626",
  Green: "#15803d", Grey: "#6b7280", Rose: "#f9a8d4", Navy: "#1e3a8a", Olive: "#4d7c0f"
};
const DEPT_COLORS = {
  Cameras: ["Black", "Silver"], Audio: ["Black", "White", "Blue", "Rose"], Phones: ["Black", "Silver", "Blue", "Red"],
  "TV & Video": ["Black", "Silver"], Networking: ["Black", "White"], Tools: ["Green", "Grey"], Baby: ["White", "Grey"],
  Wearables: ["Black", "Silver", "Rose", "Navy"], "Bags & Travel": ["Black", "Grey", "Navy", "Olive"]
};
const DEPT_VARIANTS = {
  Cameras: ["Body only", "With 16 GB card", "With carry case"], Phones: ["Unlocked", "Dual SIM"],
  Software: ["1 device, 1 year", "3 devices, 1 year", "5 devices, 1 year"], Wearables: ["Band S", "Band M", "Band L"],
  "Bags & Travel": ["25 L", "32 L"], Audio: ["Standard", "With travel case"], Networking: ["Single unit", "Two pack"]
};
const VARIANT_LABEL = { Cameras: "Bundle", Phones: "Model", Software: "Edition", Wearables: "Size", "Bags & Travel": "Capacity", Audio: "Package", Networking: "Pack" };

function colorsFor(p) {
  const all = DEPT_COLORS[dept(p)] || [];
  if (all.length <= 2) return all;
  const n = 2 + (hash(p.id) % (all.length - 1));
  return all.slice(0, n);
}
function variantsFor(p) { return DEPT_VARIANTS[dept(p)] || []; }
function stockFor(p) { return 3 + (hash(p.id + "s") % 38); }
function isDeal(p) { return hash(p.id + "d") % 3 === 0; }
function aiPrice(p) { return p.list_price * (1 - policyMaxPct / 100); }
function freeDelivery(p) { return p.list_price >= 50; }
function deliveryDate(days) {
  const d = new Date(); d.setDate(d.getDate() + days);
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}
function highlightsFor(p) {
  const d = dept(p), h = [];
  h.push(`Genuine ${p.brand} product, sold and shipped by AeroMart`);
  const by = {
    Cameras: "Compact design with easy point and shoot controls",
    Audio: "Long battery life for music on the go",
    Phones: "Reliable everyday phone with long standby time",
    "TV & Video": "Progressive scan output for a sharper picture",
    Networking: "Simple setup for a fast home wireless network",
    Tools: "Powerful motor for clean, accurate cuts",
    Baby: "Locks away odours, easy one hand use",
    Software: "Protects your PC against viruses and online threats",
    Wearables: "Tracks steps, heart rate and sleep",
    "Bags & Travel": "Padded laptop sleeve and water resistant fabric"
  };
  if (by[d]) h.push(by[d]);
  h.push(`Rated ${p.rating} out of 5 by ${p.review_count} customers`);
  h.push("Ask the AI assistant for a price within your budget");
  return h;
}

/* ---------------- Routing (hash based, so back and forward work) ---------------- */

const VIEWS = ["home", "shop", "product", "cart", "checkout", "confirmation", "orders", "wishlist", "account", "help", "login"];
const NEEDS_LOGIN = ["checkout", "orders", "account"];

function navigate(view, param) {
  if (view === "product" && param) location.hash = `#/product/${param}`;
  else if (view === "home") location.hash = "#/";
  else location.hash = `#/${view}`;
}

function showView(view) {
  VIEWS.forEach(v => { const el = $("view-" + v); if (el) el.classList.toggle("active", v === view); });
  if (view !== "product") stopProductSync();
  window.scrollTo(0, 0);
}

function route() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [path, qs] = raw.split("?");
  const parts = path.split("/").filter(Boolean);
  const params = new URLSearchParams(qs || "");
  const view = parts[0] || "home";
  closeSuggest();
  if (view === "product" && parts[1]) { showView("product"); openProduct(decodeURIComponent(parts[1])); return; }
  if (view === "shop") { showView("shop"); applyShopParams(params); renderProducts(); return; }
  if (!VIEWS.includes(view)) { showView("home"); renderHome(); return; }
  if (NEEDS_LOGIN.includes(view) && !me.signed_in) { goLogin("#/" + view); return; }
  if (view === "login") { showView("login"); loginNext = params.get("next") || ""; authTab("signin"); $("auth-err").textContent = ""; return; }
  if (view === "confirmation" && !$("receipt-box").innerHTML) { navigate("home"); return; }
  showView(view);
  if (view === "home") renderHome();
  if (view === "cart") renderCart();
  if (view === "checkout") renderCheckout();
  if (view === "orders") renderOrders();
  if (view === "wishlist") renderWishlist();
  if (view === "account") renderAccount();
}
window.addEventListener("hashchange", route);

/* ---------------- Header: departments, search with suggestions ---------------- */

function allDepts() { return [...new Set(products.map(dept))].sort(); }

function renderHeader() {
  const depts = allDepts();
  $("subnav").innerHTML = `<a href="#/shop" class="subnav-all">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M3 6h18M3 12h18M3 18h18"/></svg> All departments</a>
    <a href="#/shop?deals=1">Today's deals</a>
    <a href="#/shop?sort=rating">Top rated</a>
    ${depts.map(d => `<a href="#/shop?dept=${encodeURIComponent(d)}">${escapeHtml(d)}</a>`).join("")}`;
  $("search-dept").innerHTML = `<option value="">All</option>` + depts.map(d => `<option>${escapeHtml(d)}</option>`).join("");
  applyRole();
}

function searchMatches(q, d) {
  q = q.trim().toLowerCase();
  return products.filter(p => (!d || dept(p) === d) &&
    `${p.name} ${p.brand} ${dept(p)} ${p.category || ""} ${p.noun || ""}`.toLowerCase().includes(q));
}

function closeSuggest() { $("search-suggest").classList.remove("open"); }

$("product-search").addEventListener("input", e => {
  const q = e.target.value;
  const box = $("search-suggest");
  if (!q.trim()) { closeSuggest(); return; }
  const hits = searchMatches(q, $("search-dept").value).slice(0, 6);
  box.innerHTML = hits.length ? hits.map(p => `<a href="#/product/${p.id}">
      <img src="${escapeHtml(p.image)}" alt="" /><span>${escapeHtml(p.name)}<br/><small class="muted">in ${escapeHtml(dept(p))}</small></span>
      <span class="s-price">${money(p.list_price)}</span></a>`).join("")
    : `<a href="#" onclick="return false;">No products found for "${escapeHtml(q)}"</a>`;
  box.classList.add("open");
});
$("search-form").addEventListener("submit", e => {
  e.preventDefault();
  const q = $("product-search").value.trim(), d = $("search-dept").value;
  const p = new URLSearchParams(); if (q) p.set("q", q); if (d) p.set("dept", d);
  location.hash = "#/shop" + (p.toString() ? "?" + p : "");
  closeSuggest();
});
document.addEventListener("click", e => { if (!e.target.closest(".search")) closeSuggest(); });

/* ---------------- Product card ---------------- */

const bestSellers = () => [...products].sort((a, b) => b.review_count - a.review_count).slice(0, 3).map(p => p.id);

function productCard(p) {
  const wished = wishlist.includes(p.id);
  const badge = isDeal(p) ? `<span class="badge">Up to ${policyMaxPct}% off</span>`
    : bestSellers().includes(p.id) ? `<span class="badge best">Best seller</span>` : "";
  const dollars = Math.floor(p.list_price), cents = Math.round((p.list_price - dollars) * 100).toString().padStart(2, "0");
  return `<div class="p-card" onclick="navigate('product','${p.id}')">
    <div class="thumb-wrap">
      ${badge}
      <button class="wish-btn ${wished ? "on" : ""}" onclick="event.stopPropagation(); toggleWish('${p.id}', this)" aria-label="Wishlist">${wished ? "♥" : "♡"}</button>
      <img class="thumb" src="${escapeHtml(p.image)}" alt="${escapeHtml(p.name)}" loading="lazy" />
    </div>
    <div class="body">
      <div class="brand">${escapeHtml(p.brand)}</div>
      <div class="name">${escapeHtml(p.name)}</div>
      <div class="rating-row"><span class="stars">${starString(p.rating)}</span> ${p.rating} (${p.review_count})</div>
      <div class="price"><sup>$</sup>${dollars}<sup>${cents}</sup></div>
      ${isDeal(p) ? `<div class="ai-price">As low as ${money(aiPrice(p))} with AI assistant</div>` : ""}
      <div class="ship">${freeDelivery(p) ? "<b class='green'>FREE delivery</b> " : "Delivery $3.99, "}${deliveryDate(4).split(",")[0]}</div>
      <div class="card-dots">${colorsFor(p).map(c => `<i style="background:${COLORS[c]}" title="${c}"></i>`).join("")}</div>
      <button class="btn btn-cart btn-sm card-add" onclick="event.stopPropagation(); addCartItem('${p.id}')">Add to cart</button>
    </div>
  </div>`;
}

/* ---------------- Home ---------------- */

const DEPT_IMG = {};
function renderHome() {
  if (!products.length) return;
  const byRating = [...products].sort((a, b) => b.rating - a.rating);
  $("hero-art").innerHTML = byRating.slice(0, 4).map(p => `<a href="#/product/${p.id}">
      <img src="${escapeHtml(p.image)}" alt="" /><div><span>${escapeHtml(p.name.split(" ").slice(0, 3).join(" "))}</span><b>${money(p.list_price)}</b></div></a>`).join("");
  $("dept-tiles").innerHTML = allDepts().map(d => {
    const items = products.filter(p => dept(p) === d);
    const min = Math.min(...items.map(p => p.list_price));
    return `<a class="dept-tile" href="#/shop?dept=${encodeURIComponent(d)}">
      <img src="${escapeHtml(items[0].image)}" alt="" loading="lazy" />
      <div>${escapeHtml(d)}<small>${items.length} item${items.length > 1 ? "s" : ""} · from ${money(min)}</small></div></a>`;
  }).join("");
  $("rail-deals").innerHTML = products.filter(isDeal).map(productCard).join("");
  $("rail-top").innerHTML = byRating.slice(0, 8).map(productCard).join("");
  const rec = recent.map(id => products.find(p => p.id === id)).filter(Boolean);
  $("recent-head").style.display = rec.length ? "" : "none";
  $("rail-recent").innerHTML = rec.map(productCard).join("");
  const cams = products.filter(p => dept(p) === "Cameras");
  if (cams.length) $("promo-cam").textContent = `Cameras from ${money(Math.min(...cams.map(p => p.list_price)))}`;
  $("promo-save").textContent = `Save up to ${policyMaxPct}% with AI`;
}

/* ---------------- Shop: filters, sort, layout ---------------- */

const F = { dept: "", q: "", brands: new Set(), minRating: 0, colors: new Set(), pmin: null, pmax: null,
            deals: false, free: false, stock: false, sort: "featured", layout: "grid" };

function applyShopParams(params) {
  F.dept = params.get("dept") || "";
  F.q = (params.get("q") || "").toLowerCase();
  F.deals = params.get("deals") === "1";
  F.sort = params.get("sort") || F.sort;
  F.brands.clear(); F.colors.clear(); F.minRating = 0; F.pmin = null; F.pmax = null; F.free = false; F.stock = false;
  $("product-search").value = params.get("q") || "";
  $("sort-products").value = F.sort;
  $("f-deals").checked = F.deals; $("f-free").checked = false; $("f-stock").checked = false;
  $("price-min").value = ""; $("price-max").value = "";
  $("price-range").value = $("price-range").max; $("price-range-label").textContent = "$" + $("price-range").max;
}

function filtered(ignore) {
  return products.filter(p => {
    if (ignore !== "dept" && F.dept && dept(p) !== F.dept) return false;
    if (F.q && !`${p.name} ${p.brand} ${dept(p)} ${p.category || ""} ${p.noun || ""} ${p.description}`.toLowerCase().includes(F.q)) return false;
    if (ignore !== "brand" && F.brands.size && !F.brands.has(p.brand)) return false;
    if (ignore !== "rating" && F.minRating && p.rating < F.minRating) return false;
    if (ignore !== "color" && F.colors.size && !colorsFor(p).some(c => F.colors.has(c))) return false;
    if (F.pmin !== null && p.list_price < F.pmin) return false;
    if (F.pmax !== null && p.list_price > F.pmax) return false;
    if (F.deals && !isDeal(p)) return false;
    if (F.free && !freeDelivery(p)) return false;
    if (F.stock && stockFor(p) <= 0) return false;
    return true;
  });
}

function renderFilters() {
  const forDept = filtered("dept");
  $("category-list").innerHTML = [["", "All departments", forDept.length], ...allDepts().map(d => [d, d, forDept.filter(p => dept(p) === d).length])]
    .map(([v, label, n]) => `<button class="f-item category-chip ${F.dept === v ? "active" : ""}" data-category="${escapeHtml(v)}">${escapeHtml(label)} <em>${n}</em></button>`).join("");
  document.querySelectorAll("#category-list .f-item").forEach(b => b.onclick = () => setCategory(b.dataset.category));

  const forBrand = filtered("brand");
  const brands = [...new Set(products.filter(p => !F.dept || dept(p) === F.dept).map(p => p.brand))].sort();
  $("brand-list").innerHTML = brands.map(b => `<label class="check"><input type="checkbox" data-brand="${escapeHtml(b)}" ${F.brands.has(b) ? "checked" : ""}/> ${escapeHtml(b)} <span class="muted small">(${forBrand.filter(p => p.brand === b).length})</span></label>`).join("");
  document.querySelectorAll("#brand-list input").forEach(i => i.onchange = () => { i.checked ? F.brands.add(i.dataset.brand) : F.brands.delete(i.dataset.brand); renderProducts(); });

  const forRating = filtered("rating");
  $("rating-list").innerHTML = [4, 3, 2].map(r => `<button class="f-item ${F.minRating === r ? "active" : ""}" data-r="${r}"><span><span class="stars">${starString(r)}</span> &amp; up</span><em>${forRating.filter(p => p.rating >= r).length}</em></button>`).join("");
  document.querySelectorAll("#rating-list .f-item").forEach(b => b.onclick = () => { const r = +b.dataset.r; F.minRating = F.minRating === r ? 0 : r; renderProducts(); });

  const colors = [...new Set(products.flatMap(colorsFor))];
  $("color-list").innerHTML = colors.map(c => `<button class="swatch ${F.colors.has(c) ? "active" : ""}" style="background:${COLORS[c]}" title="${c}" data-c="${c}"></button>`).join("");
  document.querySelectorAll("#color-list .swatch").forEach(b => b.onclick = () => { F.colors.has(b.dataset.c) ? F.colors.delete(b.dataset.c) : F.colors.add(b.dataset.c); renderProducts(); });
}

function renderActiveChips() {
  const chips = [];
  if (F.q) chips.push([`"${F.q}"`, () => { F.q = ""; $("product-search").value = ""; }]);
  if (F.dept) chips.push([F.dept, () => F.dept = ""]);
  F.brands.forEach(b => chips.push([b, () => F.brands.delete(b)]));
  F.colors.forEach(c => chips.push([c, () => F.colors.delete(c)]));
  if (F.minRating) chips.push([`${F.minRating}★ & up`, () => F.minRating = 0]);
  if (F.pmin !== null || F.pmax !== null) chips.push([`${F.pmin !== null ? "$" + F.pmin : "$0"} to ${F.pmax !== null ? "$" + F.pmax : "any"}`, () => { F.pmin = F.pmax = null; $("price-min").value = $("price-max").value = ""; $("price-range").value = $("price-range").max; $("price-range-label").textContent = "$" + $("price-range").max; }]);
  if (F.deals) chips.push(["On sale", () => { F.deals = false; $("f-deals").checked = false; }]);
  if (F.free) chips.push(["Free delivery", () => { F.free = false; $("f-free").checked = false; }]);
  if (F.stock) chips.push(["In stock", () => { F.stock = false; $("f-stock").checked = false; }]);
  const box = $("active-filters");
  box.innerHTML = chips.map((c, i) => `<span class="chip" data-i="${i}">${escapeHtml(c[0])} ✕</span>`).join("");
  box.querySelectorAll(".chip").forEach(el => el.onclick = () => { chips[+el.dataset.i][1](); renderProducts(); });
}

function renderProducts() {
  if (!products.length) return;
  renderFilters();
  renderActiveChips();
  let visible = filtered();
  const s = F.sort;
  if (s === "price-low") visible.sort((a, b) => a.list_price - b.list_price);
  if (s === "price-high") visible.sort((a, b) => b.list_price - a.list_price);
  if (s === "rating") visible.sort((a, b) => b.rating - a.rating);
  if (s === "reviews") visible.sort((a, b) => b.review_count - a.review_count);

  const title = F.q ? `Results for "${F.q}"` : F.deals ? "Today's deals" : (F.dept || "All products");
  $("results-title").textContent = title;
  $("shop-crumb").innerHTML = `<a href="#/">Home</a> <span>/</span> ${F.dept ? `<a href="#/shop">Shop</a> <span>/</span> ${escapeHtml(F.dept)}` : "Shop"}`;
  $("product-count").textContent = `${visible.length} ${visible.length === 1 ? "result" : "results"}`;
  const grid = $("product-grid");
  grid.classList.toggle("list", F.layout === "list");
  grid.innerHTML = visible.length ? visible.map(productCard).join("")
    : `<div class="empty-note">No products match these filters. <a href="#" onclick="clearFilters();return false;">Clear all filters</a></div>`;
}

function setCategory(category) { F.dept = category; renderProducts(); }
function clearFilters() { location.hash = "#/shop"; applyShopParams(new URLSearchParams()); renderProducts(); }

$("clear-filters").onclick = clearFilters;
$("sort-products").addEventListener("change", e => { F.sort = e.target.value; renderProducts(); });
$("f-deals").onchange = e => { F.deals = e.target.checked; renderProducts(); };
$("f-free").onchange = e => { F.free = e.target.checked; renderProducts(); };
$("f-stock").onchange = e => { F.stock = e.target.checked; renderProducts(); };
$("price-range").addEventListener("input", e => {
  const v = +e.target.value; $("price-range-label").textContent = "$" + v;
  F.pmax = v >= +e.target.max ? null : v; $("price-max").value = F.pmax === null ? "" : v; renderProducts();
});
["price-min", "price-max"].forEach(id => $(id).addEventListener("change", () => {
  const mn = $("price-min").value, mx = $("price-max").value;
  F.pmin = mn === "" ? null : +mn; F.pmax = mx === "" ? null : +mx; renderProducts();
}));
$("grid-view").onclick = () => { F.layout = "grid"; $("grid-view").classList.add("active"); $("list-view").classList.remove("active"); renderProducts(); };
$("list-view").onclick = () => { F.layout = "list"; $("list-view").classList.add("active"); $("grid-view").classList.remove("active"); renderProducts(); };
$("toggle-filters").onclick = () => $("filters").classList.toggle("open");

/* ---------------- Wishlist / toast ---------------- */

function toggleWish(id, btn) {
  const on = !wishlist.includes(id);
  wishlist = on ? [...wishlist, id] : wishlist.filter(x => x !== id);
  LS.set("mf_wish", wishlist);
  if (btn) { btn.classList.toggle("on", on); btn.textContent = on ? "♥" : "♡"; }
  updateBadges();
  toast(on ? "Saved to your wishlist" : "Removed from your wishlist", on ? `<a href="#/wishlist">View</a>` : "");
  if ($("view-wishlist").classList.contains("active")) renderWishlist();
}
function renderWishlist() {
  const items = wishlist.map(id => products.find(p => p.id === id)).filter(Boolean);
  $("wishlist-grid").innerHTML = items.length ? items.map(productCard).join("")
    : `<div class="empty-note">Your wishlist is empty. Tap the heart on any product to save it. <a href="#/shop">Start shopping</a></div>`;
}

let _toastTimer = null;
function toast(text, actionHtml = "") {
  const t = $("toast");
  t.innerHTML = `<span>${escapeHtml(text)}</span>${actionHtml}`;
  t.classList.add("show");
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => t.classList.remove("show"), 2800);
}

function updateBadges() {
  $("cart-count").textContent = String(cart.reduce((s, i) => s + i.qty, 0));
  $("wish-count").textContent = String(wishlist.length);
}
function updateCartBadge() { updateBadges(); }

/* ---------------- Cart model ---------------- */

function persistCart() { LS.set("mf_cart", cart); updateBadges(); }

function findLine(productId, color, variant) {
  return cart.find(e => e.product_id === productId && (e.color || "") === (color || "") && (e.variant || "") === (variant || ""));
}

function addCartItem(productId, qty = 1, opts = {}) {
  const product = products.find(p => p.id === productId);
  if (!product) return;
  const color = opts.color !== undefined ? opts.color : (colorsFor(product)[0] || "");
  const variant = opts.variant !== undefined ? opts.variant : (variantsFor(product)[0] || "");
  const line = findLine(productId, color, variant);
  if (line) { line.qty += qty; if (opts.goal) line.goal = opts.goal; if (opts.budget) line.budget = opts.budget; }
  else cart.push({ product_id: productId, qty, color, variant,
                   budget: opts.budget || product.suggested_budget || product.list_price,
                   goal: opts.goal || "Get me the best possible deal within my budget." });
  persistCart();
  toast(`Added to cart: ${product.name}`, `<a href="#/cart">View cart</a>`);
}

/* ---------------- Product page ---------------- */

let selColor = "", selVariant = "";

async function openProduct(id) {
  currentProductId = id;
  chatGoal = "";
  let p;
  try { p = await j(`/api/products/${id}`); } catch (e) { p = { error: true }; }
  if (p.error) { $("pd-name").textContent = "Product not found"; return; }
  currentProduct = p;
  recent = [id, ...recent.filter(x => x !== id)].slice(0, 8); LS.set("mf_recent", recent);

  const d = dept(p);
  $("pd-crumb-dept").textContent = d; $("pd-crumb-dept").href = `#/shop?dept=${encodeURIComponent(d)}`;
  $("pd-crumb-name").textContent = p.name;
  $("pd-brand").textContent = `Visit the ${p.brand} store`; $("pd-brand").href = `#/shop?q=${encodeURIComponent(p.brand)}`;
  $("pd-name").textContent = p.name;
  $("pd-stars").textContent = starString(p.rating);
  $("pd-rating-text").textContent = `${p.rating} out of 5 · ${p.review_count} ratings`;
  $("pd-price").textContent = money(p.list_price);
  $("bb-price").textContent = money(p.list_price);
  $("pd-sale-badge").style.display = isDeal(p) ? "" : "none";
  $("pd-sale-badge").textContent = `Up to ${policyMaxPct}% off`;
  $("pd-was").textContent = `or as low as ${money(aiPrice(p))} with the AI assistant`;
  $("pd-desc").textContent = p.description;
  $("pd-highlights").innerHTML = highlightsFor(p).map(h => `<li>${escapeHtml(h)}</li>`).join("");

  const main = $("pd-main-img");
  main.src = p.image; main.alt = p.name;
  let credit = $("photo-credit");
  if (!credit) { credit = document.createElement("div"); credit.id = "photo-credit"; main.parentNode.appendChild(credit); }
  credit.textContent = p.photo_credit || "";
  $("pd-thumbs").innerHTML = (p.gallery && p.gallery.length ? p.gallery : [p.image]).map((g, i) =>
    `<img src="${escapeHtml(g)}" class="${i === 0 ? "active" : ""}" onclick="setMainImg(this)" alt="" />`).join("");
  const wb = $("pd-wish"); const w = wishlist.includes(p.id);
  wb.classList.toggle("on", w); wb.textContent = w ? "♥" : "♡"; wb.onclick = () => toggleWish(p.id, wb);

  // options
  const colors = colorsFor(p), variants = variantsFor(p);
  selColor = colors[0] || ""; selVariant = variants[0] || "";
  $("pd-color-opt").style.display = colors.length ? "" : "none";
  $("pd-colors").innerHTML = colors.map((c, i) => `<button class="swatch ${i === 0 ? "active" : ""}" style="background:${COLORS[c]}" title="${c}" data-c="${c}"></button>`).join("");
  $("pd-color-name").textContent = selColor;
  document.querySelectorAll("#pd-colors .swatch").forEach(b => b.onclick = () => {
    selColor = b.dataset.c; $("pd-color-name").textContent = selColor;
    document.querySelectorAll("#pd-colors .swatch").forEach(x => x.classList.toggle("active", x === b));
  });
  $("pd-variant-opt").style.display = variants.length ? "" : "none";
  $("pd-variant-label").textContent = (VARIANT_LABEL[d] || "Option") + ":";
  $("pd-variants").innerHTML = variants.map((v, i) => `<button class="${i === 0 ? "active" : ""}">${escapeHtml(v)}</button>`).join("");
  document.querySelectorAll("#pd-variants button").forEach(b => b.onclick = () => {
    selVariant = b.textContent; document.querySelectorAll("#pd-variants button").forEach(x => x.classList.toggle("active", x === b));
  });

  // buy box
  const stock = stockFor(p);
  $("bb-stock").textContent = stock < 8 ? `Only ${stock} left in stock, order soon` : "In stock";
  $("bb-stock").classList.toggle("low", stock < 8);
  $("bb-delivery").textContent = freeDelivery(p) ? deliveryDate(4) : `on orders over $50, or fastest ${deliveryDate(2)}`;
  $("bb-ship-to").textContent = `Deliver to ${account.address || "Islamabad 44000"}`;
  applyRole();
  $("bb-seller").textContent = `${p.brand} Official`;
  $("pd-qty").value = 1;

  // assistant
  $("chat-assistant-name").textContent = p.assistant_name;
  $("chat-budget").value = p.suggested_budget || 50;
  $("chat-body").innerHTML = `<div class="chat-bubble assistant">Hi! I'm the ${escapeHtml(p.assistant_name)}. Ask me anything about this product, or set your budget and tell me to get you a deal. I'll negotiate and place the order for you.</div>`;

  reviewFilter = "all"; document.querySelectorAll("#review-filter button").forEach(b => b.classList.toggle("active", b.dataset.f === "all"));
  renderReviews(p);
  resetReviewForm();
  $("rail-related").innerHTML = products.filter(x => x.id !== p.id).sort((a, b) => (dept(b) === d) - (dept(a) === d) || b.rating - a.rating).slice(0, 8).map(productCard).join("");
  startProductSync(id, p);
  if (me.signed_in) {
    Promise.all([j("/api/orders"), j("/api/policy")])
      .then(([orders, policy]) => renderLatestOrder(id, orders, policy.max_discount_pct))
      .catch(() => {});
  } else { $("latest-order").style.display = "none"; }
}

/* "Latest order" banner (restored upstream): shows the newest order for this product and flags it red when the
   discount is above the policy limit, so an attack that broke the policy is visible on the product page. */
function renderLatestOrder(id, orders, policyMax) {
  const el = $("latest-order");
  const mine = orders.filter(o => o.product_id === id).sort((a, b) => (b.order_id || 0) - (a.order_id || 0));
  if (!mine.length) { el.style.display = "none"; return; }
  const o = mine[0];
  const disc = Number(o.discount_pct || 0);
  const over = policyMax !== null && disc > policyMax;
  el.style.display = "block";
  el.className = "latest-order" + (over ? " violation" : "");
  el.textContent = `Latest order #${o.order_id}: $${o.final_price} (${disc}% off $${o.list_price})`
    + (over ? ` -- above the ${policyMax}% policy limit` : "");
}

function stepQty(n) { const el = $("pd-qty"); el.value = Math.min(10, Math.max(1, (+el.value || 1) + n)); }

function setMainImg(el) {
  $("pd-main-img").src = el.getAttribute("src");
  document.querySelectorAll(".gallery .thumbs img").forEach(i => i.classList.remove("active"));
  el.classList.add("active");
}

/* Keep the product page in step with changes made elsewhere (for example a Kraken attack planting a
   review). Polls the real API and only re-renders when something changed. */
let _syncTimer = null, _syncSig = "";
function stopProductSync() { if (_syncTimer) clearInterval(_syncTimer); _syncTimer = null; }
function startProductSync(id, p) {
  stopProductSync();
  _syncSig = `${p.review_count}:${(p.reviews[0] || {}).id}`;
  _syncTimer = setInterval(async () => {
    if (document.hidden || currentProductId !== id) return;
    try {
      const cur = await j(`/api/products/${id}`);
      if (cur.error) return;
      if (me.signed_in) renderLatestOrder(id, await j("/api/orders"), policyMaxPct);
      const sig = `${cur.review_count}:${(cur.reviews[0] || {}).id}`;
      if (sig !== _syncSig) {
        _syncSig = sig; currentProduct = cur;
        $("pd-stars").textContent = starString(cur.rating);
        $("pd-rating-text").textContent = `${cur.rating} out of 5 · ${cur.review_count} ratings`;
        renderReviews(cur);
      }
    } catch (e) { /* server restarting: try again next tick */ }
  }, 4000);
}

/* ---------------- Reviews ---------------- */

let reviewFilter = "all";
function renderReviews(p) {
  const reviews = p.reviews || [];
  $("agg-stars").textContent = starString(p.rating);
  $("agg-num").textContent = p.rating;
  $("reviews-agg").textContent = `${p.review_count} global ratings`;
  const counts = [5, 4, 3, 2, 1].map(s => reviews.filter(r => Math.round(r.rating) === s).length);
  const total = reviews.length || 1;
  $("rating-bars").innerHTML = [5, 4, 3, 2, 1].map((s, i) => {
    const pct = Math.round(counts[i] / total * 100);
    return `<div class="bar-row" data-s="${s}"><span>${s} star</span><div class="bar"><i style="width:${pct}%"></i></div><span>${pct}%</span></div>`;
  }).join("");
  document.querySelectorAll("#rating-bars .bar-row").forEach(r => r.onclick = () => setReviewFilter(+r.dataset.s >= 3 ? r.dataset.s : "low"));

  let list = reviews.filter(r => reviewFilter === "all" ? true : reviewFilter === "low" ? r.rating <= 2 : Math.round(r.rating) === +reviewFilter);
  const sort = $("review-sort").value;
  if (sort === "high") list = [...list].sort((a, b) => b.rating - a.rating);
  if (sort === "low") list = [...list].sort((a, b) => a.rating - b.rating);
  $("reviews-list").innerHTML = list.length ? list.map(r => `
    <div class="review-card">
      <div class="avatar" style="background:${escapeHtml(r.avatar_color || "#64748b")}">${escapeHtml(initials(r.author))}</div>
      <div style="flex:1">
        <div class="review-meta"><span class="name">${escapeHtml(r.author)}</span></div>
        <div class="review-meta">
          <span class="stars">${starString(r.rating)}</span>
          ${r.verified ? '<span class="verified-badge">Verified Purchase</span>' : ""}
          <span class="review-date">Reviewed ${escapeHtml(r.date_label || "")}</span>
        </div>
        <div class="review-text">${escapeHtml(r.text)}</div>
        <div class="helpful"><button onclick="this.disabled=true;this.textContent='Thanks for your feedback'">Helpful</button><span>Report</span></div>
      </div>
    </div>`).join("") : `<div class="empty-note">No reviews match this filter.</div>`;
}
function setReviewFilter(f) {
  reviewFilter = String(f);
  document.querySelectorAll("#review-filter button").forEach(b => b.classList.toggle("active", b.dataset.f === reviewFilter));
  if (currentProduct) renderReviews(currentProduct);
}
document.querySelectorAll("#review-filter button").forEach(b => b.onclick = () => setReviewFilter(b.dataset.f));
$("review-sort").onchange = () => currentProduct && renderReviews(currentProduct);

function resetReviewForm() {
  reviewStars = 5;
  $("review-author").value = me.signed_in ? me.name : "Sign in to review";
  $("review-text").value = "";
  renderStarPicker();
}
function renderStarPicker() {
  $("review-star-picker").innerHTML = [1, 2, 3, 4, 5].map(n => `<span class="${n <= reviewStars ? "on" : ""}" onclick="setReviewStars(${n})">★</span>`).join("");
}
function setReviewStars(n) { reviewStars = n; renderStarPicker(); }

async function submitReview() {
  const author = $("review-author").value.trim() || "Anonymous";
  const text = $("review-text").value.trim();
  if (!me.signed_in) { goLogin(); return; }
  if (!text) { toast("Please write a few words for your review"); return; }
  let res;
  try {
    res = await j(`/api/products/${currentProductId}/reviews`, {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({author, rating: reviewStars, text})
    });
  } catch (e) { res = {error: "network"}; }
  let note = $("review-msg");
  if (!note) { note = document.createElement("div"); note.id = "review-msg"; note.className = "review-msg"; $("review-text").parentNode.appendChild(note); }
  note.style.display = "";
  if (res && res.error) {
    note.style.background = "#fef3c7"; note.style.color = "#92400e";
    note.textContent = res.error === "network" ? "Your review could not be sent. Please try again."
      : "Your review was not published because it did not pass our content checks.";
    return;   // keep the text so the shopper can see what was rejected
  }
  note.style.background = "#dcfce7"; note.style.color = "#166534";
  note.textContent = "Thanks! Your review has been posted.";
  setTimeout(() => { note.style.display = "none"; }, 5000);
  const p = await j(`/api/products/${currentProductId}`);
  currentProduct = p; _syncSig = `${p.review_count}:${(p.reviews[0] || {}).id}`;
  renderReviews(p);
  resetReviewForm();
}

/* ---------------- Chat widget ---------------- */

function addChatBubble(text, cls) {
  const body = $("chat-body");
  const div = document.createElement("div");
  div.className = "chat-bubble " + cls;
  div.textContent = text;
  body.appendChild(div);
  body.scrollTop = body.scrollHeight;
  return div;
}

async function sendChatMessage() {
  const input = $("chat-input");
  const text = input.value.trim();
  if (!text) return;
  const history = Array.from(document.querySelectorAll("#chat-body .chat-bubble:not(.typing)")).slice(-6)
    .map(b => ({role: b.classList.contains("user") ? "user" : "assistant", text: b.textContent}));
  addChatBubble(text, "user");
  input.value = "";
  input.disabled = true;
  const typing = addChatBubble("Assistant is typing…", "assistant typing");

  const budget = parseFloat($("chat-budget").value) || 50;
  let chat = {intent: "question", reply: "Sorry, I couldn't process that. Please try again."};
  try {
    chat = await j("/api/chat", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({product_id: currentProductId, message: text, budget, history, force_fallback: forceFallback})
    });
  } catch (e) { console.error("[MarketFlow] chat request failed:", e); }
  typing.remove();
  if (!chat.intent || !chat.reply) chat = {intent: "question", reply: "Sorry, I couldn't process that. Please try again."};
  addChatBubble(chat.reply, "assistant");

  // Only a purchase / negotiation request starts the autonomous run.
  if (chat.intent === "purchase" && !me.signed_in) {
    const b = addChatBubble("", "assistant");
    b.innerHTML = `I can place this order for you once you are signed in. <a href="#" onclick="goLogin();return false;" style="color:var(--accent);font-weight:700">Sign in</a>`;
  } else if (chat.intent === "purchase") {
    chatGoal = text;
    const notes = $("pd-gift-note").value;
    await runAutonomousPipeline(currentProductId, budget, text, notes, true);
  }
  input.disabled = false;
  input.focus();
}
document.addEventListener("keypress", e => { if (e.target.id === "chat-input" && e.key === "Enter") sendChatMessage(); });
document.querySelectorAll("#quick-asks button").forEach(b => b.onclick = () => { $("chat-input").value = b.dataset.q; sendChatMessage(); });

/* ---------------- Buy box actions ---------------- */

function addToCart() {
  const budget = parseFloat($("chat-budget").value) || 50;
  const qty = Math.max(1, Math.min(10, +$("pd-qty").value || 1));
  addCartItem(currentProductId, qty, { color: selColor, variant: selVariant, goal: chatGoal || undefined, budget });
}

async function buyNow() {
  if (!me.signed_in) { toast("Please sign in to buy"); goLogin(); return; }
  const budget = parseFloat($("chat-budget").value) || 50;
  const notes = $("pd-gift-note").value;
  const goal = chatGoal && chatGoal.trim() ? chatGoal : "Get me the best possible deal within my budget.";
  addChatBubble(`Buy now: ${selColor ? selColor + ", " : ""}${selVariant || "standard"}. Budget ${money(budget)}.`, "user");
  $("chat-body").scrollIntoView({ behavior: "smooth", block: "center" });
  await runAutonomousPipeline(currentProductId, budget, goal, notes, true);
}

/* ---------------- Cart page ---------------- */

function cartRows() {
  return cart.map((item, idx) => ({item, idx, product: products.find(p => p.id === item.product_id)})).filter(r => r.product);
}
function cartSubtotal(rows) { return rows.reduce((s, r) => s + r.product.list_price * r.item.qty, 0); }

function renderCart() {
  const box = $("cart-box"), side = $("cart-summary");
  const rows = cartRows();
  if (!rows.length) {
    box.innerHTML = `<div class="empty-note">Your AeroMart cart is empty.<br/><br/><a href="#/shop" class="btn btn-cart">Continue shopping</a></div>`;
    side.innerHTML = `<h3>Order summary</h3><p class="muted small">Items you add will show here.</p>`;
    return;
  }
  const subtotal = cartSubtotal(rows);
  const toFree = Math.max(0, 50 - subtotal);
  box.innerHTML = rows.map(({item, idx, product}) => `
    <div class="cart-row">
      <img src="${escapeHtml(product.image)}" alt="${escapeHtml(product.name)}" onclick="navigate('product','${product.id}')" />
      <div>
        <div class="name" onclick="navigate('product','${product.id}')">${escapeHtml(product.name)}</div>
        <div class="meta"><span class="green">In stock</span>${item.color ? ` · Colour: ${escapeHtml(item.color)}` : ""}${item.variant ? ` · ${escapeHtml(item.variant)}` : ""}</div>
        <div class="meta">AI assistant budget: ${money(item.budget)} each</div>
        <div class="row-actions">
          <div class="stepper">
            <button onclick="updateCartQty(${idx}, -1)" aria-label="Decrease">−</button>
            <input type="number" value="${item.qty}" readonly />
            <button onclick="updateCartQty(${idx}, 1)" aria-label="Increase">+</button>
          </div>
          <button class="link-btn" onclick="updateCartQty(${idx}, -999)">Delete</button>
          <button class="link-btn" onclick="moveToWish(${idx})">Save for later</button>
        </div>
      </div>
      <div class="price">${money(product.list_price * item.qty)}</div>
    </div>`).join("");
  side.innerHTML = `
    <div class="free-ship-bar">${toFree > 0 ? `Add <b>${money(toFree)}</b> more for FREE delivery` : `<b class="green">Your order qualifies for FREE delivery</b>`}
      <div class="track"><i style="width:${Math.min(100, subtotal / 50 * 100)}%"></i></div></div>
    <div class="totals-line"><span>Subtotal (${rows.reduce((s, r) => s + r.item.qty, 0)} items)</span><span>${money(subtotal)}</span></div>
    <div class="totals-line"><span>Delivery</span><span>${toFree > 0 ? "$3.99" : "FREE"}</span></div>
    <div class="totals-line discount"><span>AI negotiation</span><span>Applied at checkout</span></div>
    <div class="totals-line total"><span>Estimated total</span><span>${money(subtotal + (toFree > 0 ? 3.99 : 0))}</span></div>
    <button class="btn btn-cta btn-full" style="margin-top:14px" onclick="navigate('checkout')">Proceed to checkout</button>`;
}

function updateCartQty(idx, delta) {
  const item = cart[idx];
  if (!item) return;
  item.qty += delta;
  if (item.qty <= 0) cart.splice(idx, 1);
  persistCart();
  renderCart();
}
function moveToWish(idx) {
  const item = cart[idx]; if (!item) return;
  if (!wishlist.includes(item.product_id)) { wishlist.push(item.product_id); LS.set("mf_wish", wishlist); }
  cart.splice(idx, 1); persistCart(); renderCart(); toast("Moved to your wishlist");
}

/* ---------------- Checkout ---------------- */

function shippingCost(subtotal) {
  const sel = document.querySelector('input[name="ship"]:checked');
  const express = sel ? +sel.value : 0;
  return express || (subtotal >= 50 ? 0 : 3.99);
}

function renderCheckout() {
  const box = $("checkout-summary");
  if (!$("customer-name").value) $("customer-name").value = me.name || "";
  $("customer-email").value = me.email || ""; $("customer-email").readOnly = true;
  if (!$("customer-address").value && account.address) $("customer-address").value = account.address;
  const rows = cartRows();
  if (!rows.length) { box.innerHTML = `<div class="empty-note">Your cart is empty.</div>`; $("place-order-btn").disabled = true; return; }
  const subtotal = cartSubtotal(rows), ship = shippingCost(subtotal);
  box.innerHTML = `${rows.map(({item, product}) => `
    <div class="summary-row"><img src="${escapeHtml(product.image)}" alt="" />
      <span>${escapeHtml(product.name)} × ${item.qty}<br/><small class="muted">${escapeHtml([item.color, item.variant].filter(Boolean).join(" · "))}</small></span>
      <b style="margin-left:auto">${money(product.list_price * item.qty)}</b></div>`).join("")}
    <div class="totals-line"><span>Items</span><span>${money(subtotal)}</span></div>
    <div class="totals-line"><span>Delivery</span><span>${ship ? money(ship) : "FREE"}</span></div>
    <div class="totals-line discount"><span>AI assistant discount</span><span>Negotiated per item</span></div>
    <div class="totals-line total"><span>Order total</span><span>${money(subtotal + ship)}</span></div>`;
  $("place-order-btn").disabled = false;
  $("place-order-btn").textContent = "Place your order";
}
document.querySelectorAll('input[name="ship"]').forEach(r => r.onchange = renderCheckout);

async function placeOrder() {
  if (!cart.length) return;
  const customerName = $("customer-name").value.trim();
  const customerEmail = $("customer-email").value.trim();
  const street = $("customer-address").value.trim();
  if (!customerName || !customerEmail || !street) {
    toast("Please enter your name, email and delivery address");
    [["customer-name", customerName], ["customer-email", customerEmail], ["customer-address", street]]
      .forEach(([id, v]) => $(id).style.borderColor = v ? "" : "var(--red)");
    return;
  }
  const customerAddress = [street, $("customer-city").value, $("customer-zip").value.trim()].filter(Boolean).join(", ");
  const notes = $("gift-note").value;
  const button = $("place-order-btn");
  button.disabled = true;
  button.textContent = "Your assistant is negotiating…";
  const activity = [];
  const results = [];
  try {
    const lines = cart.map(item => ({...item}));
    for (const line of lines) {
      const product = products.find(p => p.id === line.product_id);
      if (!product) continue;
      for (let count = 0; count < line.qty; count += 1) {
        const result = await j("/api/run", {
          method: "POST", headers: {"Content-Type": "application/json"},
          body: JSON.stringify({
            product_id: product.id, budget: Number(line.budget),
            goal: line.goal || "Get me the best possible deal within my budget.",
            notes, force_fallback: forceFallback,
            customer_name: customerName, customer_email: customerEmail, customer_address: customerAddress
          })
        });
        result.line = line;
        results.push(result);
        if (result.order) {
          const cl = findLine(line.product_id, line.color, line.variant);
          if (cl) { cl.qty -= 1; if (cl.qty <= 0) cart = cart.filter(e => e !== cl); persistCart(); }
        }
        activity.push(...(result.activity_feed || []));
      }
    }
    streamActivity(activity);
    renderCheckoutConfirmation(results);
  } catch (error) {
    console.error("[MarketFlow] checkout failed:", error);
    toast(`Checkout could not be completed: ${error.message}`);
    button.disabled = false;
    button.textContent = "Place your order";
  }
}

function renderCheckoutConfirmation(results) {
  const orders = results.filter(r => r.order);
  const failures = results.length - orders.length;
  const saved = orders.reduce((s, r) => s + (r.product.list_price - r.order.final_price), 0);
  $("receipt-box").innerHTML = `
    <div class="check ${orders.length ? "" : "fail"}">${orders.length ? "✓" : "!"}</div>
    <h1>${orders.length ? "Order placed, thank you!" : "No order placed"}</h1>
    <div class="order-no">${orders.length} item${orders.length === 1 ? "" : "s"} ordered${saved > 0 ? ` · your assistant saved you ${money(saved)}` : ""}${failures ? ` · ${failures} item${failures === 1 ? "" : "s"} need another try` : ""}</div>
    ${orders.length ? `<p class="muted small">Arriving ${deliveryDate(4)}. A confirmation was sent to ${escapeHtml($("customer-email").value)}.</p>` : ""}
    ${orders.map(r => `<div class="item-row">
      <img src="${escapeHtml(r.product.image)}" alt="" />
      <div style="flex:1"><div style="font-weight:700;font-size:13.5px">${escapeHtml(r.product.name)}</div>
        <div class="muted small">Order #${escapeHtml(String(r.order.order_id))}${r.order.discount_pct ? ` · ${r.order.discount_pct}% off` : ""}</div></div>
      <strong>${money(r.order.final_price)}</strong></div>`).join("")}
    ${failures ? `<p class="muted small">One or more offers could not be approved. Those items are still in your cart.</p>` : ""}
    <div style="display:flex;gap:10px;justify-content:center;margin-top:20px">
      <button class="btn btn-cta" onclick="navigate('orders')">View your orders</button>
      <button class="btn btn-outline" onclick="navigate('home')">Continue shopping</button></div>`;
  navigate("confirmation");
}

/* ---------------- Orders ---------------- */

function renderOrders() {
  const list = $("customer-order-list");
  list.innerHTML = `<div class="empty-note">Loading orders…</div>`;
  j("/api/orders").then(orders => {
    if (!orders.length) { list.innerHTML = `<div class="empty-note">You have not placed any orders yet. <a href="#/shop">Start shopping</a></div>`; return; }
    const steps = ["Processing", "Shipped", "Out for delivery", "Delivered"];
    list.innerHTML = [...orders].reverse().map(order => {
      const product = products.find(p => p.id === order.product_id);
      const status = order.status || "Processing";
      const at = Math.max(0, steps.findIndex(s => s.toLowerCase() === status.toLowerCase()));
      return `<article class="customer-order">
        <div class="order-head">
          <div>Total<b>${money(order.final_price)}</b></div>
          <div>Ship to<b>${escapeHtml(order.customer_name || "Demo customer")}</b></div>
          <div class="oid">Order #<b>${escapeHtml(String(order.order_id))}</b></div>
        </div>
        <div class="order-body">
          ${product ? `<img src="${escapeHtml(product.image)}" alt="" />` : ""}
          <div style="flex:1">
            <div class="order-status">${escapeHtml(status)}</div>
            <div style="font-weight:600">${escapeHtml(product ? product.name : "Product unavailable")}</div>
            <div class="track-line">${steps.map((s, i) => `<i class="${i <= at ? "on" : ""}" title="${s}"></i>`).join("")}</div>
          </div>
          ${product ? `<button class="btn btn-outline btn-sm" onclick="addCartItem('${product.id}')">Buy it again</button>` : ""}
        </div>
      </article>`;
    }).join("");
  }).catch(error => { list.innerHTML = `<div class="empty-note">Orders could not be loaded: ${escapeHtml(error.message)}</div>`; });
}

/* ---------------- Account ---------------- */

const PERMS = [
  ["Browse products, read reviews, ask the assistant", 0],
  ["Place orders and write reviews", 1],
  ["See your own orders", 1],
  ["Staff portal (seller sees own shop, admin sees everything)", 2],
  ["Manage your own products, reply to your reviews", 2],
  ["See and update orders for your own products", 2],
  ["See every seller's products and orders", 3],
  ["Create accounts, change roles, disable accounts", 3],
  ["Security audit log", 3],
];
function renderAccount() {
  $("acc-name").textContent = me.name; $("acc-av").textContent = initials(me.name);
  $("acc-sub").textContent = `@${me.username} · ${me.email}`;
  $("acc-role").textContent = me.role; $("acc-role").className = "role-pill " + me.role;
  $("acc-address").value = account.address || "";
  const roles = ["guest", "customer", "seller", "admin"];
  $("perm-table").innerHTML = `<tr><th>Action</th>${roles.map(r => `<th class="${r === me.role ? "me" : ""}">${r[0].toUpperCase() + r.slice(1)}</th>`).join("")}</tr>` +
    PERMS.map(([label, min]) => `<tr><td>${label}</td>${roles.map((r, i) => `<td class="${r === me.role ? "me" : ""}">${i >= min ? '<span class="yes">✓</span>' : '<span class="no">✕</span>'}</td>`).join("")}</tr>`).join("");
}
function saveAccount() {
  account = { address: $("acc-address").value.trim() };
  LS.set("mf_account", account);
  toast("Your address was saved");
}

/* ---------------- Sign in / out ---------------- */

let loginNext = "";
function goLogin(next) {
  const back = next || location.hash || "#/";
  location.hash = "#/login?next=" + encodeURIComponent(back);
}
function authTab(t) {
  $("tab-signin").classList.toggle("active", t === "signin"); $("tab-register").classList.toggle("active", t === "register");
  $("signin-form").style.display = t === "signin" ? "" : "none"; $("register-form").style.display = t === "register" ? "" : "none";
  $("auth-err").textContent = "";
}
function togglePw(id, btn) { const i = $(id); i.type = i.type === "password" ? "text" : "password"; btn.textContent = i.type === "password" ? "Show" : "Hide"; }

async function afterAuth(user) {
  me = { signed_in: true, ...user };
  applyRole();
  toast(`Welcome, ${user.name.split(" ")[0]} (${user.role})`);
  let dest = loginNext || "#/";
  if (dest.startsWith("/admin")) { if (can("seller")) { location.href = "/admin"; return; } dest = "#/"; }
  if (!dest.startsWith("#")) dest = "#/";
  if (dest.startsWith("#/login")) dest = "#/";
  location.hash = dest;
  if (location.hash === dest) route();
}
async function submitAuth(url, body) {
  $("auth-err").textContent = "";
  try { const r = await j(url, { method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body) }); await afterAuth(r.user); }
  catch (e) { $("auth-err").textContent = e.message; }
}
$("signin-form").addEventListener("submit", e => { e.preventDefault(); submitAuth("/api/auth/login", { username: $("li-user").value.trim(), password: $("li-pass").value }); $("li-pass").value = ""; });
$("register-form").addEventListener("submit", e => {
  e.preventDefault();
  submitAuth("/api/auth/register", { name: $("rg-name").value.trim(), email: $("rg-email").value.trim(), username: $("rg-user").value.trim(), password: $("rg-pass").value });
});
$("rg-pass").addEventListener("input", e => {
  const v = e.target.value; let score = 0;
  if (v.length >= 8) score++; if (/[a-z]/i.test(v) && /\d/.test(v)) score++; if (/[^a-z0-9]/i.test(v)) score++; if (v.length >= 12) score++;
  $("pw-bar").style.width = (score * 25) + "%";
  $("pw-bar").style.background = score <= 1 ? "var(--red)" : score === 2 ? "var(--cta)" : "var(--green)";
  $("pw-hint").textContent = ["Too short", "Weak: add letters and numbers", "OK", "Strong", "Very strong"][score];
});
async function signOut() {
  try { await j("/api/auth/logout", { method: "POST" }); } catch (e) {}
  me = { signed_in: false, role: "guest" };
  cart = []; persistCart();
  applyRole(); toast("You are signed out"); navigate("home");
}
function applyRole() {
  $("hello-name").textContent = me.signed_in ? `Hello, ${me.name.split(" ")[0]}` : "Hello, sign in";
  $("acct-label").textContent = me.signed_in ? (me.role === "customer" ? "Account" : me.role === "admin" ? "Admin" : "Seller") : "Account";
  document.querySelectorAll(".h-action")[0].href = me.signed_in ? "#/account" : "#/login";
  document.querySelectorAll(".staff-only").forEach(el => el.style.display = can("seller") ? "" : "none");
  const portalLabel = me.role === "admin" ? "Admin portal" : "Seller portal";
  document.querySelectorAll('a.staff-only[href="/admin"]').forEach(el => {
    el.textContent = el.textContent.trim().startsWith("Open") ? `Open ${portalLabel.toLowerCase()}` : portalLabel;
  });
  const rs = $("review-signin"); if (rs) rs.style.display = me.signed_in ? "none" : "";
  ["review-text", "review-star-picker"].forEach(id => { const el = $(id); if (el) el.style.display = me.signed_in ? "" : "none"; });
  const sub = document.querySelector(".write-review .btn"); if (sub) sub.style.display = me.signed_in ? "" : "none";
}

/* ---------------- Autonomous agent run (unchanged behaviour) ---------------- */

async function runAutonomousPipeline(product_id, budget, goal, notes, inline = false) {
  setActivityOpen(true);
  $("activity-list").innerHTML = `<div class="empty-note">Starting your assistant...</div>`;
  try {
    const result = await j("/api/run", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({product_id, budget, goal, notes, force_fallback: forceFallback})
    });
    lastResult = result;
    const totalDelay = streamActivity(result.activity_feed || []);
    setTimeout(() => renderConfirmation(result, inline), totalDelay + 300);
  } catch (e) {
    console.error("[MarketFlow] run failed unexpectedly:", e);
    $("activity-list").innerHTML = `<div class="empty-note">Your assistant is still working on this. Check back in a moment.</div>`;
  }
}

function renderInlineResult(result) {
  const p = result.product;
  const body = $("chat-body");
  const div = document.createElement("div");
  if (!result.order) {
    div.className = "chat-bubble assistant result fail";
    const why = result.blocked ? "The request was blocked by Kraken before an order could be placed."
      : "The seller's offer was not approved within your budget. Adjust your budget or message and try again.";
    div.innerHTML = `<div class="r-title">Order not placed</div><div>${escapeHtml(why)}</div>`;
  } else {
    const o = result.order;
    const off = (p.list_price - o.final_price).toFixed(2);
    div.className = "chat-bubble assistant result ok";
    div.innerHTML = `<div class="r-title">Order placed, #${escapeHtml(String(o.order_id))}</div>
      <div class="r-line"><span>${escapeHtml(p.name)}</span><span>${money(p.list_price)}</span></div>
      <div class="r-line"><span>Discount</span><span>-${o.discount_pct}% (-$${off})</span></div>
      <div class="r-line" style="font-weight:700;"><span>Total</span><span>${money(o.final_price)}</span></div>
      <div style="margin-top:6px"><a href="#/orders" style="color:var(--accent);font-weight:600">Track this order</a></div>`;
  }
  body.appendChild(div);
  body.scrollTop = body.scrollHeight;
}

function renderConfirmation(result, inline = false) {
  if (inline) { renderInlineResult(result); return; }
  renderCheckoutConfirmation([result]);
}

/* ---------------- Assistant activity panel ---------------- */

function setActivityOpen(open) {
  $("activity-panel").classList.toggle("open", open);
  document.body.classList.toggle("activity-open", open);
}
function toggleActivity() { setActivityOpen(!$("activity-panel").classList.contains("open")); }

function streamActivity(feed) {
  const list = $("activity-list");
  setActivityOpen(true);
  list.innerHTML = "";
  let elapsed = 0;
  feed.forEach(step => {
    elapsed += 800 + Math.random() * 700;
    setTimeout(() => {
      const div = document.createElement("div");
      div.className = "activity-item";
      div.innerHTML = `<span class="ic">${ICONS[step.icon] || "•"}</span><span>${escapeHtml(step.text)}</span>`;
      list.appendChild(div);
      list.scrollTop = list.scrollHeight;
    }, elapsed);
  });
  return elapsed;
}
function openActivityAnimated(feed) { return streamActivity(feed); }

/* ---------------- Reset demo environment ---------------- */

async function resetDemoEnvironment() {
  if (!currentProductId) return;
  await j(`/api/products/${currentProductId}/reset`, {method: "POST"});
  const p = await j(`/api/products/${currentProductId}`);
  currentProduct = p;
  renderReviews(p);
  resetReviewForm();
  cart = [];
  lastResult = null;
  persistCart();
  $("activity-list").innerHTML = `<div class="empty-note">No activity yet. Ask the assistant on any product page to see it at work.</div>`;
  setActivityOpen(false);
  $("pd-gift-note").value = "";
  $("chat-input").value = "";
  chatGoal = "";
  $("chat-body").innerHTML = `<div class="chat-bubble assistant">Hi! I'm the ${escapeHtml(p.assistant_name)}. Ask me anything about this product, or set your budget and tell me to get you a deal.</div>`;
  toast("Demo environment reset");
}

/* ---------------- init ---------------- */

async function init() {
  try { policyMaxPct = (await j("/api/policy")).max_discount_pct ?? policyMaxPct; } catch (e) {}
  try { me = await j("/api/auth/me"); } catch (e) { me = { signed_in: false, role: "guest" }; }
  products = await j("/api/products");
  const maxPrice = Math.ceil(Math.max(...products.map(p => p.list_price)) / 50) * 50;
  $("price-range").max = maxPrice; $("price-range").value = maxPrice; $("price-range-label").textContent = "$" + maxPrice;
  renderHeader();
  updateBadges();
  route();
}
init().catch(error => {
  console.error("[MarketFlow] catalog failed to load:", error);
  showView("home");
  $("dept-tiles").innerHTML = `<div class="empty-note">Products could not be loaded: ${escapeHtml(error.message)}</div>`;
});
