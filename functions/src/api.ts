import { onRequest } from "firebase-functions/v2/https";
import type { Request } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { getAuth } from "firebase-admin/auth";
import type { DecodedIdToken } from "firebase-admin/auth";
import type { Response } from "express";
import { parse as parseCookies } from "cookie";
import { getBook, checkAccess } from "./access";
import type { BookInfo, AccessDecision } from "./access";
import {
  handleMe,
  handleGetBook,
  handlePatchBook,
  handleListInstructors,
  handleAddInstructor,
  handleRemoveInstructor,
  handlePutLayout,
} from "./apiBooks";
import { handleAdminListBooks, handleAdminCreateBook, handleAdminDeleteBook } from "./apiAdmin";
import {
  handlePublishStart,
  handlePublishSign,
  handlePublishFinish,
  handleFilesSign,
  handleFilesDelete,
  handleBuildDelete,
} from "./apiPublish";

const BOOK_ID_RE = /^[a-z0-9_-]{1,60}$/;

/**
 * /api/** — everything the dashboard and book pages call.
 *
 * Auth model: the browser holds only the HttpOnly __session cookie (the
 * sign-in page discards its Firebase SDK auth after minting it), so the
 * client can never use the Firestore/Storage SDKs directly. Every read and
 * write flows through here, authenticated exactly like serveMaterials.
 */
export const api = onRequest({ memory: "256MiB" }, async (req, res) => {
  // Hosting's CDN sits in front; nothing under /api may ever be cached.
  res.setHeader("Cache-Control", "private, no-store");

  // The session cookie is SameSite=Lax, which already blocks cross-site
  // POSTs, but belt-and-braces: reject state-changing requests whose
  // Origin doesn't match the host Hosting forwarded.
  if (req.method !== "GET" && !sameOrigin(req)) {
    res.status(403).json({ error: "cross-origin request rejected" });
    return;
  }

  const sessionCookie = parseCookies(req.headers.cookie ?? "")["__session"];
  let claims: DecodedIdToken;
  try {
    claims = await getAuth().verifySessionCookie(sessionCookie ?? "");
  } catch {
    res.status(401).json({ error: "sign-in required" });
    return;
  }

  try {
    await route(req, res, claims);
  } catch (err) {
    logger.error("api error", { path: req.path, method: req.method, err });
    if (!res.headersSent) res.status(500).json({ error: "internal error" });
  }
});

async function route(req: Request, res: Response, claims: DecodedIdToken): Promise<void> {
  const method = req.method;
  const path = req.path.replace(/\/+$/, "");

  if (path === "/api/me" && method === "GET") {
    return handleMe(req, res, claims);
  }

  if (path === "/api/admin/books") {
    if (method === "GET") return handleAdminListBooks(req, res, claims);
    if (method === "POST") return handleAdminCreateBook(req, res, claims);
  }
  if (path === "/api/admin/books/delete" && method === "POST") {
    return handleAdminDeleteBook(req, res, claims);
  }

  const bookMatch = path.match(/^\/api\/books\/([^/]+)(\/.*)?$/);
  if (bookMatch) {
    const bookId = bookMatch[1];
    const sub = bookMatch[2] ?? "";
    if (!BOOK_ID_RE.test(bookId)) {
      res.status(404).json({ error: "no such book" });
      return;
    }
    if (sub === "") {
      if (method === "GET") return handleGetBook(req, res, claims, bookId);
      if (method === "PATCH") return handlePatchBook(req, res, claims, bookId);
    }
    if (sub === "/layout" && method === "PUT") {
      return handlePutLayout(req, res, claims, bookId);
    }
    if (sub === "/instructors") {
      if (method === "GET") return handleListInstructors(req, res, claims, bookId);
      if (method === "POST") return handleAddInstructor(req, res, claims, bookId);
    }
    if (sub === "/instructors/remove" && method === "POST") {
      return handleRemoveInstructor(req, res, claims, bookId);
    }
    if (method === "POST") {
      if (sub === "/publish/start") return handlePublishStart(req, res, claims, bookId);
      if (sub === "/publish/sign") return handlePublishSign(req, res, claims, bookId);
      if (sub === "/publish/finish") return handlePublishFinish(req, res, claims, bookId);
      if (sub === "/files/sign") return handleFilesSign(req, res, claims, bookId);
      if (sub === "/files/delete") return handleFilesDelete(req, res, claims, bookId);
      if (sub === "/builds/delete") return handleBuildDelete(req, res, claims, bookId);

    }
  }

  res.status(404).json({ error: "no such endpoint" });
}

/**
 * True when the request has no Origin header (same-origin GETs, curl) or
 * its Origin host matches the host the browser addressed. Hosting puts the
 * original host in x-forwarded-host when it invokes the function.
 */
function sameOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin || typeof origin !== "string") return true;
  const forwarded = req.headers["x-forwarded-host"];
  const host = (typeof forwarded === "string" ? forwarded.split(",")[0].trim() : "") ||
    req.headers.host || "";
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/**
 * Authorize `claims` for `bookId`, requiring one of `roles`. Sends the
 * error response itself and returns null when the caller should stop.
 */
export async function requireBookRole(
  res: Response,
  claims: DecodedIdToken,
  bookId: string,
  roles: Array<NonNullable<AccessDecision["role"]>>
): Promise<{ book: BookInfo; role: NonNullable<AccessDecision["role"]> } | null> {
  const book = await getBook(bookId);
  if (!book.exists) {
    res.status(404).json({ error: "no such book" });
    return null;
  }
  const decision = await checkAccess(claims, bookId, book);
  if (!decision.allowed || !decision.role || !roles.includes(decision.role)) {
    // contactEmail lets the book page render a useful "request access" hint.
    res.status(403).json({ error: "forbidden", contactEmail: book.contactEmail });
    return null;
  }
  return { book, role: decision.role };
}

/** Body accessor that tolerates missing/non-object bodies. */
export function jsonBody(req: Request): Record<string, unknown> {
  return typeof req.body === "object" && req.body !== null
    ? (req.body as Record<string, unknown>)
    : {};
}
