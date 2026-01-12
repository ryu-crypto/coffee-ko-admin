import React, { useState, useEffect, useMemo } from "react";
import {
  collectionGroup,
  onSnapshot,
  collection,
  addDoc,
  updateDoc,
  deleteDoc,
  doc,
} from "firebase/firestore";
import { db, auth, REALTIME_ENABLED } from "../firebase-config";

export default function CustomersRefactored() {
  // Core data states
  const [rawCustomers, setRawCustomers] = useState([]); // from `customers` collection if allowed
  const [orders, setOrders] = useState([]); // from orders/Orders collection(s)
  const [authUserEmailsByUid, setAuthUserEmailsByUid] = useState({}); // uid -> email from server
  const [authUidToName, setAuthUidToName] = useState({}); // uid -> displayName from server
  const [authEmailToName, setAuthEmailToName] = useState({}); // email -> displayName from server
  const [usersUidToName, setUsersUidToName] = useState({}); // uid -> name from Firestore users
  const [usersEmailToName, setUsersEmailToName] = useState({}); // email -> name from Firestore users

  // UI & selection
  const [selectedCustomerName, setSelectedCustomerName] = useState("");
  const [searchCustomer, setSearchCustomer] = useState("");
  const [orderSearch, setOrderSearch] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  // Management form
  const [editingId, setEditingId] = useState(null);
  const [custName, setCustName] = useState("");
  const [custEmail, setCustEmail] = useState("");
  const [custPhone, setCustPhone] = useState("");
  const [custAddress, setCustAddress] = useState("");
  const [custNotes, setCustNotes] = useState("");
  const [custPoints, setCustPoints] = useState(0);

  // Helpers
  const norm = (s) => (s || "").trim().toLowerCase();
  const toTime = (t) => {
    try {
      if (!t) return 0;
      if (typeof t === "string") return new Date(t).getTime();
      if (typeof t === "number") return t;
      if (t && typeof t.toDate === "function") return t.toDate().getTime();
      return new Date(t).getTime();
    } catch {
      return 0;
    }
  };
  const fmtDate = (t) => {
    const time = toTime(t);
    if (!time) return "";
    const d = new Date(time);
    return d.toLocaleString();
  };
  const getOrderTotal = (order) => {
    if (typeof order.total === "number") return order.total;
    if (typeof order.total_price === "number") return order.total_price;
    const items = Array.isArray(order.items) ? order.items : [];
    return items.reduce((sum, it) => sum + (Number(it.price) || 0) * (Number(it.quantity) || 1), 0);
  };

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

  // Auth guard simplified: allow any logged-in user for writes
  const ensureAuth = async () => {
    const u = auth.currentUser;
    if (!u) throw new Error("Kailangan naka-login para magsulat.");
    return true;
  };

  // Listeners: Orders (root + collection-group watchers; deduped by ref.path)
  useEffect(() => {
    if (!REALTIME_ENABLED) { setOrders([]); return; }
    let unsubs = [];
    const byPath = new Map();

    const emitCombined = () => {
      const docs = Array.from(byPath.values())
        .sort((a, b) => toTime(b.timestamp || b.created_at || b.createdAt) - toTime(a.timestamp || a.created_at || a.createdAt));
      setOrders(docs);
    };

    const startListeners = () => {
      const refs = [
        // Use collectionGroup only to prevent duplicate targets and assertion failures
        collectionGroup(db, "orders"),
        collectionGroup(db, "Orders"),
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
                // Derive UID from path if order is under users/{uid}/orders or customers/{uid}/orders
                let derivedUid = "";
                try {
                  const parentCollection = change.doc.ref.parent; // orders collection
                  const parentDoc = parentCollection && parentCollection.parent ? parentCollection.parent : null; // users/{uid} or customers/{uid}
                  if (parentDoc && parentDoc.id) derivedUid = String(parentDoc.id);
                } catch (_) {}
                byPath.set(path, { id: change.doc.id, ref: change.doc.ref, __derivedUid: derivedUid, ...change.doc.data() });
              }
            });
            emitCombined();
          },
          (err) => {
            console.error("Orders listener (group) error:", err?.message || err);
            setErrorMsg("Orders listen error: " + (err?.message || "unknown"));
          }
        );
        unsubs.push(unsub);
      });
    };

    if (auth.currentUser) startListeners();
    const authUnsub = auth.onAuthStateChanged((u) => {
      // teardown current listeners
      unsubs.forEach((fn) => fn());
      unsubs = [];
      byPath.clear();
      setOrders([]);
      // restart if logged in; add a small delay to avoid watch stream race
      if (u) setTimeout(() => startListeners(), 25);
    });

    return () => {
      unsubs.forEach((fn) => fn());
      if (authUnsub) authUnsub();
    };
  }, []);

  // Listen to Firestore users to resolve display names
  useEffect(() => {
    let unsub = null;
    let authUnsub = null;
    const start = () => {
      if (!REALTIME_ENABLED) { setUsersUidToName({}); setUsersEmailToName({}); return; }
      try {
        const ref = collection(db, "users");
        unsub = onSnapshot(
          ref,
          (snapshot) => {
            const byUid = {};
            const byEmail = {};
            snapshot.docs.forEach((d) => {
              const data = d.data() || {};
              const email = String(data.email || "").trim().toLowerCase();
              const nameCandidate = [
                data.fullName,
                data.name,
                data.displayName,
                [data.firstName, data.lastName].filter(Boolean).join(" "),
                [data.firstname, data.lastname].filter(Boolean).join(" "),
              ].map((v) => String(v || "").trim()).find((v) => v.length > 0) || "";
              if (nameCandidate) {
                const uidField = String(data.uid || "").trim();
                byUid[d.id] = nameCandidate;
                if (uidField) byUid[uidField] = nameCandidate;
                if (email) byEmail[email] = nameCandidate;
              }
            });
            setUsersUidToName(byUid);
            setUsersEmailToName(byEmail);
          },
          (err) => {
            console.warn("Users collection read failed:", err?.message || err);
            setUsersUidToName({});
            setUsersEmailToName({});
          }
        );
      } catch (e) {
        console.warn("Users collection listener error:", e?.message || e);
      }
    };
    if (auth.currentUser) start();
    authUnsub = auth.onAuthStateChanged((u) => {
      if (unsub) { try { unsub(); } catch (_) {} unsub = null; }
      setUsersUidToName({});
      setUsersEmailToName({});
      if (u) start();
    });
    return () => { if (unsub) { try { unsub(); } catch (_) {} } if (authUnsub) authUnsub(); };
  }, []);

  // Fetch Firebase Auth users (identifier emails) from backend
  useEffect(() => {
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
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(`${SERVER_URL}/api/auth-users`);
        if (!res.ok) return;
        const list = await res.json();
        const byUidEmail = {};
        const byUidName = {};
        const byEmailName = {};
        (Array.isArray(list) ? list : []).forEach((u) => {
          const uid = String(u.uid || "").trim();
          const email = String(u.email || "").trim().toLowerCase();
          const name = String(u.displayName || "").trim();
          if (uid) byUidEmail[uid] = email || "";
          if (uid && name) byUidName[uid] = name;
          if (email && name) byEmailName[email] = name;
        });
        if (alive) {
          setAuthUserEmailsByUid(byUidEmail);
          setAuthUidToName(byUidName);
          setAuthEmailToName(byEmailName);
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
        const port = 4001;
        return `${proto}//${host}:${port}`;
      } catch (_) {
        return 'http://localhost:4001';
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
        (Array.isArray(list) ? list : []).forEach((u) => {
          const name = String(u.name || "").trim();
          const email = String(u.email || "").trim().toLowerCase();
          const uid = String(u.uid || "").trim();
          if (uid && name) byUid[uid] = name;
          if (email && name) byEmail[email] = name;
        });
        if (alive) {
          setUsersUidToName((prev) => ({ ...prev, ...byUid }));
          setUsersEmailToName((prev) => ({ ...prev, ...byEmail }));
        }
      } catch (_) {}
    };
    load();
    return () => { alive = false; };
  }, []);

  // Fetch Firestore customers from backend to populate rawCustomers when client rules restrict reads
  useEffect(() => {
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
    let alive = true;
    const load = async () => {
      try {
        const res = await fetch(`${SERVER_URL}/api/customers`);
        if (!res.ok) return;
        const list = await res.json();
        const docs = (Array.isArray(list) ? list : []).map((c) => ({ id: c.uid || null, name: c.name || "", email: c.email || "" }));
        if (alive) {
          // Only overlay if current rawCustomers is empty, to avoid duplication with client onSnapshot
          setRawCustomers((prev) => (prev && prev.length > 0 ? prev : docs));
        }
      } catch (_) {}
    };
    load();
    return () => { alive = false; };
  }, []);

  // Listener: Customers collection (if allowed by rules)
  useEffect(() => {
    if (!REALTIME_ENABLED) {
      // When realtime is disabled, rely on server-loaded customers above
      return;
    }
    let unsub = null;
    try {
      const ref = collection(db, "customers");
      unsub = onSnapshot(
        ref,
        (snapshot) => {
          const docs = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
          setRawCustomers(docs);
        },
        (err) => {
          console.warn("Customers collection read failed:", err?.message || err);
          setRawCustomers([]);
        }
      );
    } catch (e) {
      console.warn("Customers collection listener error:", e?.message || e);
    }
    return () => { if (unsub) unsub(); };
  }, []);

  // Quick maps from rawCustomers for uid/email -> name resolution
  const customersUidToName = useMemo(() => {
    const m = {};
    for (const c of rawCustomers) {
      const uid = String(c.id || c.uid || "").trim();
      const name = String(c.name || "").trim();
      if (uid && name) m[uid] = name;
    }
    return m;
  }, [rawCustomers]);
  const customersEmailToName = useMemo(() => {
    const m = {};
    for (const c of rawCustomers) {
      const email = String(c.email || "").trim().toLowerCase();
      const name = String(c.name || "").trim();
      if (email && name) m[email] = name;
    }
    return m;
  }, [rawCustomers]);

  // Resolve customer name from order using uid/email and various maps
  const resolveCustomerName = (o) => {
    try {
      const trim = (v) => String(v || "").trim();
      const lower = (v) => trim(v).toLowerCase();
      const directRaw = [o.customerName, o.customer, o.name].map(trim).find((v) => v.length > 0);
      const isPlaceholder = directRaw && ["unknown", "unknown customer", "n/a"].includes(directRaw.toLowerCase());
      if (directRaw && !isPlaceholder) return directRaw;
      const uidCandidates = [
        o.userId,
        o.uid,
        o.user,
        o.__derivedUid,
        o?.customer?.uid,
        o?.customer?.id,
        o?.user?.uid,
        o?.user?.id,
      ].map(trim).filter((v) => v.length > 0);
      const uniqueUids = Array.from(new Set(uidCandidates));
      const emailCandidates = [
        o.customerEmail,
        o.userEmail,
        o.email,
        o?.customer?.email,
        o?.user?.email,
      ].map(lower).filter((v) => v.length > 0);
      const uniqueEmails = Array.from(new Set(emailCandidates));

      for (const uid of uniqueUids) {
        const found = [usersUidToName[uid], customersUidToName[uid], authUidToName[uid]].map(trim).find((v) => v.length > 0);
        if (found) return found;
        const authEmail = trim(authUserEmailsByUid[uid] || "").toLowerCase();
        if (authEmail) {
          const nameFromEmail = usersEmailToName[authEmail] || customersEmailToName[authEmail] || authEmailToName[authEmail];
          if (nameFromEmail && trim(nameFromEmail).length > 0) return trim(nameFromEmail);
        }
      }
      for (const email of uniqueEmails) {
        const found = [usersEmailToName[email], customersEmailToName[email], authEmailToName[email]].map(trim).find((v) => v.length > 0);
        if (found) return found;
      }
      // Derive from email
      if (uniqueEmails.length > 0) {
        const local = uniqueEmails[0].split("@")[0];
        const tokens = local.replace(/[._-]+/g, " ").split(" ").filter(Boolean);
        const titleCased = tokens.map((t) => t.charAt(0).toUpperCase() + t.slice(1)).join(" ");
        if (titleCased) return titleCased;
      }
      return "Unknown";
    } catch (_) {
      return "Unknown";
    }
  };

  // Derived: orders by customer name
  const ordersByCustomer = useMemo(() => {
    const map = {};
    for (const o of orders) {
      const name = resolveCustomerName(o);
      const key = norm(name);
      if (!map[key]) map[key] = { name, list: [] };
      map[key].list.push(o);
    }
    return map;
  }, [orders, usersUidToName, usersEmailToName, customersUidToName, customersEmailToName, authUidToName, authEmailToName, authUserEmailsByUid]);

  // Combine rawCustomers and derived orders
  const customersCombined = useMemo(() => {
    const res = [];
    const seen = new Set();
    const addEntry = (groupName, doc) => {
      const key = norm(groupName);
      if (seen.has(key)) return;
      seen.add(key);
      const o = ordersByCustomer[key]?.list || [];
      const totalOrders = o.length;
      const totalSpend = o.reduce((s, x) => s + getOrderTotal(x), 0);
      // Determine best UID and email from orders if present
      const uidCount = {};
      let emailFromOrders = "";
      for (const ord of o) {
        const uid = String(ord.userId || ord.uid || ord.user || ord.__derivedUid || "").trim();
        if (!uid) continue;
        uidCount[uid] = (uidCount[uid] || 0) + 1;
        const e = String(ord.customerEmail || ord.userEmail || ord.email || "").trim();
        if (!emailFromOrders && e) emailFromOrders = e;
      }
      const bestUid = Object.entries(uidCount).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
      const emailFromAuth = bestUid ? (authUserEmailsByUid[bestUid] || "") : "";
      const emailFromDoc = doc?.email || "";
      const emailResolved = emailFromDoc || emailFromAuth || emailFromOrders;
      const emailResolvedKey = String(emailResolved || "").trim().toLowerCase();

      // Compute display name with robust fallbacks
      const displayNameFallbacks = [
        doc?.name,
        doc?.displayName,
        doc?.fullName,
        [doc?.firstName, doc?.lastName].filter(Boolean).join(" "),
        [doc?.firstname, doc?.lastname].filter(Boolean).join(" "),
        usersUidToName[bestUid || ""],
        usersEmailToName[emailResolvedKey],
        groupName,
        emailResolved,
      ];
      const displayName = (displayNameFallbacks.find((x) => x && String(x).trim().length > 0) || groupName);
      const lastMs = o.length ? toTime(o[0].timestamp || o[0].created_at || o[0].createdAt) : 0;
      const lastOrderDate = lastMs ? fmtDate(lastMs) : "";
      res.push({
        id: doc?.id || null,
        name: displayName,
        keyName: groupName,
        email: emailResolved,
        phone: doc?.phone || "",
        address: doc?.address || "",
        notes: doc?.notes || "",
        loyaltyPoints: Number(doc?.loyaltyPoints || 0),
        totalOrders,
        totalSpend,
        lastOrderDate,
        lastOrderMs: lastMs,
        userId: bestUid || null,
      });
    };
    // from rawCustomers
    for (const c of rawCustomers) addEntry(c.name || "Unknown", c);
    // from orders-only
    Object.values(ordersByCustomer).forEach(({ name }) => addEntry(name, null));
    // sort by last order desc using numeric ms
    return res.sort((a, b) => (b.lastOrderMs || 0) - (a.lastOrderMs || 0));
  }, [rawCustomers, ordersByCustomer, usersUidToName, usersEmailToName, authUserEmailsByUid]);

  // Auto-select first customer para agad makita ang impormasyon at orders
  useEffect(() => {
    if (!selectedCustomerName && customersCombined.length > 0) {
      setSelectedCustomerName(customersCombined[0].name);
    }
  }, [selectedCustomerName, customersCombined]);

  // Selected customer helpers
  const selectedOrders = useMemo(() => {
    const key = norm(selectedCustomerName);
    const list = ordersByCustomer[key]?.list || [];
    // search filter
    const q = norm(orderSearch);
    const filtered = !q ? list : list.filter((o) => {
      const items = Array.isArray(o.items) ? o.items : [];
      const joined = items.map((i) => i.name).join(", ") + " " + (o.status || "") + " " + (o.id || "");
      return norm(joined).includes(q);
    });
    // sort newest-first explicitly
    return filtered.slice().sort((a, b) => toTime(b.timestamp || b.created_at || b.createdAt) - toTime(a.timestamp || a.created_at || a.createdAt));
  }, [selectedCustomerName, ordersByCustomer, orderSearch]);

  const purchaseAgg = useMemo(() => {
    const agg = {};
    for (const o of selectedOrders) {
      const items = Array.isArray(o.items) ? o.items : [];
      for (const it of items) {
        const name = it.name || "Item";
        if (!agg[name]) agg[name] = { name, qty: 0, spend: 0 };
        const qty = Number(it.quantity || 1);
        const price = Number(it.price || 0);
        agg[name].qty += qty;
        agg[name].spend += qty * price;
      }
    }
    return Object.values(agg).sort((a, b) => b.qty - a.qty);
  }, [selectedOrders]);

  // Actions: add/update/delete customer
  const resetForm = () => {
    setEditingId(null);
    setCustName("");
    setCustEmail("");
    setCustPhone("");
    setCustAddress("");
    setCustNotes("");
    setCustPoints(0);
  };

  const startEdit = (entry) => {
    setEditingId(entry.id);
    setCustName(entry.name || "");
    setCustEmail(entry.email || "");
    setCustPhone(entry.phone || "");
    setCustAddress(entry.address || "");
    setCustNotes(entry.notes || "");
    setCustPoints(Number(entry.loyaltyPoints || 0));
  };

  const handleSave = async () => {
    try {
      await ensureAuth();
      const payload = {
        name: custName.trim(),
        email: custEmail.trim(),
        phone: custPhone.trim(),
        address: custAddress.trim(),
        notes: custNotes.trim(),
        loyaltyPoints: Number(custPoints || 0),
        updatedAt: Date.now(),
      };
      if (!payload.name) throw new Error("Pangalan ay kailangan.");
      if (editingId) {
        await updateDoc(doc(db, "customers", editingId), payload);
      } else {
        await addDoc(collection(db, "customers"), { ...payload, createdAt: Date.now() });
      }
      resetForm();
      setErrorMsg("");
    } catch (e) {
      setErrorMsg(e?.message || String(e));
    }
  };

  const handleDelete = async (entry) => {
    if (!entry?.id) return;
    const ok = window.confirm(`I-delete ang customer "${entry.name}"?`);
    if (!ok) return;
    try {
      await ensureAuth();
      await deleteDoc(doc(db, "customers", entry.id));
    } catch (e) {
      setErrorMsg(e?.message || String(e));
    }
  };

  // Filter customers list
  const filteredCustomers = useMemo(() => {
    const q = norm(searchCustomer);
    if (!q) return customersCombined;
    return customersCombined.filter((c) =>
      [c.name, c.keyName, c.email, c.phone, c.address].some((f) => norm(f).includes(q))
    );
  }, [customersCombined, searchCustomer]);

  return (
    <div className="dashboard">
      <h2 className="dashboard-title" style={{ fontSize: "1.8rem", marginBottom: 10 }}>
        👥 Customers
      </h2>

      {errorMsg ? (
        <div style={{ background: "#fff3cd", color: "#664d03", padding: 12, borderRadius: 8, marginBottom: 14 }}>
          ⚠️ {errorMsg}
        </div>
      ) : null}

      <div className="settings-grid">
        {/* Simplified Customers table: Customer Name, Orders name, Total spend */}
        <section className="settings-card" style={{ borderTopColor: "#6f4e37" }}>
          <h3 className="settings-card-title">👥 Customers</h3>
          <div style={{ display: "flex", gap: 10, marginBottom: 12 }}>
            <input
              className="input"
              placeholder="Search customers..."
              value={searchCustomer}
              onChange={(e) => setSearchCustomer(e.target.value)}
              style={{ flex: 1 }}
            />
          </div>
          {filteredCustomers.length === 0 ? (
            <p style={{ color: "#777", fontStyle: "italic" }}>Wala pang customers o walang tumugma sa search.</p>
          ) : (
            <div style={{ overflowX: "auto" }}>
              <table className="table customers-table">
                <thead>
                  <tr>
                    <th>Customer Name</th>
                    <th>Orders name</th>
                    <th>Total spend</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredCustomers.map((c, idx) => {
                    const key = norm(c.keyName || c.name);
                    const olist = ordersByCustomer[key]?.list || [];
                    const itemSet = new Set();
                    for (const o of olist) {
                      const items = Array.isArray(o.items) ? o.items : [];
                      for (const it of items) itemSet.add(resolveItemName(it));
                    }
                    const itemsArray = Array.from(itemSet);
                    const MAX_PILLS = 8;
                    const shown = itemsArray.slice(0, MAX_PILLS);
                    const moreCount = itemsArray.length - shown.length;
                    const ordersFull = itemsArray.join(", ");
                    return (
                      <tr key={idx}>
                        <td className="customer-name" title={c.keyName || c.name}>{c.name || c.keyName}</td>
                        <td title={ordersFull}>
                          {itemsArray.length === 0 ? (
                            <span style={{ color: "#777" }}>—</span>
                          ) : (
                            <div className="orders-pill-row">
                              {shown.map((name) => (
                                <span key={name} className="pill pill-item">{name}</span>
                              ))}
                              {moreCount > 0 ? (
                                <span className="pill pill-more">+{moreCount} more</span>
                              ) : null}
                            </div>
                          )}
                        </td>
                        <td><span className="badge badge-money">₱{(c.totalSpend || 0).toFixed(2)}</span></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}