import { PASSWORD_MIN_LENGTH } from "@app/core";

// The rules themselves are in @app/core, so the screens and the API enforce exactly the same ones.
export { PASSWORD_MIN_LENGTH, passwordChecks, passwordError } from "@app/core";

/** The rules a new password must meet, in plain words, for showing beside the field. */
export const PASSWORD_RULES_HINT = `At least ${PASSWORD_MIN_LENGTH} characters, with an uppercase letter, a lowercase letter, a number, and a special character. It can't be one you've used recently.`;
