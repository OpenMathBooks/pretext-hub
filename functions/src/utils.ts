export function normalizeEmail(email: string): string {
  email = email.trim().toLowerCase();
  // If they use gmail strip any periods from the local part of the address. This is a common
  // convention for gmail addresses, and we want to avoid false negatives when matching author
  // emails. See https://support.google.com/mail/answer/7436150?hl=en for details.
  if (email.endsWith("@gmail.com")) {
    const [localPart, domain] = email.split("@");
    return `${localPart.replace(/\./g, "")}@${domain}`;
  }
  return email;
}

// "files" is reserved: /b/{id}/files/... routes to the standalone-files
// area before build slots are consulted, so a slot named files would be
// unreachable.
export const SLOT_RE = /^(?!files$)[a-z0-9_-]{1,50}$/;

const MAX_PATH_LEN = 500;

/**
 * Relative object paths from clients: no traversal, no absolute paths, no
 * backslashes or control characters, no empty segments.
 */
export function validRelativePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length === 0 || path.length > MAX_PATH_LEN) return false;
  if (/[\\\u0000-\u001f\u007f]/u.test(path)) return false;
  const segments = path.split("/");
  return segments.every((s) => s !== "" && s !== "." && s !== "..");
}
