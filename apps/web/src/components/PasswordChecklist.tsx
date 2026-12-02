"use client";
import { passwordChecks } from "@/lib/passwordRules";

/**
 * Lists every password rule and marks each one as the person's password meets it. Styled inline so it looks right on both the
 * dashboard dialog and the plain reset page. Pass `confirm` to also show whether the two passwords match.
 */
export function PasswordChecklist({ password, confirm }: { password: string; confirm?: string }) {
  const items = passwordChecks(password).map((c) => ({ key: c.key, label: c.label, met: c.met }));
  if (confirm !== undefined) items.push({ key: "match", label: "Both passwords match", met: password.length > 0 && password === confirm });
  return (
    <div>
      <p style={{ margin: "0 0 6px", fontSize: 12, fontWeight: 600 }}>Your password needs:</p>
      <ul aria-live="polite" style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 4 }}>
        {items.map((c) => (
          <li key={c.key} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: c.met ? "#16a34a" : undefined, opacity: c.met ? 1 : 0.7, fontWeight: c.met ? 600 : 400 }}>
            <span aria-hidden="true" style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 16, height: 16, borderRadius: "50%", border: `1.5px solid ${c.met ? "#16a34a" : "currentColor"}`, background: c.met ? "#16a34a" : "transparent", color: "#fff", fontSize: 10, lineHeight: 1 }}>
              {c.met ? "✓" : ""}
            </span>
            <span>
              {c.label}
              <span style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>{c.met ? " (done)" : " (not yet)"}</span>
            </span>
          </li>
        ))}
      </ul>
      <p style={{ margin: "8px 0 0", fontSize: 12, opacity: 0.7 }}>It also can&apos;t be a password you&apos;ve used recently.</p>
    </div>
  );
}
