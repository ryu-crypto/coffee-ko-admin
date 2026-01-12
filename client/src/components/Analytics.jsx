import React, { useState, useEffect, useMemo } from "react";
import {
  BarChart,
  Bar,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  PieChart,
  Pie,
  Cell,
  Legend,
  ResponsiveContainer,
} from "recharts";
import { onSnapshot, collection, collectionGroup, getDocs } from "firebase/firestore";
import { db, auth, REALTIME_ENABLED } from "../firebase-config";

export default function Analytics() {
  // UI theme + helpers
  const UI = {
    primary: "#1e90ff",
    accent: "#6f4e37",
    accent2: "#b08968",
    border: "#e5e7eb",
    text: "#111827",
    muted: "#6b7280",
    cardBg: "#ffffff",
    shadow: "0 1px 2px rgba(0,0,0,0.06)",
  };
  const currency = (v) => `₱${Number(v || 0).toLocaleString()}`;
  const cardStyle = { padding: 16, background: UI.cardBg, border: `1px solid ${UI.border}`, borderRadius: 10, boxShadow: UI.shadow };
  const DRAWER = {
    overlay: { position: "fixed", top: 0, left: 0, right: 0, bottom: 0, background: "rgba(17,24,39,0.4)", zIndex: 999, transition: "opacity 200ms ease" },
    panel: { position: "fixed", top: 0, right: 0, height: "100vh", width: "min(720px, 90vw)", background: UI.cardBg, borderLeft: `1px solid ${UI.border}`, boxShadow: "0 8px 24px rgba(0,0,0,0.12)", zIndex: 1000, transform: "translateX(100%)", transition: "transform 250ms ease" },
    header: { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "12px 16px", borderBottom: `1px solid ${UI.border}`, background: "#f9fafb" },
    content: { padding: 16, height: "calc(100vh - 56px)", overflowY: "auto" },
    close: { border: `1px solid ${UI.border}`, padding: "6px 10px", borderRadius: 8, background: "#f9fafb" },
  };

  const [orders, setOrders] = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [invIndex, setInvIndex] = useState(() => new Map());
  const [txSearch, setTxSearch] = useState("");
  const [selectedMonth, setSelectedMonth] = useState(() => {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    return `${y}-${m}`;
  });
  // Date range (for Sales Report overview)
  const [rangeFrom, setRangeFrom] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-01-01`;
  });
  const [rangeTo, setRangeTo] = useState(() => {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const d = String(now.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  });
  const [listenError, setListenError] = useState(null);
  const [reconnectTick, setReconnectTick] = useState(0);
  const [salesGoal, setSalesGoal] = useState(() => Number(localStorage.getItem("salesGoal") || 0));
  const handleSetGoal = () => {
    const val = prompt("Set monthly sales goal (₱)", String(salesGoal || Math.max(totalSales * 1.3, 100000)));
    if (val == null) return;
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return alert("Please enter a positive amount.");
    localStorage.setItem("salesGoal", String(num));
    setSalesGoal(num);
  };
  // Removed products/customers listeners to avoid permission errors; not needed for analytics

  // ✅ Transactions listener (for COGS & Waste)
  useEffect(() => {
    if (!auth.currentUser) return;
    if (!REALTIME_ENABLED) { setTransactions([]); return; }
    try {
      const unsub = onSnapshot(collection(db, "transactions"), (snap) => {
        const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        setTransactions(list);
      });
      return () => unsub && unsub();
    } catch (_) {
      setTransactions([]);
    }
  }, []);

  // ✅ Inventory listener (cost index)
  useEffect(() => {
    if (!auth.currentUser) return;
    if (!REALTIME_ENABLED) { setInvIndex(new Map()); return; }
    try {
      const unsub = onSnapshot(collection(db, "inventory"), (snap) => {
        const map = new Map();
        snap.docs.forEach((d) => {
          const data = d.data() || {};
          const name = String(data.name || "").toLowerCase();
          const cost = Number(data.cost || 0);
          if (name) map.set(name, cost);
        });
        setInvIndex(map);
      });
      return () => unsub && unsub();
    } catch (_) {
      setInvIndex(new Map());
    }
  }, []);

  // ✅ Real-time Firestore listeners (stable group watchers, deduped)
  useEffect(() => {
    if (!REALTIME_ENABLED) { setOrders([]); return; }
    let unsubs = [];
    const byPath = new Map();
    const emitCombined = () => {
      const list = Array.from(byPath.values());
      setOrders(list);
    };

    const fetchOnce = async () => {
      if (!auth.currentUser) {
        setListenError({ code: "auth-required", message: "Authentication required to read orders." });
        return;
      }
      try {
        const snap = await getDocs(collectionGroup(db, "orders"));
        const list = snap.docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() }));
        setOrders(list);
      } catch (e) {
        console.error("Fallback getDocs failed:", e);
        setListenError(e);
      }
    };

    const startListeners = () => {
      const refs = [collectionGroup(db, "orders"), collectionGroup(db, "Orders")];
      refs.forEach((ref) => {
        const unsub = onSnapshot(
          ref,
          (snapshot) => {
            snapshot.docChanges().forEach((change) => {
              const path = change.doc.ref.path;
              if (change.type === "removed") byPath.delete(path);
              else byPath.set(path, { id: change.doc.id, ref: change.doc.ref, ...change.doc.data() });
            });
            emitCombined();
          },
          (err) => {
            const code = err?.code || "unknown";
            const transient = code === "cancelled" || code === "aborted" || code === "unavailable";
            if (transient) {
              // Ignore noisy transient network churn (Firestore will auto-retry)
              return;
            }
            console.error("Analytics orders listener error:", code, err?.message || err);
            setListenError(err);
            fetchOnce();
          }
        );
        unsubs.push(unsub);
      });
    };

    if (auth.currentUser) startListeners();
    const authUnsub = auth.onAuthStateChanged((u) => {
      unsubs.forEach((fn) => fn());
      unsubs = [];
      byPath.clear();
      setOrders([]);
      if (u) startListeners();
    });
    return () => {
      unsubs.forEach((fn) => fn());
      if (authUnsub) authUnsub();
    };
  }, [reconnectTick]);

  // Helpers
  const getTotal = (order) => {
    const base = Number(order.total_price || 0);
    if (base) return base;
    if (Array.isArray(order.items)) {
      return order.items.reduce((acc, item) => acc + Number(item.price || 0) * Number(item.quantity || 1), 0);
    }
    return 0;
  };
  const getDate = (order) => new Date(order.completed_at || order.created_at || Date.now());
  const fmtDate = (d) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };
  const fmtMonth = (d) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    return `${y}-${m}`;
  };

  const completedOrders = useMemo(() => orders.filter(o => String(o.status || "").toLowerCase() === "completed"), [orders]);
  const todayStr = useMemo(() => fmtDate(new Date()), []);
  const monthsLast6 = useMemo(() => {
    const arr = [];
    const now = new Date();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      arr.push(fmtMonth(d));
    }
    return arr;
  }, []);

  // Summaries
  const dailySummary = useMemo(() => {
    const list = completedOrders.filter(o => fmtDate(getDate(o)) === todayStr);
    const total = list.reduce((s, o) => s + getTotal(o), 0);
    return { date: todayStr, orders: list.length, total };
  }, [completedOrders, todayStr]);

  const ordersInRange = useMemo(() => {
    const parse = (s) => {
      try { const [y,m,d] = String(s).split("-").map(Number); return new Date(y, (m||1)-1, d||1, 23, 59, 59); } catch { return new Date(); }
    };
    const from = parse(rangeFrom);
    const to = parse(rangeTo);
    return completedOrders.filter((o) => {
      const d = getDate(o);
      return d >= new Date(from.getFullYear(), from.getMonth(), from.getDate(), 0, 0, 0) && d <= to;
    });
  }, [completedOrders, rangeFrom, rangeTo]);

  // Totals within date range
  const totalSales = useMemo(() => ordersInRange.reduce((s, o) => s + getTotal(o), 0), [ordersInRange]);
  const totalOrdersRange = useMemo(() => ordersInRange.length, [ordersInRange]);
  const avgOrderValue = useMemo(() => (totalOrdersRange ? totalSales / totalOrdersRange : 0), [totalSales, totalOrdersRange]);
  const [chartMode, setChartMode] = useState("daily"); // 'daily' | 'monthly'
  const loading = useMemo(() => orders.length === 0 && !listenError, [orders.length, listenError]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerView, setDrawerView] = useState("summary");

  // Weekly trend within range
  const chartWeekly = useMemo(() => {
    const byWeek = new Map();
    const getWeekStart = (d) => {
      const tmp = new Date(d);
      const day = tmp.getDay(); // 0=Sun
      const diffToMon = (day + 6) % 7; // Monday as start
      const start = new Date(tmp.getFullYear(), tmp.getMonth(), tmp.getDate() - diffToMon);
      start.setHours(0,0,0,0);
      return fmtDate(start);
    };
    ordersInRange.forEach((o) => {
      const k = getWeekStart(getDate(o));
      byWeek.set(k, (byWeek.get(k) || 0) + getTotal(o));
    });
    const arr = Array.from(byWeek.entries()).map(([date, total]) => ({ date, total }));
    arr.sort((a,b) => new Date(a.date) - new Date(b.date));
    return arr;
  }, [ordersInRange]);

  // Monthly totals for current/past months (simple sum by month)
  const chartMonthly = useMemo(() => {
    return monthsLast6.map((m) => {
      const total = completedOrders
        .filter((o) => fmtMonth(getDate(o)) === m)
        .reduce((s, o) => s + getTotal(o), 0);
      return { month: m, total };
    });
  }, [completedOrders, monthsLast6]);

  const monthlySummary = useMemo(() => {
    const now = new Date();
    const monthKey = fmtMonth(now);
    let total = 0;
    let count = 0;
    completedOrders.forEach((o) => {
      if (fmtMonth(getDate(o)) === monthKey) {
        total += getTotal(o);
        count += 1;
      }
    });
    return { month: monthKey, total, orders: count };
  }, [completedOrders]);

  // Sales by product (range-based, amount + qty)
  const salesByProduct = useMemo(() => {
    const map = new Map();
    ordersInRange.forEach((o) => {
      const items = Array.isArray(o.items) ? o.items : [];
      items.forEach((it) => {
        const name = it.name || (it.product && it.product.name) || "Unknown";
        const price = Number(it.price || (it.product && it.product.price) || 0);
        const qty = Number(it.quantity || 1);
        const total = price * qty;
        const acc = map.get(name) || { name, qty: 0, total: 0 };
        acc.qty += qty;
        acc.total += total;
        map.set(name, acc);
      });
    });
    const arr = Array.from(map.values());
    arr.sort((a,b) => b.total - a.total);
    return arr;
  }, [ordersInRange]);

  // ✅ COGS & Waste summaries
  const wasteSummary = useMemo(() => {
    let qty = 0; let cost = 0;
    transactions.forEach((t) => {
      if (String(t.type || "").toLowerCase() === "waste") {
        const c = invIndex.get(String(t.itemName || "").toLowerCase()) || 0;
        qty += Number(t.quantity || 0);
        cost += c * Number(t.quantity || 0);
      }
    });
    return { qty, cost };
  }, [transactions, invIndex]);
  const cogsSummary = useMemo(() => {
    let qty = 0; let cost = 0;
    transactions.forEach((t) => {
      if (String(t.type || "").toLowerCase() === "out") {
        const c = invIndex.get(String(t.itemName || "").toLowerCase()) || 0;
        qty += Number(t.quantity || 0);
        cost += c * Number(t.quantity || 0);
      }
    });
    return { qty, cost };
  }, [transactions, invIndex]);

  const Drawer = () => (
    <>
      <div style={{ ...DRAWER.overlay, opacity: drawerOpen ? 1 : 0, pointerEvents: drawerOpen ? "auto" : "none" }} onClick={() => setDrawerOpen(false)} />
      <div style={{ ...DRAWER.panel, transform: drawerOpen ? "translateX(0)" : "translateX(100%)" }} role="dialog" aria-modal="true" aria-hidden={!drawerOpen}>
        <div style={DRAWER.header}>
          <div style={{ fontWeight: 700 }}>{drawerView === "summary" ? "Total Sales Summary" : drawerView === "chart" ? "Sales Chart" : "Sales by Product"}</div>
          <button className="btn btn-outline" style={DRAWER.close} onClick={() => setDrawerOpen(false)}>Close</button>
        </div>
        <div style={DRAWER.content}>
          {drawerView === "summary" && (
            <div className="kpi-grid" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))", gap: 12 }}>
              <div style={cardStyle}>
                <div style={{ color: UI.muted }}>Total (date range)</div>
                <div style={{ fontWeight: 700, fontSize: 20 }}>{currency(totalSales)}</div>
                <div style={{ color: UI.muted, marginTop: 6 }}>{totalOrdersRange} orders · AOV {currency(avgOrderValue)}</div>
              </div>
              <div style={cardStyle}>
                <div style={{ color: UI.muted }}>Ngayong Araw</div>
                <div style={{ fontWeight: 700, fontSize: 18 }}>{currency(dailySummary.total)} · {dailySummary.orders} orders</div>
              </div>
              <div style={cardStyle}>
                <div style={{ color: UI.muted }}>Napiling Buwan ({monthlySummary.month})</div>
                <div style={{ fontWeight: 700, fontSize: 18 }}>{currency(monthlySummary.total)} · {monthlySummary.orders} orders</div>
              </div>
              <div style={cardStyle}>
                <div style={{ color: UI.muted }}>Estimated COGS (date range)</div>
                <div style={{ fontWeight: 700, fontSize: 18 }}>{currency(cogsSummary.cost)}</div>
                <div style={{ color: UI.muted }}>Units {cogsSummary.qty}</div>
              </div>
              <div style={cardStyle}>
                <div style={{ color: UI.muted }}>Waste Cost</div>
                <div style={{ fontWeight: 700, fontSize: 18 }}>{currency(wasteSummary.cost)}</div>
                <div style={{ color: UI.muted }}>Units {wasteSummary.qty}</div>
              </div>
            </div>
          )}

          {drawerView === "chart" && (
            <div className="card" style={{ ...cardStyle }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <h3 className="settings-section-title">Sales Chart</h3>
                <div style={{ display: "inline-flex", border: `1px solid ${UI.border}`, borderRadius: 8, overflow: "hidden" }}>
                  <button className="btn" style={{ borderRadius: 0, background: chartMode === "daily" ? UI.primary : "transparent", color: chartMode === "daily" ? "#fff" : UI.text }} onClick={()=>setChartMode("daily")}>Daily</button>
                  <button className="btn" style={{ borderRadius: 0, background: chartMode === "monthly" ? UI.primary : "transparent", color: chartMode === "monthly" ? "#fff" : UI.text }} onClick={()=>setChartMode("monthly")}>Monthly</button>
                </div>
              </div>
              <div style={{ height: 240 }}>
                <ResponsiveContainer>
                  {chartMode === "daily" ? (
                    <LineChart data={chartWeekly}>
                      <XAxis dataKey="date" tick={{ fontSize: 12, fill: UI.muted }} />
                      <YAxis tickFormatter={(v)=>currency(v)} tick={{ fontSize: 12, fill: UI.muted }} />
                      <Tooltip formatter={(v)=>currency(v)} />
                      <Line type="monotone" dataKey="total" stroke={UI.accent} strokeWidth={2} dot={false} />
                    </LineChart>
                  ) : (
                    <BarChart data={chartMonthly}>
                      <XAxis dataKey="month" tick={{ fontSize: 12, fill: UI.muted }} />
                      <YAxis tickFormatter={(v)=>currency(v)} tick={{ fontSize: 12, fill: UI.muted }} />
                      <Tooltip formatter={(v)=>currency(v)} />
                      <Bar dataKey="total" fill={UI.accent2} />
                    </BarChart>
                  )}
                </ResponsiveContainer>
              </div>
            </div>
          )}

          {drawerView === "products" && (
            <div className="card" style={cardStyle}>
              <h3 className="settings-section-title">Sales by product (date range)</h3>
              {salesByProduct.length === 0 ? (
                <p className="text-gray-600">No product sales for selected range.</p>
              ) : (
                <table className="table">
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>Quantity</th>
                      <th>Sales Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {salesByProduct.slice(0, 12).map(p => (
                      <tr key={p.name}>
                        <td>{p.name}</td>
                        <td>{p.qty}</td>
                        <td>{currency(p.total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );

  return (
    <div
      className="dashboard sales-report-page"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        boxSizing: "border-box",
        padding: "20px",
      }}
    >
      <h2 className="dashboard-title" style={{ marginBottom: 8 }}>Sales Report</h2>

      {/* Controls */}
      <div className="toolbar sr-toolbar" style={{ marginBottom: 12 }}>
        <div className="sr-controls">
          <div className="sr-group">
            <label className="sr-label">Date range:</label>
            <div className="sr-fields">
              <input type="date" className="input sr-input" value={rangeFrom} onChange={(e)=>setRangeFrom(e.target.value)} />
              <span className="sr-divider">to</span>
              <input type="date" className="input sr-input" value={rangeTo} onChange={(e)=>setRangeTo(e.target.value)} />
            </div>
          </div>
          <div className="sr-group">
            <label className="sr-label">Buwan:</label>
            <select className="input sr-input" value={selectedMonth} onChange={(e) => setSelectedMonth(e.target.value)}>
              {monthsLast6.map((m) => (
                <option key={m} value={m}>{m}</option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {loading && (
        <div style={{ background: "#F3F4F6", border: `1px solid ${UI.border}`, color: UI.muted, padding: 10, borderRadius: 6, marginBottom: 12 }}>
          Loading sales data...
        </div>
      )}

      {listenError && (
        <div style={{ background: "#FFF4D6", border: "1px solid #FACC15", color: "#92400E", padding: 10, borderRadius: 6, marginBottom: 12 }}>
          <span>Realtime connection interrupted ({listenError.code || "error"}). Using fallback when available.</span>
          <div style={{ marginTop: 8, display: "flex", gap: 8 }}>
            <button className="btn btn-outline" onClick={() => setReconnectTick((t) => t + 1)}>Retry connection</button>
          </div>
        </div>
      )}

      <div className="card" style={{ ...cardStyle, marginBottom: 16 }}>
        <h3 className="settings-section-title">Sales Report Views</h3>
        <div className="tabbar">
          <button
            className={drawerView === "summary" ? "tab active" : "tab"}
            onClick={() => { setDrawerView("summary"); setDrawerOpen(true); }}
          >
            Total sales
          </button>
          <button
            className={drawerView === "chart" ? "tab active" : "tab"}
            onClick={() => { setDrawerView("chart"); setDrawerOpen(true); }}
          >
            Sales chart
          </button>
          <button
            className={drawerView === "products" ? "tab active" : "tab"}
            onClick={() => { setDrawerView("products"); setDrawerOpen(true); }}
          >
            Sales by product
          </button>
        </div>
      </div>

      {Drawer()}
    </div>
  );
}
