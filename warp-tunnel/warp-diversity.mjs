/**
 * Diversity helpers for generated WARP configs.
 *
 * Keeps a small history of public metadata (no keys, no private config text)
 * and picks values that have been used least recently. This makes each new
 * config look like it belongs to a different person/device.
 */

import fs from 'node:fs';
import path from 'node:path';

export const HISTORY_VERSION = 1;
export const HISTORY_LIMIT = 200;

function cleanString(value, max = 120) {
  if (value == null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
}

export function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const dns = cleanString(raw.dns, 40);
  const awg = cleanString(raw.awg, 10);
  const variant = Number(raw.variant);
  if (!dns || !awg || !Number.isInteger(variant)) return null;

  const keepaliveValue = Number(raw.keepalive);
  const keepalive = Number.isInteger(keepaliveValue) && keepaliveValue > 0 ? keepaliveValue : null;

  return {
    name: cleanString(raw.name, 100),
    dns,
    awg,
    variant,
    sni: cleanString(raw.sni, 100),
    flags: cleanString(raw.flags, 4),
    keepalive,
    kaState: keepalive == null ? 'off' : 'on',
    ipv6: Boolean(raw.ipv6),
    mtu: Number.isInteger(Number(raw.mtu)) ? Number(raw.mtu) : null,
    endpoint: cleanString(raw.endpoint, 120),
    endpointPrefix: cleanString(raw.endpointPrefix, 80),
    awg3: raw.awg3 && typeof raw.awg3 === 'object' ? { ...raw.awg3 } : null,
    at: cleanString(raw.at, 40) || new Date().toISOString(),
  };
}

export function loadHistory(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const items = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
    return items.map(normalizeEntry).filter(Boolean).slice(-HISTORY_LIMIT);
  } catch {
    return [];
  }
}

export function saveHistory(file, items) {
  const normalized = items.map(normalizeEntry).filter(Boolean).slice(-HISTORY_LIMIT);
  const payload = {
    version: HISTORY_VERSION,
    updatedAt: new Date().toISOString(),
    items: normalized,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

export function appendHistory(file, entries) {
  const fresh = (entries || []).map(normalizeEntry).filter(Boolean);
  if (!fresh.length) return loadHistory(file);
  const history = loadHistory(file);
  history.push(...fresh);
  saveHistory(file, history);
  return history.slice(-HISTORY_LIMIT);
}

function usedWeight(history, key, value, window) {
  const start = Math.max(0, history.length - window);
  let weight = 0;
  for (let i = start; i < history.length; i++) {
    const item = history[i];
    if (key === 'flags' && item.awg !== '3.1') continue;
    if (key === 'sni' && item.variant !== 2) continue;
    if (String(item[key]) === value) weight += 1 + (i - start) * 0.15;
  }
  return weight;
}

function batchCount(batch, key, value) {
  let count = 0;
  for (const item of batch) {
    if (key === 'flags' && item.awg !== '3.1') continue;
    if (key === 'sni' && item.variant !== 2) continue;
    if (String(item[key]) === value) count++;
  }
  return count;
}

/**
 * Picks the freshest allowed value: never the same as the previous config if
 * there is an alternative, preferring values that were not used in the
 * current batch and were used longer ago in history.
 */
export function chooseDiverse({ values, key, history = [], batch = [], previous = null, window = 12 }) {
  if (!Array.isArray(values) || values.length === 0) return null;

  const unique = [];
  const seen = new Set();
  for (const value of values) {
    const token = String(value);
    if (!seen.has(token)) {
      seen.add(token);
      unique.push(value);
    }
  }
  if (unique.length === 1) return unique[0];

  const previousValue = previous && previous[key] != null ? String(previous[key]) : null;
  const fresh = previousValue == null ? unique : unique.filter((value) => String(value) !== previousValue);
  const candidates = fresh.length ? fresh : unique;

  let best = [];
  let bestScore = Infinity;
  for (const value of candidates) {
    const token = String(value);
    const score = batchCount(batch, key, token) * 1000 + usedWeight(history, key, token, window);
    if (score < bestScore - 1e-9) {
      bestScore = score;
      best = [value];
    } else if (Math.abs(score - bestScore) <= 1e-9) {
      best.push(value);
    }
  }

  return best[Math.floor(Math.random() * best.length)] ?? candidates[0];
}

function endpointLabel(value) {
  const text = cleanString(value, 80);
  if (!text) return null;
  return text.endsWith('.') ? `${text}*` : text;
}

export function describeDifferences(previous, current) {
  if (!previous) return ['первый конфиг в истории'];
  if (!current) return [];

  const out = [];
  const add = (label, before, after, format = (value) => value) => {
    if (before == null || after == null) return;
    if (String(before) === String(after)) return;
    out.push(`${label}: ${format(before)} → ${format(after)}`);
  };

  add('DNS', previous.dns, current.dns);
  add('AmneziaWG', previous.awg, current.awg);
  add('I1', previous.variant, current.variant, (value) => `v${value}`);
  if (String(previous.variant) === '2' && String(current.variant) === '2') {
    add('SNI', previous.sni, current.sni);
  }
  add('Endpoint', endpointLabel(previous.endpointPrefix), endpointLabel(current.endpointPrefix));
  if (previous.flags != null && current.flags != null) {
    add('Флаги 3.1', previous.flags, current.flags);
  }
  add('Keepalive', previous.kaState, current.kaState, (value) => (value === 'off' ? 'выкл' : 'вкл'));
  if (
    previous.kaState === 'on' &&
    current.kaState === 'on' &&
    Number.isInteger(previous.keepalive) &&
    Number.isInteger(current.keepalive) &&
    previous.keepalive !== current.keepalive
  ) {
    out.push(`Keepalive: ${previous.keepalive} → ${current.keepalive}`);
  }

  return out;
}
