let products = [];
let orders = [];
let categories = [];
let editingId = null;
const statuses = ["Processing", "Shipped", "Delivered", "Cancelled"];

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[char]));
}

let me = null;
let users = [];
let isAdmin = false;
let isSeller = false;

async function request(url, options) {
  const response = await fetch(url, { credentials: "same-origin", ...(options || {}) });
  if (response.status === 401) { location.href = "/#/login?next=/admin"; throw new Error("Please sign in again."); }
  const data = await response.json();
  if (!response.ok) throw new Error(data.detail || data.error || `Request failed (${response.status})`);
  return data;
}

function notify(message, isError = true) {
  const element = document.getElementById("message");
  element.textContent = message;
  element.style.color = isError ? "var(--danger)" : "#047857";
}

async function loadDashboard() {
  try {
    const isStaff = isAdmin || isSeller;
    [products, orders] = await Promise.all([request(isStaff ? "/api/admin/products" : "/api/products"), request("/api/orders")]);
    if (isAdmin) {
      users = await request("/api/admin/users");
      renderUsers(); renderAudit();
      loadCommission(); loadCategoriesAdmin(); loadPromotions(); loadAnalytics();
    }
    if (isSeller) loadShop();
    if (isStaff) { renderProducts(); loadPayouts(); }
    renderOrders();
    const label = isAdmin ? "Active products" : "Your active products";
    const labelEl = document.querySelector('[data-label-for="stat-products"]');
    if (labelEl) labelEl.textContent = label;
    document.getElementById("stat-products").textContent = products.filter(product => product.active !== false).length;
    document.getElementById("stat-orders").textContent = orders.length;
    document.getElementById("stat-sales").textContent = `$${orders.reduce((sum, order) => sum + Number(order.final_price || 0), 0).toFixed(2)}`;
  } catch (error) {
    notify(`Dashboard could not be loaded: ${error.message}`);
  }
}

/* ---------------- Products ---------------- */

async function loadCategories() {
  try {
    categories = await request("/api/categories");
    const select = document.getElementById("product-category");
    select.innerHTML = categories.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
  } catch (error) { /* non-fatal -- the form just shows no options */ }
}

function renderProducts() {
  const body = document.getElementById("products-table");
  body.innerHTML = products.length ? products.map(product => {
    const actions = [`<button data-action="edit" data-id="${escapeHtml(product.id)}">Edit</button>`];
    actions.push(`<button data-action="reply" data-id="${escapeHtml(product.id)}">Reply to review</button>`);
    actions.push(`<button class="${product.active === false ? "" : "danger"}" data-action="pause" data-id="${escapeHtml(product.id)}">${product.active === false ? "Resume" : "Pause"}</button>`);
    actions.push(`<button class="danger" data-action="delete" data-id="${escapeHtml(product.id)}">Delete</button>`);
    if (isAdmin) {
      actions.push(product.flagged
        ? `<button data-action="unflag" data-id="${escapeHtml(product.id)}">Unflag</button>`
        : `<button class="danger" data-action="flag" data-id="${escapeHtml(product.id)}">Flag</button>`);
    }
    return `
    <tr>
      <td><img src="${escapeHtml(product.image)}" alt="" /></td>
      <td><strong>${escapeHtml(product.name)}</strong><div class="muted">${escapeHtml(product.brand)}${product.flagged ? ' <span class="flag">Flagged</span>' : ""}</div>
        ${product.flagged && product.flag_reason ? `<div class="muted">Reason: ${escapeHtml(product.flag_reason)}</div>` : ""}</td>
      <td>${escapeHtml(product.category || product.noun || "Other")}</td>
      <td>$${Number(product.list_price).toFixed(2)}</td>
      <td><span class="status ${product.active === false ? "archived" : ""}">${product.active === false ? "Paused" : "Active"}</span></td>
      <td class="actions">${actions.join(" ")}</td>
    </tr>`;
  }).join("") : `<tr><td class="empty" colspan="6">No products yet.</td></tr>`;
  body.querySelectorAll("button").forEach(button => button.addEventListener("click", () => {
    const product = products.find(item => item.id === button.dataset.id);
    const action = button.dataset.action;
    if (action === "edit") openProductForm(product);
    else if (action === "reply") replyToReview(product.id);
    else if (action === "pause") pauseProduct(product.id);
    else if (action === "delete") deleteProduct(product.id);
    else if (action === "flag") flagProduct(product.id);
    else if (action === "unflag") unflagProduct(product.id);
  }));
}

function openProductForm(product = null) {
  editingId = product ? product.id : null;
  document.getElementById("product-form").reset();
  document.getElementById("product-name").value = product ? product.name : "";
  document.getElementById("product-brand").value = product ? product.brand : "";
  if (product && product.category && !categories.includes(product.category)) {
    const opt = document.createElement("option"); opt.value = product.category; opt.textContent = product.category;
    document.getElementById("product-category").appendChild(opt);
  }
  document.getElementById("product-category").value = product ? (product.category || "") : (categories[0] || "");
  document.getElementById("product-price").value = product ? product.list_price : "";
  document.getElementById("product-image").value = product ? product.image : "";
  document.getElementById("product-description").value = product ? product.description : "";
  document.getElementById("save-product").textContent = editingId ? "Save changes" : "Create product";
  document.getElementById("product-form-wrap").classList.remove("hidden");
  document.getElementById("product-name").focus();
}

async function saveProduct(event) {
  event.preventDefault();
  const data = {
    name: document.getElementById("product-name").value.trim(),
    brand: document.getElementById("product-brand").value.trim(),
    category: document.getElementById("product-category").value.trim(),
    list_price: Number(document.getElementById("product-price").value),
    image: document.getElementById("product-image").value.trim(),
    description: document.getElementById("product-description").value.trim()
  };
  try {
    await request(editingId ? `/api/admin/products/${encodeURIComponent(editingId)}` : "/api/admin/products", {
      method: editingId ? "PUT" : "POST",
      headers: {"Content-Type":"application/json"},
      body: JSON.stringify(data)
    });
    document.getElementById("product-form-wrap").classList.add("hidden");
    notify(editingId ? "Product updated." : "Product created.", false);
    await loadDashboard();
  } catch (error) {
    notify(`Product could not be saved: ${error.message}`);
  }
}

async function pauseProduct(productId) {
  try {
    const result = await request(`/api/admin/products/${encodeURIComponent(productId)}/pause`, {method: "POST"});
    notify(result.active ? "Product resumed on the storefront." : "Product paused from the storefront.", false);
    await loadDashboard();
  } catch (error) {
    notify(`Product could not be updated: ${error.message}`);
  }
}

async function deleteProduct(productId) {
  if (!confirm("Permanently delete this product? This cannot be undone.")) return;
  try {
    await request(`/api/admin/products/${encodeURIComponent(productId)}`, {method: "DELETE"});
    notify("Product deleted.", false);
    await loadDashboard();
  } catch (error) {
    notify(`Product could not be deleted: ${error.message}`);
  }
}

async function flagProduct(productId) {
  const reason = prompt("Reason for flagging this product (it will be unpublished):");
  if (!reason) return;
  try {
    await request(`/api/admin/products/${encodeURIComponent(productId)}/flag`, {
      method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({reason})
    });
    notify("Product flagged and unpublished.", false);
    await loadDashboard();
  } catch (error) { notify(`Could not flag product: ${error.message}`); }
}

async function unflagProduct(productId) {
  try {
    await request(`/api/admin/products/${encodeURIComponent(productId)}/unflag`, {method: "POST"});
    notify("Flag cleared.", false);
    await loadDashboard();
  } catch (error) { notify(`Could not clear flag: ${error.message}`); }
}

/* ---------------- Orders ---------------- */

function renderOrders() {
  const body = document.getElementById("orders-table");
  body.innerHTML = orders.length ? [...orders].reverse().map(order => {
    const product = products.find(item => item.id === order.product_id);
    const current = statuses.includes(order.status) ? order.status : (order.status || "Processing");
    const refundCell = isAdmin
      ? `<td>${order.status === "Refunded" ? '<span class="muted">Refunded</span>' : `<button class="danger" data-refund-id="${escapeHtml(order.order_id)}">Refund</button>`}</td>`
      : "";
    return `<tr>
      <td>#${escapeHtml(order.order_id)}</td>
      <td>${escapeHtml(order.customer_name || "Demo customer")}<div class="muted">${escapeHtml(order.customer_email || "")}</div></td>
      <td>${escapeHtml(product ? product.name : order.product_id)}</td>
      <td>$${Number(order.final_price || 0).toFixed(2)}</td>
      <td>${escapeHtml(current)}</td>
      <td><select data-order-id="${escapeHtml(order.order_id)}" aria-label="Update status for order ${escapeHtml(order.order_id)}" ${order.status === "Refunded" ? "disabled" : ""}>
        ${statuses.map(status => `<option ${status === current ? "selected" : ""}>${status}</option>`).join("")}
      </select></td>
      ${refundCell}
    </tr>`;
  }).join("") : `<tr><td class="empty" colspan="7">No demo orders yet.</td></tr>`;
  body.querySelectorAll("select").forEach(select => select.addEventListener("change", () => updateStatus(select)));
  body.querySelectorAll("[data-refund-id]").forEach(btn => btn.addEventListener("click", () => refundOrder(btn.dataset.refundId)));
}

async function updateStatus(select) {
  try {
    await request(`/api/admin/orders/${encodeURIComponent(select.dataset.orderId)}`, {
      method:"PATCH",
      headers:{"Content-Type":"application/json"},
      body:JSON.stringify({status:select.value})
    });
    notify("Order status updated.", false);
    await loadDashboard();
  } catch (error) {
    notify(`Order could not be updated: ${error.message}`);
    await loadDashboard();
  }
}

async function refundOrder(orderId) {
  if (!confirm(`Refund order #${orderId}? This is an admin-only action and cannot be undone.`)) return;
  try {
    await request(`/api/admin/orders/${encodeURIComponent(orderId)}/refund`, {method: "POST"});
    notify(`Order #${orderId} refunded.`, false);
    await loadDashboard();
  } catch (error) { notify(`Could not refund order: ${error.message}`); }
}

async function replyToReview(productId) {
  const reviews = (await request(`/api/products/${encodeURIComponent(productId)}`)).reviews || [];
  const unanswered = reviews.filter(r => !r.reply);
  if (!unanswered.length) { notify("No unanswered reviews on this product.", false); return; }
  const target = unanswered[0];
  const text = prompt(`Reply to review: "${target.text}"\n\nYour reply:`);
  if (!text) return;
  try {
    await request(`/api/admin/products/${encodeURIComponent(productId)}/reviews/${encodeURIComponent(target.id)}/reply`, {
      method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({text})
    });
    notify("Reply posted.", false);
  } catch (error) { notify(`Reply could not be posted: ${error.message}`); }
}

/* ---------------- Seller: shop profile + payout history ---------------- */

async function loadShop() {
  try {
    const shop = await request("/api/admin/shop");
    document.getElementById("shop-name").value = shop.shop_name || "";
    document.getElementById("shop-description").value = shop.shop_description || "";
  } catch (error) { /* no shop set yet */ }
}

async function saveShop(event) {
  event.preventDefault();
  try {
    await request("/api/admin/shop", {
      method: "PUT", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({shop_name: document.getElementById("shop-name").value.trim(),
                             shop_description: document.getElementById("shop-description").value.trim()})
    });
    notify("Shop profile saved.", false);
  } catch (error) { notify(`Shop profile could not be saved: ${error.message}`); }
}

async function loadPayouts() {
  try {
    const stats = await request("/api/admin/seller/stats");
    document.getElementById("payout-commission-note").textContent =
      `Platform commission: ${stats.commission_pct}% · total payout so far: $${stats.payout}`;
    const body = document.getElementById("payout-table");
    body.innerHTML = stats.payout_history.length ? stats.payout_history.map(row => `<tr>
      <td>#${escapeHtml(row.order_id)}</td><td>$${Number(row.final_price || 0).toFixed(2)}</td>
      <td>$${Number(row.payout).toFixed(2)}</td><td>${escapeHtml(row.status || "")}</td></tr>`).join("")
      : `<tr><td class="empty" colspan="4">No sales yet.</td></tr>`;
  } catch (error) { /* seller stats not available (e.g. not yet approved) */ }
}

/* ---------------- Admin: seller verification/suspension ---------------- */

async function setSellerStatus(username, status) {
  try {
    await request(`/api/admin/sellers/${encodeURIComponent(username)}/status`, {
      method: "PATCH", headers: {"Content-Type": "application/json"}, body: JSON.stringify({status})
    });
    notify(`Seller ${username} is now ${status}. They must sign in again.`, false);
    await loadDashboard();
  } catch (error) { notify(`Could not update seller status: ${error.message}`); }
}

/* ---------------- Users and roles (admin only) ---------------- */

function renderUsers() {
  const body = document.getElementById("users-table");
  body.innerHTML = users.map(user => {
    const self = me && user.username === me.username;
    const sellerCell = user.role === "seller"
      ? `<select data-user="${escapeHtml(user.username)}" data-field="seller_status">
          ${["pending", "approved", "suspended"].map(s => `<option value="${s}" ${s === (user.seller_status || "approved") ? "selected" : ""}>${s}</option>`).join("")}
        </select>`
      : `<span class="muted">—</span>`;
    return `<tr>
      <td><strong>${escapeHtml(user.name)}</strong><div class="muted">@${escapeHtml(user.username)}${self ? " (you)" : ""}</div></td>
      <td>${escapeHtml(user.email)}</td>
      <td><select data-user="${escapeHtml(user.username)}" data-field="role" ${self ? "disabled" : ""}>
        ${["customer", "seller", "admin"].map(r => `<option value="${r}" ${r === user.role ? "selected" : ""}>${r}</option>`).join("")}</select></td>
      <td>${sellerCell}</td>
      <td><span class="${user.active ? "ok" : "bad"}">${user.active ? "Active" : "Disabled"}</span></td>
      <td class="muted">${escapeHtml(user.created)}</td>
      <td class="actions">${self ? "" : `<button data-user="${escapeHtml(user.username)}" data-action="toggle" class="${user.active ? "danger" : ""}">${user.active ? "Disable" : "Enable"}</button>
        <button data-user="${escapeHtml(user.username)}" data-action="reset">Reset password</button>`}</td>
    </tr>`;
  }).join("");
  body.querySelectorAll('select[data-field="role"]').forEach(sel => sel.addEventListener("change", () => updateUser(sel.dataset.user, {role: sel.value})));
  body.querySelectorAll('select[data-field="seller_status"]').forEach(sel => sel.addEventListener("change", () => setSellerStatus(sel.dataset.user, sel.value)));
  body.querySelectorAll("button").forEach(btn => btn.addEventListener("click", () => {
    const user = users.find(u => u.username === btn.dataset.user);
    if (btn.dataset.action === "toggle") updateUser(user.username, {active: !user.active});
    else {
      const pw = prompt(`New password for ${user.username} (at least 8 characters, letters and numbers):`);
      if (pw) updateUser(user.username, {password: pw});
    }
  }));
}

async function updateUser(username, change) {
  try {
    await request(`/api/admin/users/${encodeURIComponent(username)}`, {method: "PATCH", headers: {"Content-Type": "application/json"}, body: JSON.stringify(change)});
    notify(`Account ${username} updated. They must sign in again.`, false);
  } catch (error) { notify(`Account could not be updated: ${error.message}`); }
  await loadDashboard();
}

async function createUser(event) {
  event.preventDefault();
  const data = {name: document.getElementById("u-name").value.trim(), email: document.getElementById("u-email").value.trim(),
    username: document.getElementById("u-username").value.trim(), password: document.getElementById("u-password").value,
    role: document.getElementById("u-role").value};
  try {
    await request("/api/admin/users", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(data)});
    document.getElementById("user-form").reset(); document.getElementById("user-form").classList.add("hidden");
    notify(`User ${data.username} created as ${data.role}.`, false);
    await loadDashboard();
  } catch (error) { notify(`User could not be created: ${error.message}`); }
}

async function renderAudit() {
  const rows = await request("/api/admin/audit");
  document.getElementById("audit-table").innerHTML = rows.length ? rows.map(r => `<tr>
    <td class="muted">${escapeHtml(r.ts)}</td><td class="${r.ok ? "" : "bad"}">${escapeHtml(r.event)}</td>
    <td>${escapeHtml(r.user)}</td><td class="muted">${escapeHtml(r.ip)}</td><td>${escapeHtml(r.detail)}</td></tr>`).join("")
    : `<tr><td class="empty" colspan="5">No events yet.</td></tr>`;
}

/* ---------------- Admin: platform settings (categories, commission, promotions) ---------------- */

async function loadCommission() {
  try {
    const platform = await request("/api/admin/commission");
    document.getElementById("commission-input").value = platform.commission_pct;
  } catch (error) { /* ignore */ }
}

async function saveCommission() {
  try {
    const pct = Number(document.getElementById("commission-input").value);
    await request("/api/admin/commission", {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({commission_pct: pct})});
    notify("Commission rate saved.", false);
    await loadDashboard();
  } catch (error) { notify(`Could not save commission rate: ${error.message}`); }
}

async function loadCategoriesAdmin() {
  const list = document.getElementById("categories-list");
  list.innerHTML = categories.map(c =>
    `<span class="button" style="display:inline-flex;align-items:center;gap:6px;margin:0 6px 6px 0;padding:4px 8px;border:1px solid var(--border);border-radius:999px;font-size:12px">
      ${escapeHtml(c)} <button data-remove-category="${escapeHtml(c)}" style="border:none;padding:0 2px;background:none;cursor:pointer;color:var(--danger)">&times;</button>
    </span>`).join("") || `<span class="muted">No categories yet.</span>`;
  list.querySelectorAll("[data-remove-category]").forEach(btn => btn.addEventListener("click", () => removeCategory(btn.dataset.removeCategory)));
}

async function addCategoryHandler() {
  const name = document.getElementById("category-input").value.trim();
  if (!name) return;
  try {
    categories = await request("/api/admin/categories", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({name})});
    document.getElementById("category-input").value = "";
    loadCategoriesAdmin();
    const select = document.getElementById("product-category");
    select.innerHTML = categories.map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("");
    notify("Category added.", false);
  } catch (error) { notify(`Could not add category: ${error.message}`); }
}

async function removeCategory(name) {
  try {
    categories = await request(`/api/admin/categories/${encodeURIComponent(name)}`, {method: "DELETE"});
    loadCategoriesAdmin();
    notify("Category removed.", false);
  } catch (error) { notify(`Could not remove category: ${error.message}`); }
}

async function loadPromotions() {
  try {
    const promos = await request("/api/promotions");
    document.getElementById("promotions-table").innerHTML = promos.length ? promos.map(p => `<tr>
      <td>${escapeHtml(p.code)}</td><td>${p.discount_pct}%</td><td class="muted">${escapeHtml(p.created_by)}</td>
      <td><button class="danger" data-remove-promo="${p.id}">Remove</button></td></tr>`).join("")
      : `<tr><td class="empty" colspan="4">No promotions yet.</td></tr>`;
    document.querySelectorAll("[data-remove-promo]").forEach(btn => btn.addEventListener("click", () => removePromotion(btn.dataset.removePromo)));
  } catch (error) { /* ignore */ }
}

async function addPromotionHandler() {
  const code = document.getElementById("promo-code").value.trim();
  const discount_pct = Number(document.getElementById("promo-discount").value);
  if (!code || !discount_pct) return;
  try {
    await request("/api/admin/promotions", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({code, discount_pct})});
    document.getElementById("promo-code").value = ""; document.getElementById("promo-discount").value = "";
    loadPromotions();
    notify("Promotion added.", false);
  } catch (error) { notify(`Could not add promotion: ${error.message}`); }
}

async function removePromotion(id) {
  try {
    await request(`/api/admin/promotions/${encodeURIComponent(id)}`, {method: "DELETE"});
    loadPromotions();
    notify("Promotion removed.", false);
  } catch (error) { notify(`Could not remove promotion: ${error.message}`); }
}

async function loadAnalytics() {
  try {
    const a = await request("/api/admin/analytics");
    document.getElementById("analytics-stats").innerHTML = `
      <div class="stat"><div class="stat-label">Total products</div><div class="stat-value">${a.total_products}</div></div>
      <div class="stat"><div class="stat-label">Active products</div><div class="stat-value">${a.active_products}</div></div>
      <div class="stat"><div class="stat-label">Flagged products</div><div class="stat-value">${a.flagged_products}</div></div>
      <div class="stat"><div class="stat-label">Total orders</div><div class="stat-value">${a.total_orders}</div></div>
      <div class="stat"><div class="stat-label">Total revenue</div><div class="stat-value">$${a.total_revenue}</div></div>
      <div class="stat"><div class="stat-label">Sellers (approved/pending/suspended)</div><div class="stat-value">${a.sellers_by_status.approved || 0}/${a.sellers_by_status.pending || 0}/${a.sellers_by_status.suspended || 0}</div></div>`;
    const stats = await request("/api/admin/seller/stats");
    document.getElementById("by-seller-table").innerHTML = (stats.by_seller || []).map(row => `<tr>
      <td>${escapeHtml(row.seller)}</td><td>${row.products}</td><td>${row.orders}</td>
      <td>$${row.revenue}</td><td>$${row.payout}</td></tr>`).join("")
      || `<tr><td class="empty" colspan="5">No sellers yet.</td></tr>`;
  } catch (error) { /* ignore */ }
}

/* ---------------- Boot ---------------- */

async function boot() {
  me = await (await fetch("/api/auth/me", {credentials: "same-origin"})).json();
  if (!me.signed_in || !["seller", "admin"].includes(me.role)) { location.href = "/#/login?next=/admin"; return; }
  isAdmin = me.role === "admin";
  isSeller = me.role === "seller";
  document.getElementById("who-name").textContent = me.name;
  const role = document.getElementById("who-role"); role.textContent = me.role; role.classList.toggle("admin", isAdmin);

  await loadCategories();

  // Products/Orders panels (seller-or-admin) always get their handlers wired up --
  // a seller manages their own shop, just like an admin manages every shop.
  document.getElementById("new-product").addEventListener("click", () => openProductForm());
  document.getElementById("cancel-product").addEventListener("click", () => document.getElementById("product-form-wrap").classList.add("hidden"));
  document.getElementById("product-form").addEventListener("submit", saveProduct);

  if (isSeller) {
    document.querySelectorAll(".admin-only").forEach(el => el.remove());
    document.querySelectorAll(".seller-only").forEach(el => el.classList.remove("hidden"));
    document.getElementById("shop-form").addEventListener("submit", saveShop);
    document.getElementById("portal-sub").textContent = "Seller view: manage your own shop -- products, orders, payouts and reviews for the items you sell.";
    try {
      const status = await request("/api/admin/seller/status");
      if (status.seller_status !== "approved") {
        const banner = document.getElementById("status-banner");
        banner.innerHTML = `<div class="banner ${status.seller_status === "suspended" ? "bad" : "warn"}">
          Your seller account is <strong>${escapeHtml(status.seller_status)}</strong> --
          ${status.seller_status === "suspended" ? "you cannot manage your shop until an admin reinstates you."
            : "you cannot manage your shop until an admin approves it."}</div>`;
      }
    } catch (error) { /* ignore */ }
  } else {
    document.querySelectorAll(".seller-only").forEach(el => el.remove());
    document.getElementById("new-user").addEventListener("click", () => document.getElementById("user-form").classList.remove("hidden"));
    document.getElementById("cancel-user").addEventListener("click", () => document.getElementById("user-form").classList.add("hidden"));
    document.getElementById("user-form").addEventListener("submit", createUser);
    document.getElementById("refresh-audit").addEventListener("click", renderAudit);
    document.getElementById("save-commission").addEventListener("click", saveCommission);
    document.getElementById("add-category").addEventListener("click", addCategoryHandler);
    document.getElementById("add-promotion").addEventListener("click", addPromotionHandler);
  }
  document.getElementById("sign-out").addEventListener("click", async () => {
    await fetch("/api/auth/logout", {method: "POST", credentials: "same-origin"}); location.href = "/";
  });
  loadDashboard();
}

boot();
