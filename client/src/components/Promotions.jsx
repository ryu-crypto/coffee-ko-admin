import React, { useEffect, useMemo, useState } from "react";
import { collection, addDoc, onSnapshot, doc, updateDoc, deleteDoc, setDoc } from "firebase/firestore";
import { db, auth, REALTIME_ENABLED } from "../firebase-config";
const SERVER_URL = import.meta.env.VITE_SERVER_URL || "http://localhost:4001";

export default function Promotions() {
  const [offers, setOffers] = useState([]);
  const [products, setProducts] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [productSearch, setProductSearch] = useState("");
  const [showRecommendedOnly, setShowRecommendedOnly] = useState(true); // default: show only recommended
  const [productsCollapsed, setProductsCollapsed] = useState(true); // default: hide the long list
  const [categoryFilter, setCategoryFilter] = useState("");
  const [groupByCategory, setGroupByCategory] = useState(true); // default: group by name+category

  // Form state for Special Offer
  const [offerTitle, setOfferTitle] = useState("");
  const [offerDesc, setOfferDesc] = useState("");
  const [offerPercent, setOfferPercent] = useState("");
  const [offerCategory, setOfferCategory] = useState("");

  // Auth guard simplified: allow any logged-in user for writes
  const ensureAuth = async () => {
    const user = auth.currentUser;
    if (!user) {
      setError("Kailangan munang mag-login.");
      return null;
    }
    return user;
  };

  // Real-time listeners gated behind auth, with server fallback
  useEffect(() => {
    let unsubOffers = null;
    let unsubProducts = null;
    let authUnsub = null;

    const loadFromServer = async () => {
      try {
        setLoading(true);
        setError("");
        const [offersRes, productsRes] = await Promise.all([
          fetch(`${SERVER_URL}/api/offers`).catch(() => null),
          fetch(`${SERVER_URL}/api/menu`).catch(() => null),
        ]);
        if (offersRes && offersRes.ok) {
          const offersJson = await offersRes.json();
          const list = (Array.isArray(offersJson) ? offersJson : []).map((o) => ({ id: o.id || o._id || String(Math.random()), ...o }));
          list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
          setOffers(list);
        } else {
          setOffers([]);
        }
        if (productsRes && productsRes.ok) {
          const productsJson = await productsRes.json();
          const list = (Array.isArray(productsJson) ? productsJson : []).map((p) => ({ id: p.id || p._id || String(Math.random()), ...p }));
          list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
          setProducts(list);
        } else {
          setProducts([]);
        }
      } catch (err) {
        console.warn("Server fallback failed:", err?.message || err);
        setError("Failed to load data from server.");
        setOffers([]);
        setProducts([]);
      } finally {
        setLoading(false);
      }
    };

    const startRealtime = () => {
      if (!REALTIME_ENABLED) { loadFromServer(); return; }
      try {
        unsubOffers = onSnapshot(collection(db, "special_offers"), (snap) => {
          const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
          list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
          setOffers(list);
        }, (err) => {
          console.error("Offers listener error:", err);
          setError(`Failed to load offers: ${err?.code || ''} ${err?.message || ''}`);
          // Fallback to server if Firestore denies access
          loadFromServer();
        });
      } catch (err) {
        console.error("Offers listener setup error:", err);
        setError(`Failed to load offers: ${err?.code || ''} ${err?.message || ''}`);
        // Fallback to server if listener setup fails
        loadFromServer();
      }
      try {
        unsubProducts = onSnapshot(collection(db, "products"), (snap) => {
          const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
          list.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
          setProducts(list);
          setLoading(false);
        }, (err) => {
          console.error("Products listener error:", err);
          setError(`Failed to load products: ${err?.code || ''} ${err?.message || ''}`);
          setLoading(false);
        });
      } catch (err) {
        console.error("Products listener setup error:", err);
        setError(`Failed to load products: ${err?.code || ''} ${err?.message || ''}`);
        setLoading(false);
      }
    };

    // initial
    if (auth.currentUser) {
      startRealtime();
    } else {
      loadFromServer();
    }

    authUnsub = auth.onAuthStateChanged((u) => {
      // cleanup
      try { if (unsubOffers) unsubOffers(); } catch (_) {}
      try { if (unsubProducts) unsubProducts(); } catch (_) {}
      unsubOffers = null;
      unsubProducts = null;
      setOffers([]);
      setProducts([]);
      setError("");
      setLoading(true);
      // switch
      if (u) {
        startRealtime();
      } else {
        loadFromServer();
      }
    });

    return () => {
      try { if (unsubOffers) unsubOffers(); } catch (_) {}
      try { if (unsubProducts) unsubProducts(); } catch (_) {}
      if (authUnsub) authUnsub();
    };
  }, []);

  const addOffer = async () => {
    const title = offerTitle.trim();
    const desc = offerDesc.trim();
    const pct = offerPercent !== "" ? Number(offerPercent) : undefined;
    const cat = offerCategory.trim() || undefined;
    if (!title) return alert("Lagyan ng title ang offer.");
    try {
      const user = await ensureAuth();
      if (!user) return;
      const payload = { title, description: desc || undefined, active: true };
      if (typeof pct === "number" && Number.isFinite(pct)) {
        payload.percent = Math.max(1, Math.min(90, Math.round(pct)));
      }
      if (cat) payload.category = cat;
      const resp = await fetch(`${SERVER_URL}/api/offers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error || `Add failed (status ${resp.status})`);
      setOfferTitle("");
      setOfferDesc("");
      setOfferPercent("");
      setOfferCategory("");
    } catch (err) {
      console.error(err);
      setError(`Failed to add offer: ${err?.message || String(err)}`);
    }
  };

  const toggleOffer = async (offer) => {
    try {
      const user = await ensureAuth();
      if (!user) return;
      const resp = await fetch(`${SERVER_URL}/api/offers/${offer.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active: !offer.active }),
      });
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error || `Update failed (status ${resp.status})`);
    } catch (err) {
      console.error(err);
      setError("Failed to update offer.");
    }
  };

  const deleteOffer = async (offer) => {
    if (!window.confirm(`Delete offer: ${offer.title}?`)) return;
    try {
      const user = await ensureAuth();
      if (!user) return;
      const resp = await fetch(`${SERVER_URL}/api/offers/${offer.id}`, { method: "DELETE" });
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error || `Delete failed (status ${resp.status})`);
    } catch (err) {
      console.error(err);
      setError("Failed to delete offer.");
    }
  };

  const seedSampleOffers = async () => {
    try {
      const user = await ensureAuth();
      if (!user) return;
      const resp = await fetch(`${SERVER_URL}/api/offers/seed`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error || `Seed failed (status ${resp.status})`);
    } catch (err) {
      console.error(err);
      setError(`Failed to seed offers: ${err?.message || String(err)}`);
    }
  };

  const recommendedCount = useMemo(() => (products || []).filter((p) => !!p.recommended).length, [products]);
  // Helper: extract prices from a product (supports base price and sizes)
  const getProductPrices = (p) => {
    try {
      const prices = [];
      if (typeof p.price === 'number') prices.push(Number(p.price));
      const sizes = p.sizes || {};
      for (const k of Object.keys(sizes)) {
        const v = sizes[k];
        if (typeof v === 'number') prices.push(Number(v));
      }
      if (p.price8oz != null) prices.push(Number(p.price8oz));
      if (p.price16oz != null) prices.push(Number(p.price16oz));
      return prices.filter((n) => Number.isFinite(n));
    } catch (_) {
      return [];
    }
  };

  // Aggregation supports two modes: by name-only or by name+category
  const aggregatedProducts = useMemo(() => {
    const normalize = (s) => String(s || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .trim();

    const map = new Map();
    for (const p of (products || [])) {
      const nameRaw = String(p.name || "").trim();
      const catRaw = (p.category != null ? String(p.category) : 'Uncategorized').trim() || 'Uncategorized';
      const key = groupByCategory ? `${normalize(nameRaw)}|${normalize(catRaw)}` : normalize(nameRaw);
      const entry = map.get(key) || {
        key,
        name: nameRaw,
        category: groupByCategory ? catRaw : undefined,
        ids: [],
        items: [],
        stockTotal: 0,
        recommended: false,
        categories: new Set(),
        priceMin: undefined,
        priceMax: undefined,
      };
      entry.ids.push(p.id);
      entry.items.push({ id: p.id, category: catRaw, recommended: !!p.recommended, stock: Number(p.stock || 0), prices: getProductPrices(p) });
      entry.stockTotal += Number(p.stock || 0);
      entry.recommended = entry.recommended || !!p.recommended;
      entry.categories.add(catRaw);
      const prices = getProductPrices(p);
      for (const val of prices) {
        entry.priceMin = entry.priceMin == null ? val : Math.min(entry.priceMin, val);
        entry.priceMax = entry.priceMax == null ? val : Math.max(entry.priceMax, val);
      }
      map.set(key, entry);
    }
    return Array.from(map.values())
      .map((e) => ({ ...e, categorySummary: Array.from(e.categories).join(", ") }))
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  }, [products, groupByCategory]);

  const filteredProducts = useMemo(() => {
    const q = productSearch.trim().toLowerCase();
    return (aggregatedProducts || [])
      .filter((p) => (showRecommendedOnly ? !!p.recommended : true))
      .filter((p) => (q ? String(p.name || '').toLowerCase().includes(q) : true))
      .filter((p) => {
        if (!categoryFilter) return true;
        if (groupByCategory) return String(p.category || '').trim() === categoryFilter.trim();
        return p.categories && p.categories.has(categoryFilter.trim());
      });
  }, [aggregatedProducts, productSearch, showRecommendedOnly, categoryFilter, groupByCategory]);

  const isListVisible = useMemo(() => {
    // Show the list when: user wants to see it, or they are searching, or they opted to view recommended only
    return !productsCollapsed || productSearch.trim().length > 0 || showRecommendedOnly;
  }, [productsCollapsed, productSearch, showRecommendedOnly]);

  // Toggle recommended for a grouped item (applies to all duplicates by name+category)
  const toggleRecommended = async (group) => {
    const next = !group.recommended;
    try {
      const user = await ensureAuth();
      if (!user) return;
      let ids = Array.isArray(group.ids) ? group.ids : [];
      // If a category is selected and we're not grouping by category, scope updates to that category
      if (categoryFilter && Array.isArray(group.items) && !groupByCategory) {
        ids = group.items.filter((it) => String(it.category || '').trim() === categoryFilter.trim()).map((it) => it.id);
      }
      // Update each product id via backend (ensures consistency across rules)
      for (const id of ids) {
        try {
          const resp = await fetch(`${SERVER_URL}/api/products/${id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ recommended: next }),
          });
          // best-effort local mirrors
          try { await updateDoc(doc(db, "products", id), { recommended: next }); } catch (_) {}
          try { await setDoc(doc(db, "menu", id), { recommended: next }, { merge: true }); } catch (_) {}
        } catch (_) {}
      }
    } catch (err) {
      console.error(err);
      setError("Failed to update recommended flag.");
    }
  };

  // (Removed) deduplicateProducts UI per request

  return (
    <div className="dashboard promotions-page">
      <h2 className="dashboard-title">Promotions</h2>
      {error && <p style={{ color: "red" }}>{error}</p>}
      {loading && <p>Loading...</p>}

      {/* KPI cards removed per request for a cleaner page */}

      <div className="settings-grid promo-grid">
        {/* Special Offers Management */}
        <section className="settings-card promo-card">
          <h3>Special Offers</h3>
          <div className="input-row" style={{ marginBottom: 8 }}>
            <button type="button" className="btn btn-secondary" onClick={seedSampleOffers}>
              Seed sample offers
            </button>
          </div>
          <div className="input-row" style={{ marginBottom: 12 }}>
            <input
              type="text"
              className="input"
              placeholder="Offer title"
              value={offerTitle}
              onChange={(e) => setOfferTitle(e.target.value)}
            />
            <input
              type="text"
              className="input"
              placeholder="Description"
              value={offerDesc}
              onChange={(e) => setOfferDesc(e.target.value)}
            />
            <input
              type="number"
              className="input"
              placeholder="Percent (e.g., 20)"
              value={offerPercent}
              onChange={(e) => setOfferPercent(e.target.value)}
              min={1}
              max={90}
              style={{ width: 140 }}
            />
            <select
              className="input"
              value={offerCategory}
              onChange={(e) => setOfferCategory(e.target.value)}
              style={{ minWidth: 200 }}
            >
              <option value="">Select category (optional)</option>
              {Array.from(new Set((products || []).map((p) => String(p.category || '').trim()).filter(Boolean)))
                .sort((a,b) => a.localeCompare(b))
                .map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
            </select>
            <button className="btn btn-coffee" type="button" onClick={addOffer}>Add</button>
          </div>

          <div className="settings-list">
            {(offers || []).length === 0 ? (
              <div className="settings-list-item">No offers yet.</div>
            ) : (
              (offers || []).map((offer) => (
                <div key={offer.id} className="settings-list-item" style={{ justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ display: "flex", flexDirection: "column" }}>
                    <span style={{ fontWeight: 600 }}>{offer.title}</span>
                    {offer.description && <span style={{ color: "#666" }}>{offer.description}</span>}
                    {(offer.category || offer.percent) && (
                      <span style={{ fontSize: 12, color: "#374151" }}>
                        {offer.category ? `Category: ${offer.category}` : ''}
                        {offer.category && offer.percent ? ' · ' : ''}
                        {offer.percent ? `Discount: ${offer.percent}%` : ''}
                      </span>
                    )}
                    <span style={{ fontSize: 12, color: offer.active ? "#2563eb" : "#9ca3af" }}>
                      {offer.active ? "Active" : "Inactive"}
                    </span>
                  </div>
                  <div className="settings-actions">
                    <button className="btn btn-secondary" type="button" onClick={() => toggleOffer(offer)}>
                      {offer.active ? "Deactivate" : "Activate"}
                    </button>
                    <button className="btn btn-danger" type="button" onClick={() => deleteOffer(offer)}>Delete</button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        {/* Recommended Products */}
        <section className="settings-card promo-card">
          <h3>Recommended Products</h3>
          <div className="promo-toolbar input-row" style={{ marginBottom: 12, gap: 8 }}>
            <input
              type="text"
              className="input"
              placeholder="Search"
              value={productSearch}
              onChange={(e) => setProductSearch(e.target.value)}
              style={{ flex: 1, minWidth: 220 }}
            />
            <select
              className="input"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value)}
              style={{ minWidth: 220 }}
            >
              <option value="">All categories</option>
              {Array.from(new Set((products || []).map((p) => String(p.category || '').trim()).filter(Boolean)))
                .sort((a,b) => a.localeCompare(b))
                .map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
            </select>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 14 }}>
              <input type="checkbox" checked={showRecommendedOnly} onChange={(e) => setShowRecommendedOnly(e.target.checked)} />
              Recommended only
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 14 }}>
              <input type="checkbox" checked={groupByCategory} onChange={(e) => setGroupByCategory(e.target.checked)} />
              Group by category
            </label>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => setProductsCollapsed((v) => !v)}
            >
              {productsCollapsed ? "Show list" : "Hide list"}
            </button>
          </div>
          {isListVisible && (
            <div className="settings-list">
              {filteredProducts.map((g) => (
                <div key={g.key} className="settings-list-item" style={{ justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                    <input
                      type="checkbox"
                      checked={!!g.recommended}
                      onChange={() => toggleRecommended(g)}
                    />
                    <span>{g.name}</span>
                    <span style={{ color: "#888" }}>({g.stockTotal})</span>
                    {groupByCategory ? (
                      <span style={{ color: "#9CA3AF", fontSize: 12 }}>· {g.category}</span>
                    ) : (
                      g.categorySummary && <span style={{ color: "#9CA3AF", fontSize: 12 }}>· {g.categorySummary}</span>
                    )}
                    {(g.priceMin != null || g.priceMax != null) && (
                      <span style={{ marginLeft: 8, color: "#2563eb", fontSize: 12, fontWeight: 600 }}>
                        {g.priceMin != null && g.priceMax != null && g.priceMin !== g.priceMax
                          ? `₱${g.priceMin.toFixed(2)}–₱${g.priceMax.toFixed(2)}`
                          : `₱${(g.priceMin ?? g.priceMax)?.toFixed(2)}`}
                      </span>
                    )}
                  </div>
                </div>
              ))}
              {/* no empty-state text per request */}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}