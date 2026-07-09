import { initializeApp } from "firebase-admin/app";
import { setGlobalOptions } from "firebase-functions/v2";

initializeApp();

// us-central1 colocates with the default Storage bucket; maxInstances is a
// cost guardrail (Blaze has no spending cap).
setGlobalOptions({ region: "us-central1", maxInstances: 10 });

export { serveMaterials } from "./serveMaterials";
export { sessionLogin, sessionLogout } from "./session";
export { api } from "./api";
