import { refreshCodex, refreshOtherProviders } from './providers.js';

const DEFAULTS = { codex: 5 * 60_000, other: 15 * 60_000 };
const RETRIES = [60_000, 2 * 60_000, 5 * 60_000];

export function createScheduler(db, env, {
  now = () => new Date(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  codexRefresh = refreshCodex,
  otherRefresh = refreshOtherProviders,
  onRefresh = () => {},
} = {}) {
  let stopping = false;
  const groups = {
    codex: { interval: DEFAULTS.codex, refresh: codexRefresh, retryIndex: 0, timer: null, active: null },
    other: { interval: DEFAULTS.other, refresh: otherRefresh, timer: null, active: null },
  };

  function schedule(name, retryable) {
    const group = groups[name];
    if (stopping) return;
    let delay = group.interval;
    if (name === 'codex' && (retryable || group.retryIndex > 0)) {
      // A manual check can start or end a retry sequence between scheduled runs.
      if (group.timer !== null) clearTimer(group.timer);
      if (retryable) delay = RETRIES[group.retryIndex] ?? group.interval;
      group.retryIndex = retryable ? Math.min(group.retryIndex + 1, RETRIES.length) : 0;
    } else if (group.timer !== null) return;
    group.timer = setTimer(() => {
      group.timer = null;
      run(name);
    }, delay);
    group.timer?.unref?.();
  }

  function run(name) {
    const group = groups[name];
    if (group.active) return group.active;
    if (stopping) return Promise.resolve();
    group.active = Promise.resolve()
      .then(() => group.refresh(db, env, now()))
      .catch(() => null)
      .then((result) => {
        schedule(name, result?.retryable);
        onRefresh();
      })
      .finally(() => { group.active = null; });
    return group.active;
  }

  return {
    start() {
      run('codex');
      run('other');
    },
    refresh() {
      if (stopping) return Promise.resolve();
      return Promise.all([run('codex'), run('other')]);
    },
    async stop() {
      if (stopping) return;
      stopping = true;
      for (const group of Object.values(groups)) {
        if (group.timer !== null) clearTimer(group.timer);
        group.timer = null;
      }
      await Promise.allSettled(Object.values(groups).map((group) => group.active).filter(Boolean));
    },
  };
}
