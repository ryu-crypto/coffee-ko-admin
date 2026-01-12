import React from "react";
import "./SIdebar.css";
import Logo from "./Logo";
import { LayoutGrid, Utensils, PencilLine, User, Package, LineChart, Settings as SettingsIcon, LogOut, Tag } from "lucide-react";
import { useNavigate } from "react-router-dom";

export default function Sidebar({ onLogout, setActivePage, activePage }) {
  const navigate = useNavigate();

  const menuItems = [
     { name: "Dashboard", path: "/", icon: <LayoutGrid size={18} /> },
     { name: "Menu", path: "/menu", icon: <Utensils size={18} /> },
     { name: "Promotions", path: "/promotions", icon: <Tag size={18} /> },
     { name: "Orders", path: "/orders", icon: <PencilLine size={18} /> },
     { name: "Customers", path: "/customers", icon: <User size={18} /> },
     { name: "Inventory", path: "/inventory", icon: <Package size={18} /> },
     { name: "Sales Report", path: "/analytics", icon: <LineChart size={18} /> },
     { name: "Settings", path: "/settings", icon: <SettingsIcon size={18} /> },
   ];

  return (
    <aside className="sidebar">
      <div>
        {/* Logo + Brand */}
        <div className="sidebar-logo" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "8px", justifyContent: "center" }}>
          <Logo height={64} />
          <span style={{ fontWeight: 800, fontSize: "18px", color: "#ffffff", letterSpacing: "0.3px" }}>Coffee-Ko</span>
        </div>

        {/* Navigation */}
        <ul className="sidebar-menu">
          {menuItems.map((item) => (
            <li
              key={item.name}
              onClick={() => { setActivePage(item.name); navigate(item.path); }}
              className={activePage === item.name ? "active" : ""}
            >
              {item.icon}
              <span className="menu-label">{item.name}</span>
            </li>
          ))}
        </ul>
      </div>

      {/* Logout */}
      <button onClick={onLogout ? onLogout : () => navigate('/login')} className="sidebar-logout">
        <LogOut size={18} />
        <span>Logout</span>
      </button>
    </aside>
  );
}
