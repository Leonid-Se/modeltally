// ModelTally GUI part (Psychoscript window half, OpenCode Desktop
// 2.6.1+). A composer pill showing the gate's remaining quota bounds.
// Data comes only from the server part's indicator RPC; this half
// never fetches /usage, never reads keys or files, and never changes a
// gate decision or action. CommonJS only.

const plugin = require("@opencode/plugin");
// `ui` is the "@rune/ui" module (default export), not a global and not
// part of "@opencode/plugin". Absent on hosts without the 2.6.4 SDK.
let ui;
try { ui = require("@rune/ui"); } catch { ui = undefined; }

const SCALE = 1_000_000;
const TEN_PERCENT = 10_000_000;
const CLOCK_TICK_SECONDS = 1;
const HEADLINE_KEYS = ["rolling", "weekly", "monthly"];
// The collapsed capsule is narrow: only the two short windows fit; the
// monthly window stays in the menu.
const CAPSULE_KEYS = ["rolling", "weekly"];
// Below this, waiting for the reset is cheaper than switching away.
const HINT_RESET_SOON_MS = 15 * 60_000;

function shortLabel(key) {
  if (key === "rolling") return "5h";
  if (key === "weekly") return "w";
  if (key === "monthly") return "m";
  return key;
}

// Upper-bound display: whole percents unless the bound carries
// sub-percent precision below 10% (owner's format rule). Rounding is
// always up so the "≤" claim stays true.
function formatBound(boundScaled) {
  const b = Number(boundScaled);
  if (!Number.isFinite(b) || b < 0) return "?";
  const whole = b % SCALE === 0;
  if (!whole && b < TEN_PERCENT) {
    const tenths = Math.ceil(b / 100_000);
    if (tenths < 100) return `${Math.floor(tenths / 10)}.${tenths % 10}%`;
  }
  return `${Math.ceil(b / SCALE)}%`;
}

// Local date and time of a reset, minute precision: the owner needs the
// instant, not just the day.
function formatReset(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ComposerPillView colours only the icon, never arbitrary label text.
// A second coloured glyph next to the icon read as a contradiction, so
// the mode is carried by the icon's tone plus a short plain token;
// the full word stays in `title`.
function modeToken(mode) {
  if (mode === "warn") return "warn";
  if (mode === "block") return "block";
  if (mode === "off") return "off";
  return "obs";
}

const WINDOW_STATES = ["usable", "fresh_no_reset", "blind", "absent"];
const MAX_TIME = 8_640_000_000_000_000;
const isTime = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_TIME;
const validThresholds = (t) =>
  t !== null && typeof t === "object" && !Array.isArray(t) &&
  typeof t.warnRemainingPercent === "number" && typeof t.blockRemainingPercent === "number" &&
  t.blockRemainingPercent >= 0 && t.blockRemainingPercent < t.warnRemainingPercent &&
  t.warnRemainingPercent <= 100 &&
  Object.keys(t).every((k) => k === "warnRemainingPercent" || k === "blockRemainingPercent");

// Strict mirror of the wire contract: a malformed answer must be treated as
// unknown, never reach rendering with missing fields (that used to throw and
// make the pill disappear). Closed shapes, same as the contract.
function isState(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value) || value.v !== 1) return false;
  const allowedStateKeys = new Set([
    "v", "source", "mode", "inert", "decision", "action", "reason", "partialBlind",
    "windows", "tightestWindow", "thresholds", "observedAtMs", "staleAgeMs", "ttlMs",
    "hardStaleMs", "publishedAtMs",
  ]);
  if (!Object.keys(value).every((k) => allowedStateKeys.has(k))) return false;
  if (value.source !== "gate" && value.source !== "host-limits") return false;
  if (!["warn", "block", "observe", "off"].includes(value.mode)) return false;
  if (value.inert !== undefined && !(typeof value.inert === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value.inert))) return false;
  if (!["allow", "warn", "block"].includes(value.decision)) return false;
  if (!["allow", "warn", "block", "observe"].includes(value.action)) return false;
  if (typeof value.reason !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(value.reason)) return false;
  if (typeof value.partialBlind !== "boolean") return false;
  if (value.tightestWindow !== undefined &&
      (typeof value.tightestWindow !== "string" || value.tightestWindow.trim() === "")) return false;
  if (!validThresholds(value.thresholds)) return false;
  if (value.observedAtMs !== undefined && !isTime(value.observedAtMs)) return false;
  if (value.staleAgeMs !== undefined && !isTime(value.staleAgeMs)) return false;
  if (!isTime(value.publishedAtMs)) return false;
  if (typeof value.ttlMs !== "number" || !Number.isFinite(value.ttlMs) || value.ttlMs <= 0) return false;
  if (typeof value.hardStaleMs !== "number" || !Number.isFinite(value.hardStaleMs) || value.hardStaleMs < value.ttlMs) return false;
  if (!Array.isArray(value.windows) || value.windows.length > 64) return false;
  const keys = new Set();
  const allowedWindowKeys = new Set(["key", "state", "remainingBoundScaled", "resetsAtMs"]);
  for (const w of value.windows) {
    if (w === null || typeof w !== "object" || Array.isArray(w)) return false;
    if (!Object.keys(w).every((k) => allowedWindowKeys.has(k))) return false;
    if (typeof w.key !== "string" || w.key.length === 0 || w.key.length > 64 || keys.has(w.key)) return false;
    keys.add(w.key);
    if (!WINDOW_STATES.includes(w.state)) return false;
    if (w.resetsAtMs !== undefined && !isTime(w.resetsAtMs)) return false;
    if (w.state === "usable" && w.resetsAtMs === undefined) return false;
    if (w.state === "fresh_no_reset" && w.resetsAtMs !== undefined) return false;
    if (w.state === "usable" || w.state === "fresh_no_reset") {
      if (typeof w.remainingBoundScaled !== "string" ||
          !/^(?:0|[1-9]\d{0,8})$/.test(w.remainingBoundScaled) ||
          Number(w.remainingBoundScaled) > 100_000_000) return false;
    } else if (w.remainingBoundScaled !== undefined) return false;
  }
  return true;
}

// Same host contract as the server half: 2.6.1 or newer within major 2
// (a later major is newer, an earlier one is not).
function supportedHostVersion(version) {
  const parse = (v) => String(v).split(".").map((part) => Number.parseInt(part, 10) || 0);
  const [maxMajor = 0, maxMinor = 0, maxPatch = 0] = parse("2.6.1");
  const [major = 0, minor = 0, patch = 0] = parse(version);
  if (major !== maxMajor) return major > maxMajor;
  if (minor !== maxMinor) return minor > maxMinor;
  return patch >= maxPatch;
}

module.exports = plugin.defineWindow((ctx) => {
  const raw = ctx.options || {};
  // The window half must also stay inert on an unsupported host; an
  // unavailable version is not proof of incompatibility, so it proceeds.
  try {
    const hostVersion = String(ctx.GetService("App").Version ?? "");
    if (hostVersion !== "" && !supportedHostVersion(hostVersion)) return;
  } catch { /* older host without the App service */ }
  // `off` is the kill switch: no observer, no pill.
  if (raw.mode === "off") return;
  if (raw.observationEnabled === true) {
    try {
      const server = ctx.GetService("Server");
      const id = () => Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
      const launchId = id();
      const runId = id();
      let disposed = false;
      let launchSucceeded = false;
      let closePending = false;
      let queue = Promise.resolve();
      const send = (method, payload) => {
        queue = queue.then(async () => {
          try { await server.RpcAsync("modeltally-observer", method, payload); } catch { /* fail open */ }
        });
      };
      // Close is only meaningful after a committed launch: sending it while
      // launch is in flight would be rejected as uncovered and then lost.
      const sendClose = () => {
        try {
          Promise.resolve(server.RpcAsync("modeltally-observer", "close", {
            input: { launchId, atMs: Date.now() },
          })).catch(() => {});
        } catch { /* observer is independent of the indicator */ }
      };
      const onLaunchSuccess = () => {
        launchSucceeded = true;
        if (closePending) sendClose();
      };
      // A launch can lose the lease to a previous plugin instance for
      // up to its TTL: retry a few times instead of losing the launch.
      const launchWithRetry = (attempt) => {
        if (disposed) return;
        queue = queue.then(async () => {
          try {
            const res = await server.RpcAsync("modeltally-observer", "launch", {
              input: { runId, launchId, anchor: "window", atMs: Date.now() },
            });
            // Require an explicit success: an ambiguous/empty answer is
            // not proof that the launch was committed.
            const ok = res && res.json ? res.json.ok !== false : false;
            if (ok) onLaunchSuccess();
            else if (attempt < 6) task.delay(30, () => launchWithRetry(attempt + 1));
          } catch {
            if (attempt < 6) task.delay(30, () => launchWithRetry(attempt + 1));
          }
        });
      };
      launchWithRetry(0);
      const heartbeat = () => {
        if (disposed) return;
        task.delay(60, () => {
          if (disposed) return;
          send("heartbeat", { input: { launchId, atMs: Date.now() } });
          heartbeat();
        });
      };
      heartbeat();
      ctx.Disposing.Connect(() => {
        if (disposed) return;
        disposed = true;
        closePending = true;
        // Close must not wait behind a queued heartbeat: the window can
        // be gone before the queue drains. Send it now even without a
        // confirmed launch (covers a committed launch whose response was
        // lost; an uncovered close is rejected harmlessly), and again
        // from onLaunchSuccess if the launch commits later.
        sendClose();
      });
    } catch { /* observer is independent of the indicator */ }
  }
  if (raw.indicatorStyle === "off") return;
  const pollRaw = typeof raw.indicatorPollSeconds === "number" ? raw.indicatorPollSeconds : 30;
  const pollSeconds = pollRaw >= 10 && pollRaw <= 600 ? pollRaw : 30;

  const Server = ctx.GetService("Server");
  // Whether the model in the composer costs anything (host catalog).
  // Unknown is kept as undefined: never promise a cheaper switch.
  const hostModelPaid = () => {
    try {
      const composer = ctx.GetService("Composer");
      const current = composer && typeof composer.Model === "function" ? composer.Model() : null;
      if (current === null || current === undefined) return undefined;
      const models = ctx.GetService("Models");
      const info = models && typeof models.Get === "function"
        ? models.Get(current.providerID, current.modelID)
        : undefined;
      return info && typeof info.paid === "boolean" ? info.paid : undefined;
    } catch {
      return undefined;
    }
  };
  const changed = ctx.CreateSignal();
  const clock = ctx.CreateSignal();

  let state = null;
  let answered = false;
  let inFlight = false;
  let stopped = false;

  const apply = (next) => {
    if (stopped || !isState(next)) return;
    // An older RPC answer never overwrites a newer one.
    if (answered && state !== null && next.publishedAtMs < state.publishedAtMs) return;
    state = next;
    answered = true;
    changed.Fire();
  };

  const hasRpc = typeof Server.RpcAsync === "function";
  const hasRequest = typeof Server.RequestAsync === "function";
  let lastStatus = "";
  const refresh = async () => {
    if (inFlight || stopped) return;
    inFlight = true;
    try {
      // The RPC wire contract takes the payload under `input`.
      // RequestAsync is the documented generic path; RpcAsync is the
      // typed shortcut kept as a fallback.
      let res;
      if (hasRequest) {
        res = await Server.RequestAsync("POST", "/api/rpc/modeltally-indicator/getIndicator", { input: {} });
      } else if (hasRpc) {
        res = await Server.RpcAsync("modeltally-indicator", "getIndicator", { input: {} });
      } else {
        lastStatus = "no-rpc";
        return;
      }
      lastStatus = res && res.ok ? "ok" : res ? `http-${res.status}` : "no-response";
      const json = res && res.json ? res.json : undefined;
      const payload = json && json.output ? json.output : json;
      if (payload) apply(payload);
    } catch {
      // Collection errors never change the gate; the short status
      // word below is the only thing shown (no error text, no paths).
      lastStatus = "error";
    } finally {
      inFlight = false;
    }
  };

  const schedulePoll = () => {
    if (stopped) return;
    task.delay(pollSeconds, () => {
      refresh();
      schedulePoll();
    });
  };
  const scheduleClock = () => {
    if (stopped) return;
    task.delay(CLOCK_TICK_SECONDS, () => {
      clock.Fire();
      scheduleClock();
    });
  };
  refresh();
  schedulePoll();
  scheduleClock();

  ctx.Disposing.Connect(() => {
    stopped = true;
  });

  // One colour signal on the collapsed pill: the icon carries quota
  // SEVERITY; the plain token next to it carries the MODE. A grey icon in
  // observe looked dead, and a second coloured mode badge contradicted it.
  const toneFor = (windows, tightest) => {
    if (state === null || state.source === "host-limits" || tightest === undefined) {
      return undefined;
    }
    const bound = Number(tightest.remainingBoundScaled);
    const thresholds = state.thresholds || {};
    const warn = Number(thresholds.warnRemainingPercent);
    const block = Number(thresholds.blockRemainingPercent);
    if (state.action === "block") return "danger";
    if (state.action === "warn") return "warning";
    if (state.action === "observe") {
      return state.decision === "allow" ? "success" : "warning";
    }
    if (Number.isFinite(block) && bound <= block * SCALE) return "danger";
    if (Number.isFinite(warn) && bound <= warn * SCALE) return "warning";
    return "success";
  };

  // The menu always has content: every known window with its reset date
  // and time, or a single status row while there is no answer yet. An
  // empty menu on click told the owner nothing.
  const menuRows = () => {
    const windows =
      answered && state !== null && Array.isArray(state.windows) ? state.windows : [];
    const now = Date.now();
    const observed = state !== null ? state.observedAtMs : undefined;
    const ageMs = observed === undefined ? undefined : now - observed;
    const hardDead =
      state !== null && ageMs !== undefined &&
      Number.isFinite(state.hardStaleMs) && ageMs > state.hardStaleMs;
    const thresholds = state !== null ? state.thresholds || {} : {};
    const block = Number(thresholds.blockRemainingPercent);
    const warn = Number(thresholds.warnRemainingPercent);
    const toneOf = (w, expired) => {
      // Host limits are explicitly unjudged: no severity claim.
      if (state !== null && state.source === "host-limits") return undefined;
      // Staleness is a data-quality notice (hint row), not a reason to
      // repaint every window the same colour.
      if (expired || w.remainingBoundScaled === undefined) return "warning";
      const percent = Number(w.remainingBoundScaled) / SCALE;
      // Colour is SEVERITY (how little is left); the mode token says what
      // the plugin will do about it. A red 1% row in observe is not a
      // promise to block.
      if (Number.isFinite(block) && percent <= block) return "danger";
      if (Number.isFinite(warn) && percent <= warn) return "warning";
      return "success";
    };
    // Advisory strategy (design 19.12): data integrity first, then one of
    // three stateless strategies chosen deterministically:
    //   Stretch (paid, constrained, reset not near) - economy;
    //   Coast (reset near, or a free model) - momentum, don't churn;
    //   Steady (healthy, or price unknown) - stay factual.
    // It never names, ranks or selects a model and performs no action.
    const hintOf = () => {
      if (state === null || !answered) return undefined;
      if (hardDead) return { detail: "Quota data is stale", tone: "warning" };
      if (state.partialBlind === true) {
        return { detail: "Some quota windows missing", tone: "warning" };
      }
      if (ageMs !== undefined && Number.isFinite(state.ttlMs) && ageMs >= state.ttlMs) {
        return { detail: "Quota data may be stale", tone: "warning" };
      }
      const live = windows.filter(
        (w) => w && w.remainingBoundScaled !== undefined &&
          (w.resetsAtMs === undefined || w.resetsAtMs > now),
      );
      if (live.length === 0) return { detail: "No usable quota data", tone: "warning" };
      const warnScaled = Number.isFinite(warn) ? warn * SCALE : undefined;
      const blockScaled = Number.isFinite(block) ? block * SCALE : undefined;
      const constrained = warnScaled === undefined
        ? []
        : live.filter((w) => Number(w.remainingBoundScaled) <= warnScaled);
      if (constrained.length === 0) return undefined; // Steady, healthy: no noise
      const severe = blockScaled === undefined
        ? []
        : live.filter((w) => Number(w.remainingBoundScaled) <= blockScaled);
      const tier = severe.length > 0 ? severe : constrained;
      const severity = severe.length > 0 ? "block" : "warn";
      const order = (k) => {
        const i = HEADLINE_KEYS.indexOf(k);
        return i < 0 ? HEADLINE_KEYS.length : i;
      };
      // Driver: farthest reset first (missing = farthest), then lowest
      // bound, then the stable window order.
      const driver = [...tier].sort((a, b) =>
        (b.resetsAtMs ?? Number.MAX_SAFE_INTEGER) - (a.resetsAtMs ?? Number.MAX_SAFE_INTEGER) ||
        Number(a.remainingBoundScaled) - Number(b.remainingBoundScaled) ||
        order(a.key) - order(b.key))[0];
      const key = shortLabel(driver.key);
      const resetSoon = tier.every(
        (w) => w.resetsAtMs !== undefined && w.resetsAtMs - now <= HINT_RESET_SOON_MS,
      );
      const tone = severity === "block" && state.source === "gate" && state.mode === "block"
        ? "danger"
        : "warning";
      if (resetSoon) return { detail: `${key}: resets soon, wait`, tone: "warning" };
      const paid = hostModelPaid();
      if (paid === false) {
        return {
          detail: severity === "block" ? `${key}: free - wrap up or wait` : `${key}: free model, quota low`,
          tone,
        };
      }
      if (paid === true) {
        return {
          detail: severity === "block" ? `${key}: switch or wrap up` : `${key}: use sparingly`,
          tone,
        };
      }
      return {
        detail: severity === "block" ? `${key}: wrap up or wait reset` : `${key}: go easy until reset`,
        tone,
      };
    };
    const rows = windows.filter(Boolean).map((w) => {
      const expired = w.resetsAtMs !== undefined && w.resetsAtMs <= now;
      // Same TTL rule as the pill's own suffix, for every window state.
      const stale =
        hardDead ||
        (ageMs !== undefined && Number.isFinite(state.ttlMs) && ageMs >= state.ttlMs);
      // The reset date/time goes in the wide label column: the muted
      // detail column truncates it. The key is padded so the dot and
      // the dates line up across rows.
      const reset = w.resetsAtMs !== undefined ? formatReset(w.resetsAtMs) : undefined;
      const label =
        reset !== undefined
          ? `${shortLabel(w.key).padEnd(2)} · ${reset}`
          : shortLabel(w.key);
      // A value past its reset (or from a hard-stale snapshot) is never
      // shown as if it were current.
      const detail = expired
        ? "expired"
        : (w.remainingBoundScaled !== undefined ? `≤${formatBound(w.remainingBoundScaled)}` : "?") +
          (w.state !== undefined && w.state !== "usable" ? ` · ${w.state}` : "");
      return { id: String(w.key), label, icon: "clock", tone: toneOf(w, expired), detail };
    });
    const hint = hintOf();
    if (hint !== undefined) {
      // The wide label column carries the text; the muted detail column
      // truncates it (the owner could not read the advice).
      rows.unshift({ id: "hint", label: `Hint · ${hint.detail}`, icon: "clock", tone: hint.tone });
    }
    if (rows.length > 0) return rows;
    return [{
      id: "status",
      label: "quota",
      icon: "clock",
      detail:
        !hasRpc && !hasRequest
          ? "RPC unavailable"
          : lastStatus === ""
            ? "waiting for an answer"
            : lastStatus,
    }];
  };

  const viewNow = () => {
    void changed.Version();
    void clock.Version();
    // Always visible: before any answer (or after a failure) the pill
    // shows the explicit unknown text plus a short stage word instead
    // of disappearing (no payload, path or error text).
    if (!answered || state === null) {
      const label =
        !hasRpc && !hasRequest ? "quota no-rpc" : lastStatus === "" ? "quota ?" : `quota ${lastStatus}`;
      return { label, icon: "clock", rows: menuRows() };
    }
    // A server-reported off mode has no pill either.
    if (state.mode === "off") return undefined;
    const now = Date.now();
    const observed = state.observedAtMs;
    const ageMs = observed === undefined ? undefined : now - observed;
    const hardDead =
      ageMs !== undefined && Number.isFinite(state.hardStaleMs) && ageMs > state.hardStaleMs;
    if (hardDead) return { label: "quota ?", icon: "clock", rows: menuRows() };

    const live = (state.windows || []).filter(
      (w) =>
        w && (w.state === "usable" || w.state === "fresh_no_reset") &&
        w.remainingBoundScaled !== undefined &&
        (w.resetsAtMs === undefined || w.resetsAtMs > now) &&
        !(w.state === "fresh_no_reset" && ageMs !== undefined && ageMs >= state.ttlMs),
    );
    if (live.length === 0) return { label: "quota ?", icon: "clock", rows: menuRows() };

    const rows = menuRows();

    const tightest = live.reduce((a, b) =>
      Number(b.remainingBoundScaled) < Number(a.remainingBoundScaled) ? b : a,
    );
    const order = (k) => {
      const i = CAPSULE_KEYS.indexOf(k);
      return i < 0 ? CAPSULE_KEYS.length : i;
    };
    const capsule = live.filter((w) => CAPSULE_KEYS.indexOf(w.key) >= 0);
    const headline = (capsule.length > 0 ? capsule : [tightest])
      .sort((a, b) => order(a.key) - order(b.key))
      .map((w) => `${shortLabel(w.key)}≤${formatBound(w.remainingBoundScaled)}`)
      .join(" · ");
    const partial = state.partialBlind === true;
    const stale = ageMs !== undefined && Number.isFinite(state.ttlMs) && ageMs >= state.ttlMs;
    const suffix = partial ? " · partial" : stale ? " · stale" : "";
    const mode = state.mode ?? "observe";
    const quotaLabel =
      headline !== ""
        ? `${state.source === "host-limits" ? "host " : ""}${headline}${suffix}`
        : `${shortLabel(tightest.key)}≤${formatBound(tightest.remainingBoundScaled)}${suffix}`;
    const label = `${modeToken(mode)} · ${quotaLabel}`;
    const tone = toneFor(live, tightest);
    return {
      label,
      title: `${mode} · ${quotaLabel}`,
      icon: "clock",
      ...(tone !== undefined ? { tone } : {}),
      ...(rows.length > 0 ? { rows } : {}),
    };
  };

  // 2.6.4 custom popover: all text stays grey (text-base/text-weak); colour
  // is used only on the leading severity icon. `rows` remains for hosts
  // that do not know renderMenu (2.6.1-2.6.3).
  const toneColor = (tone) =>
    tone === "danger" ? "status-danger"
      : tone === "warning" ? "status-warning"
        : tone === "success" ? "status-success"
          : "text-weak";
  const renderMenu = () => {
    if (ui === undefined) return undefined;
    const rows = menuRows();
    // Vertical budget is small: no header, tight gaps, one line per window.
    const children = [];
    for (const row of rows) {
      if (row.id === "hint" || row.id === "status") {
        children.push(ui.row({ gap: 4, align: "start" }, [
          ui.icon("clock", { color: toneColor(row.tone), size: 12 }),
          ui.text(row.label, { color: "text-base", size: 12, wrap: true }),
        ]));
        continue;
      }
      const [windowKey, ...resetParts] = String(row.label).split(" · ");
      const reset = resetParts.join(" · ");
      children.push(ui.row({ gap: 4, align: "center" }, [
        ui.icon("clock", { color: toneColor(row.tone), size: 12 }),
        ui.text(windowKey ?? "", { color: "text-base", size: 12 }),
        ui.text(String(row.detail ?? ""), { color: "text-base", size: 12 }),
        ui.spacer({}),
        ...(reset !== "" ? [ui.text(reset, { color: "text-weak", size: 12 })] : []),
      ]));
    }
    return ui.col({ gap: 2 }, children);
  };

  ctx.AddComposerPill({
    id: "quota",
    order: 10,
    show: viewNow,
    renderMenu,
  });
});
