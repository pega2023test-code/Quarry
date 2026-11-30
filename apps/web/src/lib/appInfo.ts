/**
 * The product's name and tagline as shown in the browser (header, login, installed-app name, alerts).
 * Set NEXT_PUBLIC_APP_NAME and NEXT_PUBLIC_APP_TAGLINE in the web app's environment.
 */
export const APP_NAME = process.env.NEXT_PUBLIC_APP_NAME?.trim() || "Quarry";
export const APP_TAGLINE = process.env.NEXT_PUBLIC_APP_TAGLINE?.trim() || "AI lead generation and web research";
/** Where privacy and terms questions go. Set NEXT_PUBLIC_CONTACT_EMAIL. */
export const CONTACT_EMAIL = process.env.NEXT_PUBLIC_CONTACT_EMAIL?.trim() || "support@example.com";
