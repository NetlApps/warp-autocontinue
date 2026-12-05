import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BOT_DIR = path.resolve(__dirname, "..");
export const FALLBACK_VERSION = "1.1.2";

export function getVersion() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(BOT_DIR, "version.json"), "utf8"));
    if (data && typeof data.version === "string" && data.version.trim()) {
      return data.version.trim();
    }
  } catch {
    // version.json is optional for a development checkout
  }
  return FALLBACK_VERSION;
}

export const VERSION = getVersion();
