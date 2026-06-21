import { useState } from "react";
import { signInWithEmailAndPassword } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { useNavigate } from "react-router-dom";
import { auth, db, functions } from "../firebase";
import { httpsCallable } from "firebase/functions";
import "./AdminLogin.css";

import logo from "../assets/logo.png";

export default function AdminLogin() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const navigate = useNavigate();

  // Reset password states
  const [resetMode, setResetMode] = useState(false);
  const [resetStep, setResetStep] = useState("email"); // "email" | "otp"
  const [resetEmail, setResetEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [newPassword, setNewPassword] = useState("");

  const handleLogin = async (e) => {
    e.preventDefault();
    setError("");
    setLoading(true);

    try {
      const userCred = await signInWithEmailAndPassword(auth, email, password);
      const uid = userCred.user.uid;

      // Check if user is admin in users collection
      const docRef = doc(db, "users", uid);
      const docSnap = await getDoc(docRef);

      if (docSnap.exists() && (docSnap.data().isAdmin === true || docSnap.data().role === "owner")) {
        navigate("/admin");
      } else {
        setError("You are not an admin.");
      }
    } catch (err) {
      setError("Login failed. Please check your credentials.");
    } finally {
      setLoading(false);
    }
  };

  const handleRequestOTP = async (e) => {
    e.preventDefault();
    setError("");
    setSuccess("");
    setLoading(true);
    try {
      const requestOTP = httpsCallable(functions, 'requestAdminPasswordResetOTP');
      await requestOTP({ email: resetEmail });
      setSuccess("OTP sent to your email. Please check your inbox.");
      setResetStep("otp");
    } catch (err) {
      setError(err.message || "Failed to send OTP.");
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOTP = async (e) => {
    e.preventDefault();
    setError("");
    setSuccess("");
    setLoading(true);
    try {
      const verifyOTP = httpsCallable(functions, 'verifyAdminPasswordResetOTP');
      await verifyOTP({ email: resetEmail, otp, newPassword });
      setSuccess("Password reset successfully. You can now login.");
      setResetMode(false);
      setResetStep("email");
      setEmail(resetEmail); // prefill login email
      setResetEmail("");
      setOtp("");
      setNewPassword("");
    } catch (err) {
      setError(err.message || "Failed to verify OTP.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="admin-login-bg">
      <div className="admin-login-container">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", marginBottom: "0.5rem" }}>
          <img src={logo} alt="Bold & Brew Logo" className="admin-login-logo" style={{ borderRadius: "50%", background: "#fff" }} />
        </div>
        <div className="admin-login-title">
          {resetMode ? "Reset Password" : "Admin Login"}
        </div>
        
        {!resetMode ? (
          <form className="admin-login-form" onSubmit={handleLogin}>
            <input
              className="admin-login-input"
              type="email"
              placeholder="Admin Email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
            />
            <input
              className="admin-login-input"
              type="password"
              placeholder="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
            />
            <button className="admin-login-btn" type="submit" disabled={loading}>
              {loading ? "Logging in..." : "Login"}
            </button>
            <div className="admin-login-forgot-link" onClick={() => { setResetMode(true); setError(""); setSuccess(""); }}>
              Forgot Password?
            </div>
          </form>
        ) : (
          <div className="admin-login-form">
            {resetStep === "email" ? (
              <form onSubmit={handleRequestOTP}>
                <input
                  className="admin-login-input"
                  type="email"
                  placeholder="Admin Email"
                  value={resetEmail}
                  onChange={(e) => setResetEmail(e.target.value)}
                  required
                />
                <button className="admin-login-btn" type="submit" disabled={loading}>
                  {loading ? "Sending OTP..." : "Send OTP"}
                </button>
              </form>
            ) : (
              <form onSubmit={handleVerifyOTP}>
                <input
                  className="admin-login-input"
                  type="text"
                  placeholder="6-digit OTP"
                  value={otp}
                  onChange={(e) => setOtp(e.target.value)}
                  maxLength={6}
                  required
                />
                <input
                  className="admin-login-input"
                  type="password"
                  placeholder="New Password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  required
                />
                <button className="admin-login-btn" type="submit" disabled={loading}>
                  {loading ? "Resetting..." : "Verify & Reset"}
                </button>
              </form>
            )}
            <div className="admin-login-forgot-link" onClick={() => { setResetMode(false); setResetStep("email"); setError(""); setSuccess(""); }}>
              Back to Login
            </div>
          </div>
        )}

        {error && <div className="admin-login-error">{error}</div>}
        {success && <div className="admin-login-success" style={{ color: "green", marginTop: "1rem", fontSize: "0.9rem", textAlign: "center" }}>{success}</div>}
      </div>
    </div>
  );
}