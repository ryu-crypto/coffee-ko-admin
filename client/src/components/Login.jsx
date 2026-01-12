import React, { useState } from "react";
import Logo from "./Logo";
import { useNavigate, Link } from "react-router-dom";
import { signInWithEmailAndPassword, sendPasswordResetEmail } from "firebase/auth";
import { auth } from "../firebase-config";

export default function Login({ onLogin }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [resetMessage, setResetMessage] = useState("");
  const navigate = useNavigate();

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    try {
      const cred = await signInWithEmailAndPassword(auth, email, password);
      const admin = { name: cred.user.email };
      onLogin(admin);
      localStorage.setItem("adminName", admin.name);
      navigate("/");
    } catch (err) {
      console.error("Login error:", err);
      if (err.code === "auth/invalid-email") setError("Invalid email format");
      else if (err.code === "auth/user-not-found") setError("User not found");
      else if (err.code === "auth/wrong-password") setError("Incorrect password");
      else setError("Failed to login. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  const handlePasswordReset = async (e) => {
    e.preventDefault();
    setResetMessage("");
    setError("");
    try {
      if (!email) {
        setError("Please enter your email above to reset your password.");
        return;
      }
      await sendPasswordResetEmail(auth, email);
      setResetMessage("Reset link sent. Please check your email to change your password.");
    } catch (err) {
      console.error("Password reset error:", err);
      if (err.code === "auth/invalid-email") setError("Invalid email format");
      else if (err.code === "auth/user-not-found") setError("User not found");
      else setError("Failed to send reset link. Please try again.");
    }
  };

  return (
    <div
      className="login-page"
      style={{
        minHeight: "100vh",
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        padding: "24px",
      }}
    >
      {/* Split Card: Hero + Dark Form */}
      <div
        className="login-card login-card-split"
        style={{
          width: "1060px",
          maxWidth: "96vw",
          display: "grid",
          gridTemplateColumns: "1.15fr 1fr",
          borderRadius: "24px",
          overflow: "hidden",
          boxShadow: "0 18px 40px rgba(2, 8, 23, 0.35)",
        }}
      >
        {/* Left: Hero image */}
        <div
          className="login-hero login-hero-split"
          style={{
            position: "relative",
            backgroundImage: "url('/assets/login-hero.jpg')",
            backgroundSize: "cover",
            backgroundPosition: "center",
            minHeight: "560px",
          }}
        >
          <div className="login-hero-overlay">
            <div className="login-hero-brand">Coffee-Ko</div>
          </div>
        </div>

        {/* Right: Dark form panel */}
        <div className="login-panel login-panel-dark" style={{ padding: "40px 36px" }}>
          {/* Logo */}
          <div style={{ display: "flex", justifyContent: "center", marginBottom: "6px" }}>
            <Logo height={80} />
          </div>

          <h2 className="login-title">Welcome Back, Please login to your account</h2>
          <p className="login-subtitle">Sign in to manage orders and inventory</p>

          <form onSubmit={handleSubmit} style={{ marginTop: 16 }} noValidate>
            <label className="login-label" style={{ display: "block", fontSize: 12, color: "#cbd5e1" }}>Email address</label>
            <input
              type="email"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              className="input login-input login-input--dark"
              style={{
                width: "100%",
                margin: "8px 0 14px",
              }}
              autoFocus
            />

            <label className="login-label" style={{ display: "block", fontSize: 12, color: "#cbd5e1" }}>Password</label>
            <input
              type="password"
              placeholder="Enter your password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              className="input login-input login-input--dark"
              style={{
                width: "100%",
                margin: "8px 0",
              }}
            />

            <div className="login-row" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 12, color: "#cbd5e1" }}>
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                Remember me
              </label>
              <Link to="/reset-password" className="login-link" style={{ fontSize: 12, textDecoration: "none" }}>Forgot password?</Link>
            </div>
            {resetMessage && (
              <p className="success" style={{ fontSize: 12, marginTop: -4, marginBottom: 12 }}>{resetMessage}</p>
            )}

            <button
              type="submit"
              disabled={loading}
              className="btn login-submit login-submit--light"
              style={{ width: "100%", height: 44, fontWeight: 800, marginTop: 4 }}
            >
              {loading ? "Signing in..." : "Sign In"}
            </button>

            {error && <p style={{ color: "#b00020", marginTop: 12 }}>{error}</p>}
          </form>
        </div>
      </div>
    </div>
  );
}
