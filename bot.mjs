#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import {
  BOT_DIR,
  detectEnvironment,
  loadConfig,
} from "./lib/config.mjs";
import { Logger } from "./lib/log.mjs";
import {
  formatDuration,
  formatTime,
  getPublicIpInfo,
  probeConnectivity,
  readJson,
  runProcess,
  sleep,
  truncate,
  writeJsonAtomic,
} from "./lib/util.mjs";
import { WgTunnel } from "./lib/wg.mjs";
import {
  OpenCode,
  OpenCodeDb,
  isFreeLimitMessage,
  parseMessageRow,
  waitForPromptOutcome,
  waitForSessionIdle,
} from "./lib/opencode.mjs";
import { WarpGenerator } from "./lib/warp.mjs";
import { WarpClient } from "./lib/warpclient.mjs";
import { Tray } from "./lib/tray.mjs";
import { Learning, formatCombo } from "./lib/learning.mjs";
import {
  findNudgeCandidates,
  findPendingLimitSessions,
  findPromptRowIdAfter,
  isLimitResolved,
} from "./lib/sessions.mjs";
import { VERSION } from "./lib/version.mjs";
import {
  checkForUpdate,
  formatCheckResult,
  spawnApplyScript,
  stageUpdate,
  updateCheckCommand,
  updateCommand,
} from "./lib/update.mjs";

let stopping = false;
let activeLearning = null;
let poolRefillPromise = null;
const silentLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  step() {},
  ok() {},
  fail() {},
};

function printHelp() {
  console.log(`WARP AutoContinue v${VERSION}

Что делает:
  Следит за базой OpenCode. Когда free-модель упирается в дневной лимит,
  генерирует новый WARP-конфиг, добавляет его в WG Tunnel, активирует
  через демон (без кликов и без окна) и отправляет "продолжай" в ту же сессию.

Запуск:
  node bot.mjs                     наблюдать (обычно через start-hidden.vbs)
  node bot.mjs --console           наблюдать с выводом в консоль
  node bot.mjs --check             проверить окружение
  node bot.mjs --diagnose          проверить соединение, генератор и WG Tunnel
  node bot.mjs --status            показать состояние и последние строки лога
  node bot.mjs --stop              попросить бота остановиться
  node bot.mjs --stop-vpn          выключить VPN (остановить активные туннели)
  node bot.mjs --recover-now       обработать последний найденный лимит
  node bot.mjs --simulate-limit    принудительно прогнать весь цикл
  node bot.mjs --prune             удалить старые конфиги WG Tunnel
  node bot.mjs --test-prompt <id|active>
                                   отправить "продолжай" в сессию
  node bot.mjs --detect-json       показать найденные пути (для установщика)
  node bot.mjs --update-check      проверить обновления на GitHub
  node bot.mjs --update            скачать и установить обновление

Опции:
  --session <id>     сессия для --simulate-limit
  --verbose          подробный лог
  --json             машиночитаемый вывод для --update-check/--update
  --wait-pid <pid>   дождаться завершения процесса перед заменой файлов
  --restart-app      снова открыть окно WARP AutoContinue после обновления
  --no-restart       не перезапускать бота после обновления (для проверки)
  --wait-apply       дождаться окончания установки обновления
  -h, --help         эта справка
`);
}

function parseArgs(argv) {
  const opts = {
    help: false,
    check: false,
    diagnose: false,
    console: false,
    verbose: false,
    recoverNow: false,
    simulateLimit: false,
    prune: false,
    testPrompt: null,
    session: null,
    status: false,
    stop: false,
    stopVpn: false,
    detectJson: false,
    updateCheck: false,
    update: false,
    json: false,
    waitPid: 0,
    restartApp: false,
    noRestart: false,
    waitApply: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--check":
        opts.check = true;
        break;
      case "--diagnose":
        opts.diagnose = true;
        break;
      case "--console":
        opts.console = true;
        break;
      case "--verbose":
        opts.verbose = true;
        opts.console = true;
        break;
      case "--recover-now":
        opts.recoverNow = true;
        break;
      case "--simulate-limit":
        opts.simulateLimit = true;
        break;
      case "--prune":
        opts.prune = true;
        break;
      case "--test-prompt": {
        const value = argv[++i];
        if (!value) throw new Error("--test-prompt требует id сессии или active");
        opts.testPrompt = value;
        break;
      }
      case "--session": {
        const value = argv[++i];
        if (!value) throw new Error("--session требует id сессии");
        opts.session = value;
        break;
      }
      case "--status":
        opts.status = true;
        break;
      case "--stop":
        opts.stop = true;
        break;
      case "--stop-vpn":
        opts.stopVpn = true;
        break;
      case "--detect-json":
        opts.detectJson = true;
        break;
      case "--update-check":
        opts.updateCheck = true;
        break;
      case "--update":
        opts.update = true;
        break;
      case "--json":
        opts.json = true;
        break;
      case "--restart-app":
        opts.restartApp = true;
        break;
      case "--no-restart":
        opts.noRestart = true;
        break;
      case "--wait-apply":
        opts.waitApply = true;
        break;
      case "--wait-pid": {
        const value = Number(argv[++i]);
        if (!Number.isFinite(value) || value <= 0) {
          throw new Error("--wait-pid требует PID");
        }
        opts.waitPid = value;
        break;
      }
      default:
        throw new Error(`неизвестный аргумент: ${arg}`);
    }
  }

  return opts;
}

function readState(config) {
  return readJson(config.stateFile, {}) || {};
}

function writeState(config, state) {
  writeJsonAtomic(config.stateFile, state);
}

function writeStatus(config, data) {
  try {
    // Keep the fields that only the watcher knows (sessions, queue counters)
    // while a rotation writes its own status, so the tray and the EXE do not
    // lose the session list for the whole rotation.
    let previous = {};
    try {
      previous = JSON.parse(fs.readFileSync(config.statusFile, "utf8")) || {};
    } catch {
      previous = {};
    }
    if (!previous || typeof previous !== "object" || Array.isArray(previous)) {
      previous = {};
    }
    const learning = activeLearning ? activeLearning.snapshot() : null;
    const next = {
      ...previous,
      ...data,
      learning,
      updatedAt: Date.now(),
    };
    // A status without an explicit error means the previous error is stale
    // (for example, the rotation recovered). Do not keep showing it forever.
    if (!Object.prototype.hasOwnProperty.call(data, "error")) next.error = null;
    // Cooldown markers belong to the "cooldown" state only.
    if (data.state !== "cooldown") {
      if (!Object.prototype.hasOwnProperty.call(data, "cooldownUntil")) {
        next.cooldownUntil = null;
      }
      if (!Object.prototype.hasOwnProperty.call(data, "message")) {
        next.message = null;
      }
    }
    writeJsonAtomic(config.statusFile, next);
  } catch {
    // ignore
  }
}

function readPool(config) {
  const data = readJson(config.poolFile, null);
  const entries = Array.isArray(data)
    ? data
    : Array.isArray(data?.entries)
      ? data.entries
      : [];
  return entries.filter(
    (entry) => entry && typeof entry.name === "string" && entry.name.trim(),
  );
}

function writePool(config, entries) {
  try {
    writeJsonAtomic(config.poolFile, {
      version: 1,
      entries: entries.slice(-5),
      updatedAt: Date.now(),
    });
  } catch {
    // A broken pool must never stop the bot.
  }
}

function poolEntry(tunnel, row, combo = null) {
  return {
    name: tunnel.name,
    id: Number(row.id) || 0,
    dns: tunnel.dnsName ?? null,
    endpointPrefix: tunnel.endpointPrefix ?? null,
    variant: tunnel.variant ?? null,
    awg: tunnel.awgLevel ?? null,
    combo: combo ?? null,
    createdAt: Date.now(),
  };
}

function isLimitHandled(state, rowid) {
  const id = Number(rowid) || 0;
  if (!id) return false;
  const list = Array.isArray(state?.handledLimitRows)
    ? state.handledLimitRows
    : [];
  return list.includes(id);
}

function markLimitHandled(state, rowid) {
  const id = Number(rowid) || 0;
  if (!id) return;
  const list = Array.isArray(state.handledLimitRows)
    ? state.handledLimitRows
    : [];
  if (!list.includes(id)) list.push(id);
  state.handledLimitRows = list.slice(-1000);
  state.lastHandledLimitRowId = Math.max(
    Number(state.lastHandledLimitRowId) || 0,
    id,
  );
}

function isProcessAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function acquireLock(config, logger) {
  const lockFile = path.join(BOT_DIR, "bot.lock");
  if (fs.existsSync(lockFile)) {
    const pid = Number(fs.readFileSync(lockFile, "utf8").trim());
    if (isProcessAlive(pid)) {
      throw new Error(`бот уже запущен (PID ${pid})`);
    }
    logger.warn(`Удаляю старый lock-файл (PID ${pid || "?"} не отвечает).`);
    fs.rmSync(lockFile, { force: true });
  }
  fs.writeFileSync(lockFile, String(process.pid), "utf8");
  return lockFile;
}

function releaseLock(lockFile) {
  try {
    if (fs.readFileSync(lockFile, "utf8").trim() === String(process.pid)) {
      fs.rmSync(lockFile, { force: true });
    }
  } catch {
    // ignore
  }
}

function shouldStop(config) {
  if (stopping) return true;
  try {
    if (fs.existsSync(config.stopFlag)) {
      stopping = true;
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function buildStartRequest(tunnel, row, prefs = {}) {
  const preferIpv6 = prefs.preferIpv6 ?? Boolean(row.prefer_ipv6);
  const dynamicDnsRecovery = prefs.dynamicDnsRecovery ?? Boolean(row.is_ddns_tunnel);

  return {
    name: tunnel.name,
    quickConfig: tunnel.quickConfig,
    mode: "VPN",
    features: {
      statisticsEnabled: false,
      statisticsPollIntervalSeconds: 3,
      seamlessRecoveryEnabled: true,
      dynamicDnsRecovery,
    },
    preferIpv6,
    ipv6RestoreEnabled: Boolean(row.ipv6_restore_enabled),
  };
}

async function waitForTunnelRow(wg, name, timeoutMs, logger) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = wg.getTunnelRow(name);
    if (row) return row;
    await sleep(300);
  }
  throw new Error(`туннель "${name}" не найден в базе WG Tunnel`);
}

async function refillPool({ config, logger, wg, warp, learning, state }) {
  if (config.preGeneratePool === false) return;
  const size = Math.min(3, Math.max(0, Number(config.poolSize) || 0));
  if (!size) return;

  let entries = readPool(config);
  entries = entries.filter((entry) => {
    try {
      if (!wg.getTunnelRow(entry.name)) return false;
    } catch {
      return false;
    }
    if (learning) {
      if (
        entry.endpointPrefix &&
        learning.isQuarantined("endpoints", entry.endpointPrefix)
      ) {
        return false;
      }
      if (entry.dns && learning.isQuarantined("profiles", entry.dns)) {
        return false;
      }
    }
    return true;
  });
  writePool(config, entries);
  if (entries.length >= size) return;

  const avoid = new Set(entries.map((entry) => entry.combo).filter(Boolean));
  if (state.lastRotation?.combo) avoid.add(state.lastRotation.combo);

  for (let i = entries.length; i < size; i++) {
    if (shouldStop(config)) break;
    let choice = {};
    try {
      if (learning) choice = learning.chooseConfig({ avoidCombos: avoid });
    } catch {
      choice = {};
    }

    try {
      const tunnel = await warp.generate(choice);
      const row = await waitForTunnelRow(wg, tunnel.name, 10_000, logger);
      entries.push(poolEntry(tunnel, row, choice.comboKey));
      if (choice.comboKey) avoid.add(choice.comboKey);
      writePool(config, entries);
      logger.ok(`Пул: готов ${entries.length}/${size} — ${tunnel.name}.`);
    } catch (error) {
      logger.warn(`Пул: не удалось подготовить конфиг: ${error.message}`);
      break;
    }
  }
}

function schedulePoolRefill(args) {
  if (poolRefillPromise) return poolRefillPromise;
  poolRefillPromise = refillPool(args)
    .catch((error) => args.logger.warn(`Пул: ${error.message}`))
    .finally(() => {
      poolRefillPromise = null;
    });
  return poolRefillPromise;
}

function takePooledEntry(config, wg, logger, comboKey, learning = null) {
  let entries = readPool(config);
  if (!entries.length) return null;

  if (learning) {
    const usable = entries.filter(
      (entry) =>
        !(
          entry.endpointPrefix &&
          learning.isQuarantined("endpoints", entry.endpointPrefix)
        ) && !(entry.dns && learning.isQuarantined("profiles", entry.dns)),
    );
    if (usable.length !== entries.length) {
      logger.info(
        `Пул: пропускаю ${entries.length - usable.length} конфиг(ов) в карантине.`,
      );
      entries = usable;
      writePool(config, entries);
      if (!entries.length) return null;
    }
  }

  let index = entries.findIndex((entry) => entry.combo && entry.combo === comboKey);
  if (index < 0) index = 0;
  const entry = entries[index];

  try {
    const row = wg.getTunnelRow(entry.name);
    if (!row || !row.quick_config) {
      entries.splice(index, 1);
      writePool(config, entries);
      return null;
    }
    entries.splice(index, 1);
    writePool(config, entries);
    logger.info(`Пул: беру готовый конфиг ${entry.name} (id ${row.id}).`);
    return { entry, row };
  } catch (error) {
    logger.warn(`Пул: не удалось прочитать ${entry.name}: ${error.message}`);
    return null;
  }
}

async function ensureOpenCodeAlive(oc, logger, config) {
  let warned = false;
  while (!shouldStop(config)) {
    if (await oc.isAlive()) return true;
    if (!warned) {
      logger.warn("OpenCode не отвечает. Жду, пока TUI/сервер запустится...");
      warned = true;
    }
    await sleep(15_000);
  }
  return false;
}

async function ensureIdle(oc, ocDb, sessionId, config, logger) {
  const idle = await waitForSessionIdle(ocDb, sessionId, config.sessionIdleTimeoutMs, logger);
  if (idle) return;
  logger.warn("Сессия всё ещё занята, пробую interrupt...");
  try {
    await oc.interrupt(sessionId);
  } catch (error) {
    logger.warn(`interrupt не сработал: ${error.message}`);
  }
  await sleep(3000);
}

function hasPromptRow(ocDb, sessionId, baseline, text) {
  const rows = ocDb.getSessionMessagesAfter(sessionId, baseline).map(parseMessageRow);
  return rows.some(
    (row) => row?.type === "user" && String(row.data?.text ?? "").includes(text),
  );
}

async function sendPromptWithRetry(oc, ocDb, sessionId, text, config, logger, { confirmMs = config.promptConfirmMs } = {}) {
  const baseline = ocDb.getMaxRowId();
  let lastError = null;

  for (let attempt = 1; attempt <= 3; attempt++) {
    // A previous send may have been queued by OpenCode and written to the
    // database later. Never send the same prompt twice in that case.
    if (hasPromptRow(ocDb, sessionId, baseline, text)) return;

    try {
      await oc.prompt(sessionId, text);
    } catch (error) {
      lastError = error;
      logger.warn(`Промпт не отправился (${attempt}/3): ${error.message}`);
      await sleep(3000);
      continue;
    }

    const deadline = Date.now() + confirmMs;
    while (Date.now() < deadline) {
      if (hasPromptRow(ocDb, sessionId, baseline, text)) return;
      await sleep(500);
    }

    // The API accepted the prompt. OpenCode may keep it queued until the
    // current turn ends, so do not resend — just let the outcome wait handle it.
    logger.info("Промпт принят API и поставлен в очередь — жду, повторно не отправляю.");
    return;
  }

  throw lastError ?? new Error("не удалось отправить промпт в OpenCode");
}

let resumeChain = Promise.resolve();

async function doResumeOtherSessions({
  config,
  logger,
  oc,
  ocDb,
  state,
  excludeSessionId = null,
}) {
  if (config.resumeAllSessions === false) return [];

  const pending = findPendingLimitSessions(ocDb, {
    windowMs: config.resumeSessionsWindowMs,
    promptText: config.promptText,
    excludeSessionId,
    limit: config.resumeSessionsLimit,
  });
  if (!pending.length) return [];

  logger.info(
    `Другие сессии, прерванные лимитом: ${pending.length}. Возобновляю...`,
  );

  const results = [];
  const queue = [...pending];
  const workers = Array.from(
    { length: Math.min(4, queue.length) },
    async () => {
      while (queue.length) {
        if (shouldStop(config)) return;
        const item = queue.shift();
        if (!item) return;
        try {
          await sendPromptWithRetry(
            oc,
            ocDb,
            item.sessionId,
            config.promptText,
            config,
            logger,
            { confirmMs: 2500 },
          );
          markLimitHandled(state, item.limitRowId);
          results.push({ ...item, ok: true });
          logger.ok(`"${config.promptText}" отправлен в "${item.title}".`);
        } catch (error) {
          results.push({ ...item, ok: false, error: error.message });
          logger.warn(`Не удалось возобновить "${item.title}": ${error.message}`);
        }
      }
    },
  );
  await Promise.all(workers);

  writeState(config, state);
  return results;
}

async function resumeOtherSessions(args) {
  // Serialize calls: a background resume started right after the tunnel
  // becomes healthy and the one after the main prompt must not send the same
  // "продолжай" twice.
  const task = resumeChain.then(() => doResumeOtherSessions(args));
  resumeChain = task.catch(() => {});
  return task;
}

/**
 * If at least one session is actively working and another recent session is
 * idle after a failed turn, give the idle one a "продолжай" nudge. This covers
 * the case where the AI stopped in one window while another window kept going.
 */
async function nudgeIdleSessions({
  config,
  logger,
  oc,
  ocDb,
  state,
  shouldSkip = null,
}) {
  if (config.nudgeIdleSessions === false) return [];

  const { busy, candidates } = findNudgeCandidates(ocDb, {
    windowMs: config.nudgeWindowMs,
    promptText: config.promptText,
    limit: config.nudgeLimit,
  });
  if (!busy.length || !candidates.length) return [];

  const nudged =
    state.nudgedSessions && typeof state.nudgedSessions === "object"
      ? state.nudgedSessions
      : {};
  const now = Date.now();
  const results = [];

  for (const item of candidates) {
    if (shouldStop(config)) break;
    // A limit may arrive while the nudge batch is running; let the queue
    // handle that session first instead of sending a prompt that will fail.
    if (shouldSkip && shouldSkip()) break;

    const previous = nudged[item.sessionId];
    if (
      previous &&
      Number(previous.rowId) === item.rowId &&
      now - (Number(previous.at) || 0) < config.nudgeCooldownMs
    ) {
      continue;
    }

    try {
      await sendPromptWithRetry(
        oc,
        ocDb,
        item.sessionId,
        config.promptText,
        config,
        logger,
        { confirmMs: 2500 },
      );
      nudged[item.sessionId] = { rowId: item.rowId, at: now };
      results.push({ ...item, ok: true });
      logger.ok(
        `Другая сессия работает, а "${item.title}" простаивает — отправил "${config.promptText}" на всякий случай.`,
      );
    } catch (error) {
      nudged[item.sessionId] = { rowId: item.rowId, at: now };
      results.push({ ...item, ok: false, error: error.message });
      logger.warn(`Не удалось подтолкнуть "${item.title}": ${error.message}`);
    }
  }

  const recent = Object.entries(nudged)
    .sort((a, b) => (Number(b[1]?.at) || 0) - (Number(a[1]?.at) || 0))
    .slice(0, 50);
  state.nudgedSessions = Object.fromEntries(recent);
  writeState(config, state);
  return results;
}

async function sendContinueAndWait({
  config,
  logger,
  oc,
  ocDb,
  sessionId,
  title,
  lastLimitRowId,
}) {
  const alreadyPromptRowId = findPromptRowIdAfter(
    ocDb,
    sessionId,
    lastLimitRowId,
    config.promptText,
  );
  let baseline;
  if (alreadyPromptRowId) {
    logger.info(
      `"${config.promptText}" уже отправлен после лимита — не дублирую.`,
    );
    baseline = Math.max(0, alreadyPromptRowId - 1);
  } else {
    baseline = ocDb.getMaxRowId();
    logger.step(`Отправляю "${config.promptText}" в "${title}"...`);
    await sendPromptWithRetry(oc, ocDb, sessionId, config.promptText, config, logger);
    logger.info("Промпт принят. Жду ответ...");
  }

  const outcome = await waitForPromptOutcome(
    ocDb,
    sessionId,
    baseline,
    config.promptWaitMs,
    config.promptText,
    logger,
  );
  const rowid = Number(outcome.row?.rowid) || 0;
  return {
    ...outcome,
    lastLimitRowId: Math.max(Number(lastLimitRowId) || 0, rowid),
  };
}

/**
 * If the official Cloudflare WARP client is connected, WG Tunnel cannot create
 * its own tun interface. In that case rotate only the WARP client's key pair:
 * the public IP changes, while DNS, endpoint, I1 and AWG stay exactly as they
 * are. This is the fastest and cleanest "IP-only" path.
 */
async function tryWarpClientIpOnly({
  config,
  logger,
  oc,
  ocDb,
  warpClient,
  learning,
  sessionId,
  title,
  event,
  state: sharedState = null,
}) {
  if (!warpClient) return { used: false };
  if (!(await warpClient.available())) return { used: false };

  let connected = false;
  try {
    connected = await warpClient.isConnected();
  } catch {
    connected = false;
  }
  if (!connected) return { used: false };

  const attempts = Math.max(1, Number(config.ipOnlyAttempts) || 1);
  logger.info(
    `IP-only: активен Cloudflare WARP — меняю только ключи и публичный IP (до ${attempts} попыток).`,
  );
  writeStatus(config, {
    state: "rotating",
    mode: "ip-only",
    provider: "warp-cli",
    sessionId,
    title,
    attempt: 1,
    at: Date.now(),
  });

  let result;
  try {
    result = await warpClient.changeIp({ attempts });
  } catch (error) {
    logger.warn(`Смена IP через Cloudflare WARP: ${error.message}`);
    return { used: true, ok: false, error: error.message };
  }

  if (!result.ok) {
    logger.warn(
      `Cloudflare WARP не сменил IP: ${result.error || "IP не изменился"}.`,
    );
    return { used: true, ok: false, error: result.error };
  }

  const beforeIp = result.before?.ip ?? result.before?.ip4 ?? null;
  const ip = result.after?.ip ?? result.after?.ip4 ?? null;
  writeStatus(config, {
    state: "rotating",
    mode: "ip-only",
    provider: "warp-cli",
    sessionId,
    title,
    attempt: 1,
    ip,
    beforeIp,
    at: Date.now(),
  });

  let outcome;
  try {
    outcome = await sendContinueAndWait({
      config,
      logger,
      oc,
      ocDb,
      sessionId,
      title,
      lastLimitRowId: Number(event.rowid) || 0,
    });
  } catch (error) {
    logger.fail(`После смены IP: ${error.message}`);
    return { used: true, ok: false, error: error.message };
  }

  if (outcome.outcome === "limit") {
    logger.warn("После смены IP снова лимит — перехожу к WG Tunnel.");
    return {
      used: true,
      ok: false,
      outcome: "limit",
      lastLimitRowId: outcome.lastLimitRowId,
    };
  }

  if (outcome.outcome === "error") {
    logger.warn(
      `Модель вернула ошибку: ${outcome.error?.message || "unknown"}.`,
    );
    return {
      used: true,
      ok: false,
      outcome: "error",
      lastLimitRowId: outcome.lastLimitRowId,
    };
  }

  logger.ok(
    outcome.outcome === "success"
      ? "Лимит снят после смены IP."
      : "Ответ пошёл после смены IP (ожидание истекло, считаю успехом).",
  );

  const state = sharedState ?? readState(config);
  markLimitHandled(state, outcome.lastLimitRowId);
  state.lastSeenRowId = Math.max(
    Number(state.lastSeenRowId) || 0,
    Number(event.rowid) || 0,
  );
  state.lastRotation = {
    at: Date.now(),
    mode: "ip-only",
    provider: "warp-cli",
    beforeIp,
    ip,
    attempt: result.attempts ?? 1,
  };
  writeState(config, state);

  const resumed = await resumeOtherSessions({
    config,
    logger,
    oc,
    ocDb,
    state,
    excludeSessionId: sessionId,
  });
  const resumedOk = resumed.filter((item) => item.ok);
  if (resumedOk.length) {
    logger.ok(
      `Возобновил ещё сессий: ${resumedOk.length} (${resumedOk
        .map((item) => item.title)
        .join(", ")}).`,
    );
  }

  const memory = learning?.summary();
  writeStatus(config, {
    state: "watching",
    mode: "ip-only",
    provider: "warp-cli",
    sessionId,
    title,
    ip,
    beforeIp,
    resumed: resumedOk.length,
    resumedTitles: resumedOk.map((item) => item.title),
    bestDns: memory?.best ?? null,
    bestEndpoint: memory?.bestEndpoint ?? null,
    bestVariant: memory?.bestVariant ?? null,
    bestAwg: memory?.bestAwg ?? null,
    bestCombo: memory?.bestCombo ? formatCombo(memory.bestCombo) : null,
    bestOrder: memory?.order ?? null,
    at: Date.now(),
  });

  return { used: true, ok: true };
}

async function handleLimit({
  event,
  config,
  logger,
  oc,
  ocDb,
  wg,
  warp,
  warpClient,
  learning,
  state: sharedState = null,
}) {
  const sessionId = event.session_id;
  const title = ocDb.getSessionTitle(sessionId) || sessionId;
  const retryAfter = event.data?.error?.retryAfterMs;
  const state = sharedState ?? readState(config);

  logger.warn(
    `Лимит free-моделей в сессии "${title}"` +
      (retryAfter ? ` (по данным OpenCode сброс через ${formatDuration(retryAfter)})` : ""),
  );
  writeStatus(config, { state: "limit", sessionId, title, attempt: 0, at: Date.now() });

  if (!(await ensureOpenCodeAlive(oc, logger, config))) return { ok: false, reason: "opencode" };

  try {
    await oc.getSession(sessionId);
  } catch (error) {
    logger.fail(`Сессия ${sessionId} недоступна: ${error.message}`);
    return { ok: false, reason: "session" };
  }

  await ensureIdle(oc, ocDb, sessionId, config, logger);

  let attempt = 0;
  let lastLimitRowId = Number(event.rowid) || 0;
  let previousChoice = null;
  const triedCombos = new Set();
  let skipDelay = false;
  const handleStartedAt = Date.now();
  const handleDeadline =
    handleStartedAt + Math.max(60_000, Number(config.maxHandleMs) || 8 * 60_000);
  const maxAttempts = Math.max(1, Number(config.maxRotationAttempts) || 8);
  const healthTimeoutMs = Math.max(1000, Number(config.healthCheckTimeoutMs) || 5000);
  const requireIpChange = config.requireIpChange !== false;

  if (poolRefillPromise) {
    logger.info("Жду, пока фоновый пул конфигов закончит подготовку...");
    try {
      await poolRefillPromise;
    } catch {
      // The pool is optional; a failure must not block the rotation.
    }
  }

  // "IP-only" mode: keep the best known DNS/endpoint/I1/AWG and regenerate
  // only the WARP config. Fresh keys get a new WARP IP, which is usually
  // enough to clear the free limit. If it does not help, fall back to the
  // full smart rotation below.
  const ipOnlyEnabled = config.ipOnlyRotation !== false;
  const ipOnlyAttempts = Math.max(0, Number(config.ipOnlyAttempts) || 0);
  // Keep the settings of the tunnel that is actually running. The last
  // successful rotation is the tunnel the bot started, so reusing its
  // DNS/endpoint/I1/AWG changes only the WARP keys (and the public IP).
  // Fall back to the best known combination when there is no such record.
  const lastRotation = state.lastRotation;
  const lastBase =
    ipOnlyEnabled &&
    lastRotation &&
    lastRotation.provider === "wg-tunnel" &&
    lastRotation.dns &&
    !(config.blockedDns || []).includes(lastRotation.dns) &&
    lastRotation.endpoint &&
    lastRotation.variant != null &&
    lastRotation.awg != null
      ? {
          dns: lastRotation.dns,
          endpointPrefix: lastRotation.endpoint,
          variant: String(lastRotation.variant),
          awg: String(lastRotation.awg),
          key: `${lastRotation.dns}|${lastRotation.endpoint}|${lastRotation.variant}|${lastRotation.awg}`,
        }
      : null;
  const ipOnlyBase =
    ipOnlyEnabled && learning ? lastBase ?? learning.bestCombo() : null;
  let ipOnlyUsed = 0;
  let ipOnlyLogged = false;
  let knownIp = null;
  let ipBefore = null;
  let ipBeforePromise =
    requireIpChange || ipOnlyEnabled ? getPublicIpInfo(logger) : null;

  // If the official Cloudflare WARP client is the active VPN, WG Tunnel
  // cannot create its own tun interface. Rotate the WARP client's keys first:
  // only the public IP changes, all other settings stay the same. If that
  // does not clear the limit, disconnect it and let WG Tunnel take over.
  if (ipOnlyEnabled && ipOnlyAttempts > 0 && warpClient) {
    let wgActive = false;
    try {
      const wgStatus = await wg.getStatus();
      wgActive = (wgStatus.activeTunnels || []).length > 0;
    } catch {
      wgActive = false;
    }

    if (!wgActive) {
      const clientResult = await tryWarpClientIpOnly({
        config,
        logger,
        oc,
        ocDb,
        warpClient,
        learning,
        sessionId,
        title,
        event,
        state,
      });

      if (clientResult.used) {
        if (clientResult.ok) return { ok: true };

        if (clientResult.lastLimitRowId) {
          lastLimitRowId = Math.max(
            lastLimitRowId,
            Number(clientResult.lastLimitRowId) || 0,
          );
        }

        let stillConnected = false;
        try {
          stillConnected = await warpClient.isConnected();
        } catch {
          stillConnected = false;
        }
        if (stillConnected) {
          logger.info(
            "Отключаю Cloudflare WARP, чтобы WG Tunnel смог создать свой туннель...",
          );
          try {
            await warpClient.disconnect();
          } catch (error) {
            logger.warn(`Не удалось отключить Cloudflare WARP: ${error.message}`);
          }
          await sleep(2000);
        }
      }
    }
  }

  while (
    !shouldStop(config) &&
    Date.now() < handleDeadline &&
    attempt < maxAttempts
  ) {
    attempt++;

    if (attempt > 1 && !skipDelay) {
      const base = Math.max(
        500,
        Number(config.rotationBackoffBaseMs) ||
          Number(config.attemptDelayMs) ||
          2000,
      );
      const cap = Math.max(base, Number(config.rotationBackoffMaxMs) || 30_000);
      const delay = Math.min(cap, base * 2 ** Math.min(6, attempt - 2));
      const jittered = Math.round(delay * (0.85 + Math.random() * 0.3));
      logger.info(
        `Пауза ${formatDuration(jittered)} перед попыткой ${attempt}/${maxAttempts}...`,
      );
      await sleep(jittered);
    }
    skipDelay = false;

    if (shouldStop(config)) break;

    let choice = {
      dns: null,
      endpointPrefix: null,
      variant: null,
      awg: null,
      comboKey: null,
      strategy: null,
    };
    let mode = "smart";
    const useIpOnly =
      ipOnlyEnabled && ipOnlyBase && ipOnlyUsed < ipOnlyAttempts;

    if (useIpOnly) {
      ipOnlyUsed += 1;
      mode = "ip-only";
      choice = {
        dns: ipOnlyBase.dns,
        endpointPrefix: ipOnlyBase.endpointPrefix,
        variant: String(ipOnlyBase.variant),
        awg: String(ipOnlyBase.awg),
        comboKey: ipOnlyBase.key,
        strategy: "ip-only",
      };

      if (!ipOnlyLogged) {
        logger.info(
          `IP-only: текущий профиль ${formatCombo(ipOnlyBase)} — меняю только WARP-ключи (IP), без перебора настроек.`,
        );
        ipOnlyLogged = true;
      } else {
        logger.info(
          `IP-only (${ipOnlyUsed}/${ipOnlyAttempts}): ещё один новый IP с тем же профилем.`,
        );
      }
    } else if (config.smartDns !== false && learning) {
      if (ipOnlyBase?.key) triedCombos.add(ipOnlyBase.key);
      if (ipOnlyLogged) {
        logger.warn(
          `IP-only не снял лимит за ${ipOnlyAttempts} попытки — перехожу к умному перебору.`,
        );
        ipOnlyLogged = false;
      }
      choice = learning.chooseConfig({
        avoidCombos: triedCombos,
        previous: previousChoice,
      });
      if (choice.comboKey) triedCombos.add(choice.comboKey);
    }
    previousChoice = choice;

    // Measure the address that is actually in use before generating keys, then
    // compare it once the tunnel is healthy. Cloudflare often keeps the IPv4
    // and only changes the IPv6, so both families are checked.
    if (knownIp) {
      ipBefore = knownIp;
      if (ipBefore?.ip4 || ipBefore?.ip6) {
        logger.info(
          `Текущий IP — IPv6 ${ipBefore.ip6 ?? "нет"}, IPv4 ${ipBefore.ip4 ?? "нет"}.`,
        );
      }
    } else if (!ipBefore && !ipBeforePromise && requireIpChange) {
      // Run the public-IP probe in parallel with config generation.
      ipBeforePromise = getPublicIpInfo(logger);
    }

    // A pre-generated config starts much faster and does not depend on the
    // WARP mirrors. The pool is only used for full smart rotations; IP-only
    // must always generate fresh keys.
    let pooled = null;
    if (mode !== "ip-only" && config.preGeneratePool !== false) {
      pooled = takePooledEntry(config, wg, logger, choice.comboKey, learning);
      if (pooled) {
        choice = {
          dns: pooled.entry.dns,
          endpointPrefix: pooled.entry.endpointPrefix,
          variant: pooled.entry.variant,
          awg: pooled.entry.awg,
          comboKey: pooled.entry.combo,
          strategy: "pool",
        };
      }
    }

    const { dns, endpointPrefix, variant, awg } = choice;
    const memory = learning?.summary();
    writeStatus(config, {
      state: "rotating",
      sessionId,
      title,
      attempt,
      mode,
      provider: "wg-tunnel",
      dns,
      endpoint: endpointPrefix,
      variant,
      awg,
      strategy: choice.strategy,
      combo: choice.comboKey,
      bestDns: memory?.best ?? null,
      bestEndpoint: memory?.bestEndpoint ?? null,
      bestVariant: memory?.bestVariant ?? null,
      bestAwg: memory?.bestAwg ?? null,
      bestCombo: memory?.bestCombo ? formatCombo(memory.bestCombo) : null,
      bestOrder: memory?.order ?? null,
      at: Date.now(),
    });

    let tunnel = null;
    let row = null;
    let startedOk = false;
    let recordedStart = false;
    let ipAfter = null;
    let health = null;

    try {
      if (pooled) {
        const measuredIp = await (ipBeforePromise ?? Promise.resolve(null));
        ipBeforePromise = null;
        if (measuredIp) {
          ipBefore = measuredIp;
          if (ipBefore?.ip4 || ipBefore?.ip6) {
            logger.info(
              `Текущий IP — IPv6 ${ipBefore.ip6 ?? "нет"}, IPv4 ${ipBefore.ip4 ?? "нет"}.`,
            );
          }
        }
        tunnel = {
          name: pooled.entry.name,
          quickConfig: pooled.row.quick_config,
          dnsName: pooled.entry.dns,
          endpointPrefix: pooled.entry.endpointPrefix,
          variant: pooled.entry.variant,
          awgLevel: pooled.entry.awg,
        };
        row = pooled.row;
      } else {
        const [measuredIp, generated] = await Promise.all([
          ipBeforePromise ?? Promise.resolve(null),
          warp.generate({ dns, endpointPrefix, variant, awg }),
        ]);
        ipBeforePromise = null;
        if (measuredIp) {
          ipBefore = measuredIp;
          if (ipBefore?.ip4 || ipBefore?.ip6) {
            logger.info(
              `Текущий IP — IPv6 ${ipBefore.ip6 ?? "нет"}, IPv4 ${ipBefore.ip4 ?? "нет"}.`,
            );
          }
        }
        tunnel = generated;
        row = await waitForTunnelRow(wg, tunnel.name, 10_000, logger);
      }
      logger.ok(
        `Новый туннель: ${tunnel.name} (id ${row.id}), ` +
          `endpoint ${tunnel.endpointPrefix ?? endpointPrefix ?? "?"}, ` +
          `I1 v${tunnel.variant ?? variant ?? "?"}, AWG ${tunnel.awgLevel ?? awg ?? "?"}`,
      );

      if (learning) {
        const chosenDns = tunnel.dnsName ?? dns;
        const chosenEndpoint = tunnel.endpointPrefix ?? endpointPrefix;
        const chosenVariant = tunnel.variant ?? variant;
        const chosenAwg = tunnel.awgLevel ?? awg;

        // An IP-only attempt deliberately keeps the same DNS/endpoint/I1/AWG
        // and changes only the WARP keys. Its outcome says nothing about the
        // quality of the combination, so it must not skew combo/profile stats.
        if (mode !== "ip-only") {
          learning.recordStart({
            dns: chosenDns,
            endpointPrefix: chosenEndpoint,
            name: tunnel.name,
            variant: chosenVariant,
            awg: chosenAwg,
            tunnelId: row.id,
            strategy: choice.strategy,
          });
          recordedStart = true;
        } else {
          learning.recordStrategyAttempt("ip-only");
        }

        const comboStats = choice.comboKey
          ? learning.stats("combos", choice.comboKey)
          : null;
        logger.info(
          `Выбор: DNS ${chosenDns ?? "?"} (${learning.score("profiles", chosenDns).toFixed(2)}), ` +
            `endpoint ${chosenEndpoint ?? "?"} (${learning.score("endpoints", chosenEndpoint).toFixed(2)}), ` +
            `I1 v${chosenVariant ?? "?"}, AWG ${chosenAwg ?? "?"}` +
            (choice.strategy ? ` — ${choice.strategy}` : "") +
            (comboStats
              ? `, комбинация ${comboStats.successes}/${comboStats.attempts}`
              : ""),
        );
      }

      const forcePreferIpv6 = config.tunnelPreferIpv6 !== false;
      const forceDdns = config.tunnelDdnsAutoUpdate !== false;
      const preferIpv6 = forcePreferIpv6 || Boolean(row.prefer_ipv6);
      const dynamicDns = forceDdns || Boolean(row.is_ddns_tunnel);

      if (forcePreferIpv6 || forceDdns) {
        try {
          const changed = await wg.setTunnelPreferences(row.id, {
            preferIpv6,
            isDdns: dynamicDns,
          });
          if (changed) {
            const labels = [];
            if (preferIpv6) labels.push("Prefer IPv6");
            if (dynamicDns) labels.push("Dynamic DNS auto-update");
            logger.ok(`Настройки ${tunnel.name}: ${labels.join(", ")}`);
          } else {
            logger.warn(`Туннель ${row.id} не найден при обновлении настроек.`);
          }
        } catch (error) {
          logger.warn(`Не удалось сохранить настройки ${tunnel.name}: ${error.message}`);
        }
      }

      await wg.stopOthers(row.id);
      const settleMs = Math.max(0, Number(config.tunnelStopSettleMs) || 0);
      if (settleMs) await sleep(settleMs);

      logger.step(`Запускаю туннель ${row.id} через демон WG Tunnel...`);
      await wg.startTunnel(
        row.id,
        buildStartRequest(tunnel, row, { preferIpv6, dynamicDnsRecovery: dynamicDns }),
      );
      await wg.waitForHealthy(row.id, config.tunnelStartTimeoutMs, {
        establishTimeoutMs: config.tunnelEstablishTimeoutMs,
      });

      if (config.healthCheckEnabled !== false) {
        health = await probeConnectivity({ timeoutMs: healthTimeoutMs });
        if (!health.ok) {
          // DNS/routes sometimes need a moment after HEALTHY. One quick retry
          // avoids rotating a tunnel that is actually fine.
          await sleep(1000);
          health = await probeConnectivity({ timeoutMs: healthTimeoutMs });
        }
        if (!health.ok) {
          const error = new Error(
            `туннель ${row.id} HEALTHY, но интернет через него не работает: ${health.error}`,
          );
          error.healthFailed = true;
          throw error;
        }
        logger.ok(
          `Проверка связи: ${health.latencyMs} мс` +
            (health.colo ? `, ${health.colo}` : "") +
            (health.ip ? `, IP ${health.ip}` : ""),
        );
      }

      if (requireIpChange || mode === "ip-only") {
        ipAfter = await getPublicIpInfo(logger);
        if (ipAfter) {
          knownIp = ipAfter;
          const before4 = ipBefore?.ip4 ?? null;
          const after4 = ipAfter?.ip4 ?? null;
          const before6 = ipBefore?.ip6 ?? null;
          const after6 = ipAfter?.ip6 ?? null;
          const changed4 = Boolean(before4 && after4 && before4 !== after4);
          const changed6 = Boolean(before6 && after6 && before6 !== after6);
          const comparable = Boolean((before4 && after4) || (before6 && after6));
          const details = [];
          if (before6 || after6) {
            details.push(`IPv6 ${before6 ?? "нет"} → ${after6 ?? "нет"}`);
          }
          if (before4 || after4) {
            details.push(`IPv4 ${before4 ?? "нет"} → ${after4 ?? "нет"}`);
          }

          if (comparable && !changed4 && !changed6) {
            const error = new Error(
              `публичный IP не изменился (${details.join(", ")})`,
            );
            error.ipUnchanged = true;
            throw error;
          }
          if (changed4 || changed6) {
            logger.ok(`Публичный IP изменён (${details.join(", ")}).`);
          }
        }
      }

      startedOk = true;
      logger.ok(`Туннель ${row.id} активен (HEALTHY)`);

      let keptNames = null;
      if (config.keepTunnels > 0) {
        try {
          const pruned = await wg.pruneTunnels({
            keep: config.keepTunnels,
            activeId: row.id,
            extraKeepIds: readPool(config).map((entry) => entry.id),
          });
          keptNames = pruned.names;
          if (pruned.deleted > 0) {
            logger.ok(
              `Удалил старых конфигов: ${pruned.deleted}. Осталось: ${pruned.kept}.`,
            );
          }
        } catch (error) {
          logger.warn(`Не удалось удалить старые конфиги: ${error.message}`);
        }
      }

      if (config.pruneConfigFiles && keptNames?.length) {
        try {
          const files = warp.pruneConfigs(keptNames, config.keepTunnels);
          if (files.deleted > 0) {
            logger.ok(`Удалил старых .conf: ${files.deleted}. Осталось: ${files.kept}.`);
          }
        } catch (error) {
          logger.warn(`Не удалось удалить старые .conf: ${error.message}`);
        }
      }

      if (config.verifyPublicIp && !ipAfter) {
        getPublicIpInfo(logger)
          .then((info) => {
            const parts = [];
            if (info?.ip4) parts.push(`IPv4 ${info.ip4}`);
            if (info?.ip6) parts.push(`IPv6 ${info.ip6}`);
            if (parts.length) {
              logger.info(`Внешний IP после смены WARP: ${parts.join(", ")}`);
            }
          })
          .catch(() => {});
      }

      // The fresh WARP IP is already up. Wake the other sessions that were
      // stopped by the limit in parallel, without delaying this session's
      // prompt. The queue will still skip them because their rows become
      // handled here.
      const otherResumePromise = resumeOtherSessions({
        config,
        logger,
        oc,
        ocDb,
        state,
        excludeSessionId: sessionId,
      })
        .then((resumed) => {
          const ok = resumed.filter((item) => item.ok);
          if (ok.length) {
            logger.ok(
              `Возобновил ещё сессий: ${ok.length} (${ok
                .map((item) => item.title)
                .join(", ")}).`,
            );
          }
          return resumed;
        })
        .catch((error) => {
          logger.warn(`Возобновление других сессий: ${error.message}`);
          return [];
        });

      const outcome = await sendContinueAndWait({
        config,
        logger,
        oc,
        ocDb,
        sessionId,
        title,
        lastLimitRowId,
      });
      lastLimitRowId = outcome.lastLimitRowId;

      if (outcome.outcome === "limit") {
        if (learning) {
          if (mode === "ip-only") learning.recordStrategyResult("ip-only", "limit");
          else learning.recordResult(tunnel.name, "limit");
        }
        logger.warn(`Снова лимит (попытка ${attempt}). Кручу WARP дальше.`);
        writeStatus(config, {
          state: "limit-again",
          sessionId,
          title,
          attempt,
          mode,
          provider: "wg-tunnel",
          dns: tunnel.dnsName ?? dns,
          endpoint: tunnel.endpointPrefix ?? endpointPrefix,
          variant: tunnel.variant ?? variant,
          awg: tunnel.awgLevel ?? awg,
          strategy: choice.strategy,
          combo: choice.comboKey,
          bestDns: learning?.summary().best ?? null,
          bestEndpoint: learning?.summary().bestEndpoint ?? null,
          bestCombo: learning?.summary().bestCombo
            ? formatCombo(learning.summary().bestCombo)
            : null,
          bestOrder: learning?.summary().order ?? null,
          at: Date.now(),
        });
        continue;
      }

      if (outcome.outcome === "error") {
        if (learning) {
          if (mode === "ip-only") learning.recordStrategyResult("ip-only", "error");
          else learning.recordResult(tunnel.name, "error");
        }
        logger.warn(
          `Модель вернула ошибку: ${outcome.error?.message || "unknown"}. Пробую ещё.`,
        );
        continue;
      }

      if (learning) {
        if (mode === "ip-only") learning.recordStrategyResult("ip-only", "success");
        else learning.recordResult(tunnel.name, "success");
      }
      logger.ok(
        outcome.outcome === "success"
          ? "Лимит снят, ответ пошёл."
          : "Ответ пошёл (ожидание истекло, считаю успехом).",
      );

      markLimitHandled(state, lastLimitRowId);
      // Do not jump to the newest row: messages from other sessions that
      // arrived while WARP was rotating still need to be scanned.
      state.lastSeenRowId = Math.max(
        Number(state.lastSeenRowId) || 0,
        Number(event.rowid) || 0,
      );
      state.lastRotation = {
        at: Date.now(),
        name: tunnel.name,
        id: row.id,
        mode,
        provider: "wg-tunnel",
        beforeIp: ipBefore?.ip ?? null,
        ip: ipAfter?.ip ?? null,
        dns: tunnel.dnsName ?? dns,
        endpoint: tunnel.endpointPrefix ?? endpointPrefix,
        variant: tunnel.variant ?? variant,
        awg: tunnel.awgLevel ?? awg,
        strategy: choice.strategy,
        combo: choice.comboKey,
        latencyMs: health?.latencyMs ?? null,
        attempt,
      };
      writeState(config, state);

      const resumed = await otherResumePromise;
      const resumedOk = resumed.filter((item) => item.ok);
      if (resumedOk.length) {
        logger.ok(
          `Возобновил ещё сессий: ${resumedOk.length} (${resumedOk
            .map((item) => item.title)
            .join(", ")}).`,
        );
      }

      const finalMemory = learning?.summary();
      writeStatus(config, {
        state: "watching",
        sessionId,
        title,
        attempt,
        mode,
        provider: "wg-tunnel",
        tunnel: tunnel.name,
        tunnelId: row.id,
        ip: ipAfter?.ip ?? null,
        beforeIp: ipBefore?.ip ?? null,
        latency: health?.latencyMs ?? null,
        health: health
          ? { ok: health.ok, latencyMs: health.latencyMs, colo: health.colo ?? null }
          : null,
        lastRotation: state.lastRotation ?? null,
        pool: readPool(config).length,
        dns: tunnel.dnsName ?? dns,
        endpoint: tunnel.endpointPrefix ?? endpointPrefix,
        variant: tunnel.variant ?? variant,
        awg: tunnel.awgLevel ?? awg,
        strategy: choice.strategy,
        combo: choice.comboKey,
        resumed: resumedOk.length,
        resumedTitles: resumedOk.map((item) => item.title),
        bestDns: finalMemory?.best ?? null,
        bestEndpoint: finalMemory?.bestEndpoint ?? null,
        bestVariant: finalMemory?.bestVariant ?? null,
        bestAwg: finalMemory?.bestAwg ?? null,
        bestCombo: finalMemory?.bestCombo
          ? formatCombo(finalMemory.bestCombo)
          : null,
        bestOrder: finalMemory?.order ?? null,
        at: Date.now(),
      });

      // Prepare the next configs in the background. This never blocks the
      // session queue; handleLimit waits for an in-flight refill before its
      // next generation, so two generators never write the DB at once.
      void schedulePoolRefill({ config, logger, wg, warp, learning, state });

      return { ok: true };
    } catch (error) {
      logger.fail(`Попытка ${attempt}: ${error.message}`);

      if (learning && tunnel) {
        if (mode === "ip-only") {
          // Keys/IP changed, settings did not: keep this out of combo stats.
          learning.recordStrategyResult(
            "ip-only",
            error.ipUnchanged
              ? "unknown"
              : error.establishing
                ? "establishing"
                : "error",
          );
        } else {
          if (!recordedStart) {
            // The tunnel was generated but the DB row was not found in time.
            // Remember the attempt so this route still gets its failure recorded.
            learning.recordStart({
              dns: tunnel.dnsName ?? dns,
              endpointPrefix: tunnel.endpointPrefix ?? endpointPrefix,
              name: tunnel.name,
              variant: tunnel.variant ?? variant,
              awg: tunnel.awgLevel ?? awg,
              tunnelId: null,
              strategy: choice.strategy,
            });
          }
          if (error.ipUnchanged) learning.recordResult(tunnel.name, "unknown");
          else if (error.establishing) learning.recordResult(tunnel.name, "establishing");
          else if (!startedOk) learning.recordResult(tunnel.name, "start-error");
          else learning.recordResult(tunnel.name, "error");
        }
      }

      const failedEndpoint =
        tunnel?.endpointPrefix ?? endpointPrefix ?? choice.endpointPrefix;
      if (
        learning &&
        failedEndpoint &&
        (error.establishing || error.healthFailed || error.ipUnchanged)
      ) {
        const quarantineMs = Math.max(
          60_000,
          Number(config.endpointQuarantineMs) || 30 * 60_000,
        );
        learning.quarantine("endpoints", failedEndpoint, quarantineMs);
        logger.warn(
          `Endpoint ${failedEndpoint} в карантине на ${formatDuration(quarantineMs)}.`,
        );
      }

      if (!startedOk && row) {
        const reason = error.healthFailed
          ? "нет интернета через туннель"
          : error.ipUnchanged
            ? "публичный IP не изменился"
            : error.establishing
              ? `завис в ${error.state || "STARTING"}`
              : "не запустился";
        logger.warn(`Удаляю проблемный конфиг ${tunnel?.name ?? row.id}: ${reason}.`);
        try {
          const removed = await wg.deleteTunnel(row.id);
          if (removed.deleted) {
            logger.ok(`Конфиг ${removed.name} удалён из WG Tunnel.`);
          }
        } catch (removeError) {
          logger.warn(`Не удалось удалить конфиг ${row.id}: ${removeError.message}`);
        }
        if (tunnel?.name) warp.removeConfig(tunnel.name);
        skipDelay = true;
      }

      writeStatus(config, {
        state: "error",
        sessionId,
        title,
        attempt,
        mode,
        provider: "wg-tunnel",
        dns: tunnel?.dnsName ?? dns,
        endpoint: tunnel?.endpointPrefix ?? endpointPrefix,
        strategy: choice.strategy,
        combo: choice.comboKey,
        error: error.message,
        at: Date.now(),
      });

      if (error.rateLimited) {
        logger.warn(
          `Генератор WARP ограничил запросы. Пауза ${formatDuration(config.warpRateLimitPauseMs)}...`,
        );
        await sleep(config.warpRateLimitPauseMs);
      }
    }
  }

  const timedOut = Date.now() >= handleDeadline;
  const exhausted = attempt >= maxAttempts || timedOut;
  let cooldownMs = 0;
  if (!shouldStop(config)) {
    if (exhausted) {
      cooldownMs = Math.max(
        60_000,
        Number(config.rotationCooldownMs) || 5 * 60_000,
      );
      logger.warn(
        `Не удалось снять лимит за ${attempt} попыток — пауза ` +
          `${formatDuration(cooldownMs)}, потом попробую снова.`,
      );
      writeStatus(config, {
        state: "cooldown",
        sessionId,
        title,
        attempt,
        maxAttempts,
        cooldownUntil: Date.now() + cooldownMs,
        message: timedOut
          ? `Лимит не снят за ${formatDuration(Date.now() - handleStartedAt)}. Повтор позже.`
          : `Лимит не снят после ${attempt} попыток. Повтор позже.`,
        at: Date.now(),
      });
    } else {
      logger.warn(
        `Не удалось снять лимит за ${formatDuration(Date.now() - handleStartedAt)} — ` +
          `вернусь к этой сессии позже, продолжаю следить за остальными.`,
      );
    }
  }
  return { ok: false, cooldownMs };
}

async function maybeAutoUpdate({ config, logger, writeStatus }) {
  const result = await checkForUpdate(config, logger);
  if (!result.available || !result.release?.zipAsset) return false;

  logger.warn(`Доступно обновление ${result.current} → ${result.latest}.`);
  writeStatus(config, {
    state: "updating",
    update: {
      from: result.current,
      to: result.latest,
      url: result.release.htmlUrl || "",
      at: Date.now(),
    },
    at: Date.now(),
  });

  const staged = await stageUpdate(config, result.release, logger);
  await spawnApplyScript(config, staged, { logger });
  return true;
}

function recentSessionSummary(ocDb, limit = 12) {
  try {
    return ocDb.getRecentSessions(limit).map((info) => {
      const latest = parseMessageRow(ocDb.getLatestForSession(info.id));
      return {
        id: info.id,
        title: info.title || info.id,
        busy: Number(info.time_busy) > Number(info.time_idle),
        type: latest?.type ?? null,
        finish: latest?.data?.finish ?? null,
        outcome: latest?.data?.outcome ?? null,
        at: latest?.time_created ?? null,
        limit: latest ? isFreeLimitMessage(latest) : false,
      };
    });
  } catch {
    return [];
  }
}

async function watch({ config, logger, oc, ocDb, wg, warp, warpClient, learning }) {
  const state = readState(config);
  const watchStartedAt = Date.now();
  const staleBefore = watchStartedAt - config.recoverWindowMs;
  const firstRun =
    !Number.isFinite(Number(state.lastSeenRowId)) || Number(state.lastSeenRowId) <= 0;

  if (!Array.isArray(state.handledLimitRows)) {
    state.handledLimitRows =
      Number(state.lastHandledLimitRowId) > 0
        ? [Number(state.lastHandledLimitRowId)]
        : [];
  }

  if (firstRun) {
    state.lastSeenRowId = ocDb.getMaxRowId();
    state.lastHandledLimitRowId = Number(state.lastHandledLimitRowId) || 0;
    writeState(config, state);
    logger.info(
      `Первый запуск: запомнил позицию ${state.lastSeenRowId}. Старые лимиты не трогаю.`,
    );
    logger.info("Если лимит уже случился: node bot.mjs --recover-now");
  }

  const pending = new Map();
  const active = new Map();
  const knownSessions = new Set();
  try {
    for (const info of ocDb.getRecentSessions(300)) knownSessions.add(info.id);
  } catch {
    // ignore
  }

  let queueBusy = false;
  let queuePromise = null;
  let nudgeBusy = false;
  let lastNudge = 0;
  let lastHeartbeat = 0;
  let lastStatusAt = 0;
  let lastStateWrite = 0;
  let updateBusy = false;
  let lastPoolRefillAt = 0;
  const updateInterval = Math.max(60_000, Number(config.updateCheckIntervalMs) || 0);
  const updateDelay = Math.max(10_000, Number(config.updateAutoCheckDelayMs) || 90_000);
  let lastUpdateCheckAt = Date.now() - updateInterval + Math.min(updateDelay, updateInterval);

  const writeStateSoon = (force = false) => {
    const now = Date.now();
    if (!force && now - lastStateWrite < 1000) return;
    lastStateWrite = now;
    writeState(config, state);
  };

  const writeWatching = (extra = {}) => {
    const sessionsNow = recentSessionSummary(ocDb);
    // A cooldown is a deliberate pause after a series of failed rotations.
    // The 10-second watcher heartbeat must not replace it with "watching"
    // before the pause actually ends, otherwise the tray hides the problem.
    let cooldown = null;
    try {
      const current = readJson(config.statusFile, null);
      if (
        current &&
        current.state === "cooldown" &&
        Number(current.cooldownUntil) > Date.now()
      ) {
        cooldown = current;
      }
    } catch {
      // ignore
    }
    writeStatus(config, {
      state: cooldown ? "cooldown" : "watching",
      version: VERSION,
      position: state.lastSeenRowId,
      sessions: sessionsNow,
      sessionsCount: knownSessions.size,
      pending: pending.size,
      active: active.size,
      bestDns: learning?.summary().best ?? null,
      lastRotation: state.lastRotation ?? null,
      pool: readPool(config).length,
      quarantinedEndpoints: learning?.summary().quarantined?.endpoints ?? [],
      cooldownUntil: cooldown ? cooldown.cooldownUntil : null,
      message: cooldown ? cooldown.message ?? null : null,
      // The watcher is not tied to one session; do not keep the last
      // rotation's session in the status while it is only watching.
      sessionId: null,
      title: null,
      ...extra,
      at: Date.now(),
    });
  };

  const enqueueLimit = (event) => {
    const sessionId = event.session_id;
    const existing = pending.get(sessionId);
    if (existing) {
      if (Number(event.rowid) > Number(existing.event.rowid)) {
        existing.event = event;
        existing.notBefore = 0;
      }
      return false;
    }

    pending.set(sessionId, { event, notBefore: 0, attempts: 0 });
    return true;
  };

  const processQueue = () => {
    if (queueBusy) return queuePromise;

    queueBusy = true;
    const task = (async () => {
      try {
        while (!shouldStop(config)) {
          const now = Date.now();
          let picked = null;
          for (const entry of pending.entries()) {
            if (entry[1].notBefore <= now) {
              picked = entry;
              break;
            }
          }
          if (!picked) break;

          const [sessionId, item] = picked;
          pending.delete(sessionId);

          if (isLimitHandled(state, item.event.rowid)) continue;

          if (isLimitResolved(ocDb, item.event)) {
            markLimitHandled(state, item.event.rowid);
            writeStateSoon(true);
            continue;
          }

          const title = ocDb.getSessionTitle(sessionId) || sessionId;
          active.set(sessionId, item);
          logger.info(
            `Очередь: беру "${title}" (в очереди ${pending.size}, в работе ${active.size}).`,
          );

          let result = { ok: false };
          try {
            result = await handleLimit({
              event: item.event,
              config,
              logger,
              oc,
              ocDb,
              wg,
              warp,
              warpClient,
              learning,
              state,
            });
          } catch (error) {
            logger.fail(`Обработка лимита в "${title}": ${error.message}`);
          } finally {
            active.delete(sessionId);
          }

          const ok = result === true || result?.ok === true;
          const cooldownMs =
            result && typeof result === "object" ? Number(result.cooldownMs) || 0 : 0;

          if (ok) {
            markLimitHandled(state, item.event.rowid);
            logger.ok(`Очередь: "${title}" обработана. Осталось: ${pending.size}.`);
          } else if (!shouldStop(config)) {
            item.attempts += 1;
            const maxAttempts = Math.max(1, Number(config.limitRetryMax) || 10);
            if (item.attempts <= maxAttempts) {
              const delay =
                cooldownMs ||
                Math.max(5000, Number(config.limitRetryDelayMs) || 60_000);
              item.notBefore = Date.now() + delay;
              pending.set(sessionId, item);
              logger.warn(
                `Очередь: "${title}" не удалось обработать ` +
                  `(попытка ${item.attempts}/${maxAttempts}) — повтор через ${formatDuration(delay)}.`,
              );
            } else {
              markLimitHandled(state, item.event.rowid);
              logger.warn(
                `Очередь: "${title}" — слишком много неудач, жду нового лимита.`,
              );
            }
          }

          writeStateSoon(true);
          // Refresh the watching snapshot right away so the tray and the EXE
          // do not keep showing "rotating" without the queue counters.
          writeWatching();
        }
      } finally {
        queueBusy = false;
      }
    })();

    queuePromise = task;
    task
      .finally(() => {
        if (queuePromise === task) queuePromise = null;
      })
      .catch(() => {});

    return task;
  };

  if (config.autoRecoverRecent) {
    const latest = parseMessageRow(ocDb.getLatestLimit());
    if (
      latest &&
      !isLimitHandled(state, latest.rowid) &&
      Number(latest.rowid) > Number(state.lastHandledLimitRowId || 0)
    ) {
      const age = Date.now() - Number(latest.time_created);
      const sessionLatest = parseMessageRow(ocDb.getLatestForSession(latest.session_id));
      const resolved = isLimitResolved(ocDb, latest);
      const sessionIdle =
        sessionLatest?.type === "idle" ||
        (sessionLatest?.type === "compaction" &&
          sessionLatest.data?.status === "failed");

      if (age >= config.recoverWindowMs || resolved) {
        markLimitHandled(state, latest.rowid);
        writeState(config, state);
      } else if (sessionIdle) {
        logger.warn("Найден необработанный недавний лимит — ставлю в очередь.");
        state.lastSeenRowId = Math.max(
          Number(state.lastSeenRowId) || 0,
          Number(latest.rowid) || 0,
        );
        writeState(config, state);
        enqueueLimit(latest);
      } else {
        logger.info("Недавний лимит есть, но сессия сейчас работает — не вмешиваюсь.");
      }
    }

    // The single "latest limit" check above can miss an unresolved limit in
    // another session if the bot was restarted. Sweep every recent session
    // that stopped on the limit and put the unresolved ones into the queue.
    try {
      const sweep = findPendingLimitSessions(ocDb, {
        windowMs: config.recoverWindowMs,
        promptText: config.promptText,
        limit: Math.max(1, Number(config.resumeSessionsLimit) || 10),
      });
      for (const item of sweep) {
        if (isLimitHandled(state, item.limitRowId)) continue;
        if (enqueueLimit(item.event)) {
          logger.warn(
            `Восстановление: лимит в "${item.title}" поставлен в очередь.`,
          );
        }
      }
    } catch (error) {
      logger.warn(`Восстановление сессий: ${error.message}`);
    }
  }

  logger.info(
    `Наблюдаю за OpenCode (все сессии параллельно, опрос каждые ` +
      `${Math.max(1, Math.round(Number(config.pollIntervalMs) / 1000))} с)...`,
  );
  writeWatching();

  while (!shouldStop(config)) {
    try {
      const rows = ocDb.getMessagesAfter(state.lastSeenRowId, 1000);
      let changed = false;
      let queued = 0;

      for (const raw of rows) {
        const message = parseMessageRow(raw);
        state.lastSeenRowId = Math.max(
          Number(state.lastSeenRowId) || 0,
          Number(message.rowid) || 0,
        );
        changed = true;

        if (!knownSessions.has(message.session_id)) {
          knownSessions.add(message.session_id);
          const info = ocDb.getSessionInfo(message.session_id);
          const fresh = info && Number(info.time_created) >= watchStartedAt;
          logger.info(
            fresh
              ? `Новая сессия: "${info.title || message.session_id}".`
              : `Заметил сессию: "${info?.title || message.session_id}".`,
          );
        }

        if (!isFreeLimitMessage(message)) continue;
        if (isLimitHandled(state, message.rowid)) continue;

        if (Number(message.time_created) < staleBefore) {
          logger.info(
            `Пропускаю старый лимит от ${formatTime(Number(message.time_created))} (сессия ${message.session_id}).`,
          );
          markLimitHandled(state, message.rowid);
          continue;
        }

        if (isLimitResolved(ocDb, message)) {
          logger.info(
            `Лимит от ${formatTime(Number(message.time_created))} уже обойдён — пропускаю.`,
          );
          markLimitHandled(state, message.rowid);
          continue;
        }

        if (enqueueLimit(message)) {
          queued++;
          logger.warn(
            `Лимит free-моделей в "${ocDb.getSessionTitle(message.session_id) || message.session_id}" поставлен в очередь.`,
          );
        }
      }

      if (changed) writeStateSoon(true);
      if (queued || (pending.size && !queueBusy)) void processQueue();

      const now = Date.now();

      if (
        config.nudgeIdleSessions !== false &&
        !nudgeBusy &&
        !queueBusy &&
        active.size === 0 &&
        pending.size === 0 &&
        now - lastNudge > config.nudgeIntervalMs
      ) {
        lastNudge = now;
        nudgeBusy = true;
        // Do not block the 2-second scan while prompts are being sent: the
        // next limit may arrive in another session at any moment.
        nudgeIdleSessions({
          config,
          logger,
          oc,
          ocDb,
          state,
          shouldSkip: () => queueBusy || pending.size > 0 || active.size > 0,
        })
          .then((nudged) => {
            const ok = nudged.filter((item) => item.ok);
            if (
              ok.length &&
              !queueBusy &&
              pending.size === 0 &&
              active.size === 0
            ) {
              writeWatching({ nudged: ok.map((item) => item.title) });
            }
          })
          .catch((error) => {
            logger.warn(`Подталкивание сессий: ${error.message}`);
          })
          .finally(() => {
            nudgeBusy = false;
          });
      }

      if (now - lastHeartbeat > 300_000) {
        lastHeartbeat = now;
        logger.info(
          `Наблюдаю... (позиция ${state.lastSeenRowId}, сессий ${knownSessions.size}, ` +
            `в очереди ${pending.size}, в работе ${active.size})`,
        );
      }

      if (
        now - lastStatusAt > (Number(config.statusIntervalMs) || 10_000) &&
        !queueBusy &&
        !updateBusy &&
        active.size === 0
      ) {
        lastStatusAt = now;
        writeWatching();
      }

      // Fill the pool while the bot is idle: after a restart, after a pooled
      // config was consumed, or after quarantined entries were dropped. Never
      // compete with a limit that is already being handled.
      const poolSize = Math.min(3, Math.max(0, Number(config.poolSize) || 0));
      if (
        config.preGeneratePool !== false &&
        poolSize > 0 &&
        !poolRefillPromise &&
        !queueBusy &&
        !updateBusy &&
        active.size === 0 &&
        pending.size === 0 &&
        readPool(config).length < poolSize &&
        now - lastPoolRefillAt >=
          Math.max(60_000, Number(config.poolRefillIntervalMs) || 0)
      ) {
        lastPoolRefillAt = now;
        void schedulePoolRefill({ config, logger, wg, warp, learning, state });
      }

      if (
        !updateBusy &&
        !poolRefillPromise &&
        config.updateEnabled !== false &&
        config.updateAutoApply !== false &&
        !queueBusy &&
        active.size === 0 &&
        pending.size === 0 &&
        now - lastUpdateCheckAt >= updateInterval
      ) {
        lastUpdateCheckAt = now;
        updateBusy = true;
        void maybeAutoUpdate({ config, logger, writeStatus })
          .then((applied) => {
            if (applied) {
              logger.warn("Обновление установлено, перезапускаю бота...");
              stopping = true;
            }
          })
          .catch((error) => {
            logger.warn(`Автообновление: ${error.message}`);
          })
          .finally(() => {
            updateBusy = false;
          });
      }
    } catch (error) {
      logger.fail(`Наблюдение: ${error.message}`);
      writeStatus(config, { state: "watch-error", error: error.message, at: Date.now() });
      await sleep(5000);
    }

    await sleep(config.pollIntervalMs);
  }

  if (queuePromise) {
    try {
      await queuePromise;
    } catch {
      // ignore
    }
  }
}

async function runCheck({ config, logger }) {
  let failures = 0;
  const mark = (ok, label, detail = "") => {
    if (ok) logger.info(`[OK]   ${label}${detail ? ` — ${detail}` : ""}`);
    else {
      failures++;
      logger.error(`[!]    ${label}${detail ? ` — ${detail}` : ""}`);
    }
  };

  logger.info(`WARP AutoContinue v${VERSION}`);
  logger.info(`Node ${process.version}, каталог ${BOT_DIR}`);
  logger.info(`OpenCode DB: ${config.opencodeDb}`);
  logger.info(`OpenCode CLI: ${config.opencodeExe}`);
  logger.info(`WARP generator: ${config.warpScript}`);
  logger.info(`WG Tunnel DB: ${config.wgDb}`);
  logger.info(`WG Tunnel app: ${config.wgAppExe}`);
  logger.info(
    `Обновления: ${
      config.updateEnabled === false
        ? "отключены"
        : `${config.updateRepo} (${config.updateAutoApply === false ? "только проверка" : "автоустановка"})`
    }`,
  );

  const curl = await runProcess("curl.exe", ["--version"], { timeoutMs: 10_000 });
  mark(
    curl.ok && /UnixSockets/i.test(curl.stdout),
    "curl с поддержкой UnixSockets",
    curl.ok ? curl.stdout.split(/\r?\n/)[0] : "curl.exe не найден",
  );

  mark(fs.existsSync(config.warpScript), "warp-tunnel.mjs", config.warpScript);
  mark(fs.existsSync(config.warpCmd), "warp-tunnel.cmd (для ручного запуска)", config.warpCmd);

  try {
    const db = new OpenCodeDb(config.opencodeDb, logger);
    const max = db.getMaxRowId();
    const latest = parseMessageRow(db.getLatestLimit());
    mark(true, "база OpenCode", `${max} сообщений`);
    if (latest) {
      logger.info(
        `       последний лимит: ${formatTime(latest.time_created)}, сессия ${latest.session_id}`,
      );
    } else {
      logger.info("       лимитов в базе пока нет");
    }
  } catch (error) {
    mark(false, "база OpenCode", error.message);
  }

  const oc = new OpenCode(config, logger);
  try {
    const alive = await oc.isAlive();
    mark(alive, "OpenCode API", oc.exe);
    if (alive) {
      const sessions = await oc.listSessions();
      const active = await oc.getActiveSessions();
      logger.info(
        `       сессий: ${sessions.length}, активных: ${Object.keys(active).length}${
          Object.keys(active).length ? ` (${Object.keys(active).join(", ")})` : ""
        }`,
      );
    }
  } catch (error) {
    mark(false, "OpenCode API", error.message);
  }

  const wg = new WgTunnel(config, logger);
  const wgCheck = await wg.check();
  mark(wgCheck.ok, "демон WG Tunnel", wgCheck.errors.join("; "));
  if (wgCheck.status) {
    const active = wgCheck.status.activeTunnels || [];
    logger.info(
      `       активных туннелей: ${active.length}${
        active.length
          ? ` (${active.map((t) => `${t.id}:${t.name}:${t.state}`).join(", ")})`
          : ""
      }`,
    );
  }
  if (wgCheck.tunnelCount != null) logger.info(`       туннелей в базе WG Tunnel: ${wgCheck.tunnelCount}`);

  const warpClient = new WarpClient(config, logger);
  const warpCli = await warpClient.resolveCli();
  if (warpCli) {
    logger.info(`       Cloudflare WARP CLI: ${warpCli}`);
    try {
      const connected = await warpClient.isConnected();
      logger.info(
        connected
          ? "       Cloudflare WARP подключён — IP-only сначала пойдёт через него."
          : "       Cloudflare WARP не подключён — IP-only пойдёт через WG Tunnel.",
      );
    } catch {
      // ignore
    }
  } else {
    logger.info("       Cloudflare WARP CLI не найден — IP-only пойдёт через WG Tunnel.");
  }

  if (failures === 0) logger.info("Всё готово.");
  else logger.error(`Проверка завершена с ошибками: ${failures}`);
  return failures === 0 ? 0 : 1;
}

async function runDiagnose({ config, logger, opts = {} }) {
  const checks = [];
  const add = (name, ok, detail = "", data = null) => {
    checks.push({ name, ok, detail, data });
  };
  const result = {
    ok: true,
    version: VERSION,
    node: process.version,
    at: Date.now(),
    checks,
  };

  add("warp-tunnel.mjs", fs.existsSync(config.warpScript), config.warpScript);

  try {
    const db = new OpenCodeDb(config.opencodeDb, logger);
    const sessions = db.getRecentSessions(300).length;
    result.opencode = { ok: true, sessions };
    add("OpenCode DB", true, `${sessions} сессий`);
  } catch (error) {
    result.opencode = { ok: false, error: error.message };
    add("OpenCode DB", false, error.message);
  }

  const wg = new WgTunnel(config, logger);
  try {
    const wgCheck = await wg.check();
    const active = (wgCheck.status?.activeTunnels || []).map((tunnel) => ({
      id: tunnel.id,
      name: tunnel.name,
      state: tunnel.state,
    }));
    result.wg = {
      ok: wgCheck.ok,
      active,
      tunnels: wgCheck.tunnelCount,
      errors: wgCheck.errors,
    };
    add(
      "WG Tunnel",
      wgCheck.ok,
      wgCheck.ok
        ? `${active.length} активных (${active.map((t) => `${t.id}:${t.name}:${t.state}`).join(", ") || "нет"}), в базе ${wgCheck.tunnelCount}`
        : wgCheck.errors.join("; "),
    );
  } catch (error) {
    result.wg = { ok: false, error: error.message };
    add("WG Tunnel", false, error.message);
  }

  const health = await probeConnectivity({
    timeoutMs: Math.max(1000, Number(config.healthCheckTimeoutMs) || 5000),
  });
  result.internet = health;
  add(
    "Интернет",
    health.ok,
    health.ok
      ? `${health.latencyMs} мс, IP ${health.ip ?? "?"}${health.colo ? `, ${health.colo}` : ""}`
      : health.error,
  );

  if (fs.existsSync(config.warpScript)) {
    const resultFile = path.join(BOT_DIR, "updates", "diagnose-warp.json");
    try {
      fs.mkdirSync(path.dirname(resultFile), { recursive: true });
      fs.rmSync(resultFile, { force: true });
      const res = await runProcess(
        process.execPath,
        [
          config.warpScript,
          "1",
          "--dry-run",
          "--different",
          "--keep-app",
          "--result",
          resultFile,
        ],
        {
          cwd: path.dirname(config.warpScript),
          timeoutMs: config.warpTimeoutMs,
          windowsHide: true,
        },
      );
      const generated = readJson(resultFile, null);
      if (generated?.ok) {
        const tunnel = generated.tunnels?.[0] ?? generated;
        result.generator = {
          ok: true,
          name: tunnel.name ?? null,
          endpoint: tunnel.endpointPrefix ?? null,
        };
        add(
          "WARP генератор",
          true,
          `${tunnel.name ?? "ok"} · ${tunnel.endpointPrefix ?? "?"}`,
        );
        if (tunnel.confPath) {
          try {
            fs.rmSync(path.resolve(tunnel.confPath), { force: true });
          } catch {
            // ignore
          }
        }
      } else {
        const detail =
          generated?.error ||
          truncate((res.stderr || res.stdout || "").trim(), 400) ||
          `код ${res.code}`;
        result.generator = { ok: false, error: detail };
        add("WARP генератор", false, detail);
      }
    } catch (error) {
      result.generator = { ok: false, error: error.message };
      add("WARP генератор", false, error.message);
    }
  } else {
    result.generator = { ok: false, error: "warp-tunnel.mjs не найден" };
    add("WARP генератор", false, "warp-tunnel.mjs не найден");
  }

  const status = readJson(config.statusFile, null);
  result.status = status
    ? {
        state: status.state ?? null,
        pid: status.pid ?? null,
        sessionsCount: status.sessionsCount ?? null,
        pending: status.pending ?? null,
        active: status.active ?? null,
        tunnel: status.tunnel ?? null,
        ip: status.ip ?? null,
        latency: status.latency ?? null,
        error: status.error ?? null,
        updatedAt: status.updatedAt ?? null,
      }
    : null;
  if (result.status) {
    add(
      "Бот",
      Boolean(result.status.state),
      `${result.status.state ?? "?"}, PID ${result.status.pid ?? "?"}, ` +
        `сессий ${result.status.sessionsCount ?? "?"}, очередь ${result.status.pending ?? "?"}` +
        (result.status.error ? `, ошибка: ${result.status.error}` : ""),
    );
  }

  const learning = readJson(config.learningFile, {}) || {};
  const now = Date.now();
  result.quarantine = Object.entries(learning.quarantine || {})
    .filter(([, until]) => Number(until) > now)
    .map(([key, until]) => ({ key, until }));
  result.pool = readPool(config).length;
  result.ok = checks.every((check) => check.ok);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    logger.info(`WARP AutoContinue v${VERSION} — диагностика`);
    for (const check of checks) {
      const line = `${check.ok ? "[OK]" : "[!]"} ${check.name}: ${check.detail}`;
      if (check.ok) logger.info(line);
      else logger.error(line);
    }
    if (result.quarantine.length) {
      logger.info(
        `В карантине: ${result.quarantine.map((item) => item.key).join(", ")}`,
      );
    }
    logger.info(`Пул готовых конфигов: ${result.pool}.`);
    logger.info(result.ok ? "Всё готово." : "Есть проблемы — см. выше.");
  }

  return result.ok ? 0 : 1;
}

function runStatus({ config, logger }) {
  const status = readJson(config.statusFile, null);
  if (status) {
    logger.info("status.json:");
    console.log(JSON.stringify(status, null, 2));
  } else {
    logger.warn("status.json ещё не создан — бот ни разу не запускался.");
  }

  const lockFile = path.join(BOT_DIR, "bot.lock");
  if (fs.existsSync(lockFile)) {
    const pid = Number(fs.readFileSync(lockFile, "utf8").trim());
    logger.info(`lock: PID ${pid}${isProcessAlive(pid) ? " (работает)" : " (не отвечает)"}`);
  } else {
    logger.info("lock: бот не запущен");
  }

  try {
    const lines = fs.readFileSync(config.logFile, "utf8").trimEnd().split(/\r?\n/);
    logger.info("последние строки bot.log:");
    console.log(lines.slice(-12).join("\n"));
  } catch {
    logger.info("bot.log пока пуст.");
  }

  try {
    const learning = new Learning(config.learningFile, config, logger);
    const summary = learning.summary();
    const used = summary.profiles.filter((profile) => profile.attempts > 0);
    if (used.length) {
      logger.info(
        `профили (успех/попытки): ${used
          .map(
            (profile) =>
              `${profile.key} ${profile.successes}/${profile.attempts}` +
              (profile.establishing ? ` (зависаний ${profile.establishing})` : ""),
          )
          .join(", ")}. Лучший: ${summary.best ?? "пока нет"}`,
      );
    } else {
      logger.info("профили: статистика пока не накоплена");
    }

    const usedEndpoints = summary.endpoints.filter((item) => item.attempts > 0);
    if (usedEndpoints.length) {
      logger.info(
        `endpoint-пути (успех/попытки): ${usedEndpoints
          .map((item) => `${item.key} ${item.successes}/${item.attempts}`)
          .join(", ")}. Лучший: ${summary.bestEndpoint ?? "пока нет"}`,
      );
    } else {
      logger.info("endpoint-пути: статистика пока не накоплена");
    }

    const usedVariants = summary.variants.filter((item) => item.attempts > 0);
    if (usedVariants.length) {
      logger.info(
        `I1-варианты (успех/попытки): ${usedVariants
          .map((item) => `v${item.key} ${item.successes}/${item.attempts}`)
          .join(", ")}. Лучший: ${summary.bestVariant ?? "пока нет"}`,
      );
    }

    const usedAwgs = summary.awgs.filter((item) => item.attempts > 0);
    if (usedAwgs.length) {
      logger.info(
        `AmneziaWG (успех/попытки): ${usedAwgs
          .map((item) => `${item.key} ${item.successes}/${item.attempts}`)
          .join(", ")}. Лучший: ${summary.bestAwg ?? "пока нет"}`,
      );
    }

    if (summary.bestCombo) {
      logger.info(
        `Лучшая комбинация: ${formatCombo(summary.bestCombo)} ` +
          `(${summary.bestCombo.successes}/${summary.bestCombo.attempts}).`,
      );
    }
    logger.info(`Порядок изменений: ${summary.order}.`);
  } catch {
    // ignore
  }
}

function runStop({ config, logger }) {
  fs.writeFileSync(config.stopFlag, new Date().toISOString(), "utf8");
  logger.info("Сигнал остановки отправлен. Бот завершится в течение нескольких секунд.");
  logger.info("Если не завершился — используй stop-hidden.vbs (принудительно).");
}

async function runTestPrompt({ config, logger, oc, opts }) {
  let sessionId = opts.testPrompt;
  if (sessionId === "active") {
    const active = await oc.getActiveSessions();
    sessionId = Object.keys(active)[0];
  }
  if (!sessionId) throw new Error("не нашёл активную сессию");

  const session = await oc.getSession(sessionId);
  logger.info(`Сессия: ${session?.title || sessionId}`);
  await oc.prompt(sessionId, config.promptText);
  logger.ok(`Отправлено "${config.promptText}" в ${sessionId}`);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    printHelp();
    process.exitCode = 1;
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  if (opts.detectJson) {
    console.log(JSON.stringify(detectEnvironment(), null, 2));
    return;
  }

  const config = loadConfig();
  const logger = new Logger({
    file: config.logFile,
    level: opts.verbose ? "debug" : config.logLevel,
    console:
      opts.console ||
      opts.check ||
      opts.diagnose ||
      opts.status ||
      opts.stop ||
      opts.stopVpn ||
      opts.prune ||
      opts.updateCheck ||
      opts.update ||
      config.logToConsole,
  });

  if (opts.updateCheck) {
    process.exitCode = await updateCheckCommand(
      config,
      opts.json ? silentLogger : logger,
      { json: opts.json },
    );
    return;
  }
  if (opts.update) {
    process.exitCode = await updateCommand(
      config,
      opts.json ? silentLogger : logger,
      {
        json: opts.json,
        waitPid: opts.waitPid,
        restartApp: opts.restartApp,
        restartBot: !opts.noRestart,
        waitApply: opts.waitApply,
      },
    );
    return;
  }
  if (opts.check) {
    process.exitCode = await runCheck({ config, logger });
    return;
  }
  if (opts.diagnose) {
    process.exitCode = await runDiagnose({ config, logger, opts });
    return;
  }
  if (opts.status) {
    runStatus({ config, logger });
    return;
  }
  if (opts.stop) {
    runStop({ config, logger });
    return;
  }
  if (opts.stopVpn) {
    const wg = new WgTunnel(config, logger);
    const result = await wg.stopAllTunnels();
    if (result.stopped > 0) {
      logger.ok(`VPN выключен: остановлено туннелей ${result.stopped}.`);
      for (const tunnel of result.tunnels) {
        logger.info(`  - ${tunnel.id} (${tunnel.name})`);
      }
    } else {
      logger.info("VPN уже выключен: активных туннелей нет.");
    }

    // The bot can also use the official Cloudflare WARP client for IP-only
    // rotation. "Выключить VPN" should disconnect it too.
    const warpClient = new WarpClient(config, logger);
    if (await warpClient.available()) {
      try {
        if (await warpClient.isConnected()) {
          await warpClient.disconnect();
          logger.ok("Cloudflare WARP отключён.");
        }
      } catch (error) {
        logger.warn(`Не удалось отключить Cloudflare WARP: ${error.message}`);
      }
    }
    return;
  }

  try {
    fs.rmSync(config.stopFlag, { force: true });
  } catch {
    // ignore
  }

  const lockFile = acquireLock(config, logger);
  process.on("exit", () => releaseLock(lockFile));

  const onSignal = () => {
    stopping = true;
    logger.warn("Получен сигнал остановки...");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const ocDb = new OpenCodeDb(config.opencodeDb, logger);
  const oc = new OpenCode(config, logger);
  const wg = new WgTunnel(config, logger);
  const warp = new WarpGenerator(config, logger);
  const warpClient = new WarpClient(config, logger);
  const learning = new Learning(config.learningFile, config, logger);
  activeLearning = learning;

  logger.info(`WARP AutoContinue v${VERSION} запущен (PID ${process.pid})`);
  writeStatus(config, {
    state: "starting",
    version: VERSION,
    pid: process.pid,
    at: Date.now(),
  });

  const memory = learning.summary();
  const known = memory.profiles.filter((profile) => profile.attempts > 0);
  if (known.length) {
    logger.info(
      `Память профилей: ${known
        .map(
          (profile) =>
            `${profile.key} ${profile.successes}/${profile.attempts}` +
            (profile.establishing ? ` (зависаний ${profile.establishing})` : ""),
        )
        .join(", ")}. Лучший: ${memory.best ?? "?"}`,
    );
  } else {
    logger.info("Память профилей пока пуста — начну собирать статистику.");
  }
  const knownEndpoints = memory.endpoints.filter((item) => item.attempts > 0);
  if (knownEndpoints.length) {
    logger.info(
      `Память endpoint-путей: ${knownEndpoints
        .map((item) => `${item.key} ${item.successes}/${item.attempts}`)
        .join(", ")}. Лучший: ${memory.bestEndpoint ?? "?"}`,
    );
  }
  if (memory.bestCombo) {
    logger.info(
      `Лучшая комбинация: ${formatCombo(memory.bestCombo)} ` +
        `(${memory.bestCombo.successes}/${memory.bestCombo.attempts}).`,
    );
  }
  logger.info(`Порядок изменений: ${memory.order}.`);

  let tray = null;

  try {
    if (opts.prune) {
      const status = await wg.getStatus();
      const activeId = status.activeTunnels?.[0]?.id ?? null;
      const result = await wg.pruneTunnels({
        keep: config.keepTunnels,
        activeId,
      });
      logger.info(
        `Удалено старых конфигов: ${result.deleted}. Осталось: ${result.kept}${
          activeId ? ` (активный ${activeId})` : ""
        }.`,
      );
      if (result.names.length) logger.info(`Оставлены: ${result.names.join(", ")}`);
      if (config.pruneConfigFiles) {
        const files = warp.pruneConfigs(result.names, config.keepTunnels);
        logger.info(`Удалено старых .conf: ${files.deleted}. Осталось: ${files.kept}.`);
      }
      return;
    }

    if (opts.testPrompt) {
      await runTestPrompt({ config, logger, oc, opts });
      return;
    }

    if (opts.recoverNow) {
      const latest = parseMessageRow(ocDb.getLatestLimit());
      if (!latest) {
        logger.warn("Лимитов в базе не найдено.");
        return;
      }
      logger.info(
        `Последний лимит: ${formatTime(latest.time_created)}, сессия ${latest.session_id}`,
      );
      const state = readState(config);
      state.lastSeenRowId = Number(latest.rowid) || ocDb.getMaxRowId();
      writeState(config, state);
      await handleLimit({
        event: latest,
        config,
        logger,
        oc,
        ocDb,
        wg,
        warp,
        warpClient,
        learning,
      });
      const after = readState(config);
      after.lastSeenRowId = Math.max(Number(after.lastSeenRowId) || 0, ocDb.getMaxRowId());
      writeState(config, after);
      return;
    }

    if (opts.simulateLimit) {
      let sessionId = opts.session;
      if (!sessionId) {
        const active = await oc.getActiveSessions();
        sessionId = Object.keys(active)[0];
      }
      if (!sessionId) {
        const latest = parseMessageRow(ocDb.getLatestLimit());
        sessionId = latest?.session_id;
      }
      if (!sessionId) throw new Error("не нашёл сессию для симуляции");

      const latest = parseMessageRow(ocDb.getLatestLimit());
      const event = {
        rowid: latest?.rowid ?? 0,
        session_id: sessionId,
        time_created: Date.now(),
        data: { error: { type: "provider.free-limit", retryAfterMs: 0 } },
      };
      logger.warn(
        `Симуляция лимита: сессия ${sessionId}. Это переключит WARP и отправит "${config.promptText}".`,
      );
      await handleLimit({
        event,
        config,
        logger,
        oc,
        ocDb,
        wg,
        warp,
        warpClient,
        learning,
      });
      return;
    }

    if (config.showTray) {
      tray = new Tray(config, logger);
      await tray.start();
    }

    await watch({ config, logger, oc, ocDb, wg, warp, warpClient, learning });
  } finally {
    if (tray) await tray.stop();
    logger.info("Бот остановлен.");
    writeStatus(config, { state: "stopped", pid: process.pid, at: Date.now() });
  }
}

main().catch((error) => {
  console.error(error?.stack || error?.message || String(error));
  process.exitCode = 1;
});
