function readPositiveNumberEnv(key, fallback) {
  const value = process.env[key];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function createPinAttemptGuard(prefix = 'APP_PIN', defaults = {}) {
  const setting = (key, fallback) => readPositiveNumberEnv(`${prefix}_${key}`, fallback);
  const perMinuteLimit = setting('RATE_LIMIT_PER_MIN', defaults.minute ?? 12);
  const burstLimit = setting('RATE_LIMIT_BURST', defaults.burst ?? 4);
  const burstWindowMs = setting('RATE_LIMIT_BURST_WINDOW_MS', 10_000);
  const lockThreshold = setting('LOCK_THRESHOLD', 6);
  const baseLockMs = setting('LOCK_BASE_MS', 120_000);
  const maxLockMs = setting('LOCK_MAX_MS', 1_800_000);
  const maxTrackedIps = Math.max(1, Math.floor(setting('MAX_TRACKED_IPS', 10_000)));
  const stateByIp = new Map();
  let nextCleanupAt = 0;

  const prune = (state, now) => {
    state.attempts = state.attempts.filter((ts) => now - ts <= 60_000);
    state.failures = state.failures.filter((ts) => now - ts <= 15 * 60_000);
  };

  const evictOldestState = () => {
    let oldestIp = null;
    let oldestSeenAt = Infinity;
    for (const [ip, state] of stateByIp.entries()) {
      if (state.lastSeenAt < oldestSeenAt) {
        oldestIp = ip;
        oldestSeenAt = state.lastSeenAt;
      }
    }
    if (oldestIp !== null) stateByIp.delete(oldestIp);
  };

  const getState = (ip, now) => {
    if (!stateByIp.has(ip)) {
      if (stateByIp.size >= maxTrackedIps) evictOldestState();
      stateByIp.set(ip, {
        attempts: [],
        failures: [],
        lockUntil: 0,
        lockLevel: 0,
        lastSeenAt: now,
      });
    }
    return stateByIp.get(ip);
  };

  const cleanup = (now) => {
    if (now < nextCleanupAt) return;
    for (const [ip, state] of stateByIp.entries()) {
      prune(state, now);
      const stale = now - state.lastSeenAt > 24 * 60 * 60 * 1000;
      if (stale && state.lockUntil <= now && state.attempts.length === 0 && state.failures.length === 0) {
        stateByIp.delete(ip);
      }
    }
    nextCleanupAt = now + 60_000;
  };

  const beforeVerify = (ip) => {
    const now = Date.now();
    cleanup(now);
    const state = getState(ip, now);
    prune(state, now);
    state.lastSeenAt = now;
    if (state.lockUntil > now) {
      return {
        allowed: false,
        reason: 'LOCKOUT',
        retryAfterSeconds: Math.max(1, Math.ceil((state.lockUntil - now) / 1000)),
      };
    }
    if (state.attempts.length <= perMinuteLimit) state.attempts.push(now);
    const burstCount = state.attempts.filter((ts) => now - ts <= burstWindowMs).length;
    if (state.attempts.length > perMinuteLimit || burstCount > burstLimit) {
      return {
        allowed: false,
        reason: 'RATE_LIMIT',
        retryAfterSeconds: Math.max(1, Math.ceil(burstWindowMs / 1000)),
      };
    }
    return { allowed: true };
  };

  const onFailure = (ip) => {
    const now = Date.now();
    const state = getState(ip, now);
    prune(state, now);
    state.lastSeenAt = now;
    state.failures.push(now);
    if (state.failures.length >= lockThreshold) {
      const lockMs = Math.min(baseLockMs * Math.max(1, 2 ** state.lockLevel), maxLockMs);
      state.lockUntil = now + lockMs;
      state.lockLevel += 1;
      state.failures = [];
      return { lockApplied: true, lockMs };
    }
    return { lockApplied: false, lockMs: 0 };
  };

  const onSuccess = (ip) => {
    const now = Date.now();
    const state = getState(ip, now);
    state.failures = [];
    state.lockLevel = 0;
    state.lockUntil = 0;
    state.lastSeenAt = now;
  };

  return { beforeVerify, onFailure, onSuccess };
}

export function createSecurityAudit({ webhooks = true, failureType = 'PIN_FAIL_THRESHOLD' } = {}) {
  const webhookUrl = webhooks ? process.env.SECURITY_WEBHOOK_URL || '' : '';
  const alertThreshold = readPositiveNumberEnv('SECURITY_ALERT_AUTH_FAIL_THRESHOLD',
    readPositiveNumberEnv('SECURITY_ALERT_PIN_FAIL_THRESHOLD', 20));
  const alertWindowMs = readPositiveNumberEnv('SECURITY_ALERT_AUTH_FAIL_WINDOW_MS',
    readPositiveNumberEnv('SECURITY_ALERT_PIN_FAIL_WINDOW_MS', 10 * 60 * 1000));
  const alertCooldownMs = readPositiveNumberEnv('SECURITY_ALERT_COOLDOWN_MS', 15 * 60 * 1000);
  const maxTrackedIps = Math.max(1, Math.floor(readPositiveNumberEnv('APP_PIN_MAX_TRACKED_IPS', 10_000)));
  const failureByIp = new Map();
  let nextCleanupAt = 0;

  const log = (event, payload = {}, level = 'warn') => {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      channel: 'security',
      event,
      ...payload,
    });
    if (level === 'error') console.error(line);
    else if (level === 'info') console.log(line);
    else console.warn(line);
  };

  const sendWebhook = async (payload) => {
    if (!webhookUrl) return;
    try {
      const destination = new URL(webhookUrl);
      if (destination.protocol !== 'https:' || destination.username || destination.password) {
        throw new Error('Invalid webhook destination');
      }
      const response = await fetch(destination, {
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      await response.body?.cancel();
      if (!response.ok) log('SECURITY_ALERT_SEND_FAILED', { status: response.status }, 'error');
    } catch {
      log('SECURITY_ALERT_SEND_FAILED', {}, 'error');
    }
  };

  const trackFailure = (ip, payload = {}) => {
    const now = Date.now();
    if (now >= nextCleanupAt) {
      for (const [trackedIp, trackedState] of failureByIp.entries()) {
        trackedState.timestamps = trackedState.timestamps.filter((ts) => now - ts <= alertWindowMs);
        if (trackedState.timestamps.length === 0 && now - trackedState.lastSeenAt > alertCooldownMs) {
          failureByIp.delete(trackedIp);
        }
      }
      nextCleanupAt = now + 60_000;
    }
    if (!failureByIp.has(ip) && failureByIp.size >= maxTrackedIps) {
      let oldestIp = null;
      let oldestSeenAt = Infinity;
      for (const [trackedIp, trackedState] of failureByIp.entries()) {
        if (trackedState.lastSeenAt < oldestSeenAt) {
          oldestIp = trackedIp;
          oldestSeenAt = trackedState.lastSeenAt;
        }
      }
      if (oldestIp !== null) failureByIp.delete(oldestIp);
    }
    const state = failureByIp.get(ip) || { timestamps: [], lastAlertAt: 0, lastSeenAt: now };
    state.timestamps = state.timestamps.filter((ts) => now - ts <= alertWindowMs);
    state.timestamps.push(now);
    state.lastSeenAt = now;
    failureByIp.set(ip, state);
    if (state.timestamps.length < alertThreshold) return;
    if (now - state.lastAlertAt < alertCooldownMs) return;
    state.lastAlertAt = now;
    const alertPayload = {
      severity: 'high',
      type: failureType,
      ip,
      count: state.timestamps.length,
      windowMs: alertWindowMs,
      ...payload,
    };
    log(failureType, alertPayload, 'error');
    void sendWebhook(alertPayload);
  };

  return { log, trackFailure };
}
