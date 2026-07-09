// One-time bootstrap: grant (or revoke) the `admin` custom claim that the
// gatekeeper and API trust. Run from the functions/ directory so
// firebase-admin resolves, with Application Default Credentials for the
// pretext-hub project:
//
//   gcloud auth application-default login
//   node scripts/set-admin.mjs oscar@example.com
//   node scripts/set-admin.mjs --revoke oscar@example.com
//
// The user must have signed in at least once (the script looks them up by
// email). Existing sessions keep their old claims until they expire or the
// user signs in again — up to the 14-day session cookie lifetime.

import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

const args = process.argv.slice(2);
const revoke = args.includes("--revoke");
const email = args.find((a) => !a.startsWith("--"));

if (!email) {
  console.error("usage: node scripts/set-admin.mjs [--revoke] user@example.com");
  process.exit(1);
}

initializeApp({ projectId: process.env.GCLOUD_PROJECT ?? "pretext-hub" });

const auth = getAuth();
const user = await auth.getUserByEmail(email);
await auth.setCustomUserClaims(user.uid, revoke ? null : { admin: true });
console.log(
  `${revoke ? "Revoked admin from" : "Granted admin to"} ${user.email} (uid ${user.uid}).`,
  "Takes effect on their next sign-in."
);
