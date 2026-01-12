import React, { useEffect, useState } from "react";
import { collection, onSnapshot } from "firebase/firestore";
import { db, REALTIME_ENABLED } from "../firebase-config";

export default function UserMenu() {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selectedSize, setSelectedSize] = useState({}); // id -> size

  // Use env if set, else fallback to current host on port 4001 (matches server .env)
  const SERVER_URL = (() => {
    const envUrl = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_SERVER_URL) ? import.meta.env.VITE_SERVER_URL : null;
    if (envUrl) return envUrl;
    try {
      const proto = window.location.protocol || 'http:';
      const host = window.location.hostname || 'localhost';
      const port = 4001;
      return `${proto}//${host}:${port}`;
    } catch (_) {
      return 'http://localhost:4001';
    }
  })();
  const HAS_SERVER_ENV = !!(typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_SERVER_URL);

  useEffect(() => {
    let alive = true;
    let unsub = null;
    let pollId = null;

    // Primary: Firestore real-time listener on 'menu' collection
    const startRealtime = () => {
      try {
        unsub = onSnapshot(
          collection(db, "menu"),
          (snap) => {
            const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
            if (alive) {
              setItems(list);
              setError("");
              setLoading(false);
            }
          },
          (err) => {
            // If Firestore listener errors (permissions/offline), fall back to HTTP
            console.warn("Menu listener error:", err?.message || err);
            if (alive) setError("Realtime menu unavailable. Loading via API...");
            // Trigger fallback fetch below
            fallbackLoad();
          }
        );
      } catch (_) {
        // If Firestore is not initialized or another unexpected issue, fallback
        fallbackLoad();
      }
    };

    if (!REALTIME_ENABLED) {
      // Only attempt API fallback when explicit server URL is set
      if (HAS_SERVER_ENV) {
        fallbackLoad();
        pollId = setInterval(fallbackLoad, 5000);
      } else {
        setLoading(false);
        setError("Server API not configured; realtime disabled.");
      }
    } else {
      startRealtime();
    }

    // Fallback: one-time fetch from server API
    async function fallbackLoad() {
      if (!HAS_SERVER_ENV) return;
      try {
        const res = await fetch(`${SERVER_URL}/api/menu`);
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || `Load menu failed (status ${res.status})`);
        if (alive) {
          setItems(Array.isArray(json) ? json : []);
          setError("");
        }
      } catch (e) {
        if (alive) setError(e?.message || String(e));
      } finally {
        if (alive) setLoading(false);
      }
    }

    return () => { alive = false; if (unsub) unsub(); if (pollId) clearInterval(pollId); };
  }, [SERVER_URL]);

  const handleSizeClick = (id, size) => {
    setSelectedSize((prev) => ({ ...prev, [id]: size }));
  };

  const renderPrice = (item) => {
    const size = selectedSize[item.id];
    const sizes = item?.sizes && typeof item.sizes === 'object' ? item.sizes : null;
    if (size && sizes && sizes[size] != null) {
      return `₱${Number(sizes[size]).toFixed(2)}`;
    }
    if (item?.price != null) {
      return `₱${Number(item.price).toFixed(2)}`;
    }
    if (sizes) {
      const keys = Object.keys(sizes);
      if (keys.length > 0) {
        const cheapest = keys.sort((a, b) => Number(sizes[a]) - Number(sizes[b]))[0];
        return `₱${Number(sizes[cheapest]).toFixed(2)}`;
      }
    }
    return "Price unavailable";
  };

  const sizeButtons = (item) => {
    const sizes = item?.sizes && typeof item.sizes === 'object' ? item.sizes : null;
    if (!sizes) return null;
    const preferred = ["8oz", "16oz"].filter((sz) => sizes[sz] != null);
    const keys = preferred.length > 0 ? preferred : Object.keys(sizes);
    if (keys.length === 0) return null;
    return (
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        {keys.map((sz) => (
          <button
            key={sz}
            type="button"
            onClick={() => handleSizeClick(item.id, sz)}
            className={`btn btn-outline btn-sm ${selectedSize[item.id] === sz ? 'active' : ''}`}
          >
            {sz} • ₱{Number(sizes[sz]).toFixed(2)}
          </button>
        ))}
      </div>
    );
  };

  return (
    <div className="dashboard">
      <h2 className="dashboard-title">Menu (User)</h2>
      {error && (
        <div className="alert alert-error" style={{ marginBottom: 12 }}>
          {error}
        </div>
      )}
      <div className="card" style={{ padding: 0 }}>
        {loading ? (
          <div>Loading...</div>
        ) : items.length === 0 ? (
          <div>No items.</div>
        ) : (
          items.map((item) => (
            <div key={item.id} className="product-item">
              {item.imageUrl ? (
                <img src={item.imageUrl} alt={item.name} className="thumb" />
              ) : (
                <div className="thumb thumb-empty" />
              )}
              <div className="product-meta">
                <div className="product-name">{item.name}</div>
                <div className="product-category">{item.category || 'Uncategorized'}</div>
                <div style={{ marginTop: 6 }}>{sizeButtons(item)}</div>
                {typeof item.stock === 'number' && (
                  <div style={{ marginTop: 6, fontWeight: 600, color: item.stock <= 5 ? '#b91c1c' : '#374151' }}>
                    {item.stock <= 5 ? `Only ${item.stock} left!` : `Stock: ${item.stock}`}
                  </div>
                )}
              </div>
              <div className="row-actions">
                <div className="price-tag">Price: {renderPrice(item)}</div>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}