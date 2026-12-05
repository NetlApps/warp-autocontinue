import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseJson, runProcess, sleep, truncate } from "./util.mjs";

const APPDATA = process.env.APPDATA || "";

export class OpenCode {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.exe = this.resolveExe();
  }

  resolveExe() {
    const candidates = [
      this.config.opencodeExe,
      APPDATA
        ? path.join(APPDATA, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe")
        : null,
      "opencode.exe",
    ].filter(Boolean);

    for (const candidate of candidates) {
      if (candidate === "opencode.exe") return candidate;
      if (fs.existsSync(candidate)) return candidate;
    }
    return "opencode.exe";
  }

  async api(method, apiPath, body = undefined, { timeoutMs = 30_000 } = {}) {
    const args = ["api", method, apiPath];
    if (body !== undefined) args.push("-d", JSON.stringify(body));

    const res = await runProcess(this.exe, args, { timeoutMs });
    if (res.error) throw res.error;
    if (res.timedOut) throw new Error(`OpenCode API: таймаут ${method} ${apiPath}`);
    if (!res.ok) {
      const detail = (res.stderr || res.stdout || "").trim();
      throw new Error(
        `OpenCode API ${method} ${apiPath}: ${truncate(detail, 700) || `exit ${res.code}`}`,
      );
    }

    const text = res.stdout.trim();
    if (!text) return null;
    return parseJson(text) ?? text;
  }

  async isAlive() {
    try {
      await this.api("GET", "/api/session/active", undefined, { timeoutMs: 15_000 });
      return true;
    } catch {
      return false;
    }
  }

  async listSessions() {
    const result = await this.api("GET", "/api/session");
    return result?.data ?? [];
  }

  async getActiveSessions() {
    const result = await this.api("GET", "/api/session/active");
    return result?.data ?? {};
  }

  async getSession(sessionId) {
    const result = await this.api("GET", `/api/session/${encodeURIComponent(sessionId)}`);
    return result?.data ?? null;
  }

  async prompt(sessionId, text) {
    return this.api("POST", `/api/session/${encodeURIComponent(sessionId)}/prompt`, { text });
  }

  async interrupt(sessionId) {
    const apiPath = `/api/session/${encodeURIComponent(sessionId)}/interrupt`;
    try {
      return await this.api("POST", apiPath);
    } catch (firstError) {
      try {
        return await this.api("POST", apiPath, {});
      } catch {
        throw firstError;
      }
    }
  }
}

export class OpenCodeDb {
  constructor(file, logger = null) {
    this.file = file;
    this.logger = logger;
  }

  withDb(fn) {
    if (!fs.existsSync(this.file)) {
      throw new Error(`база OpenCode не найдена: ${this.file}`);
    }
    const db = new DatabaseSync(this.file, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  getMaxRowId() {
    return this.withDb((db) => db.prepare("SELECT COALESCE(MAX(rowid), 0) AS m FROM session_message").get().m);
  }

  getMessagesAfter(rowId, limit = 500) {
    return this.withDb((db) =>
      db
        .prepare(
          `SELECT rowid, session_id, type, time_created, data
           FROM session_message
           WHERE rowid > ?
           ORDER BY rowid ASC
           LIMIT ?`,
        )
        .all(Number(rowId), Number(limit)),
    );
  }

  getSessionMessagesAfter(sessionId, rowId, limit = 500) {
    return this.withDb((db) =>
      db
        .prepare(
          `SELECT rowid, session_id, type, time_created, data
           FROM session_message
           WHERE session_id = ? AND rowid > ?
           ORDER BY rowid ASC
           LIMIT ?`,
        )
        .all(sessionId, Number(rowId), Number(limit)),
    );
  }

  getLatestForSession(sessionId) {
    return this.withDb((db) =>
      db
        .prepare(
          `SELECT rowid, session_id, type, time_created, data
           FROM session_message
           WHERE session_id = ?
           ORDER BY rowid DESC
           LIMIT 1`,
        )
        .get(sessionId),
    );
  }

  getLatestLimit() {
    return this.withDb((db) => {
      // A compaction failure and the following idle row can both contain the
      // same free-limit error. Read a few candidates and pick the newest real
      // limit row instead of trusting the first LIKE match.
      const rows = db
        .prepare(
          `SELECT rowid, session_id, type, time_created, data
           FROM session_message
           WHERE type IN ('idle', 'assistant', 'compaction')
             AND (data LIKE '%provider.free-limit%'
                  OR data LIKE '%Free usage limit reached%')
           ORDER BY rowid DESC
           LIMIT 50`,
        )
        .all();
      return rows.find((row) => isFreeLimitMessage(parseMessageRow(row))) ?? null;
    });
  }

  getRecentLimitCandidates(sinceMs, limit = 400) {
    return this.withDb((db) =>
      db
        .prepare(
          `SELECT rowid, session_id, type, time_created, data
           FROM session_message
           WHERE time_created >= ?
             AND type IN ('idle', 'assistant', 'compaction')
             AND (data LIKE '%provider.free-limit%'
                  OR data LIKE '%Free usage limit reached%')
           ORDER BY rowid DESC
           LIMIT ?`,
        )
        .all(Number(sinceMs), Number(limit)),
    );
  }

  getSessionInfo(sessionId) {
    try {
      return this.withDb((db) =>
        db
          .prepare(
            `SELECT id, title, parent_id, time_created, time_updated,
                    time_archived, time_suspended
             FROM session_v2
             WHERE id = ?`,
          )
          .get(sessionId) ?? null,
      );
    } catch {
      return null;
    }
  }

  getRecentSessions(limit = 100) {
    return this.withDb((db) =>
      db
        .prepare(
          `SELECT id, title, parent_id, time_created, time_updated,
                  time_busy, time_idle, time_archived, time_suspended
           FROM session_v2
           ORDER BY time_updated DESC
           LIMIT ?`,
        )
        .all(Number(limit)),
    );
  }

  getSessionTitle(sessionId) {
    try {
      return this.withDb((db) =>
        db.prepare("SELECT title FROM session_v2 WHERE id = ?").get(sessionId)?.title ?? null,
      );
    } catch {
      return null;
    }
  }

  getSessionCount() {
    return this.withDb((db) => db.prepare("SELECT COUNT(*) AS c FROM session_message").get().c);
  }
}

export function parseMessageRow(row) {
  if (!row) return null;
  return { ...row, data: parseJson(row.data) || {} };
}

export function isFreeLimitMessage(row) {
  if (!row) return false;
  const data = row.data || {};
  const type = data?.error?.type;
  const message = String(data?.error?.message ?? "");
  const matches =
    type === "provider.free-limit" ||
    /free usage limit reached/i.test(message);
  if (!matches) return false;

  if (row.type === "idle") {
    return data.outcome === "failed" || Boolean(data.error);
  }
  if (row.type === "assistant") {
    return data.finish === "error" || Boolean(data.error);
  }
  if (row.type === "compaction") {
    // When the limit expires during auto-compaction OpenCode stores the same
    // error on the compaction row. Treat it as a normal free-limit event.
    return data.status === "failed";
  }
  return false;
}

export async function waitForSessionIdle(db, sessionId, timeoutMs, logger) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = parseMessageRow(db.getLatestForSession(sessionId));
    if (!row) return true;
    if (row.type === "idle") return true;
    // A failed auto-compaction is a terminal state too: the turn is over and
    // waiting the full timeout would only delay the WARP rotation.
    if (row.type === "compaction" && row.data?.status === "failed") return true;
    await sleep(1000);
  }
  if (logger) logger.warn("Сессия всё ещё занята после ожидания.");
  return false;
}

export async function waitForPromptOutcome(db, sessionId, baselineRowId, timeoutMs, promptText, logger) {
  const deadline = Date.now() + timeoutMs;
  let accepted = false;
  let lastLimitRow = null;
  let lastOtherErrorRow = null;

  while (Date.now() < deadline) {
    const rows = db
      .getSessionMessagesAfter(sessionId, baselineRowId)
      .map(parseMessageRow);

    accepted = false;
    let promptRowId = 0;
    let limitRow = null;
    let otherErrorRow = null;
    let idleRow = null;

    for (const row of rows) {
      if (!row) continue;

      if (row.type === "user" && String(row.data?.text ?? "").includes(promptText)) {
        accepted = true;
        promptRowId = Math.max(promptRowId, Number(row.rowid) || 0);
      }

      if (row.type === "assistant") {
        const data = row.data || {};
        if (data.finish === "error") {
          if (isFreeLimitMessage(row)) {
            limitRow = row;
          } else {
            otherErrorRow = row;
          }
        }
      }

      if (row.type === "compaction" && row.data?.status === "failed") {
        // The free limit can expire while OpenCode is compacting the session.
        if (isFreeLimitMessage(row)) {
          limitRow = row;
        } else {
          otherErrorRow = row;
        }
      }

      if (row.type === "idle" && Number(row.rowid) > promptRowId) {
        if (isFreeLimitMessage(row)) {
          limitRow = row;
          idleRow = row;
        } else if (row.data?.outcome === "failed") {
          otherErrorRow = row;
          idleRow = row;
        } else if (!idleRow) {
          idleRow = row;
        }
      }
    }

    if (limitRow) lastLimitRow = limitRow;
    if (otherErrorRow) lastOtherErrorRow = otherErrorRow;

    // The turn is over only when OpenCode writes an idle row after our prompt.
    // A limit can happen after a few successful tool-call rounds, so the first
    // assistant message with finish="tool-calls" is NOT proof of success.
    if (idleRow) {
      if (limitRow) return { outcome: "limit", row: limitRow, accepted };
      if (otherErrorRow) {
        return {
          outcome: "error",
          row: otherErrorRow,
          error: otherErrorRow.data?.error,
          accepted,
        };
      }
      return { outcome: "success", row: idleRow, accepted };
    }

    if (logger) logger.debug("Жду ответ OpenCode...");
    await sleep(1000);
  }

  if (lastLimitRow) return { outcome: "limit", row: lastLimitRow, accepted };
  if (lastOtherErrorRow) {
    return {
      outcome: "error",
      row: lastOtherErrorRow,
      error: lastOtherErrorRow.data?.error,
      accepted,
    };
  }
  return { outcome: "unknown", accepted };
}
