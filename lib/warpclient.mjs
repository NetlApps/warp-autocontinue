import { fileExists, getPublicIpInfo, runProcess, sleep, truncate } from "./util.mjs";

/**
 * Small wrapper around the official Cloudflare WARP client (`warp-cli`).
 *
 * Rotating the WireGuard key pair and reconnecting makes the client register
 * a new WARP address, which changes the public IP without touching DNS,
 * endpoint or AmneziaWG settings. This is the "IP-only" path used on a free
 * limit before falling back to WG Tunnel.
 */
export class WarpClient {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.cli = null;
    this.resolved = false;
  }

  async resolveCli() {
    if (this.resolved) return this.cli;
    this.resolved = true;

    const explicit = this.config.warpCliPath
      ? String(this.config.warpCliPath)
      : null;
    if (explicit && fileExists(explicit)) {
      this.cli = explicit;
      return this.cli;
    }

    const fallback = "C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe";
    if (fileExists(fallback)) {
      this.cli = fallback;
      return this.cli;
    }

    try {
      const res = await runProcess("where.exe", ["warp-cli.exe"], {
        timeoutMs: 5000,
      });
      const line = String(res.stdout ?? "")
        .split(/\r?\n/)
        .map((item) => item.trim())
        .find(Boolean);
      if (res.ok && line) {
        this.cli = line;
        return this.cli;
      }
    } catch {
      // ignore
    }

    return null;
  }

  async available() {
    const cli = await this.resolveCli();
    if (!cli) return false;
    try {
      const res = await runProcess(cli, ["--version"], {
        timeoutMs: 10_000,
        windowsHide: true,
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async run(args, { timeoutMs = 30_000 } = {}) {
    const cli = await this.resolveCli();
    if (!cli) throw new Error("warp-cli не найден");

    const res = await runProcess(cli, args, {
      timeoutMs,
      windowsHide: true,
    });
    const text = truncate(
      `${res.stdout ?? ""}\n${res.stderr ?? ""}`.trim(),
      1200,
    );
    if (!res.ok || res.timedOut) {
      throw new Error(
        `warp-cli ${args.join(" ")}: ${
          res.timedOut ? "таймаут" : text || `код ${res.code}`
        }`,
      );
    }
    return text;
  }

  async status() {
    const text = await this.run(["status"], { timeoutMs: 15_000 });
    const disconnected = /\bDisconnected\b/i.test(text);
    const connected = !disconnected && /\bConnected\b/i.test(text);
    return { connected, disconnected, text };
  }

  async isConnected() {
    try {
      return (await this.status()).connected;
    } catch {
      return false;
    }
  }

  async waitForConnected(timeoutMs = 25_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.isConnected()) return true;
      await sleep(1000);
    }
    return false;
  }

  async connect() {
    await this.run(["connect"], { timeoutMs: 25_000 });
    const ok = await this.waitForConnected();
    if (!ok) throw new Error("warp-cli не перешёл в Connected");
    return true;
  }

  async disconnect() {
    await this.run(["disconnect"], { timeoutMs: 25_000 });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const { disconnected } = await this.status();
      if (disconnected) return true;
      await sleep(500);
    }
    return false;
  }

  async rotateKeys() {
    return this.run(["tunnel", "rotate-keys"], { timeoutMs: 25_000 });
  }

  async publicIp() {
    return getPublicIpInfo(this.logger);
  }

  /**
   * Changes the public WARP IP. A fresh key pair plus reconnect is usually
   * enough; if Cloudflare hands out the same address, it retries.
   */
  async changeIp({ attempts = 2 } = {}) {
    const before = await this.publicIp();
    let after = before;
    let lastError = null;

    for (let attempt = 1; attempt <= Math.max(1, attempts); attempt++) {
      try {
        if (!(await this.isConnected())) await this.connect();
        await this.rotateKeys();
        await this.disconnect();
        await sleep(2000);
        await this.connect();
        await sleep(3000);
        after = await this.publicIp();

        const changedIp =
          Boolean(before.ip) && Boolean(after.ip) && before.ip !== after.ip;
        const changedIp4 =
          Boolean(before.ip4) && Boolean(after.ip4) && before.ip4 !== after.ip4;

        if (changedIp || changedIp4) {
          if (changedIp) {
            this.logger.ok(
              `WARP IP изменён: ${before.ip} → ${after.ip} (${after.colo ?? "?"})`,
            );
          } else {
            this.logger.ok(
              `WARP IPv4 изменён: ${before.ip4} → ${after.ip4} (${after.colo ?? "?"})`,
            );
          }
          return { ok: true, before, after, attempts: attempt };
        }

        this.logger.warn(
          `WARP IP не изменился (${after.ip ?? after.ip4 ?? "?"}), попытка ${attempt}/${attempts}.`,
        );
      } catch (error) {
        lastError = error;
        this.logger.warn(
          `Смена IP через warp-cli (${attempt}/${attempts}): ${error.message}`,
        );
      }
    }

    return {
      ok: false,
      before,
      after,
      error: lastError?.message ?? "IP не изменился",
    };
  }
}
