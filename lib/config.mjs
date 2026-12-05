import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readJson } from "./util.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BOT_DIR = path.resolve(__dirname, "..");

export const HOME = os.homedir();
export const APPDATA =
  process.env.APPDATA || path.join(HOME, "AppData", "Roaming");
export const LOCALAPPDATA =
  process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");
export const PROGRAMDATA =
  process.env.ProgramData || process.env.PROGRAMDATA || "C:\\ProgramData";

function firstExisting(candidates) {
  const list = candidates.filter(Boolean);
  for (const candidate of list) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // ignore
    }
  }
  return list[0] ?? "";
}

function fromWhere(exe) {
  try {
    const out = execFileSync("where.exe", [exe], {
      encoding: "utf8",
      timeout: 4000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const line = String(out)
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find(Boolean);
    return line || "";
  } catch {
    return "";
  }
}

/**
 * Locate warp-tunnel.mjs. A release ships its own copy in <bot>\\warp-tunnel,
 * a development checkout may keep it in a sibling folder, and existing users
 * often have it in %USERPROFILE%\\warp-tunnel.
 */
export function findWarpScript() {
  const candidates = [
    process.env.WARP_TUNNEL_SCRIPT,
    path.join(BOT_DIR, "warp-tunnel", "warp-tunnel.mjs"),
    path.join(BOT_DIR, "vendor", "warp-tunnel", "warp-tunnel.mjs"),
    path.resolve(BOT_DIR, "..", "warp-tunnel", "warp-tunnel.mjs"),
    path.join(HOME, "warp-tunnel", "warp-tunnel.mjs"),
  ];
  return firstExisting(candidates);
}

export function findOpenCodeDb() {
  return firstExisting([
    process.env.OPENCODE_DB,
    path.join(HOME, ".local", "share", "opencode", "opencode.db"),
    path.join(LOCALAPPDATA, "opencode", "opencode.db"),
    path.join(APPDATA, "opencode", "opencode.db"),
  ]);
}

export function findOpenCodeExe() {
  const candidates = [
    process.env.OPENCODE_EXE,
    path.join(APPDATA, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
    path.join(APPDATA, "npm", "opencode.exe"),
    path.join(LOCALAPPDATA, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
    path.join(LOCALAPPDATA, "Programs", "opencode", "opencode.exe"),
    path.join(HOME, ".opencode", "bin", "opencode.exe"),
    fromWhere("opencode.exe"),
  ];
  return firstExisting(candidates) || "opencode.exe";
}

export function findWgDb() {
  return firstExisting([
    process.env.WGTUNNEL_DB,
    path.join(APPDATA, "WGTunnel", "wg_tunnel.db"),
    path.join(LOCALAPPDATA, "WGTunnel", "wg_tunnel.db"),
  ]);
}

export function findWgKey() {
  return firstExisting([
    process.env.WGTUNNEL_KEY,
    path.join(APPDATA, "WGTunnel", "ipc.key"),
    path.join(LOCALAPPDATA, "WGTunnel", "ipc.key"),
  ]);
}

export function findWgSocket() {
  return firstExisting([
    process.env.WGTUNNEL_SOCKET,
    path.join(PROGRAMDATA, "wgtunnel", "daemon.sock"),
    path.join(LOCALAPPDATA, "wgtunnel", "daemon.sock"),
  ]);
}

export function findWgExe() {
  return (
    firstExisting([
      process.env.WGTUNNEL_EXE,
      "C:\\Program Files\\WG Tunnel\\wgtunnel\\wgtunnel.exe",
      "C:\\Program Files (x86)\\WG Tunnel\\wgtunnel\\wgtunnel.exe",
      path.join(LOCALAPPDATA, "Programs", "WG Tunnel", "wgtunnel.exe"),
      path.join(LOCALAPPDATA, "WG Tunnel", "wgtunnel.exe"),
      path.join(PROGRAMDATA, "WG Tunnel", "wgtunnel.exe"),
    ]) || "wgtunnel.exe"
  );
}

const WARP_SCRIPT = findWarpScript();
const WARP_CMD = WARP_SCRIPT
  ? WARP_SCRIPT.replace(/\.mjs$/i, ".cmd")
  : path.join(BOT_DIR, "warp-tunnel", "warp-tunnel.cmd");

export const DEFAULTS = {
  // OpenCode. All paths are detected at runtime so a copied installation does
  // not depend on the user name or drive letter of the machine it came from.
  opencodeDb: findOpenCodeDb(),
  opencodeExe: findOpenCodeExe(),
  promptText: "продолжай",

  // WARP generator (run the .mjs directly with node, so no cmd window is created)
  warpScript: WARP_SCRIPT,
  warpCmd: WARP_CMD,
  warpResult: path.join(BOT_DIR, "last-warp.json"),

  // WG Tunnel
  wgDb: findWgDb(),
  wgSocket: findWgSocket(),
  wgKey: findWgKey(),
  wgAppImage: "wgtunnel.exe",
  wgAppExe: findWgExe(),
  // Optional path to the official Cloudflare WARP CLI. Empty = auto-detect.
  warpCliPath: "",
  // true = leave the WG Tunnel window exactly as it is (open, minimized or
  // closed). New configs are inserted into the database while it is running.
  keepWgTunnelApp: true,
  // Legacy options kept for compatibility. The bot no longer closes the UI.
  closeWgTunnelApp: false,
  reopenWgTunnelApp: false,
  // Automatically enable these settings on every new tunnel.
  tunnelPreferIpv6: true,
  tunnelDdnsAutoUpdate: true,
  // Keep this many newest tunnels in WG Tunnel; older ones are deleted.
  keepTunnels: 5,
  // Delete .conf files that no longer have a matching tunnel.
  pruneConfigFiles: true,
  // DNS profiles that must not be generated (bezmezhau often hangs on
  // "Establishing connection").
  blockedDns: ["bezmezhau"],
  // Learn which DNS profiles work and use them more often.
  smartDns: true,
  exploreRate: 0.15,
  learningFile: path.join(BOT_DIR, "learning.json"),
  // On a limit, first keep the DNS/endpoint/I1/AWG of the running tunnel (or
  // the best known combination) and only regenerate the WARP config. New keys
  // get a new WARP IP, which is usually enough to clear the free limit. If the
  // limit stays, fall back to the full smart rotation.
  ipOnlyRotation: true,
  ipOnlyAttempts: 2,
  // A tunnel that stays in STARTING/ESTABLISHING this long is deleted.
  tunnelEstablishTimeoutMs: 12000,
  // Wait a moment after the old tunnel is stopped so routes/DNS are released
  // before the new tunnel starts. This reduces stuck STARTING states.
  tunnelStopSettleMs: 800,

  // Rotation limits and backoff. A stuck session is retried with 2, 4, 8, 15,
  // 30 s pauses instead of hammering WG Tunnel with dozens of attempts.
  maxRotationAttempts: 8,
  rotationBackoffBaseMs: 2000,
  rotationBackoffMaxMs: 30000,
  rotationCooldownMs: 5 * 60 * 1000,
  // Endpoint prefixes that failed to establish (or reported HEALTHY without
  // internet) are not reused for this long.
  endpointQuarantineMs: 30 * 60 * 1000,

  // Verify that traffic actually goes through the new tunnel, and that the
  // public address changed. A healthy tunnel without internet or without a
  // new IP is rotated again instead of sending "продолжай" into the same limit.
  healthCheckEnabled: true,
  healthCheckTimeoutMs: 5000,
  requireIpChange: true,

  // Prepare a couple of WARP configs in advance, so the next limit does not
  // depend on a slow or unavailable mirror.
  preGeneratePool: true,
  poolSize: 2,
  poolFile: path.join(BOT_DIR, "pool.json"),
  // Retry a failed pool refill after this pause. A successful refill is
  // triggered again only when the pool drops below poolSize.
  poolRefillIntervalMs: 5 * 60 * 1000,

  // Behaviour
  verifyPublicIp: true,
  showTray: true,
  // Watch every session in parallel. The scanner only reads the database and
  // queues limits; rotations run in the background, so a long WARP change in
  // one session never stops detection in the others.
  pollIntervalMs: 2000,
  limitDebounceMs: 0,
  // A single session's limit handling is bounded; if WARP is rate-limited the
  // session is queued again later instead of blocking every other session.
  maxHandleMs: 8 * 60 * 1000,
  limitRetryDelayMs: 60_000,
  limitRetryMax: 10,
  statusIntervalMs: 10_000,
  attemptDelayMs: 1500,
  fastAttempts: 30,
  maxAttemptDelayMs: 15000,
  warpTimeoutMs: 180000,
  warpRateLimitPauseMs: 30000,
  tunnelStartTimeoutMs: 60000,
  promptWaitMs: 45000,
  promptConfirmMs: 10000,
  sessionIdleTimeoutMs: 60000,
  recoverWindowMs: 900000,
  autoRecoverRecent: true,
  // After a successful WARP rotation, send "продолжай" to every other session
  // that was interrupted by a free-limit during this window.
  resumeAllSessions: true,
  resumeSessionsWindowMs: 30 * 60 * 1000,
  resumeSessionsLimit: 200,
  // While one session is working, give another recently failed/idle session a
  // "продолжай" nudge just in case its AI stopped unexpectedly.
  nudgeIdleSessions: true,
  nudgeIntervalMs: 30_000,
  nudgeWindowMs: 30 * 60 * 1000,
  nudgeCooldownMs: 5 * 60 * 1000,
  nudgeLimit: 3,

  // OTA updates from GitHub Releases. The installer writes install.json with
  // the real paths; these defaults keep a manually copied checkout working.
  updateEnabled: true,
  updateRepo: "NetlApps/warp-autocontinue",
  updateApiBase: "https://api.github.com",
  updateAssetPrefix: "warp-autocontinue",
  updateCheckIntervalMs: 6 * 60 * 60 * 1000,
  updateAutoApply: true,
  updateAutoCheckDelayMs: 90_000,
  updateStagingDir: path.join(BOT_DIR, "updates"),
  updateKeepDownloads: false,
  updateToken: "",

  // Files / logging
  versionFile: path.join(BOT_DIR, "version.json"),
  stateFile: path.join(BOT_DIR, "state.json"),
  statusFile: path.join(BOT_DIR, "status.json"),
  logFile: path.join(BOT_DIR, "bot.log"),
  stopFlag: path.join(BOT_DIR, "stop.flag"),
  logLevel: "info",
  logToConsole: false,
};

export function configPath() {
  return path.join(BOT_DIR, "config.json");
}

export function loadConfig() {
  const file = configPath();
  let user = {};
  if (fs.existsSync(file)) user = readJson(file, {}) || {};
  const config = { ...DEFAULTS, ...user };

  for (const key of [
    "stateFile",
    "statusFile",
    "logFile",
    "stopFlag",
    "versionFile",
    "warpResult",
    "learningFile",
    "warpScript",
    "warpCmd",
    "updateStagingDir",
    "poolFile",
  ]) {
    if (config[key] && !path.isAbsolute(config[key])) {
      config[key] = path.join(BOT_DIR, config[key]);
    }
  }

  return config;
}

/** Paths and version used by install.ps1 and `bot.mjs --detect-json`. */
export function detectEnvironment() {
  return {
    botDir: BOT_DIR,
    nodeExe: process.execPath,
    nodeVersion: process.version,
    opencodeDb: DEFAULTS.opencodeDb,
    opencodeExe: DEFAULTS.opencodeExe,
    warpScript: DEFAULTS.warpScript,
    warpCmd: DEFAULTS.warpCmd,
    wgDb: DEFAULTS.wgDb,
    wgSocket: DEFAULTS.wgSocket,
    wgKey: DEFAULTS.wgKey,
    wgAppExe: DEFAULTS.wgAppExe,
    warpCliPath: DEFAULTS.warpCliPath,
  };
}
