/** The rules a new password must meet. Shared by the screens (to show the problem at once) and the API (which is what enforces them). */
export const PASSWORD_MIN_LENGTH = 5;

/** Every rule, in the order they are shown and checked: a short label for the checklist, the message when it is not met, and the test. */
export const PASSWORD_CHECKS: ReadonlyArray<{ key: string; label: string; message: string; test: (password: string) => boolean }> = [
  { key: "length", label: `At least ${PASSWORD_MIN_LENGTH} characters`, message: `Password must be at least ${PASSWORD_MIN_LENGTH} characters.`, test: (p) => p.length >= PASSWORD_MIN_LENGTH },
  { key: "upper", label: "One uppercase letter (A-Z)", message: "Password must include at least one uppercase letter.", test: (p) => /[A-Z]/.test(p) },
  { key: "lower", label: "One lowercase letter (a-z)", message: "Password must include at least one lowercase letter.", test: (p) => /[a-z]/.test(p) },
  { key: "number", label: "One number (0-9)", message: "Password must include at least one number.", test: (p) => /[0-9]/.test(p) },
  { key: "special", label: "One special character (for example ! @ # $)", message: "Password must include at least one special character.", test: (p) => /[^A-Za-z0-9]/.test(p) },
];

/** Each rule with whether the password meets it right now, for the live checklist. */
export function passwordChecks(password: string): Array<{ key: string; label: string; met: boolean }> {
  return PASSWORD_CHECKS.map((c) => ({ key: c.key, label: c.label, met: c.test(password) }));
}

/** The first unmet rule's message, or null when the password satisfies all of them. */
export function passwordError(password: string): string | null {
  return PASSWORD_CHECKS.find((c) => !c.test(password))?.message ?? null;
}
