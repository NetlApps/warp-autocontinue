import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { parseJson, runProcess, sleep, truncate } from "./util.mjs";

const HTTP_MARKER = "__HTTP_STATUS__";

export class WgTunnel {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
  }

  get socketPath() {
    return path.resolve(this.config.wgSocket);
  }

  get keyPath() {
    return path.resolve(this.config.wgKey);
  }

  readKey() {
    const key = fs.readFileSync(this.keyPath, "utf8").trim();
    if (!key) throw new Error(`пустой IPC-ключ: ${this.keyPath}`);
    return key;
  }

  sign(timestamp, payload) {
    return crypto
      .createHmac("sha256", this.readKey())
      .update(`${timestamp}${payload ?? ""}`)
      .digest("base64");
  }

  async request(method, apiPath, body = null, { timeoutMs = 30_000, retries = 2 } = {}) {
    const payload = body == null ? "" : typeof body === "string" ? body : JSON.stringify(body);
    let lastError = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        if (!fs.existsSync(this.keyPath)) {
          throw new Error(`IPC-ключ WG Tunnel не найден: ${this.keyPath}`);
        }

        const timestamp = Math.floor(Date.now() / 1000);
        const signature = this.sign(timestamp, payload);
        const args = [
          "-sS",
          "--max-time",
          String(Math.max(1, Math.ceil(timeoutMs / 1000))),
          "--unix-socket",
          this.socketPath,
          "-X",
          method,
          "-H",
          `X-HMAC-Timestamp: ${timestamp}`,
          "-H",
          `X-HMAC-Signature: ${signature}`,
          "-H",
          `X-Ipc-Key-Path: ${this.keyPath}`,
          "-H",
          "Accept: application/json",
          "-w",
          `\n${HTTP_MARKER}%{http_code}`,
        ];

        if (payload) {
          args.push("-H", "Content-Type: application/json", "--data-binary", payload);
        }
        args.push(`http://localhost${apiPath}`);

        const res = await runProcess("curl.exe", args, { timeoutMs: timeoutMs + 5000 });
        if (res.error) throw res.error;
        if (res.timedOut) throw new Error(`таймаут запроса к демону WG Tunnel (${apiPath})`);

        const idx = res.stdout.lastIndexOf(HTTP_MARKER);
        const status = idx >= 0 ? Number(res.stdout.slice(idx + HTTP_MARKER.length).trim()) : 0;
        const text = idx >= 0 ? res.stdout.slice(0, idx) : res.stdout;
        const json = parseJson(text);

        if (status >= 200 && status < 300) {
          return { status, text, json };
        }

        if (status === 401) {
          throw new Error(
            `WG Tunnel: 401 Unauthorized. Ключ IPC не подошёл (${truncate(text, 300) || "пустой ответ"})`,
          );
        }
        if (status === 0) {
          throw new Error(
            `WG Tunnel: нет ответа (${truncate(res.stderr || text, 400) || "curl exit " + res.code})`,
          );
        }
        throw new Error(
          `WG Tunnel: HTTP ${status} ${method} ${apiPath}: ${truncate(text, 500) || "пустой ответ"}`,
        );
      } catch (error) {
        lastError = error;
        if (attempt < retries) {
          this.logger.debug(`WG API ${method} ${apiPath}: ${error.message}; повтор ${attempt + 1}/${retries}`);
          await sleep(800);
        }
      }
    }

    throw lastError;
  }

  async getStatus() {
    const res = await this.request("GET", "/backend/status");
    if (!res.json) throw new Error("WG Tunnel вернул пустой /backend/status");
    return res.json;
  }

  async stopTunnel(id) {
    return this.request("POST", `/tunnel/${Number(id)}/stop`, null, { timeoutMs: 30_000 });
  }

  async startTunnel(id, request) {
    return this.request("POST", `/tunnel/${Number(id)}/start`, request, { timeoutMs: 60_000 });
  }

  async waitForHealthy(id, timeoutMs, { establishTimeoutMs = 0 } = {}) {
    const started = Date.now();
    let lastState = null;
    let lastError = null;
    let pendingSince = 0;
    const pendingStates = new Set([
      "STARTING",
      "ESTABLISHING",
      "CONNECTING",
      "RECONNECTING",
    ]);

    while (Date.now() - started < timeoutMs) {
      try {
        const status = await this.getStatus();
        const tunnel = (status.activeTunnels || []).find((item) => Number(item.id) === Number(id));
        if (!tunnel) {
          if (lastState !== "MISSING") {
            this.logger.info(`Туннель ${id}: ещё не появился в статусе демона`);
            lastState = "MISSING";
          }
          await sleep(500);
          continue;
        }

        if (tunnel.state !== lastState) {
          this.logger.info(`Туннель ${id} (${tunnel.name}): ${tunnel.state}`);
          lastState = tunnel.state;
        }

        if (tunnel.state === "HEALTHY") return tunnel;
        if (tunnel.state === "DOWN") {
          const error = new Error(`туннель ${id} перешёл в DOWN`);
          error.tunnelId = Number(id);
          error.tunnelName = tunnel.name;
          error.down = true;
          throw error;
        }

        if (pendingStates.has(String(tunnel.state).toUpperCase())) {
          if (!pendingSince) pendingSince = Date.now();
          if (establishTimeoutMs > 0 && Date.now() - pendingSince >= establishTimeoutMs) {
            const error = new Error(
              `туннель ${id} (${tunnel.name}) завис в ${tunnel.state} ` +
                `более ${Math.round(establishTimeoutMs / 1000)} с`,
            );
            error.establishing = true;
            error.tunnelId = Number(id);
            error.tunnelName = tunnel.name;
            error.state = tunnel.state;
            throw error;
          }
        } else {
          pendingSince = 0;
        }
      } catch (error) {
        if (error.establishing || error.down) throw error;
        lastError = error;
        this.logger.debug(`Ожидание туннеля ${id}: ${error.message}`);
      }

      await sleep(500);
    }

    const suffix = lastError ? `; последняя ошибка: ${lastError.message}` : "";
    throw new Error(
      `туннель ${id} не стал HEALTHY за ${Math.round(timeoutMs / 1000)} с (последнее состояние: ${lastState || "?"}${suffix})`,
    );
  }

  async deleteTunnel(id) {
    const numericId = Number(id);
    if (!Number.isInteger(numericId) || numericId <= 0) {
      throw new Error(`некорректный id туннеля: ${id}`);
    }

    try {
      await this.stopTunnel(numericId);
    } catch (error) {
      this.logger.debug(`Остановка ${numericId} перед удалением: ${error.message}`);
    }

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        const status = await this.getStatus();
        const active = (status.activeTunnels || []).some(
          (item) => Number(item.id) === numericId,
        );
        if (!active) break;
      } catch {
        // ignore
      }
      await sleep(250);
    }

    let lastError = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      let db = null;
      try {
        db = new DatabaseSync(this.config.wgDb);
        db.exec("PRAGMA busy_timeout = 5000");

        const row = db
          .prepare(
            `SELECT id, name, is_primary_tunnel, entry_tunnel_id, group_id
             FROM tunnel_config WHERE id = ?`,
          )
          .get(numericId);
        if (!row) return { deleted: false, reason: "not-found" };
        if (Number(row.is_primary_tunnel) === 1) {
          return { deleted: false, reason: "primary", name: row.name };
        }
        if (row.group_id != null || row.entry_tunnel_id != null) {
          return { deleted: false, reason: "group", name: row.name };
        }
        const referenced = db
          .prepare("SELECT id FROM tunnel_config WHERE entry_tunnel_id = ? LIMIT 1")
          .get(numericId);
        if (referenced) {
          return { deleted: false, reason: "referenced", name: row.name };
        }

        db.exec("BEGIN IMMEDIATE");
        try {
          db.prepare("DELETE FROM tunnel_config WHERE id = ?").run(numericId);
          const rest = db
            .prepare("SELECT id FROM tunnel_config ORDER BY position ASC, id DESC")
            .all();
          const renumber = db.prepare("UPDATE tunnel_config SET position = ? WHERE id = ?");
          rest.forEach((item, index) => renumber.run(index, Number(item.id)));
          db.exec("COMMIT");
        } catch (error) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore
          }
          throw error;
        }

        return { deleted: true, name: row.name };
      } catch (error) {
        lastError = error;
        this.logger.debug(`WG DB delete ${numericId}: ${error.message}; повтор ${attempt}/5`);
        if (attempt < 5) await sleep(500);
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
      }
    }

    throw lastError;
  }

  async stopOthers(keepId) {
    const status = await this.getStatus();
    const active = Array.isArray(status.activeTunnels) ? status.activeTunnels : [];
    const others = active.filter((item) => Number(item.id) !== Number(keepId));

    for (const tunnel of others) {
      this.logger.info(`Останавливаю старый туннель ${tunnel.id} (${tunnel.name})...`);
      try {
        await this.stopTunnel(tunnel.id);
      } catch (error) {
        this.logger.warn(`Не удалось остановить туннель ${tunnel.id}: ${error.message}`);
      }
    }

    if (!others.length) return;

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const next = await this.getStatus();
      const remaining = (next.activeTunnels || []).filter(
        (item) => Number(item.id) !== Number(keepId),
      );
      if (!remaining.length) return;
      await sleep(500);
    }

    throw new Error("старые туннели не остановились за 20 с");
  }

  async stopAllTunnels({ timeoutMs = 20_000 } = {}) {
    const status = await this.getStatus();
    const active = Array.isArray(status.activeTunnels) ? status.activeTunnels : [];
    if (!active.length) {
      return { stopped: 0, remaining: 0, tunnels: [] };
    }

    const stopped = [];
    for (const tunnel of active) {
      this.logger.info(
        `Выключаю VPN: останавливаю туннель ${tunnel.id} (${tunnel.name})...`,
      );
      try {
        await this.stopTunnel(tunnel.id);
        stopped.push({ id: Number(tunnel.id), name: tunnel.name });
      } catch (error) {
        this.logger.warn(
          `Не удалось остановить туннель ${tunnel.id}: ${error.message}`,
        );
      }
    }

    const deadline = Date.now() + timeoutMs;
    let remaining = active;
    let lastError = null;

    while (Date.now() < deadline) {
      try {
        const next = await this.getStatus();
        remaining = Array.isArray(next.activeTunnels) ? next.activeTunnels : [];
        lastError = null;
        if (!remaining.length) break;
      } catch (error) {
        lastError = error;
      }
      await sleep(300);
    }

    if (remaining.length) {
      const names = remaining
        .map((item) => `${item.id}:${item.name}`)
        .join(", ");
      const suffix = lastError ? ` (последняя ошибка: ${lastError.message})` : "";
      const error = new Error(
        `VPN не выключился полностью, остались туннели: ${names}${suffix}`,
      );
      error.remaining = remaining;
      throw error;
    }

    return { stopped: stopped.length, remaining: 0, tunnels: stopped };
  }

  getTunnelRow(name) {
    if (!fs.existsSync(this.config.wgDb)) {
      throw new Error(`база WG Tunnel не найдена: ${this.config.wgDb}`);
    }
    const db = new DatabaseSync(this.config.wgDb, { readOnly: true });
    try {
      return (
        db
          .prepare(
            `SELECT id, name, quick_config, prefer_ipv6, ipv6_restore_enabled, is_ddns_tunnel
             FROM tunnel_config WHERE name = ?`,
          )
          .get(name) ?? null
      );
    } finally {
      db.close();
    }
  }

  async setTunnelPreferences(id, { preferIpv6 = 1, isDdns = 1 } = {}) {
    if (!fs.existsSync(this.config.wgDb)) {
      throw new Error(`база WG Tunnel не найдена: ${this.config.wgDb}`);
    }

    let lastError = null;
    for (let attempt = 1; attempt <= 5; attempt++) {
      let db = null;
      try {
        db = new DatabaseSync(this.config.wgDb);
        db.exec("PRAGMA busy_timeout = 5000");
        const result = db
          .prepare(
            "UPDATE tunnel_config SET prefer_ipv6 = ?, is_ddns_tunnel = ? WHERE id = ?",
          )
          .run(preferIpv6 ? 1 : 0, isDdns ? 1 : 0, Number(id));
        return Number(result.changes) > 0;
      } catch (error) {
        lastError = error;
        this.logger.debug(
          `WG DB update ${id}: ${error.message}; повтор ${attempt}/5`,
        );
        if (attempt < 5) await sleep(500);
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
      }
    }

    throw lastError;
  }

  async pruneTunnels({ keep = 5, activeId = null, extraKeepIds = [] } = {}) {
    if (!fs.existsSync(this.config.wgDb)) {
      throw new Error(`база WG Tunnel не найдена: ${this.config.wgDb}`);
    }

    const keepCount = Math.max(1, Number(keep) || 5);
    let lastError = null;

    for (let attempt = 1; attempt <= 5; attempt++) {
      let db = null;
      try {
        db = new DatabaseSync(this.config.wgDb);
        db.exec("PRAGMA busy_timeout = 5000");

        const rows = db
          .prepare(
            `SELECT id, name, is_primary_tunnel, entry_tunnel_id
             FROM tunnel_config ORDER BY id DESC`,
          )
          .all();
        if (!rows.length) return { deleted: 0, kept: 0, names: [] };

        const keepIds = new Set(
          rows.slice(0, keepCount).map((row) => Number(row.id)),
        );
        if (activeId) keepIds.add(Number(activeId));
        for (const id of extraKeepIds) {
          if (Number(id) > 0) keepIds.add(Number(id));
        }

        // Never delete the primary tunnel or tunnels used by a group.
        for (const row of rows) {
          if (Number(row.is_primary_tunnel) === 1) keepIds.add(Number(row.id));
          if (row.entry_tunnel_id != null) {
            keepIds.add(Number(row.id));
            keepIds.add(Number(row.entry_tunnel_id));
          }
        }

        const keepRows = rows.filter((row) => keepIds.has(Number(row.id)));
        const deleteRows = rows.filter((row) => !keepIds.has(Number(row.id)));

        if (!deleteRows.length) {
          return {
            deleted: 0,
            kept: keepRows.length,
            names: keepRows.map((row) => row.name),
          };
        }

        db.exec("BEGIN IMMEDIATE");
        try {
          const remove = db.prepare("DELETE FROM tunnel_config WHERE id = ?");
          for (const row of deleteRows) remove.run(Number(row.id));

          const renumber = db.prepare(
            "UPDATE tunnel_config SET position = ? WHERE id = ?",
          );
          keepRows.forEach((row, index) => renumber.run(index, Number(row.id)));

          db.exec("COMMIT");
        } catch (error) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // ignore
          }
          throw error;
        }

        return {
          deleted: deleteRows.length,
          kept: keepRows.length,
          names: keepRows.map((row) => row.name),
        };
      } catch (error) {
        lastError = error;
        this.logger.debug(`WG DB prune: ${error.message}; повтор ${attempt}/5`);
        if (attempt < 5) await sleep(500);
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            // ignore
          }
        }
      }
    }

    throw lastError;
  }

  getTunnelCount() {
    if (!fs.existsSync(this.config.wgDb)) return null;
    const db = new DatabaseSync(this.config.wgDb, { readOnly: true });
    try {
      return db.prepare("SELECT COUNT(*) AS c FROM tunnel_config").get().c;
    } finally {
      db.close();
    }
  }

  async check() {
    const errors = [];
    let status = null;
    let tunnelCount = null;

    try {
      status = await this.getStatus();
    } catch (error) {
      errors.push(error.message);
    }

    try {
      tunnelCount = this.getTunnelCount();
      if (tunnelCount == null) errors.push(`нет базы WG Tunnel: ${this.config.wgDb}`);
    } catch (error) {
      errors.push(`база WG Tunnel: ${error.message}`);
    }

    return { ok: errors.length === 0, errors, status, tunnelCount };
  }
}
