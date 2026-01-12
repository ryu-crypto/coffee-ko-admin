import React, { useState } from "react";
import Logo from "./Logo";
import { Link, useNavigate } from "react-router-dom"; // useNavigate for redirection
import { createUserWithEmailAndPassword } from "firebase/auth";
import { doc, setDoc } from "firebase/firestore";
import { auth, db } from "../firebase-config";

export default function Register() {
  // Use email instead of username for Firebase Auth
  const [email, setEmail] = useState(""); 
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const navigate = useNavigate();

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    if (password !== confirmPassword) {
      setError("Passwords do not match");
      setLoading(false);
      return;
    }

    try {
      // 1. Create the user account in Firebase Authentication
      const userCredential = await createUserWithEmailAndPassword(
        auth,
        email,
        password
      );
      const user = userCredential.user;

      // 2. Save the user's role to Firestore
      // The document ID is set to the user's unique Firebase UID
      await setDoc(doc(db, "users", user.uid), {
        email: user.email,
        role: "admin", // <--- THE KEY STEP: Assign the 'admin' role
        createdAt: new Date(),
      });

      console.log("Admin registered:", user.uid);
      // Redirect to the login page
      navigate("/login"); 

    } catch (firebaseError) {
      console.error("Registration Error:", firebaseError.message);
      
      // Provide user-friendly error messages
      if (firebaseError.code === 'auth/email-already-in-use') {
        setError("Email already in use. Please use a different one.");
      } else if (firebaseError.code === 'auth/weak-password') {
        setError("Password should be at least 6 characters.");
      } else {
        setError(firebaseError.message);
      }

    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="login-page" style={{ height: "100vh", display: "flex", justifyContent: "center", alignItems: "center", background: "#f7f7f7" }}>
      {/* Split Card */}
      <div style={{
        width: "960px",
        maxWidth: "95vw",
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        background: "#fff",
        borderRadius: "12px",
        boxShadow: "0 10px 30px rgba(0,0,0,0.12)",
        overflow: "hidden"
      }}>
        {/* Left image panel */}
        <div style={{
          position: "relative",
          minHeight: "520px",
          backgroundImage: "url('https://images.unsplash.com/photo-1504754524776-8f4f37790ca0?q=80&w=1200&auto=format&fit=crop')",
          backgroundSize: "cover",
          backgroundPosition: "center"
        }}>
          <span style={{ position: "absolute", left: 16, bottom: 16, color: "#fff", fontWeight: 600 }}>
            “Espres. Yourself.”
          </span>
        </div>

        {/* Right form panel */}
        <div style={{ padding: "40px" }}>
          {/* Logo above Register New Admin */}
           <div style={{ display: "flex", justifyContent: "center", marginBottom: "10px" }}>
             <Logo height={80} />
           </div>

           <h2 style={{ textAlign: "center", margin: 0, color: "#333" }}>Register New Admin</h2>
           

          <form onSubmit={handleSubmit} style={{ marginTop: 16 }}>
            <label style={{ display: "block", fontSize: 12, color: "#666" }}>Email</label>
            <input
              type="email"
              placeholder="you@example.com"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              style={{
                width: "100%",
                padding: "10px",
                margin: "8px 0 14px",
                borderRadius: "6px",
                border: "1px solid #cfd8dc"
              }}
            />

            <label style={{ display: "block", fontSize: 12, color: "#666" }}>Password</label>
            <input
              type="password"
              placeholder="Enter your password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              style={{
                width: "100%",
                padding: "10px",
                margin: "8px 0",
                borderRadius: "6px",
                border: "1px solid #cfd8dc"
              }}
            />

            <label style={{ display: "block", fontSize: 12, color: "#666" }}>Confirm Password</label>
            <input
              type="password"
              placeholder="Confirm your password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              style={{
                width: "100%",
                padding: "10px",
                margin: "8px 0",
                borderRadius: "6px",
                border: "1px solid #cfd8dc"
              }}
            />

            <button type="submit" disabled={loading} style={{
              width: "100%",
              padding: "12px",
              background: "#28a745",
              color: "#fff",
              border: 0,
              borderRadius: "6px",
              fontWeight: 600,
              cursor: "pointer"
            }}>
              {loading ? "Registering..." : "Register Admin"}
            </button>

            {error && (
              <p style={{ color: "#b00020", marginTop: 10 }}>{error}</p>
            )}

            <p style={{ textAlign: "center", marginTop: 16, color: "#555" }}>
              Already have an account? <Link to="/login" style={{ color: "#1e90ff" }}>Login here</Link>
            </p>
          </form>
        </div>
      </div>
    </div>
  );
}