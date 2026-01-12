import React, { useState, useEffect } from "react";
import { BrowserRouter as Router, Routes, Route, Navigate } from "react-router-dom";
import { onAuthStateChanged, signOut } from "firebase/auth";
import { auth, db, REALTIME_ENABLED } from "./firebase-config";
import { doc, getDoc } from "firebase/firestore";


// Add a simple admin email whitelist (replace with your admin email)
const ADMIN_EMAIL_WHITELIST = ["admin@example.com"]; // TODO: replace with your admin email

import Sidebar from "./components/Sidebar";
import Header from "./components/Header";
import Dashboard from "./components/Dashboard";
import Menu from "./components/Menu";
import Orders from "./components/Order";
import Customers from "./components/CustomersRefactored";
import Analytics from "./components/Analytics";
import Settings from "./components/Settings";
import Login from "./components/Login";
import Register from "./components/Register";
import Inventory from "./components/Inventory";  // ✅ Added Inventory
import ResetPassword from "./components/ResetPassword";
import Promotions from "./components/Promotions";

function AppWrapper() { 4
  // Load admin info from Auth/localStorage if it exists
  const [user, setUser] = useState(null);
  const [activePage, setActivePage] = useState("Dashboard"); // Default to Dashboard

  useEffect(() => {
    if (user) setActivePage("Dashboard");
  }, [user]);

  // Keep React state in sync with Firebase Auth
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        // Temporarily allow any non-anonymous authenticated user into admin UI
        try {
          await firebaseUser.getIdTokenResult();
        } catch (_) {}
        const isAuthedNonAnon = !firebaseUser.isAnonymous;
        if (isAuthedNonAnon) {
          const email = firebaseUser.email || "Admin";
          setUser({ name: email });
          try {
            if (REALTIME_ENABLED) {
              const snap = await getDoc(doc(db, "users", firebaseUser.uid));
              const role = String(snap.data()?.role || "employee");
              localStorage.setItem("adminRole", role);
            } else {
              localStorage.setItem("adminRole", "employee");
            }
          } catch (_) {
            localStorage.setItem("adminRole", "employee");
          }
          localStorage.setItem("adminName", email);
        } else {
          setUser(null);
          localStorage.removeItem("adminName");
          localStorage.removeItem("adminRole");
        }
      } else {
        setUser(null);
        localStorage.removeItem("adminName");
        localStorage.removeItem("adminRole");
      }
    });
    return () => unsub && unsub();
  }, []);

  const handleLogin = async (admin) => {
    try {
      const firebaseUser = auth.currentUser;
      if (firebaseUser) {
        const isAuthedNonAnon = !firebaseUser.isAnonymous;
        if (isAuthedNonAnon) {
          const email = firebaseUser.email || admin?.name || "Admin";
          setUser({ name: email });
          localStorage.setItem("adminName", email);
          try {
            if (REALTIME_ENABLED) {
              const snap = await getDoc(doc(db, "users", firebaseUser.uid));
              const role = String(snap.data()?.role || "employee");
              localStorage.setItem("adminRole", role);
            } else {
              localStorage.setItem("adminRole", "employee");
            }
          } catch (_) {
            localStorage.setItem("adminRole", "employee");
          }
          setActivePage("Dashboard");
        } else {
          setUser(null);
          localStorage.removeItem("adminName");
          localStorage.removeItem("adminRole");
        }
      }
    } catch (_) {
      setUser(null);
      localStorage.removeItem("adminName");
      localStorage.removeItem("adminRole");
    }
  };

  const handleLogout = async () => {
    await signOut(auth);
    setUser(null);
    localStorage.removeItem("adminName");
    localStorage.removeItem("adminRole");
    setActivePage("Dashboard");
  };

  const isAdminEmail = () => {
    try {
      const name = localStorage.getItem("adminName") || "";
      return ADMIN_EMAIL_WHITELIST.includes(name);
    } catch (_) {
      return false;
    }
  };

  return (
    <Router>
      <div className="app-container">
        {user ? (
          <>
            <Sidebar activePage={activePage} setActivePage={setActivePage} onLogout={handleLogout} />
            <div className="main-content">
              <Header user={user} onLogout={handleLogout} />
              <Routes>
                <Route path="/" element={<Dashboard />} />
                <Route path="/dashboard" element={<Dashboard />} />
                <Route path="/menu" element={<Menu />} />
                <Route path="/orders" element={<Orders />} />
                <Route path="/customers" element={<Customers />} />
                <Route path="/analytics" element={<Analytics />} />
                <Route path="/settings" element={<Settings />} />
                <Route path="/inventory" element={<Inventory />} />
                <Route path="/promotions" element={<Promotions />} />
                <Route path="*" element={<Navigate to="/" />} />
              </Routes>
            </div>
          </>
        ) : (
          <Routes>
            {/* Auth routes */}
            <Route path="/login" element={<Login onLogin={handleLogin} />} />
            <Route path="/register" element={<Register />} />
            <Route path="/reset-password" element={<ResetPassword />} />
            {/* Explicit root redirect in not-auth state */}
            <Route path="/" element={<Navigate replace to="/login" />} />
            {/* Catch-all for any nested path when not authenticated (RR v6/7 compatible) */}
            <Route path="/*" element={<Navigate replace to="/login" />} />
          </Routes>
        )}
      </div>
    </Router>
  );
}

export default AppWrapper;
