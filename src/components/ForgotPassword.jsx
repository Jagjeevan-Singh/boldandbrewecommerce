import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { httpsCallable } from 'firebase/functions';
import { functions } from '../firebase';
import Header from './Header';
import './Login.css';

export default function ForgotPassword() {
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [step, setStep] = useState("email"); // "email" | "otp" | "success"
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const navigate = useNavigate();

  const handleRequestOTP = async (e) => {
    e.preventDefault();
    setError("");
    setMessage("");

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError('Please enter a valid email address.');
      return;
    }

    setIsSubmitting(true);
    try {
      const requestOTP = httpsCallable(functions, 'requestUserPasswordResetOTP');
      await requestOTP({ email: trimmedEmail });
      setMessage("OTP sent to your email. Please check your inbox.");
      setStep("otp");
    } catch (err) {
      setError(err.message || "Failed to send OTP. Please try again later.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleVerifyOTP = async (e) => {
    e.preventDefault();
    setError("");
    setMessage("");

    if (!otp || !newPassword) {
      setError("Please enter the OTP and your new password.");
      return;
    }

    setIsSubmitting(true);
    try {
      const verifyOTP = httpsCallable(functions, 'verifyUserPasswordResetOTP');
      await verifyOTP({ email: email.trim(), otp, newPassword });
      setMessage("Password reset successfully. You can now login.");
      setStep("success");
    } catch (err) {
      setError(err.message || "Failed to verify OTP.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <>
      <Header />
      <div className="login-bg">
        <div className="login-main-box">
          <div className="login-form-col" style={{margin: '0 auto', width: '100%'}}>
            <h2 className="login-title">Reset Password</h2>
            
            {step === "email" && (
              <>
                <p>Enter your email address to receive a password reset OTP.</p>
                <form onSubmit={handleRequestOTP} autoComplete="on">
                  <input
                    type="email"
                    placeholder="Email"
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    className="input"
                    autoComplete="email"
                    required
                  />
                  <button className="btn login-btn" type="submit" disabled={isSubmitting}>
                    {isSubmitting ? "Sending..." : "Send OTP"}
                  </button>
                </form>
              </>
            )}

            {step === "otp" && (
              <>
                <p>Enter the 6-digit OTP sent to <b>{email}</b> and your new password.</p>
                <form onSubmit={handleVerifyOTP}>
                  <input
                    type="text"
                    placeholder="6-digit OTP"
                    value={otp}
                    onChange={e => setOtp(e.target.value)}
                    className="input"
                    maxLength={6}
                    required
                  />
                  <input
                    type="password"
                    placeholder="New Password"
                    value={newPassword}
                    onChange={e => setNewPassword(e.target.value)}
                    className="input"
                    required
                  />
                  <button className="btn login-btn" type="submit" disabled={isSubmitting}>
                    {isSubmitting ? "Resetting..." : "Verify & Reset"}
                  </button>
                </form>
                <button className="register-back-btn" style={{marginTop:16}} onClick={() => { setStep("email"); setError(""); setMessage(""); }}>Back</button>
              </>
            )}

            {step === "success" && (
              <div style={{ textAlign: 'center', margin: '20px 0' }}>
                <p style={{ color: 'green', fontSize: '1.1rem', fontWeight: 'bold' }}>{message}</p>
                <button className="btn login-btn" style={{marginTop:20}} onClick={() => navigate('/login')}>Go to Login</button>
              </div>
            )}

            {message && step !== "success" && <div className="login-success">{message}</div>}
            {error && <div className="login-error">{error}</div>}
            
            {step !== "success" && (
              <button className="register-back-btn" style={{marginTop:16}} onClick={() => navigate('/login')}>Back to Login</button>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
