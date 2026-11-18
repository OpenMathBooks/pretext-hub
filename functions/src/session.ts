import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { getAuth } from "firebase-admin/auth";
import { serialize } from "cookie";

// 14 days is the Firebase maximum for session cookies.
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

// The cookie MUST be named __session: Firebase Hosting strips every other
// cookie before invoking a rewritten function.
const COOKIE_NAME = "__session";

/**
 * POST /api/sessionLogin  { idToken: string }
 *
 * Exchanges a fresh Firebase ID token (from the sign-in page) for a
 * long-lived HttpOnly session cookie.
 */
export async function sessionLogin(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "private");
  if (req.method !== "POST") {
    res.status(405).json({ error: "POST only" });
    return;
  }
  const idToken = (req.body as { idToken?: unknown } | undefined)?.idToken;
  if (typeof idToken !== "string") {
    res.status(400).json({ error: "missing idToken" });
    return;
  }
  try {
    const decoded = await getAuth().verifyIdToken(idToken);
    if (decoded.email_verified !== true) {
      res.status(403).json({ error: "email not verified" });
      return;
    }
    // Only mint long-lived sessions from a fresh sign-in, so a leaked ID
    // token can't be upgraded to a 14-day session later.
    if (decoded.auth_time * 1000 < Date.now() - 5 * 60 * 1000) {
      res.status(401).json({ error: "recent sign-in required" });
      return;
    }
    const sessionCookie = await getAuth().createSessionCookie(idToken, {
      expiresIn: SESSION_TTL_MS,
    });
    res.setHeader(
      "Set-Cookie",
      serialize(COOKIE_NAME, sessionCookie, {
        maxAge: SESSION_TTL_MS / 1000,
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
      })
    );
    res.json({ status: "ok" });
  } catch {
    res.status(401).json({ error: "invalid ID token" });
  }
}

/** GET/POST /api/sessionLogout — clears the session cookie. */
export async function sessionLogout(_req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "private");
  res.setHeader(
    "Set-Cookie",
    serialize(COOKIE_NAME, "", {
      maxAge: 0,
      httpOnly: true,
      secure: true,
      sameSite: "lax",
      path: "/",
    })
  );
  res.redirect(302, "/");
}
