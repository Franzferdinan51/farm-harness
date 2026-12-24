// Version — read once from package.json so there is one source of truth.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
let version = "0.0.0";
try {
  version = JSON.parse(readFileSync(pkgPath, "utf8")).version || version;
} catch {
  /* keep fallback */
}

export const VERSION = version;
export const APP_NAME = "farm-harness";
