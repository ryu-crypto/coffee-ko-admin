import React from "react";

export default function Header() {
  // Get admin name from localStorage (set during login)
  let adminName = localStorage.getItem("adminName") || "Admin";

  // Remove everything after @ (e.g., @gmail.com, @yahoo.com)
  if (adminName.includes("@")) {
    adminName = adminName.split("@")[0];
  }

  // Logo removed in header per request

  return (
    <header
      style={{
        display: "flex",
        justifyContent: "flex-end",
        alignItems: "center",
        padding: "10px 20px",
        background: "#fff",
        borderBottom: "1px solid #ddd",
      }}
    >
      {/* Right: Admin Name removed */}
      <div>
        {/* intentionally blank */}
      </div>
    </header>
  );
}
