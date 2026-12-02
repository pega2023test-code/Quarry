"use client";
import { useState } from "react";
import { apiFetch } from "@/lib/apiClient";
import { LogoMark } from "@/components/LogoMark";
import { passwordError } from "@/lib/passwordRules";
import { PasswordChecklist } from "@/components/PasswordChecklist";
import { APP_NAME } from "@/lib/appInfo";

/**
 * Where the link in a "reset your password" email lands. By the time the person is here, /auth/callback has
 * already turned the link into a signed-in session (that is the only way to reach this page: the middleware
 * sends anyone without a session to the sign-in page), so choosing the new password is an update of their own
 * account, made through our API (which also refuses a recently used password).
 */
export default function ResetPasswordPage() {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    const rule = passwordError(password);
    if (rule) return setError(rule);
    if (password !== confirm) return setError("Passwords don't match.");
    setBusy(true);
    setError(null);
    try {
      // Through our API, which also refuses a password that was used recently.
      await apiFetch("/v1/me/password", { method: "POST", body: JSON.stringify({ password }), notify: false });
    } catch (e) {
      setBusy(false);
      return setError(e instanceof Error ? e.message : "Couldn't set the password.");
    }
    setBusy(false);
    setDone(true);
    setTimeout(() => {
      window.location.href = "/dashboard";
    }, 1500);
  }

  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 2 }}>
          <span style={{ display: "inline-flex", background: "var(--side, #0F172A)", borderRadius: 10, padding: 6 }}>
            <LogoMark size={22} />
          </span>
          <h1 style={{ margin: 0 }}>{APP_NAME}</h1>
        </div>

        {done ? (
          <>
            <p className="sub">Password updated</p>
            <p className="hint">You&apos;re signed in. Taking you to your dashboard…</p>
          </>
        ) : (
          <>
            <p className="sub">Choose a new password</p>
            <div className="field">
              <label htmlFor="new-password">New password</label>
              <input id="new-password" type={show ? "text" : "password"} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="confirm-password">Confirm new password</label>
              <input
                id="confirm-password"
                type={show ? "text" : "password"}
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && password && confirm && !busy && submit()}
              />
            </div>
            <label className="hint" style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 10, cursor: "pointer" }}>
              <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />
              Show passwords
            </label>
            <div className="hint" style={{ marginBottom: 12 }}>
              <PasswordChecklist password={password} confirm={confirm} />
            </div>
            <button className="btn primary" style={{ width: "100%", justifyContent: "center" }} onClick={submit} disabled={busy || !password || !confirm}>
              {busy ? "Saving…" : "Set new password"}
            </button>
            {error && (
              <p className="small" style={{ color: "var(--bad-ink)", marginTop: 12 }} role="alert">
                {error}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
