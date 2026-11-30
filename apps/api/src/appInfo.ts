/** The product's name as people read it in emails and receipts. Set APP_NAME on the API and the worker. */
export function appName(): string {
  return process.env.APP_NAME?.trim() || "Quarry";
}

/** A short line under the name in emails. Set APP_TAGLINE (optional). */
export function appTagline(): string {
  return process.env.APP_TAGLINE?.trim() || "";
}
