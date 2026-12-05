import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readJson, runProcess, truncate, writeJsonAtomic } from "./util.mjs";
import { getVersion } from "./version.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BOT_DIR = path.resolve(__dirname, "..");
const USER_AGENT = `WARP-AutoContinue/${getVersion()}`;
const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;

export function normalizeVersion(value) {
  return String(value ?? "")
    .trim()
    .replace(/^v/i, "")
    .split(/[+-]/)[0];
}

export function compareVersions(a, b) {
  const pa = normalizeVersion(a).split(".").map((part) => Number(part) || 0);
  const pb = normalizeVersion(b).split(".").map((part) => Number(part) || 0);
  const length = Math.max(pa.length, pb.length);
  for (let i = 0; i < length; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function updatePaths(config) {
  const dir = path.resolve(config.updateStagingDir || path.join(BOT_DIR, "updates"));
  return {
    dir,
    cacheFile: path.join(dir, "last-check.json"),
    stateFile: path.join(dir, "last-update.json"),
  };
}

function headers(config) {
  const result = {
    Accept: "application/vnd.github+json",
    "User-Agent": USER_AGENT,
  };
  if (config.updateToken) {
    result.Authorization = `Bearer ${config.updateToken}`;
  }
  return result;
}

async function fetchJson(config, url, timeoutMs = 25_000) {
  const res = await fetch(url, {
    headers: headers(config),
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) {
    let detail = text;
    try {
      detail = JSON.parse(text)?.message || text;
    } catch {
      // plain text error
    }
    const error = new Error(
      `GitHub API ${res.status}: ${truncate(detail || res.statusText, 500)}`,
    );
    error.status = res.status;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("GitHub API вернул не JSON");
  }
}

export async function fetchLatestRelease(config, logger = null) {
  const repo = String(config.updateRepo || "").trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
    throw new Error(`некорректный updateRepo: ${repo || "(пусто)"}`);
  }
  const apiBase = String(config.updateApiBase || "https://api.github.com").replace(/\/+$/, "");

  try {
    const release = await fetchJson(
      config,
      `${apiBase}/repos/${repo}/releases/latest`,
    );
    return parseApiRelease(config, release, logger);
  } catch (error) {
    // The anonymous GitHub API is limited to 60 requests per hour per IP.
    // WARP users often share addresses, so fall back to the public release
    // redirect and direct asset URLs: those are not API rate-limited.
    if (logger) {
      logger.warn(
        `GitHub API недоступен (${truncate(error.message, 200)}), пробую прямые ссылки релиза...`,
      );
    }
    return fetchLatestReleaseViaWeb(config, logger);
  }
}

function parseApiRelease(config, release, logger = null) {
  const version = normalizeVersion(release.tag_name || release.name || "");
  if (!version) throw new Error("в последнем релизе нет версии");

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const prefix = String(config.updateAssetPrefix || "warp-autocontinue");
  const zipAsset = assets.find(
    (asset) =>
      new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-.*\\.zip$`, "i").test(
        asset.name || "",
      ),
  );
  if (!zipAsset) {
    throw new Error(`в релизе ${version} нет ZIP-файла ${prefix}-*.zip`);
  }

  const checksumAsset =
    assets.find((asset) => asset.name === `${zipAsset.name}.sha256`) ||
    assets.find((asset) => /^(checksums|sha256sums)(\.txt)?$/i.test(asset.name || "")) ||
    null;

  if (logger) {
    logger.info(`GitHub: последний релиз ${version} (${zipAsset.name}).`);
  }

  return {
    version,
    tag: release.tag_name || `v${version}`,
    name: release.name || `WARP AutoContinue ${version}`,
    body: release.body || "",
    htmlUrl: release.html_url || "",
    publishedAt: release.published_at || "",
    zipAsset,
    checksumAsset,
  };
}

async function fetchLatestReleaseViaWeb(config, logger = null) {
  const repo = String(config.updateRepo || "").trim();
  const prefix = String(config.updateAssetPrefix || "warp-autocontinue");
  const latestUrl = `https://github.com/${repo}/releases/latest`;
  const res = await fetch(latestUrl, {
    method: "GET",
    redirect: "manual",
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(25_000),
  });
  const location = res.headers.get("location") || "";
  const match = /\/releases\/tag\/([^/?#]+)/i.exec(location);
  if (!match) {
    throw new Error(
      `не удалось определить последний релиз ${repo} (HTTP ${res.status})`,
    );
  }
  const tag = decodeURIComponent(match[1]);
  const version = normalizeVersion(tag);
  if (!version) throw new Error(`не удалось разобрать версию тега ${tag}`);

  const base = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`;
  const zipNames = [
    `${prefix}-${version}.zip`,
    `${prefix}-${tag}.zip`,
    `${prefix}.zip`,
  ];
  let zipName = "";
  for (const name of zipNames) {
    if (await remoteExists(`${base}/${encodeURIComponent(name)}`)) {
      zipName = name;
      break;
    }
  }
  if (!zipName) {
    throw new Error(`в релизе ${tag} не найден ${zipNames[0]}`);
  }

  let checksumAsset = null;
  for (const name of [`${zipName}.sha256`, "checksums.txt", "SHA256SUMS.txt"]) {
    const url = `${base}/${encodeURIComponent(name)}`;
    if (await remoteExists(url)) {
      checksumAsset = { name, browser_download_url: url };
      break;
    }
  }

  if (logger) logger.info(`GitHub: последний релиз ${version} (${zipName}).`);
  return {
    version,
    tag,
    name: `WARP AutoContinue ${version}`,
    body: "",
    htmlUrl: `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`,
    publishedAt: "",
    zipAsset: {
      name: zipName,
      browser_download_url: `${base}/${encodeURIComponent(zipName)}`,
    },
    checksumAsset,
  };
}

async function remoteExists(url) {
  try {
    const res = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(20_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function checkForUpdate(config, logger = null, { force = false } = {}) {
  const current = getVersion();
  if (config.updateEnabled === false) {
    return { enabled: false, current, available: false, latest: current };
  }

  const paths = updatePaths(config);
  const cached = readJson(paths.cacheFile, null);
  const interval = Number(config.updateCheckIntervalMs) || 0;
  const fresh =
    cached &&
    cached.checkedAt &&
    interval > 0 &&
    Date.now() - Number(cached.checkedAt) < interval;

  if (!force && fresh) {
    return {
      enabled: true,
      current,
      latest: cached.latest || current,
      available: compareVersions(cached.latest, current) > 0,
      release: cached.release || null,
      checkedAt: Number(cached.checkedAt),
      fromCache: true,
    };
  }

  try {
    const release = await fetchLatestRelease(config, logger);
    const result = {
      enabled: true,
      current,
      latest: release.version,
      available: compareVersions(release.version, current) > 0,
      release,
      checkedAt: Date.now(),
      fromCache: false,
    };
    writeJsonAtomic(paths.cacheFile, {
      checkedAt: result.checkedAt,
      current,
      latest: result.latest,
      available: result.available,
      release: {
        version: release.version,
        tag: release.tag,
        name: release.name,
        body: release.body,
        htmlUrl: release.htmlUrl,
        zipAsset: release.zipAsset,
        checksumAsset: release.checksumAsset,
      },
    });
    return result;
  } catch (error) {
    if (cached) {
      return {
        enabled: true,
        current,
        latest: cached.latest || current,
        available: compareVersions(cached.latest, current) > 0,
        release: cached.release || null,
        checkedAt: Number(cached.checkedAt) || null,
        fromCache: true,
        error: error.message,
      };
    }
    throw error;
  }
}

function sha256File(file) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(file));
  return hash.digest("hex");
}

async function fetchText(config, url, timeoutMs = 25_000) {
  const res = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`скачивание ${url}: HTTP ${res.status}`);
  return res.text();
}

async function expectedChecksum(config, release, zipName) {
  if (!release.checksumAsset?.browser_download_url) return null;
  try {
    const text = await fetchText(config, release.checksumAsset.browser_download_url);
    for (const line of text.split(/\r?\n/)) {
      const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim());
      if (match && path.basename(match[2]) === zipName) return match[1].toLowerCase();
    }
    const first = /^([a-f0-9]{64})$/im.exec(text);
    return first ? first[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function downloadRelease(config, release, logger = null) {
  const paths = updatePaths(config);
  fs.mkdirSync(paths.dir, { recursive: true });

  const zipName = release.zipAsset.name;
  const zipPath = path.join(paths.dir, zipName);
  const expected = await expectedChecksum(config, release, zipName);

  if (fs.existsSync(zipPath)) {
    const actual = sha256File(zipPath);
    if (expected && actual === expected) {
      return { zipPath, sha256: actual, expected, verified: true, cached: true };
    }
  }

  if (logger) logger.info(`Скачиваю обновление ${zipName}...`);
  const res = await fetch(release.zipAsset.browser_download_url, {
    headers: { "User-Agent": USER_AGENT },
    redirect: "follow",
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) {
    throw new Error(`скачивание обновления: HTTP ${res.status} ${res.statusText}`);
  }
  const length = Number(res.headers.get("content-length")) || 0;
  if (length > MAX_DOWNLOAD_BYTES) {
    throw new Error(`обновление слишком большое: ${length} байт`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_DOWNLOAD_BYTES) {
    throw new Error(`обновление слишком большое: ${bytes.length} байт`);
  }
  fs.writeFileSync(zipPath, bytes);

  const actual = sha256File(zipPath);
  if (expected && actual !== expected) {
    fs.rmSync(zipPath, { force: true });
    throw new Error(`SHA256 не совпал: ожидался ${expected}, получен ${actual}`);
  }
  if (logger) {
    logger.ok(
      `Обновление скачано (${Math.round(bytes.length / 1024)} КБ)${
        expected ? ", SHA256 проверен" : ""
      }.`,
    );
  }
  return { zipPath, sha256: actual, expected, verified: Boolean(expected), cached: false };
}

export async function extractZip(zipPath, destination, logger = null) {
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(destination, { recursive: true });

  const tar = await runProcess("tar.exe", ["-xf", zipPath, "-C", destination], {
    timeoutMs: 120_000,
  });
  if (!tar.ok) {
    if (logger) logger.warn("tar.exe не распаковал ZIP, пробую Expand-Archive...");
    const ps = await runProcess(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destination.replace(/'/g, "''")}' -Force`,
      ],
      { timeoutMs: 180_000 },
    );
    if (!ps.ok) {
      throw new Error(
        `не удалось распаковать обновление: ${
          truncate(ps.stderr || tar.stderr || "tar/Expand-Archive", 700)
        }`,
      );
    }
  }
}

function findPayloadRoot(directory) {
  const direct = path.join(directory, "bot.mjs");
  if (fs.existsSync(direct)) return directory;
  const entries = fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory());
  if (entries.length === 1) {
    const nested = path.join(directory, entries[0].name);
    if (fs.existsSync(path.join(nested, "bot.mjs"))) return nested;
  }
  return null;
}

export async function stageUpdate(config, release, logger = null) {
  const downloaded = await downloadRelease(config, release, logger);
  const paths = updatePaths(config);
  const staging = path.join(paths.dir, `staging-${release.version}`);
  await extractZip(downloaded.zipPath, staging, logger);

  const root = findPayloadRoot(staging);
  if (!root) {
    throw new Error("в архиве обновления нет bot.mjs");
  }

  const versionFile = readJson(path.join(root, "version.json"), null);
  if (
    !versionFile ||
    compareVersions(versionFile.version, release.version) !== 0
  ) {
    throw new Error(
      `версия в архиве (${versionFile?.version || "?"}) не совпадает с релизом (${release.version})`,
    );
  }
  if (!fs.existsSync(path.join(root, "lib", "update.mjs"))) {
    throw new Error("в архиве обновления нет lib/update.mjs");
  }
  if (!fs.existsSync(path.join(root, "apply-update.ps1"))) {
    throw new Error("в архиве обновления нет apply-update.ps1");
  }
  if (logger) logger.info(`Обновление ${release.version} распаковано: ${root}`);
  return { ...downloaded, root, version: release.version };
}

export async function spawnApplyScript(
  config,
  staged,
  { waitPid = 0, restartApp = false, restartBot = true, logger = null } = {},
) {
  const script = path.join(BOT_DIR, "apply-update.ps1");
  if (!fs.existsSync(script)) {
    throw new Error(`не найден apply-update.ps1: ${script}`);
  }

  const warpTunnelDir = config.warpScript
    ? path.dirname(path.resolve(config.warpScript))
    : path.join(BOT_DIR, "warp-tunnel");
  const args = [
    "-NoProfile",
    "-NonInteractive",
    "-ExecutionPolicy",
    "Bypass",
    "-WindowStyle",
    "Hidden",
    "-File",
    script,
    "-InstallDir",
    BOT_DIR,
    "-StagingDir",
    staged.root,
    "-WarpTunnelDir",
    warpTunnelDir,
    "-FromVersion",
    getVersion(),
    "-ToVersion",
    staged.version,
  ];
  if (waitPid) args.push("-WaitPid", String(waitPid));
  if (!restartBot) args.push("-NoRestartBot");
  if (restartApp) args.push("-RestartApp");
  if (config.updateKeepDownloads) args.push("-KeepStaging");

  if (logger) {
    logger.info(
      `Запускаю установку обновления ${staged.version} (ждать PID: ${waitPid || "нет"}).`,
    );
  }
  const child = spawn("powershell.exe", args, {
    cwd: BOT_DIR,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  return child.pid || 0;
}

export async function applyUpdate(
  config,
  logger,
  { waitPid = 0, restartApp = false, restartBot = true } = {},
) {
  const check = await checkForUpdate(config, logger, { force: true });
  if (!check.available) {
    logger.info(`Обновлений нет: установлена последняя версия ${check.current}.`);
    return { ok: true, updated: false, ...check };
  }

  logger.warn(`Доступно обновление ${check.current} → ${check.latest}.`);
  const staged = await stageUpdate(config, check.release, logger);
  const applyPid = await spawnApplyScript(config, staged, {
    waitPid,
    restartApp,
    restartBot,
    logger,
  });
  return { ok: true, updated: true, applyPid, ...check };
}

export function formatCheckResult(result) {
  if (result.enabled === false) {
    return `Обновления отключены. Текущая версия: ${result.current}.`;
  }
  if (result.error) {
    return (
      `Не удалось проверить обновления: ${result.error}\n` +
      `Текущая версия: ${result.current}.`
    );
  }
  if (!result.available) {
    return `У вас последняя версия: ${result.current}.`;
  }
  return (
    `Доступна новая версия: ${result.latest} (установлена ${result.current}).\n` +
    (result.release?.htmlUrl ? `${result.release.htmlUrl}\n` : "") +
    (result.release?.body ? `\n${truncate(result.release.body, 1200)}` : "")
  );
}

/** Human-readable update log for CLI and the EXE. */
export async function updateCheckCommand(config, logger, { json = false } = {}) {
  try {
    const result = await checkForUpdate(config, logger, { force: true });
    if (json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            current: result.current,
            latest: result.latest,
            available: result.available,
            url: result.release?.htmlUrl || "",
            notes: result.release?.body || "",
          },
          null,
          2,
        ),
      );
    } else {
      console.log(formatCheckResult(result));
    }
    return 0;
  } catch (error) {
    if (json) {
      console.log(
        JSON.stringify({ ok: false, current: getVersion(), error: error.message }, null, 2),
      );
    } else {
      console.error(`Не удалось проверить обновления: ${error.message}`);
    }
    return 1;
  }
}

export async function updateCommand(
  config,
  logger,
  { json = false, waitPid = 0, restartApp = false, restartBot = true, waitApply = false } = {},
) {
  try {
    const result = await applyUpdate(config, logger, { waitPid, restartApp, restartBot });
    let applied = result.updated;
    if (result.updated && waitApply && result.applyPid) {
      applied = await waitForApply(config, result.applyPid, result.latest);
      if (!applied) {
        throw new Error("установщик обновления завершился без результата");
      }
    }
    if (json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            updated: result.updated,
            applied,
            current: result.current,
            latest: result.latest,
            applyPid: result.applyPid || 0,
          },
          null,
          2,
        ),
      );
    } else if (result.updated) {
      console.log(
        `Обновление ${result.latest} запущено. Бот будет перезапущен автоматически.`,
      );
    } else {
      console.log(`Обновлений нет: ${result.current}.`);
    }
    return 0;
  } catch (error) {
    if (json) {
      console.log(
        JSON.stringify({ ok: false, current: getVersion(), error: error.message }, null, 2),
      );
    } else {
      console.error(`Не удалось обновить: ${error.message}`);
    }
    return 1;
  }
}

async function waitForApply(config, pid, version) {
  const { stateFile } = updatePaths(config);
  const expected = normalizeVersion(version);
  const deadline = Date.now() + 5 * 60 * 1000;

  const applied = () => {
    const state = readJson(stateFile, null);
    return Boolean(
      state &&
        state.ok === true &&
        normalizeVersion(state.to) === expected,
    );
  };

  while (Date.now() < deadline) {
    if (applied()) return true;

    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (!alive) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return applied();
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}
