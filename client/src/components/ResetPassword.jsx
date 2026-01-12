import React, { useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { sendPasswordResetEmail } from "firebase/auth";
import { auth } from "../firebase-config";

export default function ResetPassword() {
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setMessage("");
    setLoading(true);
    try {
      if (!email) {
        setError("Please enter your email.");
        return;
      }
      await sendPasswordResetEmail(auth, email);
      setMessage("Reset link sent. Check your email to change your password.");
    } catch (err) {
      console.error("Password reset error:", err);
      if (err.code === "auth/invalid-email") setError("Invalid email format");
      else if (err.code === "auth/user-not-found") setError("User not found");
      else setError("Failed to send reset link. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-container" style={{ display: "flex", justifyContent: "center", alignItems: "center", minHeight: "100vh" }}>
      <div className="login-card" style={{ width: 360, padding: 24, borderRadius: 8, boxShadow: "0 1px 6px rgba(0,0,0,0.12)", background: "#fff" }}>
        <h2 style={{ marginBottom: 12 }}>Reset Password</h2>
        <p style={{ fontSize: 13, color: "#555", marginBottom: 16 }}>Enter your account email and we will send a reset link.</p>
        <form onSubmit={handleSubmit}>
          <label style={{ display: "block", fontSize: 12, color: "#666" }}>Email</label>
          <input
            type="email"
            placeholder="you@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            className="input login-input"
            style={{ width: "100%", margin: "8px 0 14px" }}
          />

          <button type="submit" disabled={loading} className="btn btn-primary login-submit" style={{ width: "100%" }}>
            {loading ? "Sending..." : "Send Reset Link"}
          </button>

          {message && <p className="success" style={{ color: "#2e7d32", marginTop: 10 }}>{message}</p>}
          {error && <p className="error" style={{ color: "#b00020", marginTop: 10 }}>{error}</p>}

          <div style={{ textAlign: "center", marginTop: 16 }}>
            <Link to="/login" style={{ color: "#1e90ff", textDecoration: "none" }}>Back to Login</Link>
          </div>
        </form>
      </div>
    </div>
  );
}