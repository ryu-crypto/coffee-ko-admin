import React, { useState, useEffect, useMemo } from "react";
import { collection, onSnapshot, deleteField } from "firebase/firestore";
import { db, auth, REALTIME_ENABLED } from "../firebase-config";
import { ChevronDown, ChevronRight, Pencil, Trash2 } from "lucide-react";
import { storage } from "../firebase-config";
import { ref as storageRef, uploadBytesResumable, getDownloadURL } from "firebase/storage";

// Limit listener error logs (max 5)
let __menuListenErrorCount = 0;

export default function Menu() {
  const [products, setProducts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const [name, setName] = useState("");
  // Stock field removed from UI/state
  const [editingId, setEditingId] = useState(null);
  const [category, setCategory] = useState("");
  const [search, setSearch] = useState("");
  const [filterCategory, setFilterCategory] = useState("");
  const [collapsed, setCollapsed] = useState({});
  // Size pricing fields
  const [price8oz, setPrice8oz] = useState("");
  const [price16oz, setPrice16oz] = useState("");
  const [price, setPrice] = useState("");
  // Image upload state
  const [imageFile, setImageFile] = useState(null);
  const [imageUrl, setImageUrl] = useState(""); // existing or newly uploaded
  const [imagePreview, setImagePreview] = useState("");
  const [uploadingImage, setUploadingImage] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);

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
  // (Removed) Seeding data and quick actions retired

  // 🔹 Real-time listener (gated by auth), with server fallback when disabled
  useEffect(() => {
    let unsub = null;
    let pollId = null;
    const loadFromServer = async () => {
      if (!HAS_SERVER_ENV) { setLoading(false); return; }
      try {
        const res = await fetch(`${SERVER_URL}/api/menu`).catch(() => null);
        if (res && res.ok) {
          const json = await res.json();
          setProducts(Array.isArray(json) ? json.map((p) => ({ id: p.id || p._id || String(Math.random()), ...p })) : []);
        } else {
          setProducts([]);
        }
      } catch (_) {
        setProducts([]);
      } finally {
        setLoading(false);
      }
    };
    const startListener = () => {
      if (unsub) { unsub(); unsub = null; }
      if (!REALTIME_ENABLED) { 
        if (HAS_SERVER_ENV) { loadFromServer(); pollId = setInterval(loadFromServer, 5000); }
        else { setLoading(false); }
        return; 
      }
      unsub = onSnapshot(
        collection(db, "products"),
        (snapshot) => {
          setProducts(snapshot.docs.map((d) => ({ id: d.id, ...d.data() })));
          setLoading(false);
        },
        (err) => {
          if (__menuListenErrorCount < 5) {
            console.warn("Products listener error:", err?.message || err);
            __menuListenErrorCount++;
          }
          setError(`Failed to load products: ${err?.code || ''} ${err?.message || ''}`);
          setLoading(false);
        }
      );
    };
    // Start only when user is authenticated
    if (auth.currentUser) startListener();
    const authUnsub = auth.onAuthStateChanged((u) => {
      if (u) {
        startListener();
      } else {
        if (unsub) { unsub(); unsub = null; }
        setLoading(false);
      }
    });
    return () => { if (unsub) unsub(); if (authUnsub) authUnsub(); if (pollId) clearInterval(pollId); };
  }, []);

  // 🔹 Group products by category for the sections below
  const CATEGORY_ORDER = [
    "Espresso Blends",
    "Fruit Tea",
    "Frappes",
    "Choco Hot",
    "Matcha Series",
    "Milk Series",
    "Rice Meals",
    "Snacks",
    "Combo Drink + Snack",
    "Uncategorized",
  ];

  const grouped = useMemo(() => {
    const map = new Map();
    const norm = (v) => (v && String(v).trim()) || "Uncategorized";
    products
      .filter((p) =>
        filterCategory ? norm(p.category) === filterCategory : true
      )
      .forEach((p) => {
        const key = norm(p.category);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(p);
      });

    // Sort categories according to CATEGORY_ORDER; unknowns append alphabetically
    const keys = Array.from(map.keys());
    const known = keys.filter((k) => CATEGORY_ORDER.includes(k)).sort((a, b) => CATEGORY_ORDER.indexOf(a) - CATEGORY_ORDER.indexOf(b));
    const unknown = keys.filter((k) => !CATEGORY_ORDER.includes(k)).sort((a, b) => a.localeCompare(b));
    const ordered = [...known, ...unknown];
    return ordered.map((k) => ({ category: k, items: map.get(k) }));
  }, [products, filterCategory]);

  // Collapse all categories by default when groups are computed
  useEffect(() => {
    setCollapsed((prev) => {
      const next = { ...prev };
      grouped.forEach(({ category }) => {
        if (next[category] === undefined) next[category] = true;
      });
      return next;
    });
  }, [grouped]);

  const toggleCategory = (cat) => {
    setCollapsed((prev) => ({ ...prev, [cat]: !prev[cat] }));
  };

  const setAllCollapsed = (value) => {
    setCollapsed(() => {
      const next = {};
      grouped.forEach(({ category }) => {
        next[category] = value;
      });
      return next;
    });
  };

  const ensureAuth = async () => {
    const user = auth.currentUser;
    if (!user) {
      setError("Kailangan munang mag-login.");
      return null;
    }
    return user;
  };

  const handleImageChange = async (e) => {
    const file = e.target.files && e.target.files[0] ? e.target.files[0] : null;
    setImageFile(file);
    if (file) {
      const tempUrl = URL.createObjectURL(file);
      setImagePreview(tempUrl);
      try {
        setUploadingImage(true);
        setUploadProgress(0);
        const processed = await compressImage(file, 900, 0.8);
        const remoteUrl = await uploadImageWithProgress(processed, (pct) => setUploadProgress(pct));
        setImageUrl(remoteUrl);
        setImagePreview(remoteUrl);
        if (tempUrl && tempUrl.startsWith("blob:")) URL.revokeObjectURL(tempUrl);
        setUploadingImage(false);
        setUploadProgress(100);
      } catch (err) {
        console.error("Image pre-upload failed:", err);
        setError(`Image upload failed: ${err?.message || String(err)}`);
        setUploadingImage(false);
      }
    } else {
      setImagePreview("");
      setImageUrl("");
    }
  };

  // 🔹 Add or update product
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!name) return alert("Enter product name");
    const isEditing = Boolean(editingId);
    const common = { name };
  
    const updateData = { ...common };
    const createData = { ...common };
    // Default stock to 0 on create to satisfy backend without exposing in UI
    if (!isEditing) {
      createData.stock = 0;
    }
    if (isEditing) {
      if (category && category.trim()) updateData.category = category.trim();
      if (price !== "" && !Number.isNaN(parseFloat(price))) updateData.price = parseFloat(price);
      if (price8oz !== "" && !Number.isNaN(parseFloat(price8oz))) updateData.price8oz = parseFloat(price8oz);
      if (price16oz !== "" && !Number.isNaN(parseFloat(price16oz))) updateData.price16oz = parseFloat(price16oz);
    } else {
      if (category && category.trim()) createData.category = category.trim();
      if (price !== "" && !Number.isNaN(parseFloat(price))) createData.price = parseFloat(price);
      if (price8oz !== "" && !Number.isNaN(parseFloat(price8oz))) createData.price8oz = parseFloat(price8oz);
      if (price16oz !== "" && !Number.isNaN(parseFloat(price16oz))) createData.price16oz = parseFloat(price16oz);
    }
  
    try {
      const user = await ensureAuth();
      if (!user) return;
  
      // Ensure imageUrl is ready before saving so users see it immediately
      let finalImageUrl = imageUrl;
      if (imageFile && !finalImageUrl) {
        try {
          setUploadingImage(true);
          setUploadProgress(0);
          const processed = await compressImage(imageFile, 900, 0.8);
          finalImageUrl = await uploadImageWithProgress(processed, (pct) => setUploadProgress(pct));
          setUploadingImage(false);
          setUploadProgress(100);
        } catch (err) {
          console.error("Image upload during submit failed:", err);
          setError(`Image upload failed: ${err?.message || String(err)}`);
          setUploadingImage(false);
          return;
        }
      }
      if (finalImageUrl) {
        if (isEditing) updateData.imageUrl = finalImageUrl;
        else createData.imageUrl = finalImageUrl;
      }
  
      let newId = null;
      if (isEditing) {
        const payload = { ...updateData };
        if (!category || !category.trim()) payload.categoryDelete = true;
        const resp = await fetch(`${SERVER_URL}/api/products/${editingId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const json = await resp.json();
        if (!resp.ok) throw new Error(json.error || `Update failed (status ${resp.status})`);
        newId = editingId;
      } else {
        const payload = { ...createData };
        const resp = await fetch(`${SERVER_URL}/api/products`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const json = await resp.json();
        if (!resp.ok) throw new Error(json.error || `Create failed (status ${resp.status})`);
        newId = json.id || null;
      }
  
      // Optimistic local update (with final imageUrl)
      if (newId) {
        setProducts((prev) => {
          const next = [...prev];
          const idx = next.findIndex((p) => p.id === newId);
          const base = isEditing ? updateData : createData;
          const merged = { id: newId, ...base };
          if (isEditing) {
            if (!category || !category.trim()) delete merged.category;
          }
          if (idx >= 0) next[idx] = { ...next[idx], ...merged };
          else next.unshift(merged);
          return next;
        });
      }
  
      // Reset form (stock removed)
      setName(""); setEditingId(null);
      setCategory("");
      setPrice("");
      setPrice8oz(""); setPrice16oz("");
      setImageFile(null); setImageUrl(""); setImagePreview("");
      setError("");
  
    } catch (err) {
      console.error(err);
      setError(`Failed to save product: ${err?.message || String(err)}`);
    }
  };

  const handleEdit = (product) => {
    setEditingId(product.id);
    setName(product.name);
    setCategory(product.category || "");
    setPrice(product.price != null ? String(product.price) : "");
    setPrice8oz(product?.sizes?.["8oz"] != null ? String(product.sizes["8oz"]) : "");
    setPrice16oz(product?.sizes?.["16oz"] != null ? String(product.sizes["16oz"]) : "");
    setImageUrl(product.imageUrl || "");
    setImagePreview(product.imageUrl || "");
    setImageFile(null);
  };

  const handleDelete = async (id) => {
    if (!window.confirm("Delete this product?")) return;
    try {
      const user = await ensureAuth();
      if (!user) {
        setError("Admin authentication required. Please log in.");
        return;
      }
      const resp = await fetch(`${SERVER_URL}/api/products/${id}`, {
        method: "DELETE",
        mode: 'cors',
      });
      const json = await resp.json();
      if (!resp.ok) throw new Error(json.error || `Delete failed (status ${resp.status})`);
      // Optimistic local removal
      setProducts((prev) => prev.filter((p) => p.id !== id));
    } catch (err) {
      console.error(err);
      setError(`Failed to delete product: ${err?.message || String(err)}`);
    }
  };

  const handleDeleteCategory = async (cat) => {
    if (!cat) return;
    const confirmed = window.confirm(`Delete the entire category '${cat}' and all its products?`);
    if (!confirmed) return;
    try {
      const user = await ensureAuth();
      if (!user) {
        setError("Admin authentication required. Please log in.");
        return;
      }
      const resp = await fetch(`${SERVER_URL}/api/categories/${encodeURIComponent(cat)}`, {
        method: 'DELETE',
        mode: 'cors',
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(json.error || `Delete category failed (status ${resp.status})`);
      // Optimistic local removal of items in the category
      setProducts((prev) => prev.filter((p) => ((p.category && String(p.category).trim()) || 'Uncategorized') !== cat));
      setError("");
    } catch (err) {
      console.error(err);
      setError(`Failed to delete category: ${err?.message || String(err)}`);
    }
  };

  return (
    <div className="menu-admin">
      <h2 className="dashboard-title">Menu (Admin)</h2>
      {error && <div className="alert alert-error">{error}</div>}
      <form onSubmit={handleSubmit} className="menu-form card" style={{ marginBottom: 16 }}>
        <div className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))' }}>
          <input className="input" type="text" placeholder="Product name" value={name} onChange={(e) => setName(e.target.value)} />
          {/* Stock field removed */}
          <input className="input" type="text" placeholder="Category" value={category} onChange={(e) => setCategory(e.target.value)} />
          <input className="input" type="number" placeholder="Price" value={price} onChange={(e) => setPrice(e.target.value)} />
          <input className="input" type="number" placeholder="Price 8oz" value={price8oz} onChange={(e) => setPrice8oz(e.target.value)} />
          <input className="input" type="number" placeholder="Price 16oz" value={price16oz} onChange={(e) => setPrice16oz(e.target.value)} />
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            <label style={{ fontSize: 12 }}>Product Image</label>
            <input type="file" accept="image/*" onChange={handleImageChange} />
            {/* Hide verbose upload status to keep flow instant */}
            {/* uploadingImage && <span style={{ fontSize: 12 }}>Uploading image... {uploadProgress}%</span> */}
            {imagePreview && (
              <img src={imagePreview} alt="preview" style={{ width: 80, height: 80, objectFit: 'cover', borderRadius: 6, marginTop: 6 }} />
            )}
          </div>
          <button type="submit" className="btn btn-primary">{editingId ? "Update" : "Add"} Product</button>
        </div>
      </form>

      {/* Controls to expand/collapse categories */}
      <div className="toolbar" style={{ marginBottom: 8 }}>
        <div className="toolbar-left">
          <span className="text-accent" style={{ fontWeight: 700 }}>Categories</span>
        </div>
        <div className="toolbar-right">
          <button type="button" className="btn btn-outline btn-sm" onClick={() => setAllCollapsed(false)}>Expand All</button>
          <button type="button" className="btn btn-outline btn-sm" onClick={() => setAllCollapsed(true)}>Collapse All</button>
        </div>
      </div>

      {/* Category sections (auto-grouped after add/update) */}
      <div className="card" style={{ padding: 0 }}>
        {loading ? (
          <div>Loading menu...</div>
        ) : grouped.length === 0 ? (
          <div>No products.</div>
        ) : (
          grouped.map(({ category: cat, items }) => (
            <div key={cat} style={{ borderTop: '1px solid #e5e7eb' }}>
              <div
                className="category-header"
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 12px', background: '#f9fafb' }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button className="btn btn-ghost btn-sm" onClick={() => toggleCategory(cat)} aria-label={collapsed[cat] ? `Expand ${cat}` : `Collapse ${cat}`}>
                    {collapsed[cat] ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
                  </button>
                  <strong>{cat}</strong>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span className="badge-count">{items.length} item(s)</span>
                  <button className="btn btn-danger btn-sm btn-icon" onClick={() => handleDeleteCategory(cat)}>
                    <Trash2 size={16} /> Delete Category
                  </button>
                </div>
              </div>

              {!collapsed[cat] && (
                <div>
                  {items.map((p) => (
                    <div key={p.id} className="product-item">
                      {p.imageUrl ? (
                        <img src={p.imageUrl} alt={p.name} className="thumb" />
                      ) : (
                        <div className="thumb thumb-empty" />
                      )}
                      <div className="product-meta">
                        <div className="product-name">{p.name}</div>
                        <div className="product-category">{p.category || 'Uncategorized'}</div>
                      </div>
                      <div className="row-actions">
                        <button className="btn btn-outline btn-sm btn-icon" onClick={() => handleEdit(p)}><Pencil size={16} /> Edit</button>
                        <button className="btn btn-danger btn-sm btn-icon" onClick={() => handleDelete(p.id)}><Trash2 size={16} /> Delete</button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

// Compress image client-side to speed up uploads
const compressImage = (file, maxWidth = 900, quality = 0.8) => {
  return new Promise((resolve) => {
    try {
      const reader = new FileReader();
      reader.onload = (ev) => {
        const img = new Image();
        img.onload = () => {
          const ratio = Math.min(1, maxWidth / img.width);
          const canvas = document.createElement("canvas");
          canvas.width = Math.round(img.width * ratio);
          canvas.height = Math.round(img.height * ratio);
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((blob) => {
            if (blob && blob.size < file.size) {
              const outFile = new File([blob], file.name.replace(/\.[^/.]+$/, ".jpg"), { type: blob.type || "image/jpeg" });
              resolve(outFile);
            } else {
              resolve(file);
            }
          }, "image/jpeg", quality);
        };
        img.onerror = () => resolve(file);
        img.src = ev.target.result;
      };
      reader.onerror = () => resolve(file);
      reader.readAsDataURL(file);
    } catch (err) {
      resolve(file);
    }
  });
};

// Replace top-level upload helper to avoid using component state directly
const uploadImageWithProgress = (file, onProgress) => {
  return new Promise((resolve, reject) => {
    try {
      const ext = (file.name && file.name.includes(".")) ? file.name.split(".").pop() : "jpg";
      const path = `menu/${Date.now()}_${Math.random().toString(36).slice(2)}.${ext}`;
      const ref = storageRef(storage, path);
      const task = uploadBytesResumable(ref, file);
      task.on(
        "state_changed",
        (snapshot) => {
          const pct = Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100);
          if (typeof onProgress === "function") onProgress(pct);
        },
        (error) => {
          reject(error);
        },
        async () => {
          try {
            const url = await getDownloadURL(task.snapshot.ref);
            resolve(url);
          } catch (err) {
            reject(err);
          }
        }
      );
    } catch (err) {
      reject(err);
    }
  });
};
