import { readJson, writeJsonAtomic } from "./util.mjs";

export const DNS_PROFILES = [
  "cf",
  "google",
  "malw",
  "bezmezhau",
  "geohide",
  "geodema",
];

// Keep in sync with warp-tunnel.mjs.
export const ENDPOINT_PREFIXES = [
  "162.159.192.",
  "162.159.195.",
  "engage.cloudflareclient.com",
  "8.6.112.",
  "8.34.70.",
  "8.34.146.",
  "8.35.211.",
  "8.39.125.",
  "8.39.204.",
  "8.39.214.",
  "8.47.69.",
  "188.114.96.",
  "188.114.97.",
  "188.114.98.",
  "188.114.99.",
];

export const VARIANTS = ["1", "2", "3"];
export const AWG_LEVELS = ["2", "3", "3.1"];

export const DIMENSIONS = ["dns", "endpoint", "variant", "awg"];
export const DEFAULT_MUTATION_ORDER = ["endpoint", "dns", "variant", "awg"];

const DIMENSION_LABELS = {
  dns: "DNS",
  endpoint: "endpoint",
  variant: "I1",
  awg: "AWG",
};

const EMPTY = {
  version: 3,
  profiles: {},
  endpoints: {},
  variants: {},
  awgs: {},
  combos: {},
  mutations: {},
  strategies: {},
  tunnels: [],
  quarantine: {},
  updatedAt: null,
};

function normalizeStats(raw) {
  return {
    attempts: Number(raw?.attempts) || 0,
    successes: Number(raw?.successes) || 0,
    limits: Number(raw?.limits) || 0,
    errors: Number(raw?.errors) || 0,
    establishing: Number(raw?.establishing) || 0,
    unknown: Number(raw?.unknown) || 0,
    lastUsedAt: Number(raw?.lastUsedAt) || 0,
    lastOutcome: raw?.lastOutcome || null,
  };
}

function normalizeMap(raw, allowed = null) {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [key, value] of Object.entries(raw)) {
    if (allowed && !allowed.includes(key)) continue;
    out[key] = normalizeStats(value);
  }
  return out;
}

function applyOutcome(stats, outcome) {
  switch (outcome) {
    case "success":
      stats.successes += 1;
      break;
    case "limit":
      stats.limits += 1;
      break;
    case "establishing":
      stats.establishing += 1;
      break;
    case "error":
    case "start-error":
      stats.errors += 1;
      break;
    default:
      stats.unknown += 1;
      break;
  }
  stats.lastOutcome = outcome;
}

export function comboKey({ dns, endpointPrefix, variant, awg } = {}) {
  if (!dns || !endpointPrefix || variant == null || awg == null) return null;
  return [dns, endpointPrefix, String(variant), String(awg)].join("|");
}

export function parseComboKey(key) {
  if (typeof key !== "string") return null;
  const parts = key.split("|");
  if (parts.length !== 4) return null;
  const [dns, endpointPrefix, variant, awg] = parts;
  if (!dns || !endpointPrefix || !variant || !awg) return null;
  return { dns, endpointPrefix, variant, awg };
}

export function formatCombo(row) {
  if (!row) return null;
  const endpoint = row.endpointPrefix ?? row.endpoint ?? "?";
  return `${row.dns ?? "?"} · ${endpoint} · I1 v${row.variant ?? "?"} · AWG ${row.awg ?? "?"}`;
}

function migrateCombos(data) {
  const combos = {};
  const mutations = {};
  let previous = null;

  for (const tunnel of data.tunnels) {
    const key = comboKey(tunnel);
    if (key) {
      const stats = combos[key] || normalizeStats(null);
      stats.attempts += 1;
      if (tunnel.outcome) applyOutcome(stats, tunnel.outcome);
      stats.lastUsedAt = Number(tunnel.finishedAt || tunnel.at) || stats.lastUsedAt;
      combos[key] = stats;
    }

    if (previous && tunnel.outcome) {
      const changed = [];
      if (previous.dns !== tunnel.dns) changed.push("dns");
      if (previous.endpointPrefix !== tunnel.endpointPrefix) changed.push("endpoint");
      if (String(previous.variant) !== String(tunnel.variant)) changed.push("variant");
      if (String(previous.awg) !== String(tunnel.awg)) changed.push("awg");
      if (changed.length === 1) {
        const stats = mutations[changed[0]] || normalizeStats(null);
        stats.attempts += 1;
        applyOutcome(stats, tunnel.outcome);
        stats.lastUsedAt = Number(tunnel.finishedAt || tunnel.at) || stats.lastUsedAt;
        mutations[changed[0]] = stats;
      }
    }

    previous = tunnel;
  }

  data.combos = combos;
  data.mutations = mutations;
}

function normalizeData(raw) {
  const data = {
    version: 3,
    profiles: normalizeMap(raw?.profiles, DNS_PROFILES),
    endpoints: normalizeMap(raw?.endpoints, ENDPOINT_PREFIXES),
    variants: normalizeMap(raw?.variants, VARIANTS),
    awgs: normalizeMap(raw?.awgs, AWG_LEVELS),
    combos: normalizeMap(raw?.combos),
    mutations: normalizeMap(raw?.mutations, DIMENSIONS),
    strategies: normalizeMap(raw?.strategies),
    tunnels: Array.isArray(raw?.tunnels) ? raw.tunnels.slice(-200) : [],
    quarantine:
      raw?.quarantine && typeof raw.quarantine === "object" && !Array.isArray(raw.quarantine)
        ? { ...raw.quarantine }
        : {},
    updatedAt: Number(raw?.updatedAt) || null,
  };

  if (Number(raw?.version) < 3) {
    // Version 2 kept only separate dimensions. Rebuild full combinations and
    // the order of one-dimension changes from the tunnel history.
    migrateCombos(data);
  }

  return data;
}

/**
 * Local memory for the bot.
 *
 * It remembers which DNS profile, endpoint prefix, I1 variant and AmneziaWG
 * level produced a working tunnel, which full combination worked, and which
 * single change (endpoint, DNS, I1 or AWG) most often turned a failing
 * combination into a working one. The next config is chosen with a weighted
 * random: good routes are reused more often, but every route still gets a
 * chance to prove itself (exploration).
 */
export class Learning {
  constructor(file, config, logger) {
    this.file = file;
    this.config = config;
    this.logger = logger;
    const raw = readJson(file, EMPTY) || EMPTY;
    const needsMigration = Number(raw?.version) < 3;
    this.data = normalizeData(raw);
    if (needsMigration) {
      // Persist the rebuilt combinations and mutation history right away so
      // every restart does not migrate the same old tunnels again.
      this.save();
      logger.info(
        "learning.json обновлён до версии 3: добавлены комбинации и порядок изменений.",
      );
    }
  }

  prune() {
    const combos = Object.entries(this.data.combos);
    if (combos.length > 2000) {
      combos.sort(
        (a, b) => (Number(b[1]?.lastUsedAt) || 0) - (Number(a[1]?.lastUsedAt) || 0),
      );
      this.data.combos = Object.fromEntries(combos.slice(0, 2000));
    }

    const strategies = Object.entries(this.data.strategies);
    if (strategies.length > 100) {
      strategies.sort(
        (a, b) => (Number(b[1]?.lastUsedAt) || 0) - (Number(a[1]?.lastUsedAt) || 0),
      );
      this.data.strategies = Object.fromEntries(strategies.slice(0, 100));
    }

    const now = Date.now();
    for (const [key, until] of Object.entries(this.data.quarantine || {})) {
      if (!(Number(until) > now)) delete this.data.quarantine[key];
    }
  }

  save() {
    this.data.updatedAt = Date.now();
    this.prune();
    try {
      writeJsonAtomic(this.file, this.data);
    } catch (error) {
      this.logger.warn(`Не удалось сохранить learning.json: ${error.message}`);
    }
  }

  get blockedDns() {
    const list = Array.isArray(this.config.blockedDns)
      ? this.config.blockedDns
      : ["bezmezhau"];
    return new Set(list.map((item) => String(item).toLowerCase()));
  }

  /**
   * Endpoint prefixes that recently produced a stuck STARTING or a HEALTHY
   * tunnel without internet are temporarily excluded from new configs.
   */
  isQuarantined(dimension, key, now = Date.now()) {
    if (!key) return false;
    const until = Number(this.data.quarantine?.[`${dimension}|${key}`]) || 0;
    return until > now;
  }

  quarantine(dimension, key, ms = 0) {
    if (!key || !(Number(ms) > 0)) return false;
    if (!this.data.quarantine) this.data.quarantine = {};
    this.data.quarantine[`${dimension}|${key}`] = Date.now() + Number(ms);
    this.save();
    return true;
  }

  quarantinedKeys(dimension) {
    const prefix = `${dimension}|`;
    const now = Date.now();
    return Object.entries(this.data.quarantine || {})
      .filter(([key, until]) => key.startsWith(prefix) && Number(until) > now)
      .map(([key]) => key.slice(prefix.length));
  }

  stats(dimension, key) {
    if (!this.data[dimension]) this.data[dimension] = {};
    if (!this.data[dimension][key]) {
      this.data[dimension][key] = normalizeStats(null);
    }
    return this.data[dimension][key];
  }

  score(dimension, key) {
    const s = this.stats(dimension, key);
    // Laplace-smoothed success rate: a route with no data is neutral,
    // one success does not make it perfect, one failure does not ban it.
    const rate = (s.successes + 0.7) / (s.attempts + 1.4);
    const penalty =
      Math.min(0.45, s.establishing * 0.12) + Math.min(0.2, s.errors * 0.03);
    return Math.max(0.01, rate - penalty);
  }

  choose(dimension, candidates, { exclude = [], blocked = new Set(), random = Math.random } = {}) {
    const usable = (key) =>
      !blocked.has(key) && !exclude.includes(key) && !this.isQuarantined(dimension, key);
    let allowed = candidates.filter(usable);
    if (!allowed.length) {
      // Everything is quarantined: keep the hard blocks, but let the
      // least-bad route prove itself again instead of failing hard.
      allowed = candidates.filter((key) => !blocked.has(key));
    }
    if (!allowed.length) allowed = candidates.slice();

    const exploreRate = Number(this.config.exploreRate ?? 0.15);
    if (random() < exploreRate) {
      return allowed[Math.floor(random() * allowed.length)];
    }

    const weights = allowed.map((key) => {
      const s = this.stats(dimension, key);
      // Base chance + observed quality + a bonus for untested routes.
      const quality = 0.35 + this.score(dimension, key) * 3;
      const curiosity = 0.4 / Math.sqrt(s.attempts + 1);
      return Math.max(0.05, quality + curiosity);
    });

    const total = weights.reduce((sum, value) => sum + value, 0);
    let ticket = random() * total;
    for (let i = 0; i < allowed.length; i++) {
      ticket -= weights[i];
      if (ticket <= 0) return allowed[i];
    }
    return allowed[allowed.length - 1];
  }

  chooseDns(options = {}) {
    return this.choose("profiles", DNS_PROFILES, {
      ...options,
      blocked: this.blockedDns,
    });
  }

  chooseEndpoint(options = {}) {
    return this.choose("endpoints", ENDPOINT_PREFIXES, options);
  }

  chooseVariant(options = {}) {
    return this.choose("variants", VARIANTS, options);
  }

  chooseAwg(options = {}) {
    return this.choose("awgs", AWG_LEVELS, options);
  }

  bestDimensionKey(dimension, candidates, blocked = new Set()) {
    const rows = this.summaryDimension(dimension, candidates, { blocked });
    return (
      rows.find(
        (row) =>
          row.attempts > 0 &&
          row.successes > 0 &&
          !row.blocked &&
          !this.isQuarantined(dimension, row.key),
      )?.key ?? null
    );
  }

  bestCombo({ avoid = new Set(), requireSuccess = true } = {}) {
    const rows = [];
    for (const [key, raw] of Object.entries(this.data.combos)) {
      if (avoid.has(key)) continue;
      const parsed = parseComboKey(key);
      if (!parsed || this.blockedDns.has(parsed.dns)) continue;
      if (this.isQuarantined("endpoints", parsed.endpointPrefix)) continue;
      const stats = normalizeStats(raw);
      if (stats.attempts <= 0) continue;
      if (requireSuccess && stats.successes <= 0) continue;
      rows.push({
        key,
        ...parsed,
        ...stats,
        score: this.score("combos", key),
      });
    }

    rows.sort(
      (a, b) =>
        b.score - a.score ||
        b.successes - a.successes ||
        b.attempts - a.attempts ||
        b.lastUsedAt - a.lastUsedAt,
    );
    return rows[0] ?? null;
  }

  mutationOrder() {
    const rows = DIMENSIONS.map((key) => ({
      key,
      ...normalizeStats(this.stats("mutations", key)),
      score: this.score("mutations", key),
    }));

    // A dimension that was already changed and failed should rank below an
    // untested one, so use the smoothed score for every row.
    rows.sort(
      (a, b) =>
        b.score - a.score ||
        b.successes - a.successes ||
        b.attempts - a.attempts ||
        DEFAULT_MUTATION_ORDER.indexOf(a.key) -
          DEFAULT_MUTATION_ORDER.indexOf(b.key),
    );

    return rows.map((row) => row.key);
  }

  chooseMutationDimension({ exclude = [], random = Math.random } = {}) {
    const allowed = this.mutationOrder().filter((key) => !exclude.includes(key));
    if (!allowed.length) return null;

    const weights = allowed.map((key) => {
      const s = this.stats("mutations", key);
      const quality = 0.5 + this.score("mutations", key) * 3;
      const curiosity = 0.4 / Math.sqrt(s.attempts + 1);
      return Math.max(0.1, quality + curiosity);
    });

    const total = weights.reduce((sum, value) => sum + value, 0);
    let ticket = random() * total;
    for (let i = 0; i < allowed.length; i++) {
      ticket -= weights[i];
      if (ticket <= 0) return allowed[i];
    }
    return allowed[allowed.length - 1];
  }

  mutate(base, dimension) {
    if (!base) return null;
    const next = {
      dns: base.dns,
      endpointPrefix: base.endpointPrefix,
      variant: String(base.variant),
      awg: String(base.awg),
    };

    switch (dimension) {
      case "dns":
        next.dns = this.chooseDns({ exclude: [next.dns] });
        break;
      case "endpoint":
        next.endpointPrefix = this.chooseEndpoint({
          exclude: [next.endpointPrefix],
        });
        break;
      case "variant":
        next.variant = this.chooseVariant({ exclude: [next.variant] });
        break;
      case "awg":
        next.awg = this.chooseAwg({ exclude: [next.awg] });
        break;
      default:
        return base;
    }

    return next;
  }

  /**
   * Chooses a whole configuration. It mixes four strategies:
   *   - exploit: reuse the best full combination;
   *   - recombine: combine the best value of every dimension;
   *   - mutate: change exactly one dimension of the previous/best combo,
   *     using the learned order of successful changes;
   *   - explore/independent: try a new route.
   */
  chooseConfig({ avoidCombos = new Set(), previous = null, random = Math.random } = {}) {
    const make = (dns, endpointPrefix, variant, awg, strategy) => ({
      dns,
      endpointPrefix,
      variant: String(variant),
      awg: String(awg),
      comboKey: comboKey({ dns, endpointPrefix, variant, awg }),
      strategy,
    });

    const fresh = (strategy) =>
      make(
        this.chooseDns(),
        this.chooseEndpoint(),
        this.chooseVariant(),
        this.chooseAwg(),
        strategy,
      );

    const exploreRate = Number(this.config.exploreRate ?? 0.15);
    if (random() < exploreRate) return fresh("explore");

    const best = this.bestCombo({ avoid: avoidCombos });
    if (best && random() < 0.5) {
      return make(
        best.dns,
        best.endpointPrefix,
        best.variant,
        best.awg,
        "exploit",
      );
    }

    const bestDns = this.bestDimensionKey(
      "profiles",
      DNS_PROFILES,
      this.blockedDns,
    );
    const bestEndpoint = this.bestDimensionKey("endpoints", ENDPOINT_PREFIXES);
    const bestVariant = this.bestDimensionKey("variants", VARIANTS);
    const bestAwg = this.bestDimensionKey("awgs", AWG_LEVELS);
    if (bestDns && bestEndpoint && bestVariant && bestAwg) {
      const key = comboKey({
        dns: bestDns,
        endpointPrefix: bestEndpoint,
        variant: bestVariant,
        awg: bestAwg,
      });
      if (!avoidCombos.has(key) && random() < 0.5) {
        return make(bestDns, bestEndpoint, bestVariant, bestAwg, "recombine");
      }
    }

    const base =
      previous && previous.dns && previous.endpointPrefix
        ? {
            dns: previous.dns,
            endpointPrefix: previous.endpointPrefix,
            variant: String(previous.variant),
            awg: String(previous.awg),
          }
        : best
          ? {
              dns: best.dns,
              endpointPrefix: best.endpointPrefix,
              variant: best.variant,
              awg: best.awg,
            }
          : null;

    if (base) {
      const tried = [];
      for (let i = 0; i < DIMENSIONS.length; i++) {
        const dimension = this.chooseMutationDimension({
          exclude: tried,
          random,
        });
        if (!dimension) break;
        tried.push(dimension);
        const candidate = this.mutate(base, dimension);
        const key = comboKey(candidate);
        if (key && !avoidCombos.has(key) && key !== comboKey(base)) {
          return make(
            candidate.dns,
            candidate.endpointPrefix,
            candidate.variant,
            candidate.awg,
            `mutate:${dimension}`,
          );
        }
      }
    }

    for (let i = 0; i < 8; i++) {
      const candidate = fresh("independent");
      if (!candidate.comboKey || !avoidCombos.has(candidate.comboKey)) {
        return candidate;
      }
    }
    return fresh("independent");
  }

  recordStart({
    dns,
    endpointPrefix,
    variant,
    awg,
    name,
    tunnelId,
    strategy = null,
  }) {
    const dimensions = [
      ["profiles", dns, DNS_PROFILES],
      ["endpoints", endpointPrefix, ENDPOINT_PREFIXES],
      ["variants", variant == null ? null : String(variant), VARIANTS],
      ["awgs", awg == null ? null : String(awg), AWG_LEVELS],
    ];

    for (const [dimension, key, allowed] of dimensions) {
      if (!key || !allowed.includes(key)) continue;
      const s = this.stats(dimension, key);
      s.attempts += 1;
      s.lastUsedAt = Date.now();
    }

    const key = comboKey({ dns, endpointPrefix, variant, awg });
    if (key) {
      const s = this.stats("combos", key);
      s.attempts += 1;
      s.lastUsedAt = Date.now();
    }

    if (strategy) {
      const s = this.stats("strategies", strategy);
      s.attempts += 1;
      s.lastUsedAt = Date.now();
    }

    if (strategy && strategy.startsWith("mutate:")) {
      const dimension = strategy.slice("mutate:".length);
      if (DIMENSIONS.includes(dimension)) {
        const s = this.stats("mutations", dimension);
        s.attempts += 1;
        s.lastUsedAt = Date.now();
      }
    }

    this.data.tunnels.push({
      name,
      dns: dns ?? null,
      endpointPrefix: endpointPrefix ?? null,
      variant: variant == null ? null : String(variant),
      awg: awg == null ? null : String(awg),
      combo: key,
      strategy: strategy ?? null,
      tunnelId: tunnelId ?? null,
      at: Date.now(),
      outcome: null,
    });
    this.data.tunnels = this.data.tunnels.slice(-200);
    this.save();
  }

  recordStrategyAttempt(strategy) {
    if (!strategy) return null;
    const s = this.stats("strategies", strategy);
    s.attempts += 1;
    s.lastUsedAt = Date.now();
    this.save();
    return s;
  }

  recordStrategyResult(strategy, outcome) {
    if (!strategy) return null;
    const s = this.stats("strategies", strategy);
    applyOutcome(s, outcome);
    s.lastUsedAt = Date.now();
    this.save();
    return s;
  }

  recordResult(name, outcome) {
    const tunnel = [...this.data.tunnels]
      .reverse()
      .find((item) => item.name === name && !item.outcome);
    if (!tunnel) return null;

    tunnel.outcome = outcome;
    tunnel.finishedAt = Date.now();

    const dimensions = [
      ["profiles", tunnel.dns, DNS_PROFILES],
      ["endpoints", tunnel.endpointPrefix, ENDPOINT_PREFIXES],
      ["variants", tunnel.variant, VARIANTS],
      ["awgs", tunnel.awg, AWG_LEVELS],
    ];

    for (const [dimension, key, allowed] of dimensions) {
      if (!key || !allowed.includes(key)) continue;
      applyOutcome(this.stats(dimension, key), outcome);
    }

    const key = tunnel.combo || comboKey(tunnel);
    if (key) {
      const s = this.stats("combos", key);
      applyOutcome(s, outcome);
      s.lastUsedAt = Date.now();
    }

    if (tunnel.strategy) {
      applyOutcome(this.stats("strategies", tunnel.strategy), outcome);
    }

    if (tunnel.strategy && tunnel.strategy.startsWith("mutate:")) {
      const dimension = tunnel.strategy.slice("mutate:".length);
      if (DIMENSIONS.includes(dimension)) {
        const s = this.stats("mutations", dimension);
        applyOutcome(s, outcome);
        s.lastUsedAt = Date.now();
      }
    }

    this.save();
    return tunnel;
  }

  summaryDimension(dimension, candidates, { blocked = new Set() } = {}) {
    return candidates
      .map((key) => {
        const stats = normalizeStats(this.stats(dimension, key));
        return {
          key,
          ...stats,
          score: Number(this.score(dimension, key).toFixed(3)),
          blocked: blocked.has(key),
        };
      })
      .sort((a, b) => b.score - a.score);
  }

  comboSummary({ top = 3 } = {}) {
    const rows = [];
    for (const [key, raw] of Object.entries(this.data.combos)) {
      const parsed = parseComboKey(key);
      if (!parsed || this.blockedDns.has(parsed.dns)) continue;
      const stats = normalizeStats(raw);
      if (stats.attempts <= 0) continue;
      rows.push({
        key,
        dns: parsed.dns,
        endpoint: parsed.endpointPrefix,
        endpointPrefix: parsed.endpointPrefix,
        variant: parsed.variant,
        awg: parsed.awg,
        ...stats,
        score: Number(this.score("combos", key).toFixed(3)),
        label: formatCombo(parsed),
      });
    }

    const byScore = rows
      .slice()
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.successes - a.successes ||
          b.attempts - a.attempts,
      );
    const best = byScore.find((row) => row.successes > 0) ?? null;
    const mostUsed = rows
      .slice()
      .sort(
        (a, b) =>
          b.attempts - a.attempts ||
          b.successes - a.successes ||
          b.score - a.score,
      )
      .slice(0, top);

    return { best, mostUsed, top: byScore.slice(0, top) };
  }

  mutationSummary() {
    const rows = DIMENSIONS.map((key) => {
      const stats = normalizeStats(this.stats("mutations", key));
      return {
        key,
        label: DIMENSION_LABELS[key],
        ...stats,
        score: Number(this.score("mutations", key).toFixed(3)),
      };
    });
    const order = this.mutationOrder();
    const byKey = new Map(rows.map((row) => [row.key, row]));
    const ordered = order.map((key) => byKey.get(key));
    const tested = ordered.filter((row) => row.attempts > 0);

    return {
      order,
      label: order.map((key) => DIMENSION_LABELS[key]).join(" → "),
      rows: ordered,
      mostUsed: tested
        .slice()
        .sort(
          (a, b) =>
            b.attempts - a.attempts ||
            b.successes - a.successes ||
            b.score - a.score,
        )
        .slice(0, 3),
    };
  }

  snapshot({ top = 3 } = {}) {
    const build = (dimension, candidates, blocked = new Set()) => {
      const rows = this.summaryDimension(dimension, candidates, { blocked });
      const used = rows.filter((row) => row.attempts > 0);
      const best =
        rows.find(
          (row) => row.attempts > 0 && row.successes > 0 && !row.blocked,
        ) || null;
      const mostUsed = used
        .slice()
        .sort(
          (a, b) =>
            b.attempts - a.attempts ||
            b.successes - a.successes ||
            b.score - a.score,
        )
        .slice(0, top);
      return {
        best,
        mostUsed,
      };
    };

    return {
      dns: build("profiles", DNS_PROFILES, this.blockedDns),
      endpoint: build("endpoints", ENDPOINT_PREFIXES),
      variant: build("variants", VARIANTS),
      awg: build("awgs", AWG_LEVELS),
      combo: this.comboSummary({ top }),
      order: this.mutationSummary(),
      updatedAt: this.data.updatedAt,
    };
  }

  summary() {
    const profiles = this.summaryDimension("profiles", DNS_PROFILES, {
      blocked: this.blockedDns,
    });
    const endpoints = this.summaryDimension("endpoints", ENDPOINT_PREFIXES);
    const variants = this.summaryDimension("variants", VARIANTS);
    const awgs = this.summaryDimension("awgs", AWG_LEVELS);

    const bestOf = (rows) =>
      rows.find((row) => row.attempts > 0 && row.successes > 0 && !row.blocked)
        ?.key ?? null;

    const combo = this.comboSummary();
    const order = this.mutationSummary();

    return {
      best: bestOf(profiles),
      bestEndpoint: bestOf(endpoints),
      bestVariant: bestOf(variants),
      bestAwg: bestOf(awgs),
      bestCombo: combo.best,
      combo: combo.best,
      order: order.label,
      mutationOrder: order.rows,
      profiles,
      endpoints,
      variants,
      awgs,
      quarantined: {
        endpoints: this.quarantinedKeys("endpoints"),
        profiles: this.quarantinedKeys("profiles"),
      },
    };
  }
}
