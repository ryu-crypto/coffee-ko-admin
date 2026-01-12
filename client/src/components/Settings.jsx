import React, { useEffect, useState } from "react";
import { auth } from "../firebase-config";

export default function Settings() {
  const [adminName, setAdminName] = useState("");
  const [adminRole, setAdminRole] = useState("employee");
  const [message, setMessage] = useState("");

  useEffect(() => {
    try {
      const name = localStorage.getItem("adminName") || auth.currentUser?.email || "";
      const role = localStorage.getItem("adminRole") || "employee";
      setAdminName(name);
      setAdminRole(role);
    } catch (_) {}
  }, []);

  const handleSave = (e) => {
    e.preventDefault();
    try {
      localStorage.setItem("adminName", adminName || "");
      localStorage.setItem("adminRole", adminRole || "employee");
      setMessage("Settings saved.");
      setTimeout(() => setMessage(""), 2000);
    } catch (_) {
      setMessage("Failed to save settings.");
      setTimeout(() => setMessage(""), 2000);
    }
  };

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

  return (
    <div style={{ padding: 24 }}>
      <h2 style={{ marginBottom: 16 }}>Admin Settings</h2>
      <form onSubmit={handleSave} style={{ maxWidth: 480 }}>
        <label style={{ display: "block", fontSize: 12, color: "#666" }}>Admin Name</label>
        <input
          type="text"
          value={adminName}
          onChange={(e) => setAdminName(e.target.value)}
          className="input"
          style={{ width: "100%", margin: "8px 0 14px" }}
        />

        <label style={{ display: "block", fontSize: 12, color: "#666" }}>Role</label>
        <select
          value={adminRole}
          onChange={(e) => setAdminRole(e.target.value)}
          className="input"
          style={{ width: "100%", margin: "8px 0 14px" }}
        >
          <option value="admin">admin</option>
          <option value="manager">manager</option>
          <option value="employee">employee</option>
        </select>

        <button type="submit" className="btn btn-primary" style={{ width: 160 }}>
          Save Settings
        </button>
        {message && <span style={{ marginLeft: 12, color: "#2e7d32" }}>{message}</span>}
      </form>

      <div style={{ marginTop: 24 }}>
        <h3 style={{ marginBottom: 8 }}>System Info</h3>
        <p style={{ margin: 0 }}>Server URL: <code>{SERVER_URL}</code></p>
        <p style={{ margin: 0 }}>Environment: <code>{(import.meta?.env?.MODE) || 'development'}</code></p>
      </div>
    </div>
  );
}