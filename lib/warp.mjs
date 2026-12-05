import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileExists, readJson, runProcess, sleep, truncate } from "./util.mjs";

export class WarpGenerator {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
  }

  async isAppRunning() {
    const image = this.config.wgAppImage;
    const res = await runProcess("tasklist.exe", ["/FI", `IMAGENAME eq ${image}`, "/NH"], {
      timeoutMs: 10_000,
    });
    return res.ok && res.stdout.toLowerCase().includes(image.toLowerCase());
  }

  async closeApp() {
    if (this.config.keepWgTunnelApp) return false;
    if (!this.config.closeWgTunnelApp) return false;
    if (!(await this.isAppRunning())) return false;

    this.logger.info("Закрываю окно WG Tunnel (туннель остаётся в демоне)...");
    await runProcess("taskkill.exe", ["/F", "/IM", this.config.wgAppImage], {
      timeoutMs: 15_000,
    });

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (!(await this.isAppRunning())) return true;
      await sleep(300);
    }

    throw new Error("не удалось закрыть wgtunnel.exe");
  }

  async reopenApp(wasOpen = false) {
    if (this.config.keepWgTunnelApp) return;
    if (!this.config.reopenWgTunnelApp || !wasOpen) return;
    if (!fs.existsSync(this.config.wgAppExe)) return;

    this.logger.info("Открываю WG Tunnel...");
    const child = spawn(this.config.wgAppExe, [], {
      cwd: path.dirname(this.config.wgAppExe),
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
  }

  removeConfig(name) {
    const safe = path.basename(String(name ?? "").trim());
    if (!safe || safe === "." || safe === "..") return false;
    const file = path.join(
      path.dirname(path.resolve(this.config.warpScript)),
      "configs",
      `${safe}.conf`,
    );
    try {
      fs.rmSync(file, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  pruneConfigs(keepNames = [], keepCount = 5) {
    const dir = path.join(path.dirname(path.resolve(this.config.warpScript)), "configs");
    if (!fs.existsSync(dir)) return { deleted: 0, kept: 0 };

    const keep = new Set(
      keepNames
        .map((name) => path.basename(String(name ?? "").replace(/\.conf$/i, "")))
        .filter(Boolean),
    );
    const files = fs
      .readdirSync(dir)
      .filter((file) => file.toLowerCase().endsWith(".conf"))
      .map((file) => {
        const full = path.join(dir, file);
        let mtime = 0;
        try {
          mtime = fs.statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { file, full, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime);

    // Always keep the newest files even if their DB rows were already pruned.
    for (const item of files.slice(0, Math.max(1, Number(keepCount) || 5))) {
      keep.add(path.basename(item.file, ".conf"));
    }

    let deleted = 0;
    for (const item of files) {
      const name = path.basename(item.file, ".conf");
      if (keep.has(name)) continue;
      try {
        fs.rmSync(item.full, { force: true });
        deleted += 1;
      } catch {
        // ignore
      }
    }

    return { deleted, kept: files.length - deleted };
  }

  async generate({ dns = null, endpointPrefix = null, variant = null, awg = null } = {}) {
    const script = path.resolve(this.config.warpScript);
    if (!fileExists(script)) throw new Error(`не найден warp-tunnel.mjs: ${script}`);

    const resultFile = path.resolve(this.config.warpResult);
    try {
      fs.rmSync(resultFile, { force: true });
    } catch {
      // ignore
    }

    const args = [script, "--yes"];
    if (this.config.keepWgTunnelApp) {
      // The daemon keeps running and the DB accepts inserts in WAL mode.
      args.push("--keep-app", "--no-open");
    } else if (this.config.closeWgTunnelApp) {
      args.push("--no-open");
    }
    if (dns) args.push("--dns", String(dns));
    if (endpointPrefix) args.push("--endpoint", String(endpointPrefix));
    if (variant) args.push("--variant", String(variant));
    if (awg) args.push("--awg", String(awg));
    args.push("--result", resultFile);

    this.logger.info("Генерирую новый WARP-конфиг (обычно 3-15 с)...");
    const res = await runProcess(process.execPath, args, {
      cwd: path.dirname(script),
      timeoutMs: this.config.warpTimeoutMs,
      windowsHide: true,
    });

    const result = readJson(resultFile, null);
    if (!result?.ok) {
      const detail =
        result?.error ||
        (res.timedOut
          ? "таймаут генерации WARP"
          : truncate((res.stderr || res.stdout || "").trim().split(/\r?\n/).slice(-6).join(" | "), 900)) ||
        `warp-tunnel завершился с кодом ${res.code}`;
      const error = new Error(`warp-tunnel: ${detail}`);
      error.rateLimited = /429|too many requests|rate.?limit/i.test(String(detail));
      error.result = result;
      throw error;
    }

    const tunnel = result.tunnels?.[0] ?? result;
    if (!tunnel?.name) throw new Error("warp-tunnel не вернул имя туннеля");

    const confPath = path.resolve(path.dirname(script), tunnel.confPath || "");
    if (!fileExists(confPath)) throw new Error(`warp-tunnel не создал конфиг: ${confPath}`);

    const quickConfig = fs.readFileSync(confPath, "utf8");
    if (!/\[Interface\]/i.test(quickConfig) || !/\[Peer\]/i.test(quickConfig)) {
      throw new Error(`конфиг выглядит невалидным: ${confPath}`);
    }

    return {
      name: tunnel.name,
      confPath,
      quickConfig,
      dnsName: tunnel.dnsName ?? dns ?? null,
      endpoint: tunnel.endpoint ?? null,
      endpointPrefix: tunnel.endpointPrefix ?? endpointPrefix ?? null,
      variant: tunnel.variant ?? null,
      awgLevel: tunnel.awgLevel ?? null,
      result,
    };
  }
}
