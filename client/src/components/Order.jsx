import React, { useState, useEffect } from "react";
import { io } from "socket.io-client";
import { onSnapshot, collection, doc, updateDoc, deleteDoc, addDoc, query, where, getDocs, setDoc, increment, collectionGroup } from "firebase/firestore";
import { db, auth, REALTIME_ENABLED } from "../firebase-config";

// Limit listener error logs (max 5)
let __ordersListenErrorCount = 0;

const COLLECTION_PATH = "orders";
const COLLECTION_ALIASES = ["orders", "Orders"]; // support lowercase/uppercase naming
const USERS_COLLECTION = "users"; // Firestore collection where user docs are stored (doc.id === uid)

export default function Order() {
  const [orders, setOrders] = useState([]);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("pending"); // all | pending | completed | cancelled
  const [sortDir, setSortDir] = useState("desc"); // asc | desc
  const [timeframe, setTimeframe] = useState("all"); // today | week | month | all
  const [deductionPopup, setDeductionPopup] = useState({ open: false, items: [], orderId: null, serverDeducted: false });
  const [emailToUid, setEmailToUid] = useState({}); // Map email -> uid from Firestore users collection
  const [usersUidToName, setUsersUidToName] = useState({}); // Map uid -> name from Firestore users
  const [usersEmailToName, setUsersEmailToName] = useState({}); // Map email -> name from Firestore users
  const [authUidToName, setAuthUidToName] = useState({}); // Map uid -> displayName from backend
  const [authEmailToName, setAuthEmailToName] = useState({}); // Map email -> displayName from backend
  const [customersEmailToName, setCustomersEmailToName] = useState({}); // Map email -> customer name from Firestore customers
  const [customersUidToName, setCustomersUidToName] = useState({}); // Map uid/doc.id -> customer name from Firestore customers
  const [authUidToEmail, setAuthUidToEmail] = useState({}); // Map uid -> email from backend
  const [bulkBusy, setBulkBusy] = useState(false); // Bulk action in progress
  const [latestMobile, setLatestMobile] = useState(null); // Last payload from mobile app via socket
  // Load cached orders so they persist across tab switches
  useEffect(() => {
    try {
      const saved = localStorage.getItem('ordersCache');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) setOrders(parsed);
      }
    } catch (_) {}
  }, []);

  useEffect(() => {
    // When Firestore real-time is disabled, keep locally cached orders.
    // Do not clear; rely on localStorage + socket events to persist.
    if (!REALTIME_ENABLED) {
      return;
    }
    let unsubs = [];
    const byPath = new Map();
    const toDateSafe = (t) => {
      try {
        if (!t) return 0;
        if (typeof t === "string") return new Date(t).getTime();
        if (typeof t === "number") return t;
        if (t && typeof t.toDate === "function") return t.toDate().getTime();
        return new Date(t).getTime();
      } catch { return 0; }
    };
    const emitCombined = () => {
      // Combine and de-duplicate by logical order id, preferring root collection docs
      const all = Array.from(byPath.values());

      // Sort first to get a stable order; newer first by default
      all.sort((a, b) => {
        const va = toDateSafe(a.created_at || a.createdAt || a.timestamp || a.completed_at);
        const vb = toDateSafe(b.created_at || b.createdAt || b.timestamp || b.completed_at);
        return sortDir === "asc" ? va - vb : vb - va;
      });

      const byId = new Map();
      for (const o of all) {
        const key = String(o.id || "").trim();
        if (!key) {
          // If no id, include as-is (defensive fallback)
          byId.set(`${Math.random()}:${Date.now()}`, o);
          continue;
        }
        const existing = byId.get(key);
        if (!existing) {
          byId.set(key, o);
        } else {
          // Prefer root docs over mirrors under users/{uid}/orders
          const isCandRoot = !o.__derivedUid && typeof o.__derivedUid === "string" ? o.__derivedUid.length === 0 : !o.__derivedUid;
          const isExRoot = !existing.__derivedUid && typeof existing.__derivedUid === "string" ? existing.__derivedUid.length === 0 : !existing.__derivedUid;

          // Also prefer lowercase collection path /orders/ over /Orders/ when both are root
          const candPath = String(o.__path || "");
          const exPath = String(existing.__path || "");
          const candLower = candPath.includes("/orders/");
          const exLower = exPath.includes("/orders/");

          let winner = existing;
          if (isCandRoot && !isExRoot) {
            winner = o;
          } else if (!isCandRoot && isExRoot) {
            winner = existing;
          } else if (isCandRoot && isExRoot) {
            // Both root: prefer lowercase collection variant
            if (candLower && !exLower) winner = o;
            else if (!candLower && exLower) winner = existing;
          }
          byId.set(key, winner);
        }
      }

      setOrders(Array.from(byId.values()));
      try { localStorage.setItem('ordersCache', JSON.stringify(Array.from(byId.values()))); } catch (_) {}
    };

    const startListeners = () => {
      // Listen via collectionGroup only to avoid duplicate targets and internal assertion errors
      const refs = [
        collectionGroup(db, COLLECTION_ALIASES[0]),
        collectionGroup(db, COLLECTION_ALIASES[1])
      ];
      refs.forEach((ref) => {
        const unsub = onSnapshot(
          ref,
          (snapshot) => {
            snapshot.docChanges().forEach((change) => {
              const path = change.doc.ref.path;
              if (change.type === "removed") {
                byPath.delete(path);
              } else {
                let derivedUid = "";
                try {
                  const parentCollection = change.doc.ref.parent; // orders collection
                  const parentDoc = parentCollection && parentCollection.parent ? parentCollection.parent : null; // users/{uid} or customers/{uid}
                  if (parentDoc && parentDoc.id) derivedUid = String(parentDoc.id);
                } catch (_) {}
                byPath.set(path, { id: change.doc.id, ref: change.doc.ref, __path: path, __derivedUid: derivedUid, ...change.doc.data() });
              }
            });
            emitCombined();
          },
          (err) => {
            if (__ordersListenErrorCount < 5) {
              console.warn("Orders listener error:", err?.message || err);
              __ordersListenErrorCount++;
            }
          }
        );
        unsubs.push(unsub);
      });
    };

    if (auth.currentUser) startListeners();
    const authUnsub = auth.onAuthStateChanged((u) => {
      // Tear down existing listeners before re-subscribing
      unsubs.forEach((fn) => fn());
      unsubs = [];
      byPath.clear();
      setOrders([]);
      // Small delay to avoid Firestore watch stream assertion during rapid re-susbcribe
      if (u) setTimeout(() => startListeners(), 25);
    });

    return () => {
      unsubs.forEach((fn) => fn());
      if (authUnsub) authUnsub();
    };
  }, []);

  // Listen to Firestore users collection to map emails to UIDs and resolve names
  useEffect(() => {
    // Gate real-time listeners behind flag; use server data loaded above when disabled
    if (!auth.currentUser) return;
    if (!REALTIME_ENABLED) {
      setEmailToUid((prev) => prev || {});
      setUsersUidToName((prev) => prev || {});
      setUsersEmailToName((prev) => prev || {});
      return;
    }
    let unsub = null;
    const start = () => {
      try {
        unsub = onSnapshot(
          collection(db, USERS_COLLECTION),
          (snapshot) => {
            const emailToUidMap = {};
            const byUidName = {};
            const byEmailName = {};
            snapshot.docs.forEach((d) => {
              const data = d.data() || {};
              const email = String(data.email || "").trim().toLowerCase();
              const uidField = String(data.uid || "").trim();
              if (email) emailToUidMap[email] = uidField || d.id; // prefer explicit uid field if present

              // Prefer fullName first, then other common fields
              const nameCandidate = [
                data.fullName,
                data.name,
                data.displayName,
                [data.firstName, data.lastName].filter(Boolean).join(" "),
                [data.firstname, data.lastname].filter(Boolean).join(" "),
              ].map((v) => String(v || "").trim()).find((v) => v.length > 0) || "";

              if (nameCandidate) {
                byUidName[d.id] = nameCandidate;
                if (uidField) byUidName[uidField] = nameCandidate;
                if (email) byEmailName[email] = nameCandidate;
              }
            });
            setEmailToUid(emailToUidMap);
            setUsersUidToName(byUidName);
            setUsersEmailToName(byEmailName);
          },
          (err) => {
            console.warn("Users collection listen error:", err?.message || err);
            setEmailToUid({});
            setUsersUidToName({});
            setUsersEmailToName({});
          }
        );
      } catch (e) {
        console.warn("Users collection setup failed:", e?.message || e);
      }
    };
    start();
    const authUnsub = auth.onAuthStateChanged((u) => {
      if (unsub) { try { unsub(); } catch (_) {} unsub = null; }
      setEmailToUid({});
      setUsersUidToName({});
      setUsersEmailToName({});
      if (u && REALTIME_ENABLED) start();
    });
    return () => { if (unsub) { try { unsub(); } catch (_) {} } if (authUnsub) authUnsub(); };
  }, []);

  // Fetch Firebase Auth users list from backend to resolve display names
  useEffect(() => {
    const SERVER_URL = (() => {
      const envUrl = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_SERVER_URL) ? import.meta.env.VITE_SERVER_URL : null;
      if (envUrl) return envUrl;
      try {
        const proto = window.location.protocol || 'http:';
        const host = window.location.hostname || 'localhost';
        const port = 4000;
        return `${proto}//${host}:${port}`;
      } catch (_) {
        return 'http://localhost:4000';
      }
    })();
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(`${SERVER_URL}/api/auth-users`);
        if (!res.ok) return;
        const list = await res.json();
        const byUid = {};
        const byEmail = {};
        const uidToEmail = {};
        (Array.isArray(list) ? list : []).forEach((u) => {
          const name = String(u.displayName || "").trim();
          const email = String(u.email || "").trim().toLowerCase();
          if (u.uid && name) byUid[u.uid] = name;
          if (email && name) byEmail[email] = name;
          if (u.uid) uidToEmail[u.uid] = email;
        });
        if (alive) {
          setAuthUidToName(byUid);
          setAuthEmailToName(byEmail);
          setAuthUidToEmail(uidToEmail);
        }
      } catch (_) {}
    };
    load();
    return () => { alive = false; };
  }, []);

  // Fetch Firestore users from backend to resolve full names by uid/email (server-side privileged)
  useEffect(() => {
    const SERVER_URL = (() => {
      const envUrl = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_SERVER_URL) ? import.meta.env.VITE_SERVER_URL : null;
      if (envUrl) return envUrl;
      try {
        const proto = window.location.protocol || 'http:';
        const host = window.location.hostname || 'localhost';
        const port = 4000;
        return `${proto}//${host}:${port}`;
      } catch (_) {
        return 'http://localhost:4000';
      }
    })();
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(`${SERVER_URL}/api/users`);
        if (!res.ok) return;
        const list = await res.json();
        const byUid = {};
        const byEmail = {};
        const emailUid = {};
        (Array.isArray(list) ? list : []).forEach((u) => {
          const name = String(u.name || "").trim();
          const email = String(u.email || "").trim().toLowerCase();
          const uid = String(u.uid || "").trim();
          if (uid && name) byUid[uid] = name;
          if (email && name) byEmail[email] = name;
          if (email && uid) emailUid[email] = uid;
        });
        if (alive) {
          // Merge with existing maps, preferring server names (fullName) where available
          setUsersUidToName((prev) => ({ ...prev, ...byUid }));
          setUsersEmailToName((prev) => ({ ...prev, ...byEmail }));
          setEmailToUid((prev) => ({ ...prev, ...emailUid }));
        }
      } catch (_) {}
    };
    load();
    return () => { alive = false; };
  }, []);

  // Fetch Firestore customers from backend to augment fallback mapping (when client rules restrict reads)
  useEffect(() => {
    const SERVER_URL = (() => {
      const envUrl = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_SERVER_URL) ? import.meta.env.VITE_SERVER_URL : null;
      if (envUrl) return envUrl;
      try {
        const proto = window.location.protocol || 'http:';
        const host = window.location.hostname || 'localhost';
        const port = 4000;
        return `${proto}//${host}:${port}`;
      } catch (_) {
        return 'http://localhost:4000';
      }
    })();
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(`${SERVER_URL}/api/customers`);
        if (!res.ok) return;
        const list = await res.json();
        const byUid = {};
        const byEmail = {};
        (Array.isArray(list) ? list : []).forEach((c) => {
          const name = String(c.name || "").trim();
          const email = String(c.email || "").trim().toLowerCase();
          const uid = String(c.uid || "").trim();
          if (uid && name) byUid[uid] = name;
          if (email && name) byEmail[email] = name;
        });
        if (alive) {
          setCustomersUidToName((prev) => ({ ...prev, ...byUid }));
          setCustomersEmailToName((prev) => ({ ...prev, ...byEmail }));
        }
      } catch (_) {}
    };
    load();
    return () => { alive = false; };
  }, []);

  // Listen to Firestore customers collection for email/uid -> name mapping
  useEffect(() => {
    // Gate real-time listeners; use server fallback above when disabled
    if (!auth.currentUser) return;
    if (!REALTIME_ENABLED) {
      setCustomersEmailToName((prev) => prev || {});
      setCustomersUidToName((prev) => prev || {});
      return;
    }
    let unsub = null;
    const start = () => {
      try {
        unsub = onSnapshot(
          collection(db, "customers"),
          (snapshot) => {
            const byEmail = {};
            const byUid = {};
            snapshot.docs.forEach((d) => {
              const data = d.data() || {};
              const email = String(data.email || "").trim().toLowerCase();
              const name = String(data.name || "").trim();
              if (email && name) byEmail[email] = name;
              const uidCandidate = String(data.uid || d.id || "").trim();
              if (uidCandidate && name) byUid[uidCandidate] = name;
            });
            setCustomersEmailToName(byEmail);
            setCustomersUidToName(byUid);
          },
          (err) => {
            console.warn("Customers collection listen error:", err?.message || err);
            setCustomersEmailToName({});
            setCustomersUidToName({});
          }
        );
      } catch (e) {
        console.warn("Customers collection setup failed:", e?.message || e);
      }
    };
    start();
    const authUnsub = auth.onAuthStateChanged((u) => {
      if (unsub) { try { unsub(); } catch (_) {} unsub = null; }
      setCustomersEmailToName({});
      setCustomersUidToName({});
      if (u && REALTIME_ENABLED) start();
    });
    return () => { if (unsub) { try { unsub(); } catch (_) {} } if (authUnsub) authUnsub(); };
  }, []);

  const bestEffortDecrementForOrder = async (order) => {
    try {
      const items = Array.isArray(order.items) ? order.items : [];
      for (const it of items) {
        const name = (it.name || (it.product && it.product.name) || "").trim();
        const qty = Number(it.quantity || 1);
        if (!name || qty <= 0) continue;
        try {
          const qRef = query(collection(db, "products"), where("name", "==", name));
          const snap = await getDocs(qRef);
          if (!snap.empty) {
            for (const d of snap.docs) {
              const current = Number((d.data() || {}).stock || 0);
              const newStock = Math.max(0, current - qty);
              try {
                await updateDoc(d.ref, { stock: newStock });
              } catch (err1) {
                await setDoc(d.ref, { stock: newStock }, { merge: true });
              }
            }
          }
        } catch (err) {
          console.error("Firestore decrement failed for", name, err);
        }
        // Skip mirroring products into ingredients localStorage to avoid mixing schemas
      }
    } catch (e) {
      console.error("bestEffortDecrementForOrder error:", e);
    }
  };

  // ===== Ingredient deduction (client-side fallback) =====
  // Normalization aligned with Inventory.jsx
  const normName = (s) => {
    try {
      return String(s || "")
        .toLowerCase()
        .replace(/\b(\d+)\s*oz\b/g, "")
        .replace(/\b(hot|iced|cold)\b/g, "")
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
    } catch (_) { return String(s || "").toLowerCase(); }
  };

  const sim = (a, b) => {
    const aT = normName(a).split(/\s+/).filter(Boolean);
    const bT = normName(b).split(/\s+/).filter(Boolean);
    const setA = new Set(aT);
    const setB = new Set(bT);
    let inter = 0;
    setA.forEach((t) => { if (setB.has(t)) inter++; });
    const union = new Set([...setA, ...setB]).size || 1;
    return inter / union;
  };

  const findBestItemIndex = (targetName, items) => {
    const nTarget = normName(targetName);
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const nItem = normName(it?.name || "");
      if (!nItem) continue;
      if (nTarget === nItem) return i;
    }
    return -1;
  };

  // Canonical aliasing for common ingredients
  const canonicalize = (raw) => {
    const t = normName(raw);
    if (/\bespresso\b/.test(t)) return normName("Espresso beans / ground coffee");
    if ((/\bmilk\b/.test(t) || /\bfresh\s*milk\b/.test(t)) && !/\bfoam\b/.test(t)) return normName("Fresh milk (full cream or whole milk)");
    if (/\bfoam\b/.test(t)) return normName("Milk foam");
    if (/\bcaramel\b/.test(t)) return normName("Caramel syrup / sauce");
    if (/\bvanilla\b/.test(t)) return normName("Vanilla syrup");
    if (/\bhazelnut\b/.test(t)) return normName("Hazelnut syrup");
    if (/(chocolate|cocoa)/.test(t)) return normName("Chocolate syrup / cocoa powder");
    if (/\bwater\b/.test(t)) return normName("Water");
    if (/\btea\b/.test(t)) return normName("Brewed black tea");
    if (/\bgreen\s*tea\b/.test(t)) return normName("Brewed green tea");
    return t;
  };

  // Derive basic recipe portions by product name (covers common drinks) — includes ml/g/pcs
  const deriveRecipeForProductName = (rawName) => {
    const name = String(rawName || "").trim();
    const t = normName(name);
    const list = [];
    const push = (nm, unit, amount) => list.push({ name: nm, unit, amount });

    // Espresso & coffee
    if (/\bespresso\b/.test(t)) push("Espresso beans / ground coffee", "g", 18);
    if (/\bamericano\b/.test(t)) { push("Espresso beans / ground coffee", "g", 18); push("Water", "ml", 180); }
    if (/\blatte\b/.test(t)) { push("Espresso beans / ground coffee", "g", 18); push("Fresh milk (full cream or whole milk)", "ml", 180); push("Milk foam", "ml", 30); }
    if (/\bmocha\b/.test(t)) { push("Espresso beans / ground coffee", "g", 18); push("Fresh milk (full cream or whole milk)", "ml", 180); push("Chocolate syrup / cocoa powder", "ml", 30); }
    if (/\bcappuccino\b/.test(t)) { push("Espresso beans / ground coffee", "g", 18); push("Fresh milk (full cream or whole milk)", "ml", 120); push("Milk foam", "ml", 60); }
    if (/\bflat\s*white\b/.test(t)) { push("Espresso beans / ground coffee", "g", 18); push("Fresh milk (full cream or whole milk)", "ml", 150); }
    if (/\bcaramel\b/.test(t)) push("Caramel syrup / sauce", "ml", 15);
    if (/\bvanilla\b/.test(t)) push("Vanilla syrup", "ml", 15);
    if (/\bhazelnut\b/.test(t)) push("Hazelnut syrup", "ml", 15);
    if (list.length === 0 && /\bcoffee|espresso\b/.test(t)) push("Espresso beans / ground coffee", "g", 18);

    // Matcha & milk
    if (/\bmatcha\b/.test(t)) { push("Matcha powder", "g", 3); push("Fresh milk", "ml", 180); push("Ice cubes", "pcs", 6); push("Sugar syrup", "ml", 15); }

    // Fruit tea & non-coffee bases
    if (/\bfruit\s*tea\b/.test(t) || /\btea\b/.test(t)) {
      if (/\bgreen\s*tea\b/.test(t)) push("Brewed green tea", "ml", 200); else push("Brewed black tea", "ml", 200);
      push("Sugar syrup", "ml", 15); push("Ice cubes", "pcs", 6); push("Water", "ml", 50);
    }
    if (/\bpeach\b/.test(t)) push("Peach syrup", "ml", 20);
    if (/\blychee\b/.test(t)) push("Lychee syrup", "ml", 20);
    if (/\bgreen\s*apple\b/.test(t)) push("Green apple syrup", "ml", 20);
    if (/\bblueberry\b/.test(t)) push("Blueberry syrup", "ml", 20);
    if (/\bstrawberry\b/.test(t)) push("Strawberry syrup", "ml", 20);

    // Frappe / blended
    if (/\bfrappe\b|\bblend(ed)?\b/.test(t)) {
      push("Crushed ice", "pcs", 6);
      push("Fresh milk / cream base", "ml", 150);
      push("Sugar syrup / sweetener", "ml", 15);
      push("Whipped cream", "ml", 30);
    }

    // Sandwiches / snacks (basic)
    if (/\bsandwich\b|\bhotdog\b|\bhungarian\b/.test(t)) {
      push("Sandwich bun / hotdog bun", "pcs", 1);
      if (/\bhotdog\b/.test(t)) push("Hotdog", "pcs", 1);
      if (/\bhungarian\b/.test(t)) push("Hungarian sausage", "pcs", 1);
      push("Lettuce", "g", 20); push("Ketchup", "ml", 10); push("Mayonnaise", "ml", 10);
    }

    // Deduplicate and sum
    const byKey = new Map();
    for (const ing of list) {
      const key = canonicalize(ing.name);
      const prev = byKey.get(key);
      if (prev) byKey.set(key, { name: prev.name, unit: ing.unit || prev.unit, amount: Number(prev.amount || 0) + Number(ing.amount || 0) });
      else byKey.set(key, { name: ing.name, unit: ing.unit, amount: Number(ing.amount || 0) });
    }
    return Array.from(byKey.values());
  };

  const consumeIngredientsForOrderClient = async (order, opts = {}) => {
    try {
      const writeRemote = opts && typeof opts.writeRemote === 'boolean' ? opts.writeRemote : true;
      // Extra safety: only allow client-side deduction when explicitly handling a completed order
      const newStatusOpt = String(opts?.newStatus || '').toLowerCase();
      const enableClientDeduct = !!opts?.enableClientDeduct;
      if (!enableClientDeduct) {
        // Hard-disable client-side consumption unless explicitly enabled
        return [];
      }
      if (newStatusOpt && newStatusOpt !== 'completed') {
        return [];
      }
      const getName = (it) => {
        return String(
          it?.name ?? it?.productName ?? it?.title ?? it?.ingredient ??
          (it?.product && (it.product.name ?? it.product.title)) ?? ""
        ).trim();
      };
      // Robustly gather line items from multiple possible shapes
      const pools = [];
      const candidates = [
        order?.items,
        order?.order?.items,
        order?.order?.order?.items,
        order?.products,
        order?.line_items,
      ];
      for (const arr of candidates) {
        if (Array.isArray(arr)) pools.push(...arr);
      }
      const orderItems = pools;
      // Load current ingredient inventory
      const local = (() => {
        try { return JSON.parse(localStorage.getItem('inventoryV2Items') || '[]'); } catch (_) { return []; }
      })();
      let updated = Array.isArray(local) ? [...local] : [];
      // Fallback to Firestore if local cache is empty
      if (updated.length === 0) {
        try {
          const snap = await getDocs(collection(db, 'inventory'));
          updated = (snap?.docs || []).map((d) => {
            const data = d.data() || {};
            return {
              id: d.id,
              name: String(data.name || '').trim(),
              stock: Number(data.stock || 0),
              unit: String(data.unit || ''),
              threshold: Number(data.threshold || 0),
            };
          }).filter((x) => x.name);
        } catch (_) {}
      }
      if (!Array.isArray(updated) || updated.length === 0) return []; // nothing to deduct

      const invNameSet = new Set(updated.map((it) => normName(it?.name || "")));

      // First pass: direct deduction for product/ingredient names that exactly match inventory
      for (const it of orderItems) {
        const qty = Number(it?.count ?? it?.quantity ?? 1);
        const pname = getName(it);
        if (!pname) continue;
        const idx = findBestItemIndex(pname, updated);
        if (idx >= 0) {
          const curStock = Number(updated[idx].stock || 0);
          const newStock = Math.max(0, curStock - qty);
          updated[idx] = { ...updated[idx], stock: newStock };
          if (writeRemote) {
            const id = String(updated[idx].id || '').trim();
            const isLocalOnly = id.startsWith('local_');
            if (id && !isLocalOnly) {
              try { await setDoc(doc(db, 'inventory', id), { stock: newStock }, { merge: true }); } catch (_) {}
            }
          }
        }
      }

      // Build aggregate ingredient requirements across items
      const agg = {};
      for (const it of orderItems) {
        const qty = Number(it?.count ?? it?.quantity ?? 1);
        const pname = getName(it);
        // Skip recipe derivation for items directly matching inventory
        if (invNameSet.has(normName(pname))) continue;
        const recipe = deriveRecipeForProductName(pname);
        for (const ing of recipe) {
          const unit = String(ing.unit || '').toLowerCase();
          if (unit !== 'ml' && unit !== 'g' && unit !== 'pcs') continue;
          const key = canonicalize(ing.name);
          agg[key] = (agg[key] || { name: ing.name, unit: ing.unit, amount: 0 });
          agg[key].amount = Number(agg[key].amount || 0) + (Number(ing.amount || 0) * qty);
        }
      }

      // Apply deductions to local list and Firestore (absolute stock)
      for (const entry of Object.values(agg)) {
        const unit = String(entry.unit || '').toLowerCase();
        if (unit !== 'ml' && unit !== 'g' && unit !== 'pcs') continue;
        const ingName = entry.name;
        const qty = Number(entry.amount || 0);
        const idx = findBestItemIndex(ingName, updated);
        if (idx >= 0) {
          const curStock = Number(updated[idx].stock || 0);
          const newStock = Math.max(0, curStock - qty);
          updated[idx] = { ...updated[idx], stock: newStock };
          // Persist to Firestore when item has a remote id (not local-only)
          if (writeRemote) {
            const id = String(updated[idx].id || '').trim();
            const isLocalOnly = id.startsWith('local_');
            if (id && !isLocalOnly) {
              try {
                await setDoc(doc(db, 'inventory', id), { stock: newStock }, { merge: true });
              } catch (_) { /* ignore permission errors */ }
            }
          }
        }
      }
      try {
        localStorage.setItem('inventoryV2Items', JSON.stringify(updated));
        // Mark consumption flag only during completed-order flow
        if (enableClientDeduct && (!newStatusOpt || newStatusOpt === 'completed')) {
          localStorage.setItem('inventoryHasConsumption', 'true');
        }
        // Notify other components (Inventory) to reload from localStorage immediately
        try {
          window.dispatchEvent(new CustomEvent('inventoryV2:items-updated', { detail: { source: 'order-completed' } }));
          window.dispatchEvent(new CustomEvent('inventoryV2:items-reload'));
        } catch (_) {}
      } catch (_) {}
      // Return aggregated ingredient summary for UI pop-up
      return Object.values(agg);
    } catch (e) {
      console.warn('Ingredient deduction failed:', e?.message || e);
      return [];
    }
  };

  const updateStatus = async (id, newStatus) => {
    try {
      const order = orders.find((o) => o.id === id);
      const ref = order?.ref || doc(db, COLLECTION_PATH, id);
      const markLocal = (fields) => {
        try {
          setOrders((prev) => {
            const next = prev.map((o) => (String(o.id) === String(id) ? { ...o, ...fields } : o));
            try { localStorage.setItem('ordersCache', JSON.stringify(next)); } catch (_) {}
            return next;
          });
        } catch (_) {}
      };
      // For 'completed', let the server endpoint set the status to ensure
      // transition gating and single-source-of-truth for deductions.
      if (newStatus !== "completed") {
        const iso = new Date().toISOString();
        // Optimistic local update for immediate UI feedback
        markLocal({ status: newStatus, updated_at: iso });
        try {
          await updateDoc(ref, { status: newStatus, updated_at: iso });
        } catch (_) { /* ignore Firestore permission/network errors */ }
      }

      // If order is completed, compute and save totals on the order document
      if (newStatus === "completed") {
        if (order) {
          const alreadyCompleted = String(order.status || "").toLowerCase() === "completed";
          const total =
            Number(order.total_price ?? 0) ||
            (order.items?.reduce((sum, item) => {
              const price = Number(item.price ?? item.unit_price ?? (item.product?.price ?? 0));
              const qty = Number(item.quantity || 1);
              return sum + price * qty;
            }, 0) || 0);

          // Attempt server-side completion FIRST so the backend verifies
          // the transition and performs deductions atomically.
          let serverCompleted = false;
          let serverDeducted = false;
          const iso = new Date().toISOString();
          // Optimistic local update so the button click reflects immediately
          markLocal({ status: 'completed', updated_at: iso, completed_at: iso, total_price: total });
          try {
            const SERVER_URL = getServerUrl4001();
            const resp = await fetch(`${SERVER_URL}/api/orders/${id}/complete`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({}),
              mode: 'cors',
            });
            serverCompleted = resp && resp.ok;
            try {
              const data = await resp.json();
              serverDeducted = !!(data?.ingredientsDeducted || data?.ingredients_deducted);
            } catch (_) {
              // ignore JSON parse errors
            }
          } catch (_) {
            // Network error; order totals update still proceeds
          }

          // Save total and completion timestamp
          try {
            await updateDoc(ref, {
              status: 'completed',
              updated_at: iso,
              total_price: total,
              completed_at: iso,
            });
          } catch (_) { /* ignore Firestore permission/network errors */ }
          // Fallback: perform client-side deductions if server did not deduct ingredients
          let usedIngredients = [];
          try {
            // Client-side fallback disabled by default; only runs if explicitly enabled
            usedIngredients = await consumeIngredientsForOrderClient(order, { writeRemote: !serverDeducted, newStatus: 'completed', enableClientDeduct: false });
          } catch (_) { usedIngredients = []; }
          // Notify inventory listeners to reload
          try {
            if (serverDeducted || (Array.isArray(usedIngredients) && usedIngredients.length > 0)) {
              localStorage.setItem('inventoryHasConsumption', 'true');
            }
          } catch (_) {}
          try { window.dispatchEvent(new Event('inventoryV2:items-reload')); } catch (_) {}
          // Show pop-up summary of ingredients used
          try {
            const list = Array.isArray(usedIngredients) ? usedIngredients : [];
            setDeductionPopup({ open: true, items: list, orderId: id, serverDeducted });
          } catch (_) {}
        }
      }

      // If order is cancelled, mark timestamp
      if (newStatus === "cancelled") {
        const iso = new Date().toISOString();
        // Optimistic local update
        markLocal({ status: 'cancelled', updated_at: iso, cancelled_at: iso });
        try {
          await updateDoc(ref, {
            cancelled_at: iso,
          });
        } catch (_) {}
        // Request server-side stock reversion
        try {
          const SERVER_URL = getServerUrl4001();
          await fetch(`${SERVER_URL}/api/orders/${id}/cancel`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
            mode: 'cors',
          });
        } catch (_) { /* ignore network errors; UI will still show Firestore updates */ }
      }
      // If order is refunded, mark timestamp and revert stock
      if (newStatus === "refunded") {
        const iso = new Date().toISOString();
        markLocal({ status: 'refunded', updated_at: iso, refunded_at: iso });
        try {
          await updateDoc(ref, {
            refunded_at: iso,
          });
        } catch (_) {}
        try {
          const SERVER_URL = getServerUrl4001();
          await fetch(`${SERVER_URL}/api/orders/${id}/refund`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
            mode: 'cors',
          });
        } catch (_) {}
      }
    } catch (err) {
      console.error("Error updating status:", err);
    }
  };

  const handleCancel = async (id) => {
    if (window.confirm("Cancel this order?")) {
      await updateStatus(id, "cancelled");
    }
  };

  const bulkCancelPending = async () => {
    const targets = orders.filter((o) => isPendingStatus(o));
    if (targets.length === 0) return;
    if (!window.confirm(`Cancel ${targets.length} pending orders?`)) return;
    setBulkBusy(true);
    try {
      for (const o of targets) {
        await updateStatus(o.id, "cancelled");
      }
    } finally {
      setBulkBusy(false);
    }
  };

  const bulkCompletePending = async () => {
    const targets = orders.filter((o) => isPendingStatus(o));
    if (targets.length === 0) return;
    if (!window.confirm(`Mark ${targets.length} pending orders as completed?`)) return;
    setBulkBusy(true);
    try {
      for (const o of targets) {
        await updateStatus(o.id, "completed");
      }
    } finally {
      setBulkBusy(false);
    }
  };

  // Helpers: get robust timestamp for an order (created/placed/completed)
  const dateMs = (t) => {
    try {
      if (!t) return 0;
      if (typeof t === "string") return new Date(t).getTime();
      if (typeof t === "number") return t;
      if (t && typeof t.toDate === "function") return t.toDate().getTime();
      return new Date(t).getTime();
    } catch { return 0; }
  };

  const getOrderDateMs = (o) =>
    dateMs(o.created_at || o.createdAt || o.timestamp || o.placed_at || o.completed_at);

  const isPendingStatus = (o) => {
    const s = String(o.status ?? "").toLowerCase();
    return s === "pending" || s === "";
  };

  // Resolve backend URL (port 4001) for inventory/ingredients operations
  const getServerUrl4001 = () => {
    try {
      const envUrl = (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_SERVER_URL) ? import.meta.env.VITE_SERVER_URL : null;
      if (envUrl) return envUrl;
      const proto = (typeof window !== 'undefined' && window.location && window.location.protocol) ? window.location.protocol : 'http:';
      const host = (typeof window !== 'undefined' && window.location && window.location.hostname) ? window.location.hostname : 'localhost';
      return `${proto}//${host}:4001`;
    } catch (_) {
      return 'http://localhost:4001';
    }
  };

  // Subscribe to server socket for immediate new-order events (dedup with Firestore)
  useEffect(() => {
    let socket;
    try {
      const url = getServerUrl4001();
      socket = io(url, { transports: ['websocket', 'polling'], timeout: 2500 });
      socket.on('new-order', (payload) => {
        try {
          const id = String(payload?.id || payload?.orderId || '').trim() || String(Date.now());
          const order = { id, ...payload };
          // Capture latest raw payload for banner display
          try { setLatestMobile(payload || null); } catch (_) {}
          setOrders((prev) => {
            const map = new Map(prev.map((o) => [String(o.id || ''), o]));
            const existing = map.get(id);
            if (existing) map.set(id, { ...existing, ...order });
            else map.set(id, order);
            const next = Array.from(map.values());
            try { localStorage.setItem('ordersCache', JSON.stringify(next)); } catch (_) {}
            return next;
          });
        } catch (_) {}
      });
    } catch (_) {}
    return () => { try { if (socket) socket.disconnect(); } catch (_) {} };
  }, []);
  // Client-side auto-deduct fallback is OFF by default to prevent unintended deductions.
  // Only enable if explicitly opted-in via env/localStorage.
  const isClientAutoDeductEnabled = (() => {
    const isOn = (s) => {
      const v = String(s || '').trim().toLowerCase();
      return v === '1' || v === 'true' || v === 'yes' || v === 'on';
    };
    try {
      const env = (typeof import.meta !== 'undefined' && import.meta.env) ? import.meta.env : {};
      if (isOn(env.VITE_CLIENT_AUTO_DEDUCT) || isOn(env.VITE_INGREDIENTS_AUTO_DEDUCT)) return true;
      try {
        const lsVals = [
          localStorage.getItem('clientAutoDeduct'),
          localStorage.getItem('enableAutoDeduct'),
          localStorage.getItem('autoDeduct'),
        ].filter((x) => x !== null);
        if (lsVals.some(isOn)) return true;
      } catch (_) {}
      return false;
    } catch (_) {
      return false;
    }
  })();
  // Resolve item display name robustly from various possible fields
  const resolveItemName = (it) => {
    try {
      const candidates = [
        it?.name,
        it?.product?.name,
        it?.title,
        it?.itemName,
        it?.productName,
        it?.menuName,
        it?.label,
        it?.drink,
        it?.item,
        it?.product_title,
        it?.menu_item,
        it?.variantName,
      ].map((v) => String(v || "").trim());
      const found = candidates.find((v) => v.length > 0);
      return found || "Unknown";
    } catch (_) {
      return "Unknown";
    }
  };

  // Resolve item size/variant gracefully
  const resolveItemSize = (it) => {
    try {
      // Include temperature from mobile (e.g., "Hot" / "Cold") as a variant
      const s = it?.size || it?.variant || it?.temperature || it?.option || (it?.options && (it.options.size || it.options.cup)) || "";
      return String(s || "").trim() || "default";
    } catch (_) {
      return "default";
    }
  };

  // Resolve customer display name robustly using UID/email mappings and derived UID
  const resolveCustomerName = (order) => {
    try {
      const trim = (v) => String(v || "").trim();
      const lower = (v) => trim(v).toLowerCase();
      const directRaw = [order.customerName, order.customer, order.name].map(trim).find((v) => v.length > 0);
      const isPlaceholder = directRaw && ["unknown", "unknown customer", "n/a"].includes(directRaw.toLowerCase());
      if (directRaw && !isPlaceholder) return directRaw;

      const uidCandidates = [
        order.uid,
        order.userId,
        order.user_id,
        order.user,
        order.customer_uid,
        order.customerId,
        order.customer_id,
        order.__derivedUid,
        order?.customer?.uid,
        order?.customer?.id,
        order?.user?.uid,
        order?.user?.id,
        order?.profile?.uid,
        order?.owner?.uid,
      ].map(trim).filter((v) => v.length > 0);
      const uniqueUids = Array.from(new Set(uidCandidates));

      let emailCandidates = [
        order.customerEmail,
        order.userEmail,
        order.email,
        order?.customer?.email,
        order?.user?.email,
      ].map(lower).filter((v) => v.length > 0);
      let uniqueEmails = Array.from(new Set(emailCandidates));

      // Try name by UID
      for (const uid of uniqueUids) {
        const fromUsers = usersUidToName[uid];
        const fromCustomers = customersUidToName[uid];
        const fromAuth = authUidToName[uid];
        const found = [fromUsers, fromCustomers, fromAuth].map(trim).find((v) => v.length > 0);
        if (found) return found;

        // Fallback: prefer uid -> email from Auth first
        const authEmail = lower(authUidToEmail[uid] || "");
        if (authEmail) {
          uniqueEmails = Array.from(new Set([...uniqueEmails, authEmail]));
          const viaEmail = [usersEmailToName[authEmail], customersEmailToName[authEmail], authEmailToName[authEmail]]
            .map(trim)
            .find((v) => v.length > 0);
          if (viaEmail) return viaEmail;
        }

        // NEW: derive email from users email->uid map when Auth email unavailable
        if (!authEmail) {
          try {
            const derivedEmail = Object.entries(emailToUid).find(([em, u]) => String(u).trim() === uid)?.[0] || "";
            const emLower = lower(derivedEmail);
            if (emLower) {
              uniqueEmails = Array.from(new Set([...uniqueEmails, emLower]));
              const viaEmail2 = [usersEmailToName[emLower], customersEmailToName[emLower], authEmailToName[emLower]]
                .map(trim)
                .find((v) => v.length > 0);
              if (viaEmail2) return viaEmail2;
            }
          } catch (_) {}
        }
      }

      // Try name by email
      for (const email of uniqueEmails) {
        const fromUsers = usersEmailToName[email];
        const fromCustomers = customersEmailToName[email];
        const fromAuth = authEmailToName[email];
        const found = [fromUsers, fromCustomers, fromAuth].map(trim).find((v) => v.length > 0);
        if (found) return found;
      }

      // Map email -> UID then resolve
      for (const email of uniqueEmails) {
        const uid = emailToUid[email];
        if (uid) {
          const found = [usersUidToName[uid], customersUidToName[uid], authUidToName[uid]].map(trim).find((v) => v.length > 0);
          if (found) return found;
        }
      }

      // Derive name from email local-part
      if (uniqueEmails.length > 0) {
        const local = uniqueEmails[0].split("@")[0];
        const tokens = local.replace(/[._-]+/g, " ").split(" ").filter(Boolean);
        const titleCased = tokens.map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join(" ");
        if (titleCased) return titleCased;
      }
      return "Unknown Customer";
    } catch (_) {
      return "Unknown Customer";
    }
  };

  // (Reverted) remove resolveOrderUid helper – we will not show UID line

  // ===== Timeframe helpers =====
  const isSameDay = (msA, msB) => {
    const a = new Date(msA); const b = new Date(msB);
    return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  };
  const inThisWeek = (ms) => {
    const now = new Date();
    const dow = (now.getDay() + 6) % 7; // Monday=0
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow);
    start.setHours(0,0,0,0);
    const end = new Date(start);
    end.setDate(start.getDate() + 7);
    end.setMilliseconds(end.getMilliseconds() - 1);
    const d = new Date(ms);
    return d >= start && d <= end;
  };
  const inThisMonth = (ms) => {
    const now = new Date(); const d = new Date(ms);
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
  };
  const timeframeFilter = (o) => {
    if (timeframe === "all") return true;
    const ms = getOrderDateMs(o);
    if (!ms) return false;
    if (timeframe === "today") return isSameDay(ms, Date.now());
    if (timeframe === "week") return inThisWeek(ms);
    if (timeframe === "month") return inThisMonth(ms);
    return true;
  };

  return (
    <div className="dashboard">
      <h2 className="dashboard-title" style={{ fontSize: "1.8rem", marginBottom: "10px", color: "var(--coffee-700)" }}>
        ☕ Orders
      </h2>

      {/* Ingredients Used Pop-up */}
      {deductionPopup.open && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Ingredients used for completed order"
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.35)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000
          }}
          onClick={() => setDeductionPopup({ open: false, items: [], orderId: null, serverDeducted: false })}
        >
          <div
            className="card"
            style={{ background: '#fff', borderRadius: 12, padding: 16, width: '92%', maxWidth: 520, boxShadow: '0 8px 24px rgba(0,0,0,0.2)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h3 style={{ margin: 0 }}>Ingredients Used</h3>
              <button className="btn btn-outline btn-sm" onClick={() => setDeductionPopup({ open: false, items: [], orderId: null, serverDeducted: false })}>Close</button>
            </div>
            <p style={{ marginTop: 6, color: '#666' }}>
              Order #{String(deductionPopup.orderId || '').toString().substring(0, 8)}
              {deductionPopup.serverDeducted ? ' • Deducted by server' : ' • Deducted locally'}
            </p>
            {deductionPopup.items.length > 0 ? (
              <ul style={{ marginTop: 10, paddingLeft: 20, maxHeight: 260, overflowY: 'auto' }}>
                {deductionPopup.items.map((ing, idx) => (
                  <li key={idx} style={{ marginBottom: 6, color: '#333' }}>
                    {String(ing.name || '')} — {Number(ing.amount || 0)} {String(ing.unit || '')}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="card" style={{ marginTop: 10, padding: 12, background: '#fafafa' }}>
                No ingredient details available.
              </div>
            )}
            <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
              <button className="btn btn-coffee btn-sm" onClick={() => setDeductionPopup({ open: false, items: [], orderId: null, serverDeducted: false })}>OK</button>
              <button
                className="btn btn-outline btn-sm"
                onClick={() => {
                  try { window.dispatchEvent(new CustomEvent('inventoryV2:items-reload', { detail: { source: 'popup-view' } })); } catch (_) {}
                  setDeductionPopup({ open: false, items: [], orderId: null, serverDeducted: false });
                }}
              >
                Refresh Inventory
              </button>
            </div>
          </div>
        </div>
      )}

      {/* KPI Row */}
      <div className="kpi-grid" style={{ marginBottom: 12 }}>
        {(() => {
          const filteredByTime = orders.filter(timeframeFilter);
          return (
            <>
              <div className="kpi-card"><span className="kpi-title">Total Orders</span><span className="kpi-value">{filteredByTime.length}</span></div>
              <div className="kpi-card"><span className="kpi-title">Pending</span><span className="kpi-value">{filteredByTime.filter(o => isPendingStatus(o)).length}</span></div>
              <div className="kpi-card"><span className="kpi-title">Completed</span><span className="kpi-value">{filteredByTime.filter(o => String(o.status||"").toLowerCase()==="completed").length}</span></div>
              <div className="kpi-card"><span className="kpi-title">Cancelled</span><span className="kpi-value">{filteredByTime.filter(o => String(o.status||"").toLowerCase()==="cancelled").length}</span></div>
            </>
          );
        })()}
      </div>

      {/* New order payload banner from mobile app */}
      {latestMobile && (
        <div className="card" style={{ marginBottom: 12, background: "#fffef7", border: "1px solid #f0e6c0" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h3 style={{ margin: 0, color: "#7a5c00" }}>--- NEW ORDER RECEIVED FROM MOBILE APP ---</h3>
            <button className="btn btn-outline btn-sm" onClick={() => setLatestMobile(null)}>Dismiss</button>
          </div>
          <pre style={{ marginTop: 8, padding: 12, background: "#fff", borderRadius: 8, overflowX: "auto", maxHeight: 220 }}>
{JSON.stringify(latestMobile, null, 2)}
          </pre>
        </div>
      )}

      {/* Timeframe + Bulk Actions */}
      <div className="toolbar" style={{ marginTop: -6, marginBottom: 8 }}>
        <div className="toolbar-left" style={{ gap: 8, display: 'flex', flexWrap: 'wrap' }}>
          {[
            { key: 'today', label: 'Today' },
            { key: 'week', label: 'This Week' },
            { key: 'month', label: 'This Month' },
            { key: 'all', label: 'All Time' },
          ].map(({ key, label }) => (
            <button
              key={key}
              className={timeframe === key ? 'btn btn-coffee btn-sm' : 'btn btn-outline btn-sm'}
              onClick={() => setTimeframe(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="toolbar-right" style={{ gap: 8, display: 'flex', flexWrap: 'wrap' }}>
          <button
            className="btn btn-outline btn-sm"
            disabled={bulkBusy}
            onClick={bulkCancelPending}
            title="Cancel all pending orders"
          >
            Cancel All Pending
          </button>
          <button
            className="btn btn-coffee btn-sm"
            disabled={bulkBusy}
            onClick={bulkCompletePending}
            title="Mark all pending orders as completed"
          >
            Complete All Pending
          </button>
        </div>
      </div>

      {/* Search toolbar removed per request */}

      {orders.length === 0 ? (
        <p
          style={{
            textAlign: "center",
            padding: "30px",
            background: "#f9f9f9",
            borderRadius: "12px",
            color: "#777",
            fontStyle: "italic",
          }}
        >
          No orders yet ☕
        </p>
      ) : (
        (() => {
          const q = search.trim().toLowerCase();
          const matchesSearch = (order) => {
            if (!q) return true;
            const idMatch = String(order.id || "").toLowerCase().includes(q);
            const statusMatch = String(order.status || "").toLowerCase().includes(q);
            const customerMatch = String(resolveCustomerName(order) || "").toLowerCase().includes(q);
            const itemsStr = (order.items || [])
              .map((it) => String(resolveItemName(it)))
              .join(" ")
              .toLowerCase();
            const itemsMatch = itemsStr.includes(q);
            return idMatch || statusMatch || customerMatch || itemsMatch;
          };

          // Optional: hide test/demo orders only when enabled via env/localStorage
          const isOn = (s) => {
            const v = String(s || '').trim().toLowerCase();
            return v === '1' || v === 'true' || v === 'yes' || v === 'on';
          };
          const hideTestOrders = (() => {
            try {
              const env = (typeof import.meta !== 'undefined' && import.meta.env) ? import.meta.env : {};
              if (isOn(env.VITE_HIDE_TEST_ORDERS)) return true;
              try {
                const lsVals = [
                  localStorage.getItem('hideTestOrders'),
                  localStorage.getItem('hideDemoOrders'),
                ].filter((x) => x !== null);
                if (lsVals.some(isOn)) return true;
              } catch (_) {}
              return false;
            } catch (_) { return false; }
          })();

          const isTestCustomer = (order) => {
            if (!hideTestOrders) return false;
            const val = String(resolveCustomerName(order) || "").trim().toLowerCase();
            return val === "test customer";
          };

          const sortByDir = (list) => list.slice().sort((a, b) => {
            const va = getOrderDateMs(a) || 0;
            const vb = getOrderDateMs(b) || 0;
            return sortDir === "asc" ? va - vb : vb - va;
          });

          const pendingList = sortByDir(orders.filter(o => isPendingStatus(o) && matchesSearch(o) && !isTestCustomer(o)));
          const completedList = sortByDir(orders.filter(o => String(o.status||"").toLowerCase()==="completed" && matchesSearch(o) && !isTestCustomer(o)));
          const cancelledList = sortByDir(orders.filter(o => String(o.status||"").toLowerCase()==="cancelled" && matchesSearch(o) && !isTestCustomer(o)));

          // Apply timeframe filter
          const pendingListTf = pendingList.filter(timeframeFilter);
          const completedListTf = completedList.filter(timeframeFilter);
          const cancelledListTf = cancelledList.filter(timeframeFilter);

          const mainStatus = statusFilter === "all" ? "pending" : statusFilter;
          const mainList = mainStatus === "pending" ? pendingListTf : mainStatus === "completed" ? completedListTf : cancelledListTf;
          const mainTitle = mainStatus === "pending" ? `Pending Orders (${pendingListTf.length})` : mainStatus === "completed" ? `Completed Orders (${completedListTf.length})` : `Cancelled Orders (${cancelledListTf.length})`;

          const renderCards = (list) => list.map((order, index) => {
            const total =
              Number(order.total_price ?? 0) ||
              (order.items?.reduce((sum, item) => {
                const price = Number(item.price ?? item.unit_price ?? (item.product?.price ?? 0));
                const qty = Number(item.quantity || 1);
                return sum + price * qty;
              }, 0) || 0);

            const status = order.status || "pending";
            const customerName = resolveCustomerName(order);
            

            return (
              <div key={order.id} className={`card order-card order-${status}`}>
                {/* Header */}
                <div className="order-card-header">
                  <h3 className="order-title">Order #{order.id.substring(0, 8)}</h3>
                  <span className={`badge ${status === 'completed' ? 'badge-completed' : status === 'cancelled' ? 'badge-cancelled' : 'badge-pending'}`}>
                    {status.charAt(0).toUpperCase() + status.slice(1)}
                  </span>
                </div>

                {/* Customer */}
                <p className="order-customer">👤 {customerName}</p>

                {/* Placed Time */}
                {(() => {
                  const ms = getOrderDateMs(order);
                  if (!ms) return null;
                  const dt = new Date(ms);
                  const dateStr = dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
                  const timeStr = dt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
                  return (
                    <p className="order-placed">🕒 Placed: {dateStr} • {timeStr}</p>
                  );
                })()}

                {/* Items */}
                <div className="order-items">
                  {order.items?.length > 0 ? (
                    <ul style={{ margin: 0, paddingLeft: "20px" }}>
                      {order.items.map((item, idx) => {
                        const displayName = resolveItemName(item);
                        const size = resolveItemSize(item);
                        const qty = Number(item.quantity || 1);
                        return (
                          <li
                            key={idx}
                            style={{
                              marginBottom: "6px",
                              fontSize: "0.9rem",
                              color: "#333",
                            }}
                          >
                            <span className="order-item-dot">☕</span> {displayName} ({size}) × {qty}
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <span className="order-empty">No products in this order</span>
                  )}
                </div>

                {/* Total */}
                <div className="order-total">Total: ₱{total.toLocaleString()}</div>

                {/* Action Buttons */}
                <div className="order-actions">
                  {status !== "completed" && (
                    <button
                      type="button"
                      onClick={() => updateStatus(order.id, "completed")}
                      className="btn btn-coffee"
                      style={{ flex: 1 }}
                    >
                      Mark Completed
                    </button>
                  )}

                  {status !== "cancelled" && (
                    <button
                      type="button"
                      onClick={() => handleCancel(order.id)}
                      className="btn btn-coffee"
                      style={{ flex: 1 }}
                    >
                      Cancel Order
                    </button>
                  )}
                </div>
              </div>
            );
          });

          return (
            <div>
              {/* Main section based on selected status */}
              <h3 className="dashboard-subtitle" style={{ marginBottom: 8 }}>{mainTitle}</h3>
              <div className="order-grid">
                {mainList.length > 0 ? renderCards(mainList) : (
                  <div className="card" style={{ padding: 16, color: "#777" }}>No {mainTitle.toLowerCase()}</div>
                )}
              </div>

              {/* Completed Orders drawer (collapsed by default) */}
              {mainStatus !== "completed" && (
                <details className="card" style={{ marginTop: 12 }}>
                  <summary style={{ cursor: "pointer" }}>Completed Orders ({completedListTf.length})</summary>
                  <div className="order-grid" style={{ marginTop: 8 }}>
                    {completedListTf.length > 0 ? renderCards(completedListTf) : (
                      <div className="card" style={{ padding: 16, color: "#777" }}>No completed orders</div>
                    )}
                  </div>
                </details>
              )}

              {mainStatus !== "cancelled" && (
                <details className="card" style={{ marginTop: 12 }}>
                  <summary style={{ cursor: "pointer" }}>Cancelled Orders ({cancelledListTf.length})</summary>
                  <div className="order-grid" style={{ marginTop: 8 }}>
                    {cancelledListTf.length > 0 ? renderCards(cancelledListTf) : (
                      <div className="card" style={{ padding: 16, color: "#777" }}>No cancelled orders</div>
                    )}
                  </div>
                </details>
              )}
            </div>
          );
        })()
      )}
    </div>
  );
}
