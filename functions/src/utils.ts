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
