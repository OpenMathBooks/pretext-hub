import type { Response } from "express";

// Even error pages must be Cache-Control: private — Hosting's CDN sits in
// front of every response from this function.

/** Every dynamic value interpolated into page HTML must pass through here. */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function page(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} — OMB Instructors</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; max-width: 40rem;
           margin: 15vh auto; padding: 0 1.5rem; color: #1a1a2e; line-height: 1.6; }
    h1 { font-size: 1.6rem; }
    p { color: #555; }
    a { color: #2a5db0; }
  </style>
</head>
<body>
  <h1>${title}</h1>
  ${body}
  <p><a href="/">Open Math Books - For Instructors</a></p>
</body>
</html>`;
}

export function notFoundPage(res: Response): void {
  res
    .status(404)
    .setHeader("Cache-Control", "private")
    .type("html")
    .send(page("Not found", "<p>There's nothing at this address.</p>"));
}

export function deniedPage(
  res: Response,
  opts: { email: string; bookId: string; contactEmail: string | null }
): void {
  const contactEmail = opts.contactEmail ? escapeHtml(opts.contactEmail) : null;
  const contact = contactEmail
    ? `contact <a href="mailto:${contactEmail}">${contactEmail}</a> to request access`
    : "contact the book's author to request access";
  res
    .status(403)
    .setHeader("Cache-Control", "private")
    .type("html")
    .send(
      page(
        "Access needed",
        `<p>You're signed in as <strong>${escapeHtml(opts.email)}</strong>, which isn't on the
         instructor list for this book. If you're an instructor, ${contact} —
         mention the email address above.</p>
         <p>Signed in with the wrong account? <a href="/api/sessionLogout">Sign out</a>
         and try again.</p>`
      )
    );
}
