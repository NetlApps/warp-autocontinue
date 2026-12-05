import { isFreeLimitMessage, parseMessageRow } from "./opencode.mjs";

export function isLimitResolved(ocDb, limitRow) {
  const after = ocDb
    .getSessionMessagesAfter(limitRow.session_id, limitRow.rowid, 500)
    .map(parseMessageRow);
  return after.some(
    (row) =>
      row?.type === "assistant" &&
      row.data?.finish &&
      row.data.finish !== "error",
  );
}

export function findPromptRowIdAfter(ocDb, sessionId, rowid, text) {
  const rows = ocDb
    .getSessionMessagesAfter(sessionId, rowid, 500)
    .map(parseMessageRow);
  let found = 0;
  for (const row of rows) {
    if (row?.type === "user" && String(row.data?.text ?? "").includes(text)) {
      found = Math.max(found, Number(row.rowid) || 0);
    }
  }
  return found;
}

export function hasPromptAfter(ocDb, sessionId, rowid, text) {
  return findPromptRowIdAfter(ocDb, sessionId, rowid, text) > 0;
}

/**
 * Finds sessions whose last turn ended with a free-limit error and that have
 * not received "продолжай" yet. Only idle sessions are returned, so the bot
 * never interrupts a session that is already working.
 */
export function findPendingLimitSessions(
  ocDb,
  { windowMs, promptText, excludeSessionId = null, limit = 10 } = {},
) {
  const since = Date.now() - Math.max(0, Number(windowMs) || 0);
  const candidates = ocDb
    .getRecentLimitCandidates(since, 800)
    .map(parseMessageRow)
    .filter(isFreeLimitMessage);

  const latestBySession = new Map();
  for (const row of candidates) {
    const previous = latestBySession.get(row.session_id);
    if (!previous || Number(row.rowid) > Number(previous.rowid)) {
      latestBySession.set(row.session_id, row);
    }
  }

  const pending = [];
  for (const [sessionId, limitRow] of latestBySession) {
    if (excludeSessionId && sessionId === excludeSessionId) continue;
    if (isLimitResolved(ocDb, limitRow)) continue;

    const info = ocDb.getSessionInfo(sessionId);
    if (info && Number(info.time_archived) > 0) continue;

    const latest = parseMessageRow(ocDb.getLatestForSession(sessionId));
    const idle =
      latest?.type === "idle" ||
      (latest?.type === "compaction" && latest.data?.status === "failed");
    if (!idle) continue;

    if (hasPromptAfter(ocDb, sessionId, limitRow.rowid, promptText)) continue;

    pending.push({
      sessionId,
      title: info?.title || ocDb.getSessionTitle(sessionId) || sessionId,
      limitRowId: Number(limitRow.rowid),
      at: Number(limitRow.time_created),
      parentId: info?.parent_id ?? null,
      event: limitRow,
    });
  }

  pending.sort((a, b) => b.at - a.at);
  return pending.slice(0, Math.max(0, Number(limit) || 10));
}

export function isSessionBusy(info) {
  const busy = Number(info?.time_busy) || 0;
  const idle = Number(info?.time_idle) || 0;
  return busy > 0 && busy > idle;
}

/**
 * If at least one session is actively working and another recent session is
 * idle after a failed turn, it is a candidate for a "продолжай" nudge. This
 * covers the case where the AI stopped in one window while another kept going.
 */
export function findNudgeCandidates(
  ocDb,
  { windowMs, promptText, excludeSessionId = null, limit = 3 } = {},
) {
  const sessions = ocDb.getRecentSessions(100);
  const busy = sessions.filter(isSessionBusy);
  if (!busy.length) return { busy, candidates: [] };

  const since = Date.now() - Math.max(0, Number(windowMs) || 0);
  const candidates = [];

  for (const info of sessions) {
    if (isSessionBusy(info)) continue;
    if (Number(info.time_archived) > 0) continue;
    if (Number(info.time_updated) < since) continue;
    if (excludeSessionId && info.id === excludeSessionId) continue;

    const latest = parseMessageRow(ocDb.getLatestForSession(info.id));
    if (!latest) continue;
    const failedCompaction =
      latest.type === "compaction" && latest.data?.status === "failed";
    if (!failedCompaction && latest.type !== "idle") continue;
    if (!failedCompaction && latest.data?.outcome !== "failed") continue;
    if (
      hasPromptAfter(
        ocDb,
        info.id,
        Math.max(0, Number(latest.rowid) - 1),
        promptText,
      )
    ) {
      continue;
    }

    candidates.push({
      sessionId: info.id,
      title: info.title || info.id,
      rowId: Number(latest.rowid),
      at: Number(latest.time_created),
      error: latest.data?.error?.type ?? null,
    });
  }

  candidates.sort((a, b) => b.at - a.at);
  return { busy, candidates: candidates.slice(0, Math.max(0, Number(limit) || 3)) };
}
