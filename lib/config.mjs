import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson } from "./util.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const BOT_DIR = path.resolve(__dirname, "..");

const APPDATA = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");

export const DEFAULTS = {
  // OpenCode
  opencodeDb: path.join(os.homedir(), ".local", "share", "opencode", "opencode.db"),
  opencodeExe: path.join(APPDATA, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
  promptText: "продолжай",

  // WARP generator (run the .mjs directly with node, so no cmd window is created)
  warpScript: "C:\\Users\\NeTLA\\warp-tunnel\\warp-tunnel.mjs",
  warpCmd: "C:\\Users\\NeTLA\\warp-tunnel\\warp-tunnel.cmd",
  warpResult: path.join(BOT_DIR, "last-warp.json"),

  // WG Tunnel
  wgDb: path.join(APPDATA, "WGTunnel", "wg_tunnel.db"),
  wgSocket: "C:\\ProgramData\\wgtunnel\\daemon.sock",
  wgKey: path.join(APPDATA, "WGTunnel", "ipc.key"),
  wgAppImage: "wgtunnel.exe",
  wgAppExe: "C:\\Program Files\\WG Tunnel\\wgtunnel\\wgtunnel.exe",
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

  // Files / logging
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

  for (const key of ["stateFile", "statusFile", "logFile", "stopFlag", "warpResult"]) {
    if (config[key] && !path.isAbsolute(config[key])) config[key] = path.join(BOT_DIR, config[key]);
  }

  return config;
}
