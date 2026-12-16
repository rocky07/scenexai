import { useState } from 'react';
import { api } from '../api.js';
import logo from '../../logo.png';

// Shown after login while the account still has a temporary password from an admin.
export default function ChangePassword({ onDone, onLogout }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const tooShort = next.length > 0 && next.length < 8;
  const mismatch = confirm.length > 0 && next !== confirm;

  async function submit(e) {
    e.preventDefault();
    setError('');
    if (next.length < 8) return setError('Passwords need at least 8 characters.');
    if (next !== confirm) return setError('The two new passwords do not match.');
    setBusy(true);
    try {
      await api('/auth/change-password', { method: 'POST', body: { current_password: current, new_password: next } });
      onDone();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login">
      <form className="login-card" onSubmit={submit}>
        <img className="login-logo" src={logo} alt="SceneX AI Group" />
        <h1>Choose a new password</h1>
        <p className="muted">Your login was set up with a temporary password. Choose your own before you continue.</p>

        <label>
          Temporary password
          <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
        </label>
        <label>
          New password (8+ characters)
          <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" minLength={8} required />
          {tooShort && <span className="hint">At least 8 characters.</span>}
        </label>
        <label>
          Confirm new password
          <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required />
          {mismatch && <span className="hint">Does not match yet.</span>}
        </label>

        {error && <div className="error">{error}</div>}

        <button className="btn primary block" disabled={busy || !current || !next || !confirm}>
          {busy ? 'Saving…' : 'Save and continue'}
        </button>
        <button type="button" className="btn ghost block" onClick={onLogout}>
          Log out
        </button>
      </form>
    </div>
  );
}
