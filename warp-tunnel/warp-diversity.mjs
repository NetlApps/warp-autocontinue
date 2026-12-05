/**
 * Diversity helpers for generated WARP configs.
 *
 * Keeps a small history of public metadata (no keys, no private config text)
 * and picks values that have been used least recently. This makes each new
 * config look like it belongs to a different person/device.
 */

import fs from 'node:fs';
import path from 'node:path';

export const HISTORY_VERSION = 2;
export const HISTORY_LIMIT = 200;
export const HISTORY_WINDOW = 30;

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

/**
 * Drops older entries with the same tunnel name, keeping the newest one in its
 * original chronological position. Entries without a name are all kept.
 */
export function dedupeHistory(items) {
  const seen = new Set();
  const out = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = normalizeEntry(items[i]);
    if (!item) continue;
    if (item.name) {
      if (seen.has(item.name)) continue;
      seen.add(item.name);
    }
    out.push(item);
  }
  return out.reverse();
}

function normalizeHistory(items) {
  return dedupeHistory(items).slice(-HISTORY_LIMIT);
}

export function loadHistory(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const items = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
    return normalizeHistory(items);
  } catch {
    return [];
  }
}

export function saveHistory(file, items) {
  const normalized = normalizeHistory(items);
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

export function mergeHistory(history, fresh) {
  const names = new Set(fresh.map((item) => item.name).filter(Boolean));
  const kept = history.filter((item) => !item.name || !names.has(item.name));
  return normalizeHistory([...kept, ...fresh]);
}

export function appendHistory(file, entries) {
  const fresh = dedupeHistory(entries || []);
  if (!fresh.length) return loadHistory(file);
  const history = loadHistory(file);
  const merged = mergeHistory(history, fresh);
  saveHistory(file, merged);
  return merged;
}

export function clearHistory(file) {
  saveHistory(file, []);
  return [];
}

export function removeHistoryNames(file, names) {
  const remove = new Set((names || []).map((name) => String(name)).filter(Boolean));
  if (!remove.size) return loadHistory(file);
  const items = loadHistory(file).filter((item) => !item.name || !remove.has(item.name));
  saveHistory(file, items);
  return items;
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

export function comboKey(item) {
  return `${item?.dns ?? ''}|${item?.awg ?? ''}|${item?.variant ?? ''}`;
}

function comboUsageWeight(history, combo, window) {
  const start = Math.max(0, history.length - window);
  let weight = 0;
  for (let i = start; i < history.length; i++) {
    const item = history[i];
    if (item.dns === combo.dns && item.awg === combo.awg && item.variant === combo.variant) {
      weight += 1 + (i - start) * 0.15;
    }
  }
  return weight;
}

function comboBatchCount(batch, combo) {
  let count = 0;
  for (const item of batch) {
    if (item.dns === combo.dns && item.awg === combo.awg && item.variant === combo.variant) count++;
  }
  return count;
}

function comboDistance(previous, combo) {
  if (!previous) return 3;
  let distance = 0;
  if (String(previous.dns) !== String(combo.dns)) distance++;
  if (String(previous.awg) !== String(combo.awg)) distance++;
  if (String(previous.variant) !== String(combo.variant)) distance++;
  return distance;
}

/**
 * Picks the least used DNS + AmneziaWG + I1 combination. Avoids repeating the
 * previous combo entirely when an alternative exists, never repeats a combo
 * inside the current batch while alternatives remain, and among equally fresh
 * combos prefers the one that differs in more fields.
 */
export function chooseCombo({
  dnsValues = [],
  awgValues = [],
  variantValues = [],
  history = [],
  batch = [],
  previous = null,
  window = HISTORY_WINDOW,
}) {
  const combos = [];
  for (const dns of dnsValues) {
    for (const awg of awgValues) {
      for (const variant of variantValues) {
        combos.push({ dns: String(dns), awg: String(awg), variant: Number(variant) });
      }
    }
  }
  if (!combos.length) return null;
  if (combos.length === 1) return combos[0];

  const previousKey = previous ? comboKey(previous) : null;
  const fresh = previousKey ? combos.filter((combo) => comboKey(combo) !== previousKey) : combos;
  const candidates = fresh.length ? fresh : combos;

  const scored = candidates.map((combo) => ({
    combo,
    batch: comboBatchCount(batch, combo),
    weight: comboUsageWeight(history, combo, window),
    distance: comboDistance(previous, combo),
  }));

  const minBatch = Math.min(...scored.map((item) => item.batch));
  let pool = scored.filter((item) => item.batch === minBatch);

  const minWeight = Math.min(...pool.map((item) => item.weight));
  pool = pool.filter((item) => Math.abs(item.weight - minWeight) <= 1e-9);

  const maxDistance = Math.max(...pool.map((item) => item.distance));
  pool = pool.filter((item) => item.distance === maxDistance);

  return pool[Math.floor(Math.random() * pool.length)].combo;
}

/**
 * Rough similarity of public metadata. Private keys and config text are never
 * involved. Used only for display and for a best-effort re-roll.
 */
export function similarityScore(previous, current) {
  if (!previous || !current) return { score: 0, matches: [] };

  let score = 0;
  const matches = [];
  const add = (weight, label, equal) => {
    if (!equal) return;
    score += weight;
    matches.push(label);
  };

  add(0.25, 'DNS', String(previous.dns) === String(current.dns));
  add(0.2, 'AmneziaWG', String(previous.awg) === String(current.awg));
  add(0.2, 'I1', String(previous.variant) === String(current.variant));

  const prevEndpoint = previous.endpointPrefix || previous.endpoint;
  const curEndpoint = current.endpointPrefix || current.endpoint;
  add(0.15, 'Endpoint', Boolean(prevEndpoint && curEndpoint && String(prevEndpoint) === String(curEndpoint)));

  const prevKa = previous.kaState ?? (previous.keepalive == null ? 'off' : 'on');
  const curKa = current.kaState ?? (current.keepalive == null ? 'off' : 'on');
  add(
    0.1,
    'Keepalive',
    prevKa === curKa && (prevKa === 'off' || Number(previous.keepalive) === Number(current.keepalive)),
  );

  if (previous.awg === '3.1' && current.awg === '3.1') {
    add(0.05, 'Флаги 3.1', previous.flags != null && previous.flags === current.flags);
  }
  if (Number(previous.variant) === 2 && Number(current.variant) === 2) {
    add(0.05, 'SNI', Boolean(previous.sni && previous.sni === current.sni));
  }

  return { score: Math.round(score * 100) / 100, matches };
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
  add('IPv6', previous.ipv6, current.ipv6, (value) => (value ? 'вкл' : 'выкл'));
  add('MTU', previous.mtu, current.mtu);
  if (previous.awg3 && current.awg3) {
    const keys = new Set([...Object.keys(previous.awg3), ...Object.keys(current.awg3)]);
    const changed = [...keys].some(
      (key) => String(previous.awg3[key] ?? '') !== String(current.awg3[key] ?? ''),
    );
    if (changed) out.push('Диапазоны AWG 3.x: изменены');
  }

  return out;
}
