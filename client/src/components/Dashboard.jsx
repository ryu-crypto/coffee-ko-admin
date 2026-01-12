import React, { useState, useEffect, useMemo } from "react";
import { LineChart, Line, XAxis, YAxis, Tooltip, CartesianGrid, ResponsiveContainer, BarChart, Bar, PieChart, Pie, Cell, Legend } from "recharts";
import { collection, onSnapshot, doc, addDoc, deleteDoc, updateDoc } from "firebase/firestore";
import { db, auth, REALTIME_ENABLED } from "../firebase-config";
import "./Dashboard.css";
const SERVER_URL = import.meta.env.VITE_SERVER_URL || "http://localhost:4001";

export default function Dashboard() {
  const rawName = localStorage.getItem("adminName") || "Admin";
  const adminName = rawName.split("@")[0];
  const shopStatus = "Online";

  const [inventory, setInventory] = useState([]);
  const [alerts, setAlerts] = useState([]);
  const [forecast, setForecast] = useState([]);
  const [orders, setOrders] = useState([]);
  const [uiReady, setUiReady] = useState(true);

  const [newItem, setNewItem] = useState("");
  const [newStock, setNewStock] = useState("");

  const INVENTORY_COLLECTION = "inventory";
  const ORDERS_COLLECTION = "orders";

  // 🔹 Load inventory (real-time from Firestore `inventory`), with server fallback when disabled
  useEffect(() => {
    let unsub = null;
    let pollId = null;
    const loadFromServer = async () => {
      try {
        const res = await fetch(`${SERVER_URL}/api/inventory`).catch(() => null);
        if (res && res.ok) {
          const data = await res.json();
          setInventory(Array.isArray(data) ? data : []);
        } else {
          setInventory([]);
        }
      } catch (_) {
        setInventory([]);
      }
    };
    const startListener = () => {
      if (unsub) { unsub(); unsub = null; }
      if (!REALTIME_ENABLED) {
        loadFromServer();
        pollId = setInterval(loadFromServer, 3000);
        return;
      }
      unsub = onSnapshot(
        collection(db, INVENTORY_COLLECTION),
        (snapshot) => {
          const data = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
          setInventory(data);
        },
        (err) => {
          console.error("Products listener error:", err);
        }
      );
    };
    if (auth.currentUser) startListener();
    const authUnsub = auth.onAuthStateChanged(() => {
      if (auth.currentUser) startListener();
      else {
        if (unsub) { unsub(); unsub = null; }
        if (pollId) { clearInterval(pollId); pollId = null; }
        setInventory([]);
      }
    });
    return () => { if (unsub) unsub(); if (authUnsub) authUnsub(); if (pollId) clearInterval(pollId); };
  }, []);

  // 🔹 Load orders and compute forecast
  useEffect(() => {
    let unsub = null;
    const startListener = () => {
      if (unsub) { unsub(); unsub = null; }
      if (!REALTIME_ENABLED) {
        (async () => {
          try {
            const res = await fetch(`${SERVER_URL}/api/forecast`).catch(() => null);
            if (res && res.ok) {
              const data = await res.json();
              const avg = Number(data?.forecast || 0);
              const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
              const daySales = days.map((day, i) => ({ day, sales: Math.round(avg * (0.8 + (i % 3) * 0.1)) }));
              setForecast(daySales);
            } else {
              setForecast([]);
            }
          } catch (_) {
            setForecast([]);
          }
        })();
        return;
      }
      unsub = onSnapshot(
        collection(db, ORDERS_COLLECTION),
        (snapshot) => {
          const list = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
          setOrders(list);
          const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
          const totalsByDay = { Sun: 0, Mon: 0, Tue: 0, Wed: 0, Thu: 0, Fri: 0, Sat: 0 };
          list
            .filter((o) => String(o.status || "").toLowerCase() === "completed")
            .forEach((o) => {
              const date = new Date(o.completed_at || o.created_at || o.createdAt || Date.now());
              const day = days[date.getDay()];
              const total = o.total_price || (Array.isArray(o.items)
                ? o.items.reduce((sum, item) => {
                    const price = Number(item.price || 0);
                    const qty = Number(item.quantity || 1);
                    return sum + price * qty;
                  }, 0)
                : 0);
              totalsByDay[day] = (totalsByDay[day] || 0) + total;
            });
          const daySales = days.map((day) => ({ day, sales: totalsByDay[day] || 0 }));
          setForecast(daySales);
        },
        (err) => {
          console.error("Orders (forecast) listener error:", err);
        }
      );
    };
    if (auth.currentUser) startListener();
    const authUnsub = auth.onAuthStateChanged(() => {
      if (auth.currentUser) startListener();
      else if (unsub) { unsub(); unsub = null; setForecast([]); setOrders([]); }
    });
    return () => { if (unsub) unsub(); if (authUnsub) authUnsub(); };
  }, []);

  // Helpers
  const getOrderTotal = (order) => {
    return (
      order.total_price ||
      (Array.isArray(order.items)
        ? order.items.reduce((sum, item) => {
            const price = Number(item.price || 0);
            const qty = Number(item.quantity || 1);
            return sum + price * qty;
          }, 0)
        : 0)
    );
  };

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfWeek = new Date(now);
  startOfWeek.setDate(now.getDate() - 6);
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const salesToday = useMemo(() => {
    return orders
      .filter((o) => String(o.status || "").toLowerCase() === "completed")
      .filter((o) => new Date(o.completed_at || o.created_at || o.createdAt || 0) >= startOfToday)
      .reduce((sum, o) => sum + getOrderTotal(o), 0);
  }, [orders]);

  const salesWeek = useMemo(() => {
    return orders
      .filter((o) => String(o.status || "").toLowerCase() === "completed")
      .filter((o) => new Date(o.completed_at || o.created_at || o.createdAt || 0) >= startOfWeek)
      .reduce((sum, o) => sum + getOrderTotal(o), 0);
  }, [orders]);

  const salesMonth = useMemo(() => {
    return orders
      .filter((o) => String(o.status || "").toLowerCase() === "completed")
      .filter((o) => new Date(o.completed_at || o.created_at || o.createdAt || 0) >= startOfMonth)
      .reduce((sum, o) => sum + getOrderTotal(o), 0);
  }, [orders]);

  const orderCount = useMemo(() => orders.length, [orders]);

  const bestSelling = useMemo(() => {
    const counts = {};
    orders.forEach((o) => {
      if (Array.isArray(o.items)) {
        o.items.forEach((item) => {
          const name = item.name || "Unknown";
          const qty = Number(item.quantity || 1);
          counts[name] = (counts[name] || 0) + qty;
        });
      }
    });
    const entries = Object.entries(counts);
    if (entries.length === 0) return "N/A";
    entries.sort((a, b) => b[1] - a[1]);
    return entries[0][0];
  }, [orders]);

  // Metrics like reference UI
  const completedOrders = useMemo(
    () => orders.filter((o) => String(o.status || "").toLowerCase() === "completed"),
    [orders]
  );
  const grossSales = useMemo(
    () => completedOrders.reduce((sum, o) => sum + getOrderTotal(o), 0),
    [completedOrders]
  );
  const averageSales = useMemo(
    () => (completedOrders.length ? grossSales / completedOrders.length : 0),
    [grossSales, completedOrders]
  );
  const newSales = salesToday;
  const grossProfits = useMemo(() => grossSales * 0.35, [grossSales]);

  // Monthly series removed (Revenue vs Costs chart deleted)

  // Unit sold donut data
  const unitsData = useMemo(() => {
    let totalUnits = 0;
    let todayUnits = 0;
    orders.forEach((o) => {
      const items = Array.isArray(o.items) ? o.items : [];
      const orderUnits = items.reduce((s, it) => s + Number(it.quantity || 1), 0);
      totalUnits += orderUnits;
      const when = new Date(o.completed_at || o.created_at || o.createdAt || 0);
      if (when >= startOfToday) todayUnits += orderUnits;
    });
    return { totalUnits, todayUnits };
  }, [orders]);

  const recentActivity = useMemo(() => {
    const sorted = [...orders].sort((a, b) => {
      const ta = new Date(a.completed_at || a.created_at || a.createdAt || 0).getTime();
      const tb = new Date(b.completed_at || b.created_at || b.createdAt || 0).getTime();
      return tb - ta;
    });
    return sorted.slice(0, 5);
  }, [orders]);

  // ✅ Timeframe for Top Product Sales
  const [topSalesTimeframe, setTopSalesTimeframe] = useState("month"); // today | week | month | all

  // ✅ Top Product Sales (aggregate from completed orders; independent of inventory)
  const topProductRows = useMemo(() => {
    // filter completed orders by timeframe
    const sourceOrders = completedOrders.filter((o) => {
      const when = new Date(o.completed_at || o.created_at || o.createdAt || 0);
      switch (topSalesTimeframe) {
        case "today":
          return when >= startOfToday;
        case "week":
          return when >= startOfWeek;
        case "month":
          return when >= startOfMonth;
        default:
          return true; // all
      }
    });

    const map = new Map();
    sourceOrders.forEach((o) => {
      const items = Array.isArray(o.items) ? o.items : [];
      items.forEach((it) => {
        const name = it.name || "Unknown";
        const qty = Number(it.quantity || 1);
        const price = Number(it.price || 0);
        const row = map.get(name) || { name, units: 0, revenue: 0, stock: null };
        row.units += qty;
        row.revenue += price * qty;
        map.set(name, row);
      });
    });
    // attach stock info when available
    const stockIndex = new Map(inventory.map((p) => [p.name, Number(p.stock || 0)]));
    map.forEach((row, name) => {
      if (stockIndex.has(name)) row.stock = stockIndex.get(name);
    });
    return Array.from(map.values()).sort((a, b) => b.units - a.units);
  }, [completedOrders, inventory, topSalesTimeframe]);

  // 🔹 Compute low-stock alerts
  useEffect(() => {
    const lowStockAlerts = inventory
      .filter((item) => {
        const reorder = Number(item.reorderLevel || 0);
        if (reorder <= 0) return false;
        const threshold = Math.ceil(reorder * 0.25);
        return Number(item.stock || 0) <= threshold;
      })
      .map((item) => {
        const threshold = Math.ceil(Number(item.reorderLevel || 0) * 0.25);
        return `${item.name} mababa ang stock (≤ ${threshold})`;
      });
    setAlerts(lowStockAlerts);
  }, [inventory]);

  // 🔹 Restock all low items (write back to `inventory`)
  const restockLowItems = async () => {
    const RESTOCK_TO = 50;
    const lows = inventory.filter((it) => {
      const reorder = Number(it.reorderLevel || 0);
      if (reorder <= 0) return false;
      const threshold = Math.ceil(reorder * 0.25);
      return Number(it.stock || 0) <= threshold;
    });
    if (lows.length === 0) {
      alert("Walang low-stock items.");
      return;
    }
    try {
      await Promise.all(
        lows.map((it) => updateDoc(doc(db, INVENTORY_COLLECTION, it.id), { stock: RESTOCK_TO }))
      );
      alert(`Na-restock: ${lows.length} item(s) to ${RESTOCK_TO}.`);
    } catch (err) {
      console.error("Restock failed:", err);
      alert("Restock failed. Check Firestore rules.");
    }
  };

  // 🔹 Add new inventory item (create in `inventory`)
  const addInventory = async () => {
    if (!newItem || !newStock) return;
    try {
      await addDoc(collection(db, INVENTORY_COLLECTION), {
        name: newItem,
        stock: parseInt(newStock),
      });
      setNewItem("");
      setNewStock("");
    } catch (err) {
      console.error("Failed to add item:", err);
      alert("Failed to add item. Check your Firestore rules.");
    }
  };

  // 🔹 Remove item (delete from `inventory`)
  const removeItem = async (id) => {
    try {
      await deleteDoc(doc(db, INVENTORY_COLLECTION, id));
    } catch (err) {
      console.error("Failed to remove item:", err);
    }
  };

  // Removed page-level logo on the right side of the Dashboard header
  // const shopLogo = "/assets/coffee-ko-logo.png";

  // Return the original Dashboard content but styled via dark theme (CSS)
  const oldView = (
    <div className="dashboard-container">
      {/* Header */}
      <div className="header">
        <div>
          <h2>Dashboard</h2>
        </div>
      </div>

      {/* Low-Stock Alerts */}
      {/* Low-Stock Alerts section removed as requested */}

      {/* KPI Cards */}
      <div className="kpi-grid">
        <div className="kpi-card">
          <span className="kpi-title">Total Sales</span>
          <span className="kpi-value">₱{grossSales.toLocaleString()}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-title">Average Sales</span>
          <span className="kpi-value">₱{averageSales.toFixed(0).toLocaleString()}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-title">New Sales</span>
          <span className="kpi-value">₱{newSales.toLocaleString()}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-title">Gross Profits</span>
          <span className="kpi-value">₱{grossProfits.toLocaleString()}</span>
        </div>
      </div>

      {/* Middle: Unit Sold */}
      <div className="middle-grid">
        <div className="panel">
          <div className="panel-title">Unit Sold</div>
          <ResponsiveContainer width="100%" height={240}>
            <PieChart>
              <Pie
                data={[
                  { name: "Today", value: unitsData.todayUnits },
                  { name: "Others", value: Math.max(unitsData.totalUnits - unitsData.todayUnits, 0) },
                ]}
                dataKey="value"
                nameKey="name"
                innerRadius={60}
                outerRadius={90}
                paddingAngle={3}
              >
                <Cell fill="#48b6d3" />
                <Cell fill="#7d5cdb" />
              </Pie>
              <Legend />
              <Tooltip />
            </PieChart>
          </ResponsiveContainer>
        </div>
      </div>

      {/* Bottom: Top Products + Mini Chart + Recent Activity */}
      <div className="bottom-grid">
        <div className="panel">
          <div className="panel-title" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span>Top Product Sales</span>
            <select
              value={topSalesTimeframe}
              onChange={(e) => setTopSalesTimeframe(e.target.value)}
              style={{ border: "1px solid #334155", background: "#0b1220", color: "#e2e8f0", borderRadius: 6, padding: "6px 8px", fontSize: 13 }}
            >
              <option value="today">Today</option>
              <option value="week">This Week</option>
              <option value="month">This Month</option>
              <option value="all">All Time</option>
            </select>
          </div>
          <table className="top-table">
            <thead>
              <tr>
                <th>Product name</th>
                <th>Units Sold</th>
              </tr>
            </thead>
            <tbody>
              {topProductRows
                .slice(0, 5)
                .map((row, idx) => (
                  <tr key={idx}>
                    <td>{row.name}</td>
                    <td>{row.units}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
        {/* Removed mini Revenue vs Costs chart */}
        <div className="panel">
          <div className="panel-title">Recent Activity</div>
          {recentActivity.length === 0 ? (
            <p className="muted">No recent activity</p>
          ) : (
            <ul className="activity-list">
              {recentActivity.map((o) => {
                const total = getOrderTotal(o);
                const when = new Date(o.completed_at || o.created_at || o.createdAt || Date.now()).toLocaleString();
                const customerName = o.customerName || o.customer || o.name || "Unknown";
                return (
                  <li key={o.id}>
                    <span className="activity-order">Order #{String(o.id).substring(0, 6)}</span>
                    {" "}- {String(o.status || "pending").toUpperCase()} - ₱{total.toLocaleString()} ({when}) — by {customerName}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );

  // STEP-style cards data (based on completed orders' product aggregates)
  const stepCards = useMemo(() => {
    const completed = orders.filter((o) => String(o.status || "").toLowerCase() === "completed");
    const agg = {};
    completed.forEach((o) => {
      (o.items || []).forEach((it) => {
        const key = it.name || "Unknown";
        const qty = Number(it.quantity || 1);
        const price = Number(it.price || it.unit_price || 0);
        if (!agg[key]) agg[key] = { name: key, units: 0, revenue: 0 };
        agg[key].units += qty;
        agg[key].revenue += qty * price;
      });
    });
    return Object.values(agg).sort((a, b) => b.units - a.units).slice(0, 10);
  }, [orders]);

  // STEP-style Dashboard view
  const roomsView = (
    <div className="step-dashboard">
      <div className="step-topbar">
        <div className="step-title">
          <span className="brand">Coffee-Ko</span>
          <span className="chev">›</span>
          <span className="page">Dashboard</span>
        </div>
        <div className="step-actions">
          <button className="btn primary">Find Room</button>
          <button className="btn outline">Join Room</button>
          <input className="input year" placeholder="2025" />
          <input className="input year" placeholder="2028" />
          <select className="input semester">
            <option>1st Semester</option>
            <option>2nd Semester</option>
          </select>
          <div className="search-wrap">
            <input className="input search" placeholder="Search" />
            <button className="btn primary">Search</button>
          </div>
        </div>
      </div>

      <div className="step-content">
        <div className="cards-grid">
          {stepCards.length === 0 ? (
            <div className="empty-note">No data available yet.</div>
          ) : (
            stepCards.map((c) => (
              <div className="step-card" key={c.name}>
                <div className="card-title">{c.name}</div>
                <div className="card-meta">Units Sold: {c.units}</div>
                <div className="card-meta">Revenue: ₱{Number(c.revenue || 0).toLocaleString()}</div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );

  // Return original dashboard view (white/blue style)
  return oldView;
}
