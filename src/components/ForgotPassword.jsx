
import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { sendPasswordResetEmail } from 'firebase/auth';
import { auth } from '../firebase';
import Header from './Header';
import './Login.css';

export default function ForgotPassword() {
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const navigate = useNavigate();

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setMessage("");

    const trimmedEmail = email.trim();
    if (!trimmedEmail) {
      setError('Please enter a valid email address.');
      return;
    }

    setIsSubmitting(true);

    const PROJECT_ID = import.meta.env.VITE_FIREBASE_PROJECT_ID || 'boldandbrew-40d63';
    const REGION = import.meta.env.VITE_FIREBASE_FUNCTIONS_REGION || 'us-central1';
    const FUNCTIONS_BASE = import.meta.env.VITE_FIREBASE_FUNCTIONS_BASE_URL
      || (import.meta.env.VITE_USE_FIREBASE_EMULATOR === 'true'
        ? `http://localhost:5001/${PROJECT_ID}/${REGION}`
        : `https://${REGION}-${PROJECT_ID}.cloudfunctions.net`);

    const resetEndpoint = `${FUNCTIONS_BASE}/sendPasswordResetEmail`;

    try {
      const res = await fetch(resetEndpoint, {
        method: 'POST',
        mode: 'cors',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: trimmedEmail })
      });

      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(body.error || `Unable to send reset email. Received ${res.status}.`);
      }

      setMessage('If an account exists for that email, a password reset link has been sent. Please check your inbox and spam folder.');
    } catch (err) {
      const message = err.message || 'Unable to send reset email. Please try again later.';

      if (message.includes('Failed to fetch') || message.includes('NetworkError')) {
        try {
          await sendPasswordResetEmail(auth, trimmedEmail);
          setMessage('A password reset email has been sent via Firebase auth. Please check your inbox and spam folder.');
        } catch (firebaseErr) {
          const firebaseMessage = firebaseErr.code === 'auth/user-not-found'
            ? 'No account was found for this email address.'
            : firebaseErr.code === 'auth/invalid-email'
              ? 'Please enter a valid email address.'
              : firebaseErr.message || 'Unable to send reset email via Firebase. Please try again later.';
          setError(`${firebaseMessage} If you do not receive an email, check your spam folder.`);
        }
      } else {
        setError(`${message} If you do not receive an email, check your spam folder.`);
      }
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
            <p>Enter your email address to receive a password reset link.</p>
            <form onSubmit={handleSubmit} autoComplete="on">
              <input
                type="email"
                placeholder="Email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                className="input"
                autoComplete="email"
                required
              />
              <button className="btn login-btn" type="submit">Send Reset Link</button>
            </form>
            {message && <div className="login-success">{message}</div>}
            {error && <div className="login-error">{error}</div>}
            <button className="register-back-btn" style={{marginTop:16}} onClick={() => navigate('/login')}>Back to Login</button>
          </div>
        </div>
      </div>
    </>
  );
}
