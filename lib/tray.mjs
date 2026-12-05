import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { BOT_DIR } from "./config.mjs";
import { runProcess, sleep } from "./util.mjs";

export class Tray {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.pidFile = path.join(BOT_DIR, "tray.pid");
    this.script = path.join(BOT_DIR, "tray.ps1");
  }

  readPid() {
    try {
      const pid = Number(fs.readFileSync(this.pidFile, "utf8").trim());
      return Number.isFinite(pid) && pid > 0 ? pid : 0;
    } catch {
      return 0;
    }
  }

  isAlive(pid) {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error.code === "EPERM";
    }
  }

  async isTrayProcess(pid) {
    if (!pid) return false;
    const res = await runProcess("tasklist.exe", ["/FI", `PID eq ${pid}`, "/NH"], {
      timeoutMs: 5000,
    });
    return res.ok && /powershell\.exe/i.test(res.stdout);
  }

  async killExisting() {
    const pid = this.readPid();
    if (pid && this.isAlive(pid) && (await this.isTrayProcess(pid))) {
      this.logger.info(`Закрываю старый значок в трее (PID ${pid})...`);
      // Kill only the tray process. Update/rollback helpers started from the
      // tray are its children and must survive the tray replacement.
      await runProcess("taskkill.exe", ["/PID", String(pid), "/F"], {
        timeoutMs: 10_000,
      });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && this.isAlive(pid)) await sleep(100);
    }
    try {
      fs.rmSync(this.pidFile, { force: true });
    } catch {
      // ignore
    }
  }

  async start() {
    if (!fs.existsSync(this.script)) {
      this.logger.warn(`Не найден tray.ps1: ${this.script}`);
      return;
    }

    await this.killExisting();

    try {
      const child = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-WindowStyle",
          "Hidden",
          "-File",
          this.script,
        ],
        {
          cwd: BOT_DIR,
          stdio: "ignore",
          windowsHide: true,
        },
      );

      child.on("error", (error) => {
        this.logger.warn(`Не удалось запустить значок в трее: ${error.message}`);
      });
      child.unref();

      await sleep(2000);
      const trayPid = this.readPid();
      if (trayPid) {
        this.logger.info(`Значок в трее запущен (PID ${trayPid}).`);
      } else {
        this.logger.warn("Значок в трее не появился (tray.pid не создан).");
      }
    } catch (error) {
      this.logger.warn(`Не удалось запустить значок в трее: ${error.message}`);
    }
  }

  async stop() {
    const pid = this.readPid();
    if (pid && this.isAlive(pid) && (await this.isTrayProcess(pid))) {
      // Kill only the tray process. Update/rollback helpers started from the
      // tray are its children and must survive the tray replacement.
      await runProcess("taskkill.exe", ["/PID", String(pid), "/F"], {
        timeoutMs: 10_000,
      });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && this.isAlive(pid)) await sleep(100);
    }
    try {
      fs.rmSync(this.pidFile, { force: true });
    } catch {
      // ignore
    }
  }
}
