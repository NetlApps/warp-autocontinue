import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "?";
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} ч ${m} мин`;
  if (m > 0) return `${m} мин ${s} с`;
  return `${s} с`;
}

export function formatTime(ms = Date.now()) {
  return new Date(ms).toLocaleString("ru-RU", { hour12: false });
}

export function fileExists(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function readJson(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, "utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

export function parseJson(text) {
  try {
    const s = String(text ?? "");
    return JSON.parse(s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);
  } catch {
    return null;
  }
}

export function truncate(text, max = 800) {
  const s = String(text ?? "").replace(/\r/g, "").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Runs a process and captures stdout/stderr. On timeout the whole process tree is killed.
 * Resolves (never rejects) with { ok, code, signal, stdout, stderr, timedOut, error }.
 */
export function runProcess(command, args = [], options = {}) {
  const {
    timeoutMs = 120_000,
    cwd,
    env,
    input,
    windowsHide = true,
  } = options;

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: { ...process.env, ...env },
        windowsHide,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ ok: false, code: null, signal: null, stdout: "", stderr: "", timedOut: false, error });
      return;
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };

    const killTree = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      if (process.platform === "win32" && child.pid) {
        try {
          const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
            windowsHide: true,
            stdio: "ignore",
          });
          killer.unref();
        } catch {
          // ignore
        }
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 2_000_000) stdout = stdout.slice(-1_000_000);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 2_000_000) stderr = stderr.slice(-1_000_000);
    });

    child.on("error", (error) => {
      finish({ ok: false, code: null, signal: null, stdout, stderr, timedOut, error });
    });

    child.on("close", (code, signal) => {
      finish({
        ok: code === 0 && !timedOut,
        code,
        signal,
        stdout,
        stderr,
        timedOut,
        error: null,
      });
    });

    if (input != null) {
      try {
        child.stdin.write(input);
      } catch {
        // ignore
      }
    }
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
  });
}

/**
 * Returns the public addresses as seen from this PC. Cloudflare's trace gives
 * the address that actually carries the request (usually WARP IPv6), while
 * ipify gives the IPv4 address. The free limit may be tied to either one, so
 * both are reported.
 */
export async function getPublicIpInfo(logger = null) {
  const fetchText = async (args) => {
    try {
      const res = await runProcess("curl.exe", ["-sS", "--max-time", "4", ...args], {
        timeoutMs: 7000,
      });
      if (res.ok) return String(res.stdout ?? "").trim();
      if (logger) logger.debug(`curl ${args.join(" ")}: ${truncate(res.stderr || "", 200)}`);
    } catch (error) {
      if (logger) logger.debug(`curl ${args.join(" ")}: ${error.message}`);
    }
    return "";
  };

  // Query IPv4 and IPv6 explicitly: Cloudflare may serve the trace over
  // either family, and a WARP rotation can change only one of them.
  const [trace, v4Text, v6Text] = await Promise.all([
    fetchText(["https://cloudflare.com/cdn-cgi/trace"]),
    fetchText(["-4", "https://api.ipify.org"]),
    fetchText(["-6", "https://api.ipify.org"]),
  ]);

  const pick = (key) => {
    const match = new RegExp(`^${key}=(.+)$`, "m").exec(trace);
    return match ? match[1].trim() : null;
  };
  const traceIp = pick("ip");
  const isV4 = (text) => /^\d{1,3}(\.\d{1,3}){3}$/.test(text);
  const isV6 = (text) => Boolean(text) && text.includes(":");

  let ip4 = isV4(v4Text) ? v4Text : isV4(traceIp) ? traceIp : null;
  let ip6 = isV6(v6Text) ? v6Text : isV6(traceIp) ? traceIp : null;

  return {
    ip: ip6 ?? ip4,
    ip4,
    ip6,
    colo: pick("colo"),
    warp: pick("warp"),
  };
}

export async function getPublicIp(logger = null) {
  const info = await getPublicIpInfo(logger);
  return info.ip ?? info.ip4 ?? null;
}

/**
 * Checks that the current route (usually a freshly started WG Tunnel) really
 * carries traffic. WG Tunnel can report HEALTHY while DNS or the endpoint is
 * broken, so a tiny HTTPS request is the only reliable proof.
 */
export async function probeConnectivity(
  { timeoutMs = 5000, url = "https://cloudflare.com/cdn-cgi/trace" } = {},
) {
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "WARP-AutoContinue" },
      signal: AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 5000)),
    });
    const latencyMs = Date.now() - started;
    if (!response.ok) {
      return {
        ok: false,
        latencyMs,
        status: response.status,
        error: `HTTP ${response.status}`,
      };
    }
    const text = await response.text();
    const pick = (key) => {
      const match = new RegExp(`^${key}=(.+)$`, "m").exec(text);
      return match ? match[1].trim() : null;
    };
    const ip = pick("ip");
    return {
      ok: true,
      latencyMs,
      status: response.status,
      ip,
      ip4: /^\d{1,3}(\.\d{1,3}){3}$/.test(ip || "") ? ip : null,
      ip6: ip && ip.includes(":") ? ip : null,
      colo: pick("colo"),
      loc: pick("loc"),
      warp: pick("warp"),
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      status: 0,
      error:
        error?.name === "TimeoutError" || error?.name === "AbortError"
          ? "таймаут"
          : error?.message || String(error),
    };
  }
}
