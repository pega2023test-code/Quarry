/** The product's name as people read it in emails. Set APP_NAME on the API and the worker. */
export function appName(): string {
  return process.env.APP_NAME?.trim() || "Quarry";
}
