import { initializeApp } from "firebase-admin/app";
import { setGlobalOptions } from "firebase-functions/v2";
import { onRequest } from "firebase-functions/v2/https";
import { serveMaterials } from "./serveMaterials";
import { sessionLogin, sessionLogout } from "./session";
import { api } from "./api";
import { notFoundPage } from "./pages";

initializeApp();

// us-central1 colocates with the default Storage bucket; maxInstances is a
// cost guardrail (Blaze has no spending cap).
setGlobalOptions({ region: "us-central1", maxInstances: 10 });

/**
 * The one function behind every dynamic URL (see the rewrites in
 * firebase.json). Everything lives in a single function so a visit wakes
 * one instance, not one per endpoint: a cold start costs 2–5 s, and the
 * book page → build page path used to pay it twice.
 */
export const app = onRequest({ memory: "256MiB" }, async (req, res) => {
  const path = req.path;
  if (path === "/b" || path.startsWith("/b/")) return serveMaterials(req, res);
  if (path === "/api/sessionLogin") return sessionLogin(req, res);
  if (path === "/api/sessionLogout") return sessionLogout(req, res);
  if (path === "/api" || path.startsWith("/api/")) return api(req, res);
  notFoundPage(res);
});
