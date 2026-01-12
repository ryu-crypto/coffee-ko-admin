import React, { useState, useEffect } from "react";
import { collectionGroup, onSnapshot, collection } from "firebase/firestore";
import { db, auth, REALTIME_ENABLED } from "../firebase-config"; // adjust path if needed

export default function Customers() {
  const [customers, setCustomers] = useState([]);
  const [expandedCustomer, setExpandedCustomer] = useState(null);

  useEffect(() => {
    let unsub = null;
    const startListener = () => {
      if (unsub) {
        unsub();
        unsub = null;
      }
      if (!REALTIME_ENABLED) { setCustomers([]); return; }
      // Helper to transform a snapshot into grouped customers list
      const emitCustomers = (snapshot) => {
        const customerMap = {};
        const docs = snapshot.docs
          .map((doc) => ({ id: doc.id, ref: doc.ref, ...doc.data() }))
          .sort((a, b) => {
            const toTime = (t) => {
              try {
                if (!t) return 0;
                if (typeof t === "string") return new Date(t).getTime();
                if (typeof t === "number") return t;
                if (t && typeof t.toDate === "function") return t.toDate().getTime();
                return new Date(t).getTime();
              } catch { return 0; }
            };
            return toTime(b.timestamp || b.created_at || b.createdAt) - toTime(a.timestamp || a.created_at || a.createdAt);
          });

        docs.forEach((data) => {
          const customerName = data.customerName || data.customer || data.name || "Unknown";
          const items = Array.isArray(data.items) ? data.items : [];
          if (!customerMap[customerName]) customerMap[customerName] = [];
          customerMap[customerName].push({ id: data.id, products: items.map((item) => item.name).join(", ") });
        });

        const customerList = Object.entries(customerMap).map(([name, orders]) => ({ name, orders }));
        setCustomers(customerList);
      };

      // Fallback chain:
      const tryRootLower = () => {
        if (unsub) { unsub(); unsub = null; }
        const ref = collection(db, "orders");
        unsub = onSnapshot(
          ref,
          (snapshot) => {
            emitCustomers(snapshot);
            if ((snapshot.size || 0) === 0) {
              if (unsub) { unsub(); unsub = null; }
              tryRootUpper();
            }
          },
          (err) => {
            console.error("Customers listener (root orders) error:", err);
            tryRootUpper();
          }
        );
      };

      const tryRootUpper = () => {
        if (unsub) { unsub(); unsub = null; }
        const ref = collection(db, "Orders");
        unsub = onSnapshot(
          ref,
          (snapshot) => {
            emitCustomers(snapshot);
            if ((snapshot.size || 0) === 0) {
              if (unsub) { unsub(); unsub = null; }
              tryGroupLower();
            }
          },
          (err) => {
            console.error("Customers listener (root Orders) error:", err);
            tryGroupLower();
          }
        );
      };

      const tryGroupLower = () => {
        if (unsub) { unsub(); unsub = null; }
        const ref = collectionGroup(db, "orders");
        unsub = onSnapshot(
          ref,
          (snapshot) => {
            emitCustomers(snapshot);
            if ((snapshot.size || 0) === 0) {
              if (unsub) { unsub(); unsub = null; }
              tryGroupUpper();
            }
          },
          (err) => {
            console.error("Customers listener (group orders) error:", err);
          }
        );
      };

      const tryGroupUpper = () => {
        if (unsub) { unsub(); unsub = null; }
        const ref = collectionGroup(db, "Orders");
        unsub = onSnapshot(
          ref,
          (snapshot) => {
            emitCustomers(snapshot);
          },
          (err) => {
            console.error("Customers listener (group Orders) error:", err);
          }
        );
      };

      // Start with root lowercase orders, then cascade
      tryRootLower();
    };

    if (auth.currentUser) {
      startListener();
    }

    const authUnsub = auth.onAuthStateChanged(() => {
      if (auth.currentUser) {
        startListener();
      } else if (unsub) {
        unsub();
        unsub = null;
        setCustomers([]);
      }
    });

    return () => {
      if (unsub) unsub();
      if (authUnsub) authUnsub();
    };
  }, []);

  const toggleExpand = (name) => {
    setExpandedCustomer(expandedCustomer === name ? null : name);
  };

  return (
    <div className="dashboard">
      <h2 className="dashboard-title" style={{ fontSize: "1.8rem", marginBottom: "10px" }}>
        👥 Customers
      </h2>
      <p style={{ color: "#0b3d91", marginBottom: "25px" }}>
        Manage customers and view their latest orders.
      </p>

      {customers.length === 0 ? (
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
          No customers yet. Orders will appear here once received.
        </p>
      ) : (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))",
            gap: "20px",
          }}
        >
          {customers.map((customer, index) => (
            <div
              key={index}
              style={{
                background: "#fff",
                borderRadius: "16px",
                boxShadow: "0 4px 12px rgba(0,0,0,0.08)",
                padding: "20px",
                transition: "all 0.3s ease",
                border: "1px solid #eee",
              }}
              onMouseEnter={(e) =>
                (e.currentTarget.style.boxShadow = "0 6px 16px rgba(0,0,0,0.12)")
              }
              onMouseLeave={(e) =>
                (e.currentTarget.style.boxShadow = "0 4px 12px rgba(0,0,0,0.08)")
              }
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  marginBottom: "10px",
                }}
              >
                <div>
                  <h3 style={{ margin: "0", fontSize: "1.1rem", color: "#333" }}>
                    {customer.name}
                  </h3>
                  <span
                    style={{
                      background: "#e6f0ff",
                      color: "#1a73e8",
                      padding: "3px 8px",
                      borderRadius: "6px",
                      fontSize: "0.8rem",
                      fontWeight: "600",
                    }}
                  >
                    {customer.orders.length} Orders
                  </span>
                </div>

                <button
                  onClick={() => toggleExpand(customer.name)}
                  style={{
                    background: "#1a73e8",
                    color: "#fff",
                    border: "none",
                    borderRadius: "8px",
                    padding: "8px 12px",
                    cursor: "pointer",
                    fontSize: "0.9rem",
                    fontWeight: "500",
                    transition: "background 0.2s ease",
                  }}
                  onMouseEnter={(e) => (e.target.style.background = "#0b3d91")}
                  onMouseLeave={(e) => (e.target.style.background = "#1a73e8")}
                >
                  {expandedCustomer === customer.name ? "Hide Orders" : "View Orders"}
                </button>
              </div>

              {expandedCustomer === customer.name && (
                <div
                  style={{
                    background: "#e6f0ff",
                    borderRadius: "10px",
                    padding: "10px 15px",
                    marginTop: "10px",
                    border: "1px solid #cfe2ff",
                  }}
                >
                  <ul style={{ margin: 0, paddingLeft: "20px" }}>
                    {customer.orders.map((order, idx) => (
                      <li
                        key={idx}
                        style={{
                          marginBottom: "8px",
                          color: "#333",
                          fontSize: "0.9rem",
                          listStyleType: "disc",
                        }}
                      >
                        <span style={{ color: "#1a73e8", fontWeight: "600" }}>🧾</span>{" "}
                        {order.products}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
