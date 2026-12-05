import fs from "node:fs";
import path from "node:path";
import { formatTime } from "./util.mjs";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export class Logger {
  constructor({ file = null, level = "info", console = false } = {}) {
    this.file = file;
    this.level = LEVELS[level] ?? LEVELS.info;
    this.console = console;
    if (this.file) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        if (!fs.existsSync(this.file)) fs.writeFileSync(this.file, "\uFEFF", "utf8");
        this.rotate();
      } catch {
        this.file = null;
      }
    }
  }

  rotate() {
    if (!this.file) return;
    try {
      const stat = fs.statSync(this.file);
      if (stat.size > 5 * 1024 * 1024) {
        try {
          fs.rmSync(`${this.file}.1`, { force: true });
        } catch {
          // ignore
        }
        fs.renameSync(this.file, `${this.file}.1`);
      }
    } catch {
      // no file yet
    }
  }

  write(level, message) {
    if ((LEVELS[level] ?? 20) < this.level) return;
    const line = `[${formatTime()}] ${level.toUpperCase().padEnd(5)} ${message}`;
    if (this.console) console.log(line);
    if (this.file) {
      try {
        fs.appendFileSync(this.file, `${line}\n`, "utf8");
      } catch {
        // ignore
      }
    }
  }

  debug(message) {
    this.write("debug", message);
  }

  info(message) {
    this.write("info", message);
  }

  warn(message) {
    this.write("warn", message);
  }

  error(message) {
    this.write("error", message);
  }

  step(message) {
    this.write("info", `-> ${message}`);
  }

  ok(message) {
    this.write("info", `OK   ${message}`);
  }

  fail(message) {
    this.write("error", `ERR  ${message}`);
  }
}
