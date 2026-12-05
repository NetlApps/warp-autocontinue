#!/usr/bin/env node

/**
 * WARP config -> WG Tunnel desktop importer.
 *
 * Generates a fresh Cloudflare WARP AmneziaWG config (the same way
 * https://warp-generation.github.io does), saves it as a .conf, then inserts
 * it into WG Tunnel Desktop's encrypted database and restarts the app.
 *
 * The app's DB key is read from Windows Credential Manager
 * (target: wg_tunnel:db_secret). A backup of the DB is made before every write.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { I1_V1, I1_V3, I2_V3, WIRESOCK_DOMAINS } from './awg-constants.mjs';
import {
  appendHistory,
  chooseCombo,
  chooseDiverse,
  describeDifferences,
  loadHistory,
  similarityScore,
} from './warp-diversity.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_DIR = path.join(__dirname, 'configs');
const PS_HELPER = path.join(__dirname, 'read-secret.ps1');
const SETTINGS_FILE = path.join(__dirname, 'warpset-settings.json');
const HISTORY_FILE = process.env.WARP_HISTORY_FILE || path.join(__dirname, 'warp-history.json');

const APP_DATA = path.join(
  process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
  'WGTunnel',
);
const DB_PATH = path.join(APP_DATA, 'wg_tunnel.db');
const DB_FILES = ['wg_tunnel.db', 'wg_tunnel.db-wal', 'wg_tunnel.db-shm'];
const DB_KEY_TARGET = 'wg_tunnel:db_secret';

const API_ENDPOINTS = [
  { url: 'https://warp-workers.warp-api.cfd', origin: 'https://warp-generation.github.io' },
  { url: 'https://warp-sub.warp-api.cfd', origin: 'https://warp-generation.github.io' },
  { url: 'https://warp-vercel-chi.warp-api.cfd', origin: 'https://warp-generation.github.io' },
  { url: 'https://warp-vercel-murex.warp-api.cfd', origin: 'https://warp-generation.github.io' },
  { url: 'https://warp-netlify.warp-api.cfd', origin: 'https://warp-generation.github.io' },
  // Резервный сайт из изначального задания — у него свой API и отдельный лимит.
  {
    url: 'https://generator-config-warp.vercel.app/api/warp-data',
    origin: 'https://generator-config-warp.vercel.app',
  },
];

const ENDPOINT_PORTS = [
  500, 854, 859, 864, 878, 880, 890, 891, 894, 903, 908, 928, 934, 939, 942, 943, 945, 946, 955,
  968, 987, 988, 1002, 1010, 1014, 1018, 1070, 1074, 1180, 1387, 1701, 1843, 2371, 2408, 2506,
  3138, 3476, 3581, 3854, 4177, 4198, 4233, 4500, 5279, 5956, 7103, 7152, 7156, 7281, 7559, 8319,
  8742, 8854, 8886,
];

const ENDPOINT_PREFIXES = [
  '162.159.192.',
  '162.159.195.',
  'engage.cloudflareclient.com',
  '8.6.112.',
  '8.34.70.',
  '8.34.146.',
  '8.35.211.',
  '8.39.125.',
  '8.39.204.',
  '8.39.214.',
  '8.47.69.',
  '188.114.96.',
  '188.114.97.',
  '188.114.98.',
  '188.114.99.',
];

const DNS_PROFILES = {
  cf: {
    servers: '1.1.1.1, 1.0.0.1, 2606:4700:4700::1111, 2606:4700:4700::1001',
    prefix: '',
  },
  google: {
    servers: '8.8.8.8, 8.8.4.4, 2001:4860:4860::8888, 2001:4860:4860::8844',
    prefix: '',
  },
  malw: {
    servers: '179.254.166.171, 164.5.224.81, 2a12:bec4:1bb0:27dd::2, 2a13:82c0:0:d::3',
    prefix: 'mlw',
  },
  bezmezhau: {
    servers: '143.20.64.55, 31.58.216.201',
    prefix: 'bzm',
  },
  geohide: {
    servers:
      '5.175.161.3, 5.175.161.40, 37.221.93.141, 37.221.93.128, 45.13.237.213, 31.25.239.132, 143.20.64.192',
    prefix: 'ghd',
  },
  geodema: {
    servers: '179.236.130.10, 179.236.130.11',
    prefix: 'gdm',
  },
};

const REQUIRED_COLUMNS = [
  'id',
  'name',
  'quick_config',
  'is_primary_tunnel',
  'prefer_ipv6',
  'ipv6_restore_enabled',
  'is_ddns_tunnel',
  'position',
  'tunnel_networks',
  'is_ethernet_tunnel',
  'tunnel_bssids',
  'group_id',
  'entry_tunnel_id',
];

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error('');
  console.error('Ошибка:', error.message);
  console.error('Подсказка: warp --help');
  process.exit(1);
}

function printHelp() {
  console.log(`WARP-конфиг для WG Tunnel

Использование:
  warp [N] [опции]

  N — сколько конфигов сразу сгенерировать и добавить (1..50).
      Например: warp 4 — четыре туннеля за один запуск.

Опции:
  --count N            то же самое, что просто указать N
  --dry-run            только сгенерировать .conf, не трогать базу и приложение
  --different          максимально другой конфиг: не повторять DNS, AWG, I1,
                       endpoint, флаги и keepalive предыдущего (если можно)
  --yes                без 4-секундной паузы перед закрытием WG Tunnel
  --no-open            не запускать WG Tunnel после добавления (если он был закрыт)
  --keep-app           не закрывать и не перезапускать окно WG Tunnel
  --variant 1|2|3|random  вариант I1-маски (по умолчанию random)
  --awg 2|3|3.1|random    уровень AmneziaWG (по умолчанию random)
  --dns random|cf|google|malw|bezmezhau|geohide|geodema
                       DNS-профиль (по умолчанию random)
  --endpoint random|ПРЕФИКС
                       семейство endpoint: 162.159.192., 8.39.204.,
                       188.114.98., engage.cloudflareclient.com и т.п.
                       (по умолчанию random)
  --ipv6 on|off        IPv6-адрес и DNS (по умолчанию on)
  --keepalive random|N|off
                       PersistentKeepalive (по умолчанию random)
  --mtu 1280           MTU туннеля (по умолчанию 1280)
  --name ИМЯ           имя туннеля (по умолчанию <префикс>WARPv<N>_<два цифры>)
  --undo-last          служебное: отменить последнее добавление (warpset)
  --undo-file FILE     данные последнего добавления для --undo-last
  -h, --help           эта справка

Настройки:
  Если в папке программы есть warpset-settings.json (его сохраняет warpset),
  команда warp использует эти настройки по умолчанию. Явно указанные опции
  (например, --dns malw) временно перекрывают сохранённые значения.

Разнообразие:
  Новый конфиг по возможности не повторяет комбинацию DNS + AmneziaWG + I1
  предыдущего, а также endpoint, флаги AWG 3.1 и keepalive. В пачке
  комбинации не повторяются, пока есть доступные варианты. История хранится
  в warp-history.json, дедуплицируется по имени и не содержит ключей.
  Файлы из configs используются только если история пуста. --different
  включает этот режим явно; --dry-run не изменяет историю.

Что происходит:
  1. Свежий WARP-конфиг загружается через API генератора.
  2. Генерируется AmneziaWG-конфиг со случайными параметрами:
     вариант I1, уровень AWG, DNS, endpoint, keepalive, флаги AWG 3.1.
  3. Конфиг сохраняется в папку configs.
  4. База WG Tunnel дополняется новым туннелем. С --keep-app окно
     приложения не закрывается; без него приложение перезапускается.
  5. Перед изменением базы создаётся резервная копия в %APPDATA%\\WGTunnel\\backups.
     Отмена в warpset восстанавливает эту копию и удаляет добавленные .conf.
`);
}

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    different: false,
    yes: false,
    noOpen: false,
    keepApp: false,
    variant: 'random',
    awg: 'random',
    dns: 'random',
    endpoint: 'random',
    ipv6: 'on',
    name: null,
    keepalive: 'random',
    mtu: 1280,
    settings: null,
    result: null,
    undoLast: false,
    undoFile: null,
    count: 1,
    countExplicit: false,
    provided: new Set(),
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Для ${arg} нужно значение`);
      return argv[++i];
    };

    switch (arg) {
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--different':
        opts.different = true;
        break;
      case '--yes':
      case '-y':
        opts.yes = true;
        break;
      case '--no-open':
        opts.noOpen = true;
        break;
      case '--keep-app':
        opts.keepApp = true;
        break;
      case '--count': {
        const v = Number(next());
        if (!Number.isInteger(v) || v < 1 || v > 50) throw new Error('--count: 1..50');
        opts.count = v;
        opts.countExplicit = true;
        break;
      }
      case '--variant': {
        const v = next().toLowerCase();
        if (!['1', '2', '3', 'random'].includes(v)) throw new Error('--variant: 1, 2, 3 или random');
        opts.variant = v;
        opts.provided.add('variant');
        break;
      }
      case '--awg': {
        const v = next().toLowerCase().replace(',', '.');
        if (!['2', '3', '3.1', 'random'].includes(v)) throw new Error('--awg: 2, 3, 3.1 или random');
        opts.awg = v;
        opts.provided.add('awg');
        break;
      }
      case '--dns': {
        const v = next().toLowerCase();
        if (v !== 'random' && !DNS_PROFILES[v]) {
          throw new Error(`--dns: random, ${Object.keys(DNS_PROFILES).join(', ')}`);
        }
        opts.dns = v;
        opts.provided.add('dns');
        break;
      }
      case '--endpoint': {
        const v = next().trim().toLowerCase();
        if (v !== 'random' && !ENDPOINT_PREFIXES.includes(v)) {
          throw new Error(`--endpoint: random, ${ENDPOINT_PREFIXES.join(', ')}`);
        }
        opts.endpoint = v;
        opts.provided.add('endpoint');
        break;
      }
      case '--ipv6': {
        const v = next().toLowerCase();
        if (!['on', 'off'].includes(v)) throw new Error('--ipv6: on или off');
        opts.ipv6 = v;
        opts.provided.add('ipv6');
        break;
      }
      case '--name':
        opts.name = next().trim();
        opts.provided.add('name');
        break;
      case '--keepalive': {
        const raw = next().toLowerCase();
        opts.provided.add('keepalive');
        if (raw === 'random') {
          opts.keepalive = 'random';
          break;
        }
        if (raw === 'off' || raw === '0' || raw === 'no') {
          opts.keepalive = null;
          break;
        }
        const v = Number(raw);
        if (!Number.isInteger(v) || v < 1 || v > 65535) {
          throw new Error('--keepalive: random, 1..65535 или off');
        }
        opts.keepalive = v;
        break;
      }
      case '--mtu': {
        const v = Number(next());
        if (!Number.isInteger(v) || v < 576 || v > 1500) throw new Error('--mtu: 576..1500');
        opts.mtu = v;
        opts.provided.add('mtu');
        break;
      }
      case '--settings':
        opts.settings = next();
        break;
      case '--result':
        opts.result = next();
        break;
      case '--undo-last':
        opts.undoLast = true;
        break;
      case '--undo-file':
        opts.undoFile = next();
        break;
      case '-h':
      case '--help':
        opts.help = true;
        break;
      default:
        if (/^\d+$/.test(arg)) {
          const v = Number(arg);
          if (!Number.isInteger(v) || v < 1 || v > 50) throw new Error('Количество конфигов: 1..50');
          opts.count = v;
          opts.countExplicit = true;
          break;
        }
        throw new Error(`Неизвестная опция: ${arg}`);
    }
  }
  return opts;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const pick = (items) => items[Math.floor(Math.random() * items.length)];

function randomRange(minLow, minHigh, maxLow, maxHigh) {
  return `${randInt(minLow, minHigh)}-${randInt(maxLow, maxHigh)}`;
}

const AWG3_SPEC = {
  cpa: { label: 'ContentPaddingAddition', minLow: 5, minHigh: 49, maxLow: 50, maxHigh: 110 },
  rkat: { label: 'RekeyAfterTime', minLow: 50, minHigh: 99, maxLow: 100, maxHigh: 150 },
  rt: { label: 'RekeyTimeout', minLow: 3, minHigh: 9, maxLow: 10, maxHigh: 15 },
  rat: { label: 'RejectAfterTime', minLow: 50, minHigh: 99, maxLow: 100, maxHigh: 200 },
  kt: { label: 'KeepaliveTimeout', minLow: 5, minHigh: 10, maxLow: 11, maxHigh: 25 },
  mha: { label: 'MaxHandshakeAttempts', minLow: 5, minHigh: 24, maxLow: 25, maxHigh: 40 },
};

function parseRange(value) {
  const [low, high] = String(value).split('-').map(Number);
  return [low, Number.isInteger(high) ? high : low];
}

function rangesOverlap(a, b) {
  const [a1, a2] = parseRange(a);
  const [b1, b2] = parseRange(b);
  return a1 <= b2 && b1 <= a2;
}

function awg3Lines(settings = {}, previous = null) {
  const lines = [];
  const values = {};

  for (const [name, spec] of Object.entries(AWG3_SPEC)) {
    const setting = settings[name] || { mode: 'random' };
    if (setting.mode === 'off') continue;

    let value;
    if (setting.mode === 'fixed') {
      value = String(setting.value);
    } else {
      value = randomRange(spec.minLow, spec.minHigh, spec.maxLow, spec.maxHigh);
      // Prefer ranges that do not overlap the previous config's ranges.
      if (previous?.[name]) {
        for (let attempt = 0; attempt < 24; attempt++) {
          const candidate = randomRange(spec.minLow, spec.minHigh, spec.maxLow, spec.maxHigh);
          if (!rangesOverlap(candidate, previous[name])) {
            value = candidate;
            break;
          }
        }
      }
    }

    values[name] = value;
    lines.push(`${spec.label} = ${value}`);
  }

  return { lines, values };
}

const DNS_KEYS = Object.keys(DNS_PROFILES);
const AWG_LEVELS = ['2', '3', '3.1'];
const I1_VARIANTS = [1, 2, 3];

function listFrom(value) {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function unwrapAllowed(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value.allowed ?? value.value ?? null;
  }
  return value;
}

function normalizeDnsSettings(value) {
  const raw = unwrapAllowed(value);
  const list = [...new Set(listFrom(raw).map((v) => String(v).toLowerCase()))];
  const allowed = list.filter((v) => DNS_PROFILES[v]);
  return { allowed: allowed.length ? allowed : DNS_KEYS.slice() };
}

function normalizeAwgSettings(value) {
  const raw = unwrapAllowed(value);
  const list = [...new Set(listFrom(raw).map((v) => normalizeAwgLevel(String(v).toLowerCase().replace(',', '.'))))];
  const allowed = list.filter((v) => AWG_LEVELS.includes(v));
  return { allowed: allowed.length ? allowed : AWG_LEVELS.slice() };
}

function normalizeVariantSettings(value) {
  const raw = unwrapAllowed(value);
  const list = [...new Set(listFrom(raw).map(Number))].filter((v) => I1_VARIANTS.includes(v));
  return { allowed: list.length ? list : I1_VARIANTS.slice() };
}

function normalizeIpv6(value) {
  if (value == null) return true;
  if (typeof value === 'boolean') return value;
  return !['off', 'false', '0', 'no'].includes(String(value).toLowerCase());
}

function normalizeMtu(value) {
  const mtu = Number(value ?? 1280);
  if (!Number.isInteger(mtu) || mtu < 576 || mtu > 1500) {
    throw new Error('MTU должен быть целым числом 576..1500');
  }
  return mtu;
}

function normalizeKeepalive(value) {
  const fallback = { mode: 'random', min: 15, max: 25, offChance: 0.5 };
  if (value == null) return fallback;

  if (typeof value === 'number') {
    value = { mode: 'fixed', value };
  } else if (typeof value === 'string') {
    const s = value.toLowerCase();
    if (s === 'off' || s === '0' || s === 'no') value = { mode: 'off' };
    else if (s === 'random') value = { mode: 'random', offChance: 0 };
    else value = { mode: 'fixed', value: Number(s) };
  }

  if (typeof value !== 'object') throw new Error('Неверные настройки keepalive');

  const mode = value.mode || (value.value != null ? 'fixed' : 'random');
  if (mode === 'off') return { mode: 'off' };

  if (mode === 'fixed') {
    const v = Number(value.value);
    if (!Number.isInteger(v) || v < 1 || v > 65535) {
      throw new Error('PersistentKeepalive должен быть целым числом 1..65535');
    }
    return { mode: 'fixed', value: v };
  }

  const minRaw = Number(value.min ?? fallback.min);
  const maxRaw = Number(value.max ?? fallback.max);
  const min = Number.isInteger(minRaw) && minRaw >= 1 && minRaw <= 65535 ? minRaw : fallback.min;
  const max = Number.isInteger(maxRaw) && maxRaw >= 1 && maxRaw <= 65535 ? maxRaw : fallback.max;
  const offChance = Number(value.offChance ?? fallback.offChance);
  return {
    mode: 'random',
    min: Math.min(min, max),
    max: Math.max(min, max),
    offChance: Number.isFinite(offChance) ? Math.min(Math.max(offChance, 0), 1) : fallback.offChance,
  };
}

function normalizeEndpoint(value) {
  if (value == null) return { mode: 'random' };
  if (typeof value === 'string') {
    const text = value.trim();
    return text ? normalizeEndpoint({ mode: 'fixed', value: text }) : { mode: 'random' };
  }
  if (typeof value !== 'object') throw new Error('Неверные настройки endpoint');

  if (value.mode === 'prefix') {
    const text = String(value.value ?? '').trim().toLowerCase();
    if (!ENDPOINT_PREFIXES.includes(text)) {
      throw new Error(`Endpoint-префикс должен быть одним из: ${ENDPOINT_PREFIXES.join(', ')}`);
    }
    return { mode: 'prefix', value: text };
  }

  if (value.mode === 'fixed' || value.value != null) {
    const text = String(value.value ?? '').trim();
    if (!text) throw new Error('Укажите Endpoint в формате host:port');
    if (!/^.+:\d{1,5}$/.test(text)) throw new Error('Endpoint должен быть в формате host:port');
    const port = Number(text.slice(text.lastIndexOf(':') + 1));
    if (port < 1 || port > 65535) throw new Error('Порт Endpoint должен быть 1..65535');
    return { mode: 'fixed', value: text };
  }
  return { mode: 'random' };
}

function normalizeAwg3(value) {
  const source = value && typeof value === 'object' ? value : {};
  const out = {};
  for (const [name, spec] of Object.entries(AWG3_SPEC)) {
    const raw = source[name];
    let mode = 'random';
    let fixed = null;

    if (raw === false || raw === 'off') {
      mode = 'off';
    } else if (typeof raw === 'string' || typeof raw === 'number') {
      mode = 'fixed';
      fixed = String(raw).trim();
    } else if (raw && typeof raw === 'object') {
      if (raw.mode === 'off') {
        mode = 'off';
      } else if (raw.mode === 'fixed' || (raw.value != null && String(raw.value).trim() !== '')) {
        mode = 'fixed';
        fixed = String(raw.value).trim();
      }
    }

    if (mode === 'fixed') {
      if (!/^\d+(-\d+)?$/.test(fixed)) {
        throw new Error(`${spec.label}: укажите число или диапазон, например 40 или 20-60`);
      }
      if (fixed.includes('-')) {
        const [low, high] = fixed.split('-').map(Number);
        if (low > high) throw new Error(`${spec.label}: начало диапазона больше конца`);
      }
      out[name] = { mode, value: fixed };
    } else {
      out[name] = { mode };
    }
  }
  return out;
}

function normalizeFlag(value, label) {
  if (value == null || value === 'random') return 'random';
  if (value === true || value === 'on') return 'on';
  if (value === false || value === 'off') return 'off';
  throw new Error(`${label}: random, on или off`);
}

function normalizeName(value) {
  if (typeof value !== 'string') return null;
  const name = value.replace(/[\r\n#]/g, ' ').trim();
  return name || null;
}

function normalizeSettings(raw = {}) {
  const flags = raw.flags31 || {};
  return {
    dns: normalizeDnsSettings(raw.dns),
    awg: normalizeAwgSettings(raw.awg),
    variant: normalizeVariantSettings(raw.variant),
    ipv6: normalizeIpv6(raw.ipv6),
    keepalive: normalizeKeepalive(raw.keepalive),
    mtu: normalizeMtu(raw.mtu),
    endpoint: normalizeEndpoint(raw.endpoint),
    awg3: normalizeAwg3(raw.awg3),
    flags31: {
      randomTrailers: normalizeFlag(flags.randomTrailers ?? raw.randomTrailers, 'RandomTrailers'),
      disableCookies: normalizeFlag(flags.disableCookies ?? raw.disableCookies, 'DisableCookies'),
    },
    name: normalizeName(raw.name),
  };
}

function settingsFromArgs(args) {
  return {
    dns: { allowed: args.dns === 'random' ? DNS_KEYS.slice() : [args.dns] },
    awg: {
      allowed: args.awg === 'random' ? AWG_LEVELS.slice() : [normalizeAwgLevel(args.awg)],
    },
    variant: {
      allowed: args.variant === 'random' ? I1_VARIANTS.slice() : [Number(args.variant)],
    },
    ipv6: args.ipv6 === 'on',
    keepalive:
      args.keepalive === 'random'
        ? { mode: 'random', min: 15, max: 25, offChance: 0.5 }
        : args.keepalive === null
          ? { mode: 'off' }
          : { mode: 'fixed', value: args.keepalive },
    mtu: args.mtu,
    endpoint:
      args.endpoint === 'random'
        ? { mode: 'random' }
        : { mode: 'prefix', value: args.endpoint },
    awg3: normalizeAwg3({}),
    flags31: { randomTrailers: 'random', disableCookies: 'random' },
    name: normalizeName(args.name),
  };
}

function loadSettingsFile(file) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Не удалось прочитать настройки ${file}: ${error.message}`);
  }
  return normalizeSettings(raw);
}

function applyArgsOverrides(cfg, args) {
  const out = { ...cfg };

  if (args.provided.has('dns')) {
    out.dns = { allowed: args.dns === 'random' ? DNS_KEYS.slice() : [args.dns] };
  }
  if (args.provided.has('awg')) {
    out.awg = {
      allowed: args.awg === 'random' ? AWG_LEVELS.slice() : [normalizeAwgLevel(args.awg)],
    };
  }
  if (args.provided.has('variant')) {
    out.variant = {
      allowed: args.variant === 'random' ? I1_VARIANTS.slice() : [Number(args.variant)],
    };
  }
  if (args.provided.has('ipv6')) {
    out.ipv6 = args.ipv6 === 'on';
  }
  if (args.provided.has('endpoint')) {
    out.endpoint =
      args.endpoint === 'random'
        ? { mode: 'random' }
        : { mode: 'prefix', value: args.endpoint };
  }
  if (args.provided.has('keepalive')) {
    out.keepalive =
      args.keepalive === 'random'
        ? { mode: 'random', min: 15, max: 25, offChance: 0.5 }
        : args.keepalive === null
          ? { mode: 'off' }
          : { mode: 'fixed', value: args.keepalive };
  }
  if (args.provided.has('mtu')) {
    out.mtu = args.mtu;
  }
  if (args.provided.has('name')) {
    out.name = normalizeName(args.name);
  }

  return out;
}

function loadEffectiveSettings(args) {
  if (args.settings) {
    return loadSettingsFile(args.settings);
  }

  if (fs.existsSync(SETTINGS_FILE)) {
    try {
      return applyArgsOverrides(loadSettingsFile(SETTINGS_FILE), args);
    } catch (error) {
      console.warn(`Настройки warpset не прочитаны: ${error.message}`);
      console.warn('Использую параметры по умолчанию.');
    }
  }

  return settingsFromArgs(args);
}

function resolveKeepaliveDiverse(setting, { history, batch, previous }) {
  if (setting.mode === 'off') return null;
  if (setting.mode === 'fixed') return setting.value;

  const offChance = Number(setting.offChance ?? 0.5);
  const states = [];
  if (offChance > 0) states.push('off');
  if (offChance < 1) states.push('on');
  if (states.length === 0) states.push('off');

  const state = chooseDiverse({ values: states, key: 'kaState', history, batch, previous });
  if (state === 'off') return null;

  const min = Number(setting.min ?? 15);
  const max = Number(setting.max ?? 25);
  const previousValue = Number(previous?.keepalive);
  if (previous?.keepalive == null || !Number.isInteger(previousValue)) return randInt(min, max);

  const candidates = [];
  for (let value = min; value <= max; value++) candidates.push(value);
  candidates.sort((a, b) => Math.abs(b - previousValue) - Math.abs(a - previousValue));
  return pick(candidates.slice(0, Math.min(4, candidates.length)));
}

function resolveFlagsDiverse(cfg, awgLevel, { history, batch, previous }) {
  if (awgLevel !== '3.1') {
    return { randomTrailers: false, disableCookies: false, flags: null };
  }

  const trailerOptions =
    cfg.flags31.randomTrailers === 'random'
      ? [false, true]
      : [cfg.flags31.randomTrailers === 'on'];
  const cookieOptions =
    cfg.flags31.disableCookies === 'random'
      ? [false, true]
      : [cfg.flags31.disableCookies === 'on'];

  const combos = [];
  for (const randomTrailers of trailerOptions) {
    for (const disableCookies of cookieOptions) {
      combos.push({
        randomTrailers,
        disableCookies,
        flags: `${randomTrailers ? 1 : 0}${disableCookies ? 1 : 0}`,
      });
    }
  }

  const flags = chooseDiverse({
    values: combos.map((combo) => combo.flags),
    key: 'flags',
    history,
    batch,
    previous,
  });
  const combo = combos.find((item) => item.flags === flags) || combos[0];
  return combo;
}

function endpointFamily(endpoint) {
  const host = String(endpoint).replace(/:\d+$/, '');
  if (host === 'engage.cloudflareclient.com') return host;
  return ENDPOINT_PREFIXES.find((prefix) => prefix !== 'engage.cloudflareclient.com' && host.startsWith(prefix)) || host;
}

function endpointFromPrefix(prefix, previous = null) {
  const make = () =>
    prefix === 'engage.cloudflareclient.com'
      ? `${prefix}:${pick(ENDPOINT_PORTS)}`
      : `${prefix}${randInt(1, 10)}:${pick(ENDPOINT_PORTS)}`;

  let endpoint = make();
  for (let attempt = 0; attempt < 8 && previous?.endpoint === endpoint; attempt++) {
    endpoint = make();
  }
  return endpoint;
}

function randomEndpointDiverse({ history, batch, previous }) {
  const prefix = chooseDiverse({
    values: ENDPOINT_PREFIXES,
    key: 'endpointPrefix',
    history,
    batch,
    previous,
  });
  return endpointFromPrefix(prefix, previous);
}

function normalizeAwgLevel(value) {
  if (value === '3.1') return '3.1';
  if (value === '3' || value === '3.0') return '3';
  return '2';
}

function buildConfigText({
  data,
  name,
  variant,
  awgLevel,
  dnsProfile,
  endpoint,
  keepalive,
  i1,
  i2,
  useIpv6,
  randomTrailers,
  disableCookies,
  awg3,
  previousAwg3,
  mtu,
}) {
  const hasIpv6 = Boolean(useIpv6 && data.client_ipv6);
  const address = hasIpv6 ? `${data.client_ipv4}, ${data.client_ipv6}` : data.client_ipv4;
  const dns = hasIpv6
    ? dnsProfile.servers
    : dnsProfile.servers
        .split(',')
        .map((s) => s.trim())
        .filter((s) => !s.includes(':'))
        .join(', ');
  const allowedIps = hasIpv6 ? '0.0.0.0/0, ::/0' : '0.0.0.0/0';

  const lines = [
    `# Name = ${name}`,
    '[Interface]',
    `PrivateKey = ${data.privKey}`,
    `Address = ${address}`,
    `DNS = ${dns}`,
    `MTU = ${mtu}`,
    'S1 = 0',
    'S2 = 0',
    'S3 = 0',
    'S4 = 0',
    'Jc = 4',
    'Jmin = 40',
    'Jmax = 70',
    'H1 = 1',
    'H2 = 2',
    'H3 = 3',
    'H4 = 4',
    `I1 = ${i1}`,
  ];

  if (i2) lines.push(`I2 = ${i2}`);
  let awg3Values = null;
  if (awgLevel !== '2') {
    const generated = awg3Lines(awg3, previousAwg3);
    awg3Values = generated.values;
    lines.push(...generated.lines);
    if (awgLevel === '3.1') {
      if (randomTrailers) lines.push('RandomTrailers = on');
      if (disableCookies) lines.push('DisableCookies = on');
    }
  }

  lines.push(
    '',
    '[Peer]',
    `PublicKey = ${data.peer_pub}`,
    `AllowedIPs = ${allowedIps}`,
    `Endpoint = ${endpoint}`,
  );
  if (keepalive) lines.push(`PersistentKeepalive = ${keepalive}`);

  return { text: lines.join('\n'), awg3Values };
}

async function fetchWarpConfig() {
  const errors = [];
  const baseHeaders = {
    'X-Client': 'WARP',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
  };
  let rateLimited = 0;

  for (let pass = 0; pass < 2; pass++) {
    // Query all mirrors at once: the first valid answer wins, instead of
    // waiting up to 12 s for every dead mirror in sequence. This cuts a
    // normal config generation from ~30-80 s to a few seconds.
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);

    const tryEndpoint = async (endpoint) => {
      const url = endpoint.url;
      try {
        const res = await fetch(url, {
          headers: {
            ...baseHeaders,
            Origin: endpoint.origin,
            Referer: `${endpoint.origin}/`,
          },
          signal,
        });
        const body = await res.text();
        if (!res.ok) {
          if (res.status === 429 || body.includes('429')) rateLimited++;
          throw new Error(`HTTP ${res.status}: ${body.slice(0, 160)}`);
        }
        const data = JSON.parse(body);
        if (!data.success || !data.privKey || !data.peer_pub || !data.client_ipv4) {
          throw new Error('ответ без нужных полей');
        }
        if (Buffer.from(data.privKey, 'base64').length !== 32) {
          throw new Error('некорректный приватный ключ');
        }
        return data;
      } catch (error) {
        if (error?.name !== 'AbortError') {
          errors.push(`${new URL(url).host}: ${error.message}`);
        }
        throw error;
      }
    };

    try {
      const data = await Promise.any(API_ENDPOINTS.map(tryEndpoint));
      controller.abort();
      return data;
    } catch {
      // Every mirror failed; try the second pass after a short pause.
    }

    if (pass === 0) await sleep(1500);
  }

  const hint =
    rateLimited >= API_ENDPOINTS.length
      ? '\nГенератор ограничил частоту запросов (HTTP 429). ' +
        'Подождите 10–15 минут и запустите warp снова.'
      : rateLimited > 0
        ? '\nЧасть зеркал ответила 429 (лимит запросов). Попробуйте ещё раз через пару минут.'
        : '';

  throw new Error(
    'Не удалось получить WARP-конфиг ни с одного зеркала.\n' +
      errors.map((e) => '  - ' + e).join('\n') +
      hint,
  );
}

let quicContext = null;

function getQuicContext() {
  if (quicContext) return quicContext;
  const source = fs.readFileSync(path.join(__dirname, 'quic.js'), 'utf8');
  const context = vm.createContext({
    window: { crypto: globalThis.crypto },
    crypto: globalThis.crypto,
    CryptoKey: globalThis.CryptoKey,
    TextEncoder,
    TextDecoder,
    DataView,
    Uint8Array,
    ArrayBuffer,
    BigInt,
    console,
  });
  vm.runInContext(source, context, { filename: 'quic.js' });
  quicContext = context;
  return context;
}

async function makeQuicI1(sni) {
  const ctx = getQuicContext();
  const dcid = new Uint8Array(crypto.randomBytes(1));
  const scid = new Uint8Array(0);
  const token = new Uint8Array(0);
  const pkn = new Uint8Array([0]);

  const clientHello = ctx.quicTlsClientHelloSniOnly(sni);
  const [payload, cutSettings] = ctx.quicTlsClientHelloToFrames(clientHello, 3);
  const packet = await ctx.quicInitial(dcid, scid, token, pkn, payload, 0);
  ctx.quicFixCutSettings(cutSettings, packet.byteLength, pkn.byteLength, payload.byteLength);
  return `<b 0x${ctx.quicToHex(packet)}>`;
}

function readExistingNames() {
  const names = new Set();

  try {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    try {
      for (const row of db.prepare('SELECT name FROM tunnel_config').all()) {
        names.add(row.name);
      }
    } finally {
      db.close();
    }
  } catch {
    // Database may be locked or missing; config file names still help.
  }

  try {
    for (const file of fs.readdirSync(CONFIG_DIR)) {
      if (file.toLowerCase().endsWith('.conf')) {
        names.add(path.basename(file, '.conf'));
      }
    }
  } catch {
    // Config folder may not exist yet.
  }

  return names;
}

function uniqueName({ prefix, variant, override, existing }) {
  if (override) {
    let name = override.replace(/[\r\n#]/g, ' ').trim() || `WARPv${variant}`;
    let i = 2;
    while (existing.has(name)) name = `${override}_${i++}`;
    return name;
  }

  for (let i = 0; i < 60; i++) {
    const name = `${prefix}WARPv${variant}_${randInt(10, 99)}`;
    if (!existing.has(name)) return name;
  }
  return `${prefix}WARPv${variant}_${Date.now().toString().slice(-6)}`;
}

function parseConfigMeta(text, at) {
  const fields = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([^=]+?)\s*=\s*(.+)$/);
    if (match) fields.set(match[1].trim(), match[2].trim());
  }

  const name = fields.get('# Name');
  const dnsServers = (fields.get('DNS') || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const dnsEntry = Object.entries(DNS_PROFILES).find(([, profile]) => {
    const first = profile.servers.split(',')[0].trim();
    return first === dnsServers[0];
  });
  if (!name || !dnsEntry) return null;

  const i1 = fields.get('I1') || '';
  const variant = i1 === I1_V1 ? 1 : i1 === I1_V3 ? 3 : i1.startsWith('<b 0x') ? 2 : null;
  if (!variant) return null;

  const has31 = fields.has('RandomTrailers') || fields.has('DisableCookies');
  const awg = has31 ? '3.1' : fields.has('ContentPaddingAddition') ? '3' : '2';
  const flags = has31
    ? `${fields.get('RandomTrailers') === 'on' ? 1 : 0}${fields.get('DisableCookies') === 'on' ? 1 : 0}`
    : null;

  const endpoint = fields.get('Endpoint') || null;
  const keepalive = Number(fields.get('PersistentKeepalive'));
  const awg3 = {};
  for (const [key, spec] of Object.entries(AWG3_SPEC)) {
    const value = fields.get(spec.label);
    if (value) awg3[key] = value;
  }

  return {
    name,
    dns: dnsEntry[0],
    awg,
    variant,
    sni: null,
    flags,
    keepalive: Number.isInteger(keepalive) && keepalive > 0 ? keepalive : null,
    kaState: Number.isInteger(keepalive) && keepalive > 0 ? 'on' : 'off',
    ipv6: String(fields.get('Address') || '').includes(','),
    mtu: Number(fields.get('MTU')) || null,
    endpoint,
    endpointPrefix: endpoint ? endpointFamily(endpoint) : null,
    awg3: Object.keys(awg3).length ? awg3 : null,
    at,
  };
}

function readConfigsMeta() {
  const items = [];
  try {
    const files = fs
      .readdirSync(CONFIG_DIR)
      .filter((file) => file.toLowerCase().endsWith('.conf'))
      .map((file) => {
        const full = path.join(CONFIG_DIR, file);
        return { full, name: path.basename(file, '.conf'), mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
      .slice(-80);

    for (const file of files) {
      const meta = parseConfigMeta(fs.readFileSync(file.full, 'utf8'), new Date(file.mtimeMs).toISOString());
      if (meta) items.push({ ...meta, name: meta.name || file.name });
    }
  } catch {
    // The config folder may not exist yet.
  }
  return items;
}

function loadHistoryWithConfigs() {
  // An existing file (even with zero items) is authoritative. This keeps the
  // "clear history" action from being undone by old .conf files. Deleting the
  // file on purpose still triggers a rebuild from configs.
  if (fs.existsSync(HISTORY_FILE)) return loadHistory(HISTORY_FILE);

  try {
    const found = readConfigsMeta();
    if (found.length) {
      appendHistory(HISTORY_FILE, found);
      return loadHistory(HISTORY_FILE);
    }
  } catch (error) {
    console.warn(`Не удалось дополнить историю из configs: ${error.message}`);
  }
  return [];
}

function findAppExe() {
  const candidates = [
    process.env.WGTUNNEL_EXE,
    'C:\\Program Files\\WG Tunnel\\wgtunnel\\wgtunnel.exe',
    'C:\\Program Files (x86)\\WG Tunnel\\wgtunnel\\wgtunnel.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'WG Tunnel', 'wgtunnel.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'WG Tunnel', 'wgtunnel.exe'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    'Не найден wgtunnel.exe. Укажите путь через переменную окружения WGTUNNEL_EXE.',
  );
}

function isAppRunning() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq wgtunnel.exe', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return /wgtunnel\.exe/i.test(out);
  } catch {
    return false;
  }
}

async function stopApp() {
  if (!isAppRunning()) return false;
  console.log('Закрываю WG Tunnel...');
  try {
    execFileSync('taskkill', ['/F', '/IM', 'wgtunnel.exe'], { stdio: 'ignore', windowsHide: true });
  } catch {
    // It may have exited between the check and taskkill.
  }
  for (let i = 0; i < 50; i++) {
    if (!isAppRunning()) return true;
    await sleep(200);
  }
  throw new Error('Не удалось закрыть WG Tunnel. Закройте его вручную и повторите запуск.');
}

function startApp(exe) {
  const child = spawn(exe, [], {
    cwd: path.dirname(exe),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
}

function readDbKey() {
  let secret = '';
  try {
    secret = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_HELPER],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000 },
    ).trim();
  } catch (error) {
    const detail = (error.stderr || error.stdout || '').toString().trim();
    secret = '';
    if (detail) console.error('Не удалось прочитать ключ из Credential Manager:', detail);
  }

  if (!secret) {
    const fallback = path.join(APP_DATA, 'secrets', 'wg_tunnel_db_secret');
    if (fs.existsSync(fallback)) secret = fs.readFileSync(fallback, 'utf8').trim();
  }

  if (!secret) {
    throw new Error(
      `Ключ базы не найден (Credential Manager: ${DB_KEY_TARGET}). ` +
        'Убедитесь, что WG Tunnel хотя бы раз запускался под этим пользователем.',
    );
  }

  const key = Buffer.from(secret, 'base64');
  if (key.length !== 32) {
    throw new Error(`Неожиданная длина ключа базы: ${key.length} байт (ожидалось 32).`);
  }
  return key;
}

function encryptConfig(text, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString('base64');
}

function decryptConfig(encoded, key) {
  const combined = Buffer.from(encoded, 'base64');
  const iv = combined.subarray(0, 12);
  const tag = combined.subarray(combined.length - 16);
  const data = combined.subarray(12, combined.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

function backupDb() {
  if (!fs.existsSync(DB_PATH)) {
    throw new Error(`База WG Tunnel не найдена: ${DB_PATH}`);
  }

  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const dir = path.join(APP_DATA, 'backups', stamp);
  fs.mkdirSync(dir, { recursive: true });

  for (const file of DB_FILES) {
    const from = path.join(APP_DATA, file);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(dir, file));
  }
  pruneBackups();
  return dir;
}

function pruneBackups(keep = 20) {
  const root = path.join(APP_DATA, 'backups');
  let names;
  try {
    names = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return;
  }
  const remove = names.slice(0, Math.max(0, names.length - keep));
  for (const name of remove) {
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {
      // ignore: an old backup that cannot be removed is not fatal
    }
  }
}

function restoreDb(backupDir) {
  if (!backupDir || !fs.existsSync(backupDir)) return;
  for (const file of DB_FILES) {
    const current = path.join(APP_DATA, file);
    const backup = path.join(backupDir, file);
    if (fs.existsSync(current)) fs.rmSync(current, { force: true });
    if (fs.existsSync(backup)) fs.copyFileSync(backup, current);
  }
}

async function undoLastImport({ file, keepApp, noOpen }) {
  if (!file || !fs.existsSync(file)) {
    throw new Error('Нет данных о последнем добавлении. Отменять нечего.');
  }

  let info;
  try {
    info = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Не удалось прочитать данные последнего добавления: ${error.message}`);
  }

  const backupRoot = path.resolve(APP_DATA, 'backups');
  const backupDir = path.resolve(String(info.backupDir || ''));
  if (!backupDir.startsWith(backupRoot + path.sep) || !fs.existsSync(backupDir)) {
    throw new Error(`Резервная копия не найдена или путь некорректен: ${backupDir}`);
  }
  if (!fs.existsSync(path.join(backupDir, 'wg_tunnel.db'))) {
    throw new Error(`В резервной копии нет wg_tunnel.db: ${backupDir}`);
  }

  const names = Array.isArray(info.names) ? info.names.map((name) => path.basename(String(name))) : [];
  const exe = findAppExe();
  if (!fs.existsSync(DB_PATH)) {
    throw new Error(`База WG Tunnel не найдена: ${DB_PATH}`);
  }
  if (keepApp && isAppRunning()) {
    throw new Error('Отмена изменяет базу, поэтому WG Tunnel нужно закрыть. Запустите отмену без --keep-app.');
  }

  const wasRunning = keepApp ? false : await stopApp();
  let restored = false;
  try {
    restoreDb(backupDir);
    restored = true;

    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    try {
      const integrity = db.prepare('PRAGMA integrity_check').get();
      const value = integrity ? Object.values(integrity)[0] : 'unknown';
      if (value !== 'ok') throw new Error(`SQLite integrity_check вернул: ${value}`);
      const count = db.prepare('SELECT COUNT(*) AS n FROM tunnel_config').get().n;
      console.log(`База восстановлена из ${backupDir}. Туннелей: ${count}.`);
    } finally {
      db.close();
    }

    for (const name of names) {
      const confPath = path.join(CONFIG_DIR, `${name}.conf`);
      if (fs.existsSync(confPath)) {
        fs.rmSync(confPath, { force: true });
        console.log(`Удалён конфиг: ${confPath}`);
      }
    }
  } finally {
    if (!keepApp && (wasRunning || !noOpen)) {
      try {
        startApp(exe);
      } catch {
        // The DB is already restored; failing to reopen the app is not fatal.
      }
    }
  }

  const lastFile = path.resolve(
    process.env.WARPSET_LAST_FILE || path.join(__dirname, 'warpset-last.json'),
  );
  if (path.resolve(file) === lastFile) {
    try {
      fs.rmSync(lastFile, { force: true });
    } catch {
      // A stale last-file is harmless: the next successful add replaces it.
    }
  }

  return { backupDir, names, restored };
}

function insertTunnel({ name, text, key }) {
  const db = new DatabaseSync(DB_PATH);
  try {
    db.exec('PRAGMA busy_timeout = 15000');
    const columns = new Set(
      db.prepare('PRAGMA table_info(tunnel_config)').all().map((row) => row.name),
    );
    const missing = REQUIRED_COLUMNS.filter((c) => !columns.has(c));
    if (missing.length) {
      throw new Error(
        `Схема базы WG Tunnel не совпадает с ожидаемой (нет колонок: ${missing.join(', ')}). ` +
          'Похоже, приложение обновилось. Обновите скрипт или добавьте конфиг вручную.',
      );
    }

    const encrypted = encryptConfig(text, key);

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE tunnel_config SET position = position + 1').run();
      const result = db
        .prepare(
          `INSERT INTO tunnel_config
             (name, quick_config, is_primary_tunnel, prefer_ipv6, ipv6_restore_enabled,
              is_ddns_tunnel, position, tunnel_networks, is_ethernet_tunnel, tunnel_bssids,
              group_id, entry_tunnel_id)
           VALUES (?, ?, 0, 0, 0, 0, 0, '[]', 0, '[]', NULL, NULL)`,
        )
        .run(name, encrypted);

      const row = db
        .prepare('SELECT name, quick_config FROM tunnel_config WHERE id = ?')
        .get(Number(result.lastInsertRowid));
      if (!row || row.name !== name || decryptConfig(row.quick_config, key) !== text) {
        throw new Error('Проверка вставленного туннеля не прошла.');
      }

      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw error;
    }

    const integrity = db.prepare('PRAGMA integrity_check').get();
    const integrityValue = integrity ? Object.values(integrity)[0] : 'unknown';
    if (integrityValue !== 'ok') {
      throw new Error(`SQLite integrity_check вернул: ${integrityValue}`);
    }
    // TRUNCATE checkpoint can fail while the app holds a read connection.
    if (!args.keepApp) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
}

function summarize(config) {
  const extras =
    config.awgLevel === '3.1'
      ? `, RandomTrailers ${config.randomTrailers ? 'on' : 'off'}, DisableCookies ${config.disableCookies ? 'on' : 'off'}`
      : '';
  console.log('');
  console.log(`Имя:        ${config.name}`);
  console.log(`Вариант:    I1 v${config.variant}, AmneziaWG ${config.awgLevel}${extras}`);
  console.log(`Endpoint:   ${config.endpoint}`);
  console.log(`DNS:        ${config.dnsProfile.servers.split(',')[0].trim()} (${config.dnsName})`);
  console.log(`IPv6:       ${config.useIpv6 ? 'да' : 'нет'}`);
  console.log(`MTU:        ${config.mtu}`);
  console.log(`Keepalive:  ${config.keepalive ?? 'выкл'}`);
  console.log(`Файл:       ${config.confPath}`);
  console.log('');
}

function toPublicResult(summary, extra = {}) {
  return {
    name: summary.name,
    confPath: summary.confPath,
    variant: summary.variant,
    awgLevel: summary.awgLevel,
    dnsName: summary.dnsName,
    endpoint: summary.endpoint,
    endpointPrefix: summary.endpointPrefix,
    useIpv6: summary.useIpv6,
    keepalive: summary.keepalive,
    mtu: summary.mtu,
    sni: summary.sni ?? null,
    flags: summary.flags ?? null,
    awg3: summary.awg3 ?? null,
    similarity: summary.similarity ?? null,
    similarityMatches: summary.similarityMatches ?? [],
    differences: summary.differences || [],
    ...extra,
  };
}

function writeResult(payload) {
  if (!args.result) return;
  try {
    fs.writeFileSync(args.result, JSON.stringify(payload, null, 2), 'utf8');
  } catch (error) {
    console.error('Не удалось записать файл результата:', error.message);
  }
}

function writeLastImport(payload) {
  const file = process.env.WARPSET_LAST_FILE || path.join(__dirname, 'warpset-last.json');
  try {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (error) {
    console.warn(`Не удалось сохранить данные для отмены: ${error.message}`);
  }
}

async function makeQuicI1Diverse({ history, batch, previous }) {
  const tried = new Set();
  let lastError = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    const remaining = WIRESOCK_DOMAINS.filter((domain) => !tried.has(domain));
    if (!remaining.length) break;
    const sni = chooseDiverse({
      values: remaining,
      key: 'sni',
      history,
      batch,
      previous,
    });
    tried.add(sni);
    try {
      return { i1: await makeQuicI1(sni), sni };
    } catch (error) {
      lastError = error;
      console.warn(`QUIC-маска с SNI ${sni} не удалась: ${error.message}`);
    }
  }

  throw lastError || new Error('не осталось доступных SNI');
}

async function prepareConfig({ cfg, existing, index, total, history = [], batch = [] }) {
  const previous = batch.length ? batch[batch.length - 1] : history[history.length - 1] || null;

  const combo = chooseCombo({
    dnsValues: cfg.dns.allowed,
    awgValues: cfg.awg.allowed,
    variantValues: cfg.variant.allowed,
    history,
    batch,
    previous,
  });
  const dnsName = combo?.dns ?? pick(cfg.dns.allowed);
  const awgLevel = combo?.awg ?? pick(cfg.awg.allowed);
  const dnsProfile = DNS_PROFILES[dnsName];

  console.log('');
  console.log(
    total > 1
      ? `Получаю WARP-конфиг ${index + 1}/${total}...`
      : 'Получаю свежий WARP-конфиг...',
  );
  const data = await fetchWarpConfig();
  console.log('OK');

  let variant = combo?.variant ?? Number(pick(cfg.variant.allowed));
  let sni = null;
  let i1;
  let i2 = null;

  if (variant === 2) {
    console.log('Генерирую QUIC-маску...');
    try {
      const quic = await makeQuicI1Diverse({ history, batch, previous });
      i1 = quic.i1;
      sni = quic.sni;
      console.log(`QUIC-маска готова (SNI: ${sni}).`);
    } catch (error) {
      // Fall back to another mask instead of always repeating I1 v1.
      const fallbackValues = cfg.variant.allowed
        .map(Number)
        .filter((value) => value !== 2);
      variant = fallbackValues.length
        ? Number(
            chooseDiverse({
              values: fallbackValues,
              key: 'variant',
              history,
              batch,
              previous,
            }),
          )
        : 1;
      sni = null;
      i1 = variant === 3 ? I1_V3 : I1_V1;
      i2 = variant === 3 ? I2_V3 : null;
      console.warn(
        `QUIC-маска не сгенерировалась (${error.message}); использую вариант ${variant}.`,
      );
    }
  } else if (variant === 3) {
    i1 = I1_V3;
    i2 = I2_V3;
  } else {
    i1 = I1_V1;
  }

  const name = uniqueName({
    prefix: dnsProfile.prefix,
    variant,
    override: cfg.name,
    existing,
  });

  const useIpv6 = cfg.ipv6 && Boolean(data.client_ipv6);

  // Re-roll cheap public parameters a few times and keep the least similar
  // variant. No extra WARP account is requested for this.
  let best = null;
  const attempts = previous ? 3 : 1;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const endpoint =
      cfg.endpoint.mode === 'fixed'
        ? cfg.endpoint.value
        : cfg.endpoint.mode === 'prefix'
          ? endpointFromPrefix(cfg.endpoint.value, previous)
          : randomEndpointDiverse({ history, batch, previous });
    const keepalive = resolveKeepaliveDiverse(cfg.keepalive, { history, batch, previous });
    const flagInfo = resolveFlagsDiverse(cfg, awgLevel, { history, batch, previous });
    const randomTrailers = flagInfo.randomTrailers;
    const disableCookies = flagInfo.disableCookies;

    const built = buildConfigText({
      data,
      name,
      variant,
      awgLevel,
      dnsProfile,
      endpoint,
      keepalive,
      i1,
      i2,
      useIpv6,
      randomTrailers,
      disableCookies,
      awg3: cfg.awg3,
      previousAwg3: previous?.awg3 || null,
      mtu: cfg.mtu,
    });

    const candidate = {
      name,
      variant,
      awg: awgLevel,
      awgLevel,
      endpoint,
      endpointPrefix: endpointFamily(endpoint),
      dns: dnsName,
      dnsName,
      dnsProfile,
      useIpv6,
      ipv6: useIpv6,
      keepalive,
      kaState: keepalive == null ? 'off' : 'on',
      flags: flagInfo.flags,
      randomTrailers,
      disableCookies,
      sni,
      awg3: built.awg3Values,
      mtu: cfg.mtu,
      at: new Date().toISOString(),
    };
    const similarity = similarityScore(previous, candidate);
    candidate.similarity = similarity.score;
    candidate.similarityMatches = similarity.matches;
    candidate.differences = describeDifferences(previous, candidate);

    const attemptResult = { text: built.text, summary: candidate };
    if (!best || candidate.similarity < best.summary.similarity) best = attemptResult;
    if (candidate.similarity <= 0.35) break;
  }

  const text = best.text;
  const summary = best.summary;
  summary.confPath = path.join(CONFIG_DIR, `${name}.conf`);

  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(summary.confPath, text, 'utf8');

  summarize(summary);
  if (summary.differences.length) {
    console.log(`Отличие:    ${summary.differences.join('; ')}`);
  }
  console.log(`Похожесть:  ${Math.round(summary.similarity * 100)}%`);

  return { text, confPath: summary.confPath, summary };
}

async function main() {
  if (args.help) {
    printHelp();
    return;
  }

  if (args.undoLast) {
    const result = await undoLastImport({
      file: args.undoFile,
      keepApp: args.keepApp,
      noOpen: args.noOpen,
    });
    console.log(`Отмена завершена. Удалено конфигов: ${result.names.length}.`);
    writeResult({ ok: true, undone: true, ...result });
    return;
  }

  const exe = findAppExe();
  if (!fs.existsSync(DB_PATH)) {
    throw new Error(`База WG Tunnel не найдена: ${DB_PATH}`);
  }

  const cfg = loadEffectiveSettings(args);
  const total = args.count;
  const existing = readExistingNames();
  const history = loadHistoryWithConfigs();
  const batch = [];
  const configs = [];

  if (args.different) {
    console.log(
      history.length
        ? 'Режим «другой конфиг»: максимально отличаю от предыдущего.'
        : 'Режим «другой конфиг»: предыдущих конфигов в истории нет, собираю первый.',
    );
  }

  for (let index = 0; index < total; index++) {
    if (index > 0) await sleep(1200);

    try {
      const config = await prepareConfig({ cfg, existing, index, total, history, batch });
      configs.push(config);
      batch.push(config.summary);
      existing.add(config.summary.name);
    } catch (error) {
      if (configs.length === 0) throw error;
      console.error('');
      console.error(`Не удалось подготовить конфиг ${index + 1}/${total}: ${error.message}`);
      console.error(`Продолжаю с уже готовыми: ${configs.length}.`);
      break;
    }
  }

  if (configs.length === 0) {
    throw new Error('Не удалось получить ни одного WARP-конфига.');
  }

  const partial = configs.length < total;
  if (partial) {
    console.warn(`Внимание: подготовлено ${configs.length} из ${total}.`);
  }

  // Dry-run configs are previews only and must not affect future diversity.
  if (!args.dryRun) {
    try {
      appendHistory(HISTORY_FILE, batch);
    } catch (error) {
      console.warn(`История конфигов не сохранена: ${error.message}`);
    }
  }

  if (args.dryRun) {
    console.log('Режим --dry-run: база и приложение не изменялись.');
    console.log('Первые строки конфига:');
    console.log(configs[0].text.split('\n').slice(0, 7).join('\n'));
    console.log('...');
    const tunnels = configs.map((c) => toPublicResult(c.summary));
    writeResult({
      ok: true,
      dryRun: true,
      added: false,
      different: args.different,
      requested: total,
      count: tunnels.length,
      partial,
      tunnels,
      ...tunnels[0],
    });
    return;
  }

  if (!args.yes) {
    console.log(
      `Через 4 секунды WG Tunnel будет закрыт, ${configs.length} конфиг(ов) добавлены в базу, приложение запустится снова.`,
    );
    console.log('Нажмите Ctrl+C, чтобы отменить.');
    await sleep(4000);
  }

  const key = readDbKey();
  // --keep-app: never close or reopen the WG Tunnel window. The daemon keeps
  // working and SQLite (WAL) accepts the insert while the app is open.
  const wasRunning = args.keepApp ? isAppRunning() : await stopApp();
  let backupDir = null;

  try {
    backupDir = backupDb();
    console.log(`Бэкап базы: ${backupDir}`);

    console.log(`Добавляю туннели в базу: ${configs.length}...`);
    for (const config of configs) {
      try {
        insertTunnel({ name: config.summary.name, text: config.text, key });
      } catch (error) {
        if (!/UNIQUE constraint failed: tunnel_config\.name/i.test(String(error.message))) throw error;

        // Extremely unlikely race: somebody added a tunnel with the same name.
        const oldName = config.summary.name;
        const newName = `${oldName}_${Date.now().toString().slice(-5)}`;
        const newText = config.text.replace(/^# Name = .*$/m, `# Name = ${newName}`);
        const newPath = path.join(CONFIG_DIR, `${newName}.conf`);
        fs.writeFileSync(newPath, newText, 'utf8');
        fs.rmSync(config.confPath, { force: true });
        insertTunnel({ name: newName, text: newText, key });
        config.summary.name = newName;
        config.summary.confPath = newPath;
        config.text = newText;
        config.confPath = newPath;
      }

      console.log(`Туннель "${config.summary.name}" добавлен.`);
    }
  } catch (error) {
    // Restoring the DB while the app is open would fight its in-memory view.
    if (backupDir && !args.keepApp) {
      try {
        restoreDb(backupDir);
        console.log('База восстановлена из резервной копии.');
      } catch (restoreError) {
        console.error('Не удалось восстановить базу:', restoreError.message);
        console.error(`Резервная копия: ${backupDir}`);
      }
    }
    if (!args.keepApp && (wasRunning || !args.noOpen)) {
      try {
        startApp(exe);
      } catch {
        // ignore
      }
    }
    throw error;
  }

  if (args.keepApp) {
    console.log('Готово. WG Tunnel не закрывался и не перезапускался.');
  } else if (!args.noOpen || wasRunning) {
    startApp(exe);
    console.log(
      configs.length === 1
        ? 'WG Tunnel запущен. Новый туннель — вверху списка.'
        : `WG Tunnel запущен. Добавлено туннелей: ${configs.length}.`,
    );
  } else {
    console.log(
      configs.length === 1
        ? 'Готово. Откройте WG Tunnel, туннель будет вверху списка.'
        : `Готово. Откройте WG Tunnel, добавлено туннелей: ${configs.length}.`,
    );
  }

  for (const config of configs) {
    console.log(`Конфиг сохранён: ${config.summary.confPath}`);
  }

  const tunnels = configs.map((c) => toPublicResult(c.summary));
  const finishedAt = new Date().toISOString();
  const lastPayload = {
    name: tunnels[0]?.name ?? null,
    dnsName: tunnels[0]?.dnsName ?? null,
    awgLevel: tunnels[0]?.awgLevel ?? null,
    variant: tunnels[0]?.variant ?? null,
    endpointPrefix: tunnels[0]?.endpointPrefix ?? null,
    keepalive: tunnels[0]?.keepalive ?? null,
    flags: tunnels[0]?.flags ?? null,
    similarity: tunnels[0]?.similarity ?? null,
    differences: tunnels[0]?.differences ?? [],
    count: tunnels.length,
    at: finishedAt,
    backupDir,
    names: configs.map((c) => c.summary.name),
  };
  writeLastImport(lastPayload);
  writeResult({
    ok: true,
    dryRun: false,
    added: true,
    different: args.different,
    requested: total,
    count: tunnels.length,
    partial,
    backupDir,
    names: lastPayload.names,
    at: finishedAt,
    tunnels,
    ...tunnels[0],
  });
}

main().catch((error) => {
  console.error('');
  console.error('Ошибка:', error.message);
  writeResult({ ok: false, error: error.message });
  process.exitCode = 1;
});
