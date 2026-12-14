import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore, providerData } from '../src/store.js';
import { refreshCodex, resolveCodexPath } from '../src/providers.js';

const auto = { CODEX_PATH: 'auto', SystemRoot: 'C:\\Windows' };
const location = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_2.0.0.0_x64__2p2nqsd0c76g0';
const limits = { rateLimitsByLimitId: { codex: { limitName: 'Codex', primary: { usedPercent: 18 } } } };
const activity = { dailyUsageBuckets: [] };
async function update(env, outcome = { limits, activity }, stdout = '') {
  const db = openStore(':memory:');
  let requestedCommand;
  const result = await refreshCodex(db, env, new Date('2026-12-15T12:00:00Z'), {
    run: async () => ({ stdout }),
    readUsage: async (command) => {
      requestedCommand = command;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  const status = providerData(db, 'chatgpt');
  db.close();
  return { result, status, requestedCommand };
}

test('auto resolves the current package install and appends the supported CLI path', async () => {
  let invocation;
  const path = await resolveCodexPath(auto, async (...args) => {
    invocation = args;
    return { stdout: `${location}\r\n` };
  });
  assert.equal(path, 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_2.0.0.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe');
  assert.equal(invocation[0], 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.equal(invocation[1][0], '-NoProfile');
  assert.equal(invocation[2].timeout, 12_000);
  const upgraded = location.replace('2.0.0.0', '2.1.0.0');
  const next = await update(auto, undefined, upgraded);
  assert.equal(next.requestedCommand, `${upgraded}\\app\\resources\\codex.exe`);
  assert.equal(next.status.snapshots.windows[0].remainingPercent, 82);
  const missing = await update(auto);
  assert.equal(missing.requestedCommand, undefined);
  assert.equal(missing.result.retryable, false);
  assert.match(missing.status.message, /не установлено/);
});

test('auto rejects relative, injected and untrusted install paths without leaking details', async () => {
  for (const value of [location.slice(3), 'C:\\Temp\\evil.exe', location.replace('2p2nqsd0c76g0', 'attacker'),
    `${location}\\subdir`, `${location}\n${location}`, location.replace('Program Files', 'Temp')]) {
    const { result, status, requestedCommand } = await update(auto, undefined, value);
    assert.equal(requestedCommand, undefined);
    assert.equal(result.retryable, false);
    assert.match(status.message, /безопасно определить/);
    assert.doesNotMatch(status.message, /Temp|attacker|stderr|C:\\/);
  }
});

test('explicit path is passed through; success, disablement and missing executable are classified', async () => {
  const valid = await update({ CODEX_PATH: 'D:\\Codex\\codex.exe' });
  assert.equal(valid.requestedCommand, 'D:\\Codex\\codex.exe');
  assert.equal(valid.result.retryable, false);
  assert.equal(valid.status.state, 'available');
  assert.equal((await update({ CODEX_PATH: 'D:\\gone\\codex.exe' }, Object.assign(new Error('sensitive path'), { code: 'ENOENT' }))).status.message, 'Codex CLI не найден по указанному пути');
  const disabled = await update({});
  assert.equal(disabled.requestedCommand, undefined);
  assert.equal(disabled.result.retryable, false);
  assert.equal(disabled.status.state, 'unavailable');
});

test('login, timeout, transient limit failure and partial token failure use safe messages and retryability', async () => {
  const login = await update({ CODEX_PATH: 'C:\\codex.exe' }, new Error('Codex account is not ChatGPT'));
  assert.equal(login.result.retryable, false);
  assert.match(login.status.message, /Войдите.*ChatGPT/);
  assert.doesNotMatch(login.status.message, /C:\\|sensitive|stderr/);
  const timeout = await update({ CODEX_PATH: 'C:\\codex.exe' }, new Error('Codex timeout'));
  assert.equal(timeout.result.retryable, true);
  assert.match(timeout.status.message, /время ожидания/);
  const temporary = await update({ CODEX_PATH: 'C:\\codex.exe' }, { limits: null, activity });
  assert.equal(temporary.result.retryable, true);
  assert.equal(temporary.status.state, 'incomplete');
  const tokenFailure = await update({ CODEX_PATH: 'C:\\codex.exe' }, { limits, activity: null });
  assert.equal(tokenFailure.result.retryable, false);
  assert.equal(tokenFailure.status.state, 'incomplete');
  assert.equal(tokenFailure.status.snapshots.windows[0].remainingPercent, 82);
});

test('a token-only success preserves the quota and the original timestamp', async (t) => {
  const db = openStore(':memory:');
  t.after(() => db.close());
  const env = { CODEX_PATH: 'C:\\codex.exe' };
  const first = new Date('2026-12-15T12:00:00Z');
  await refreshCodex(db, env, first, { readUsage: async () => ({ limits, activity }) });
  const empty = providerData(db, 'chatgpt');
  assert.equal(empty.state, 'available');
  assert.equal(empty.message, null);
  assert.equal(empty.snapshots.tokenReport, 'empty');
  const later = new Date('2026-12-15T12:30:00Z');
  const result = await refreshCodex(db, env, later, {
    readUsage: async () => ({ limits: null, activity: { dailyUsageBuckets: [{ startDate: '2026-12-15', tokens: 97 }] } }),
  });
  const partial = providerData(db, 'chatgpt');
  assert.equal(result.retryable, true);
  assert.equal(partial.last_success, later.toISOString());
  assert.equal(partial.usage[0].amount, 97);
  assert.equal(partial.windowsUpdatedAt, first.toISOString());
  assert.equal(partial.snapshots.windows[0].remainingPercent, 82);
});
