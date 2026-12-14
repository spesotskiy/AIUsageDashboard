import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { request as httpRequest } from 'node:http';
import { runInNewContext } from 'node:vm';
import { addDays, dayRange, resetAtNextMonth } from '../src/dates.js';
import { openStore, saveProvider, failProvider, providerData } from '../src/store.js';
import { parseCodexDailyTokens, parseGithubReport, parseOpenRouterAnalytics, parseRateWindows, readCodexUsage, readCopilotQuotaSnapshot, refreshAll } from '../src/providers.js';

const report = (year, month, day, usageItems = []) => ({ timePeriod: { year, month, ...(day ? { day } : {}) }, user: 'monalisa', usageItems });
const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('UTC range is Monday-start and reset is a concrete UTC calendar boundary', () => {
  assert.deepEqual(dayRange(new Date('2024-03-01T00:15:00Z')), { today: '2024-03-01', weekStart: '2024-02-26', monthStart: '2024-03-01', tomorrow: '2024-03-02' });
  assert.equal(addDays('2024-03-01', -1), '2024-02-29');
  assert.equal(resetAtNextMonth(new Date('2024-12-31T20:00:00Z')), '2025-01-01T00:00:00.000Z');
});

test('OpenRouter accepts full UTC dates, retains explicit zero, and marks gaps/truncation', () => {
  const parsed = parseOpenRouterAnalytics({ data: { data: [
    { date__day: '2026-12-13T13:20:00.000Z', credits_usage: 1.234 },
    { created_at__day: '2026-12-14', credits_usage: 0 },
  ], metadata: { truncated: false, row_count: 2, query_time_ms: 4 } } }, { start: '2026-12-13', end: '2026-12-14' });
  assert.equal(parsed.usage[1].amount, 0);
  assert.equal(parsed.truncated, false);
  assert.throws(() => parseOpenRouterAnalytics({ data: { data: [], metadata: {} } }));
  const incomplete = parseOpenRouterAnalytics({ data: { data: [{ date__day: '2026-12-13', credits_usage: 0 }], metadata: { truncated: false, row_count: 1 }, warnings: ['partial'] } }, { start: '2026-12-13', end: '2026-12-13' });
  assert.equal(incomplete.truncated, true);
  assert.equal(incomplete.usage.length, 1);
  assert.equal(Object.hasOwn(incomplete, 'warnings'), false, 'raw provider warnings are not retained');
});

test('GitHub official Copilot forms and strict numeric/period validation', () => {
  const personal = parseGithubReport(report(2026, 12, 14, [
    { product: 'Copilot AI Credits', sku: 'AI Credit', model: 'GPT-5', unitType: 'ai-credits', grossQuantity: 12, discountQuantity: 4, netQuantity: 8, netAmount: 0.08 },
    { product: 'GitHub Actions', sku: 'Minutes', unitType: 'Minutes', grossQuantity: 100 },
  ]), { expected: '2026-12-14' });
  assert.deepEqual(personal, [{ model: 'GPT-5', credits: 12, overage: 0.08 }]);
  const legacy = parseGithubReport(report(2026, 12, 14, [{ product: 'Copilot', unitType: 'credits', grossQuantity: 3 }]));
  assert.deepEqual(legacy, [{ model: null, credits: 3, overage: null }]);
  assert.throws(() => parseGithubReport(report(2026, 12, 14, [{ product: 'Copilot AI Credits', unitType: 'ai-credits', sku: 'AI Credit', grossQuantity: null }])), /quantity/);
  assert.throws(() => parseGithubReport(report(2026, 11, 14), { expected: '2026-12-14' }), /mismatch/);
  assert.throws(() => parseGithubReport(report(2026, 12, undefined), { expected: '2026-12-14' }));
  assert.throws(() => parseGithubReport(report(2026, 12, 14), { requireDay: false, expected: '2026-12' }));
  assert.deepEqual(parseGithubReport(report(2026, 12, 14), { expected: '2026-12-14' }), []);
});

test('manually reported Copilot quota expires at the next UTC month', () => {
  const now = new Date('2026-12-31T23:59:59Z');
  const input = '2026-12-14:250/1000';
  assert.deepEqual(readCopilotQuotaSnapshot(input, now), { date: '2026-12-14', used: 250, allowance: 1000, remaining: 750 });
  assert.equal(readCopilotQuotaSnapshot(input, new Date('2027-01-01T00:00:00Z')), null);
  assert.equal(readCopilotQuotaSnapshot(input, new Date('2026-12-13T23:59:59Z')), null);
  assert.equal(readCopilotQuotaSnapshot('2026-12-14:1000/1000', now).remaining, 0);
  assert.equal(readCopilotQuotaSnapshot('2026-12-14:1001/1000', now), null);
  assert.equal(readCopilotQuotaSnapshot('2026-12-00:250/1000', now), null);
});

test('Codex official rateLimitsByLimitId retains distinct buckets and handles nulls', () => {
  assert.deepEqual(parseRateWindows(null), []);
  const rateLimits = { limitId: 'chatgpt', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: null };
  const parsed = parseRateWindows({ rateLimits, rateLimitsByLimitId: {
    chatgpt: { limitName: 'ChatGPT', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: { usedPercent: 25, windowDurationMins: 10080, resetsAt: 1_800_000_000 } },
    other: { limitName: 'Other', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: null },
  } });
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].remainingPercent, 75);
  assert.equal(parsed[0].resetsAt, new Date(1_800_000_000_000).toISOString());
  assert.equal(parsed[1].windowDurationMins, 10080);
  assert.equal(parsed[2].bucket, 'Other');
  assert.deepEqual(parseRateWindows({ rateLimits, rateLimitsByLimitId: null }), [{ ...parsed[0], bucket: 'chatgpt' }]);
  assert.equal(parseRateWindows({ rateLimits: { primary: { usedPercent: 100, resetsAt: null } } })[0].remainingPercent, 0);
});

test('Codex daily token activity preserves real zero and rejects missing or ambiguous data', () => {
  assert.equal(parseCodexDailyTokens({ dailyUsageBuckets: null }), null);
  assert.deepEqual(parseCodexDailyTokens({ dailyUsageBuckets: [] }), []);
  assert.deepEqual(parseCodexDailyTokens({ dailyUsageBuckets: [
    { startDate: '2026-12-13', tokens: 0 }, { startDate: '2026-12-14', tokens: 12345 },
  ] }), [
    { day: '2026-12-13', amount: 0, unit: 'codex_tokens' },
    { day: '2026-12-14', amount: 12345, unit: 'codex_tokens' },
  ]);
  assert.equal(parseCodexDailyTokens({ dailyUsageBuckets: [{ startDate: '2026-12-14', tokens: null }] }), null);
  assert.equal(parseCodexDailyTokens({ dailyUsageBuckets: [
    { startDate: '2026-12-14', tokens: 100 }, { startDate: '2026-12-14', tokens: 200 },
  ] }), null);
});

test('Codex card shows relative reset countdowns and marks old cached limits after failures', async () => {
  let now = Date.parse('2026-12-14T10:00:00Z');
  class FixedDate extends Date { static now() { return now; } }
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.fields = new Map(); }
    addEventListener() {}
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    querySelector(selector) {
      if (!this.fields.has(selector)) this.fields.set(selector, new Element());
      return this.fields.get(selector);
    }
    closest(selector) { return this.querySelector(selector); }
    set textContent(value) { this.text = value; this.children = []; }
    get textContent() { return this.text ?? this.children.map((child) => child.textContent ?? child).join(''); }
  }
  const document = new Element();
  document.querySelectorAll = () => [];
  document.createElement = (tag) => new Element(tag);
  const card = document.querySelector('[data-provider="chatgpt"]');
  const windows = card.querySelector('.windows');
  const tokens = card.querySelector('.tokens');
  const tokenRow = { day: '2026-12-14', amount: 0, unit: 'codex_tokens' };
  const primary = { bucket: 'codex', kind: 'primary', windowDurationMins: 300, remainingPercent: 62, resetsAt: '2026-12-14T14:48:00.000Z' };
  const data = {
    ranges: { today: '2026-12-14' },
    providers: {
      openrouter: { usage: [], snapshots: {} },
      github: { usage: [], snapshots: {} },
      chatgpt: {
        state: 'available', last_success: new Date(now).toISOString(), windowsUpdatedAt: new Date(now).toISOString(),
        usage: [tokenRow], snapshots: { windows: [
          primary,
          { bucket: 'codex', kind: 'secondary', windowDurationMins: 10080, remainingPercent: 0, resetsAt: '2026-12-20T08:00:00.000Z' },
          { bucket: 'other', kind: 'primary', windowDurationMins: 42, remainingPercent: 25, resetsAt: null },
        ] },
      },
    },
  };
  let tick;
  let online = true;
  const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  runInNewContext(source, {
    document, Date: FixedDate, fetch: async () => response(structuredClone(data), online ? 200 : 503),
    setInterval: (callback) => { tick = callback; },
  });
  await new Promise(setImmediate);
  const codex = data.providers.chatgpt;
  const error = card.querySelector('.codex-error');
  const bold = (i) => windows.children[i].children.find((child) => child.tag === 'strong').textContent;
  const reset = (i) => windows.children[i].children.find((child) => child.tag === 'span');
  assert.equal(bold(0), '62%');
  assert.match(windows.children[0].textContent, /Основное окно · 5 часов/);
  assert.equal(reset(0).textContent, 'До сброса: 4 ч 48 мин');
  assert.equal(reset(0).title, undefined);
  assert.doesNotMatch(windows.textContent, /14\.12\.2026|14:48|UTC/);
  assert.match(windows.children[1].textContent, /Недельное окно/);
  assert.equal(reset(1).textContent, 'До сброса: 5 дн. 22 ч');
  assert.equal(bold(1), '0%');
  assert.match(windows.children[2].textContent, /other · Основное окно · 42 мин/);
  assert.match(windows.children[2].textContent, /Время сброса не указано/);
  assert.equal(tokens.closest('.line').hidden, false);
  assert.match(tokens.textContent, /^0 ·/);

  online = false;
  now += 1000;
  await tick();
  assert.equal(reset(0).textContent, 'До сброса: 4 ч 48 мин');
  now += 59_000;
  await tick();
  assert.equal(reset(0).textContent, 'До сброса: 4 ч 47 мин');
  assert.equal(reset(1).textContent, 'До сброса: 5 дн. 21 ч 59 мин');
  online = true;
  codex.usage = [];
  codex.state = 'error';
  codex.message = 'Codex CLI не найден';
  now = Date.parse('2026-12-14T10:15:00Z');
  await tick();
  assert.equal(tokens.closest('.line').hidden, true);
  assert.equal(bold(0), '62%');
  assert.match(error.textContent, /Codex CLI не найден.*Сохранённые лимиты/);
  now += 1000;
  await tick();
  assert.equal(bold(0), '—');
  assert.equal(bold(1), '—');
  assert.match(error.textContent, /замер 14\.12\.2026, 10:00:00 UTC/);

  codex.state = 'incomplete';
  codex.last_attempt = codex.last_success = new Date(now).toISOString();
  codex.message = 'Окна лимитов Codex не обновились';
  await tick();
  assert.equal(bold(0), '—', 'successful token refresh does not make the quota current');
  codex.windowsUpdatedAt = null;
  await tick();
  assert.match(error.textContent, /время замера неизвестно/);
  codex.state = 'available';
  codex.message = null;
  now = Date.parse(primary.resetsAt) - 1000;
  codex.windowsUpdatedAt = new Date(now).toISOString();
  await tick();
  assert.equal(reset(0).textContent, 'До сброса: 1 мин');
  assert.equal(error.textContent, '');
  online = false;
  now += 1000;
  await tick();
  assert.match(windows.children[0].textContent, /Ожидаем данные нового окна/);
  assert.doesNotMatch(windows.children[0].textContent, /%|До сброса/);
  online = true;
  primary.resetsAt = '2026-12-14T19:48:00.000Z';
  primary.remainingPercent = 98;
  await tick();
  assert.equal(bold(0), '98%');
  assert.equal(reset(0).textContent, 'До сброса: 5 ч');
});

test('Codex stdio reads quotas and token activity independently and waits for cleanup', async () => {
  const fake = `
    const assert = require('node:assert/strict');
    const input = require('node:readline').createInterface({ input: process.stdin });
    const methods = ['initialize', 'initialized', 'account/read', 'account/rateLimits/read', 'account/usage/read'];
    let step = 0;
    let limits;
    input.on('line', (line) => {
      const message = JSON.parse(line);
      assert.equal(message.method, methods[step++]);
      if (message.method === 'initialized') return;
      if (message.method === 'account/read') assert.deepEqual(message.params, { refreshToken: false });
      if (message.method === 'account/rateLimits/read') {
        limits = { id: message.id, result: { rateLimits: { primary: { usedPercent: 10 } } } };
        return;
      }
      if (message.method === 'account/usage/read' && process.argv.includes('no-activity')) {
        console.log(JSON.stringify({ id: message.id, error: { code: -32601 } }));
        console.log(JSON.stringify(limits));
        return;
      }
      const result = [{}, { account: { type: 'chatgpt' } }, null, { dailyUsageBuckets: [{ startDate: '2026-12-14', tokens: 12345 }] }][message.id];
      console.log(JSON.stringify({ id: message.id, result }));
      if (message.method === 'account/usage/read') console.log(JSON.stringify(limits));
    });
    input.on('close', () => assert.equal(step, methods.length));
  `;
  const { limits, activity } = await readCodexUsage(process.execPath, ['-e', fake], 3000);
  assert.equal(parseRateWindows(limits)[0].remainingPercent, 90);
  assert.equal(parseCodexDailyTokens(activity)[0].amount, 12345);
  assert.deepEqual(await readCodexUsage(process.execPath, ['-e', fake, 'no-activity'], 3000), { limits, activity: null });
  await assert.rejects(readCodexUsage(process.execPath, ['-e', 'process.exit(1)'], 3000), /Codex/);
  await assert.rejects(readCodexUsage(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], 250), /timeout/);
});

test('SQLite upserts distinguish absent values from zero and failures preserve previous data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-dashboard-'));
  const db = openStore(join(dir, 'data.sqlite'));
  try {
    const first = new Date('2026-12-14T10:00:00Z');
    saveProvider(db, { provider: 'test', usage: [{ day: '2026-12-14', amount: 0, unit: 'credits' }], snapshots: { value: { balance: 3 } }, now: first });
    saveProvider(db, { provider: 'test', usage: [{ day: '2026-12-14', amount: 2, unit: 'credits' }], now: new Date('2026-12-14T11:00:00Z') });
    assert.equal(providerData(db, 'test').usage.length, 1);
    assert.equal(providerData(db, 'test').usage[0].amount, 2);
    const success = providerData(db, 'test').last_success;
    failProvider(db, 'test', 'failed safely', new Date('2026-12-14T12:00:00Z'));
    assert.equal(providerData(db, 'test').state, 'error');
    assert.equal(providerData(db, 'test').last_success, success);
    assert.equal(providerData(db, 'test').usage[0].amount, 2);
    assert.deepEqual(providerData(db, 'test').snapshots.value, { balance: 3 });
    assert.equal(providerData(db, 'test').usage.some((item) => item.day === '2026-12-13'), false);
    assert.equal(providerData(db, 'missing').state, 'unavailable');
    saveProvider(db, { provider: 'old', now: new Date('2020-01-01T00:00:00Z') });
    assert.equal(providerData(db, 'old').state, 'stale');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Codex weekly usage compares the latest samples from consecutive UTC days in one window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-codex-weekly-'));
  const db = openStore(join(dir, 'data.sqlite'));
  const firstReset = '2027-01-05T00:00:00Z';
  const secondReset = '2027-01-12T00:00:00Z';
  const save = (time, usedPercent, { reset = firstReset, kind = 'secondary', bucket = 'codex', duration = 10080 } = {}) => {
    const window = { usedPercent, resetsAt: Date.parse(reset) / 1000, windowDurationMins: duration };
    const windows = parseRateWindows({ rateLimitsByLimitId: { [bucket]: { [kind]: window } } });
    saveProvider(db, { provider: 'chatgpt', snapshots: { windows }, now: new Date(time) });
  };
  try {
    save('2026-12-31T10:00:00Z', 18);
    assert.deepEqual(providerData(db, 'chatgpt').weeklyUsage, []);
    save('2026-12-31T22:00:00Z', 20);
    save('2026-12-31T21:00:00Z', 19);
    save('2027-01-01T12:00:00Z', 27);
    save('2027-01-02T12:00:00Z', 27);
    save('2027-01-04T12:00:00Z', 29); // Missing previous day.
    save('2027-01-05T12:00:00Z', 30, { reset: secondReset });
    save('2027-01-06T12:00:00Z', 32, { reset: secondReset, kind: 'primary' });
    save('2027-01-07T12:00:00Z', 31, { reset: secondReset, kind: 'primary' }); // Remaining quota grew.
    save('2027-01-08T12:00:00Z', 34, { reset: secondReset, kind: 'primary', bucket: 'codex_other' });
    save('2027-01-09T12:00:00Z', 35, { reset: secondReset, kind: 'primary', duration: 300 });
    save('2027-01-10T12:00:00Z', 38, { kind: 'primary' }); // Reset already passed.
    failProvider(db, 'chatgpt', 'Test refresh failure', new Date('2027-01-10T12:15:00Z'));
    const samples = providerData(db, 'chatgpt').weeklyUsage.map((sample) => ({ ...sample }));
    assert.deepEqual(samples, [
      { day: '2027-01-01', amount: 7, fromAt: '2026-12-31T22:00:00.000Z', toAt: '2027-01-01T12:00:00.000Z' },
      { day: '2027-01-02', amount: 0, fromAt: '2027-01-01T12:00:00.000Z', toAt: '2027-01-02T12:00:00.000Z' },
    ]);
    assert.deepEqual(db.prepare('SELECT day FROM codex_weekly_samples ORDER BY day').all().map((row) => row.day),
      ['2026-12-31', '2027-01-01', '2027-01-02', '2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07']);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('GitHub fetches full week across month boundary, independently persists monthly and daily outcomes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-gh-'));
  const db = openStore(join(dir, 'data.sqlite'));
  const originalFetch = globalThis.fetch;
  let active = 0, peak = 0;
  const calledDays = new Set();
  globalThis.fetch = async (url, options) => {
    const parsed = new URL(url);
    const day = parsed.searchParams.get('day');
    if (day) {
      calledDays.add(day);
      peak = Math.max(peak, ++active);
    }
    try {
      assert.equal(options.headers['X-GitHub-Api-Version'], '2026-03-10');
      assert.equal(options.redirect, 'error');
      await new Promise(setImmediate);
      if (day === '27') return response({}, 500);
      if (day) return response(report(Number(parsed.searchParams.get('year')), Number(parsed.searchParams.get('month')), Number(day), [
        { product: 'Copilot AI Credits', sku: 'AI Credit', unitType: 'ai-credits', model: 'GPT-5', grossQuantity: 1, netAmount: 0 },
        { product: 'Copilot AI Credits', sku: 'AI Credit', unitType: 'ai-credits', model: 'GPT-5', grossQuantity: 2, netAmount: 0.02 },
        { product: 'Copilot AI Credits', sku: 'AI Credit', unitType: 'ai-credits', model: 'Claude Sonnet', grossQuantity: 4, netAmount: 0 },
      ]));
      return response(report(2026, 3, undefined, [{ product: 'Copilot', unitType: 'credits', grossQuantity: 8, netAmount: 0 }]));
    } finally { if (day) active--; }
  };
  try {
    await refreshAll(db, { GITHUB_TOKEN: 'test', GITHUB_USERNAME: 'user' }, new Date('2026-03-01T12:00:00Z'));
    const data = providerData(db, 'github');
    assert.equal(peak, 2);
    assert.deepEqual([...calledDays].sort(), ['1', '23', '24', '25', '26', '27', '28']);
    assert.equal(data.usage.some((row) => row.day === '2026-02-23'), true);
    assert.equal(data.usage.some((row) => row.day === '2026-03-01'), true);
    assert.deepEqual(data.modelDays.find((row) => row.day === '2026-03-01').entries, [
      { model: 'GPT-5', amount: 3, overageUsd: 0.02 },
      { model: 'Claude Sonnet', amount: 4, overageUsd: 0 },
    ]);
    assert.equal(data.snapshots.monthToDate.month, '2026-03');
    assert.equal(data.state, 'incomplete');
    calledDays.clear();
    await refreshAll(db, { GITHUB_TOKEN: 'test', GITHUB_USERNAME: 'user' }, new Date('2026-03-01T12:15:00Z'));
    assert.deepEqual([...calledDays].sort(), ['1', '27', '28']);
    await refreshAll(db, { GITHUB_TOKEN: 'test', GITHUB_USERNAME: 'user' }, new Date('2026-04-01T12:00:00Z'));
    assert.equal(providerData(db, 'github').snapshots.monthToDate.month, '2026-03', 'wrong-month response does not replace the archived snapshot');
  } finally { globalThis.fetch = originalFetch; db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('OpenRouter balance and analytics succeed independently; failed part preserves old rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-or-'));
  const db = openStore(join(dir, 'data.sqlite'));
  const originalFetch = globalThis.fetch;
  try {
    saveProvider(db, { provider: 'openrouter', usage: [{ day: '2026-12-01', amount: 4, unit: 'credits_usd' }], now: new Date('2026-12-13T00:00:00Z') });
    globalThis.fetch = async (url) => String(url).endsWith('/credits')
      ? response({ data: { total_credits: 10, total_usage: 2 } })
      : response({}, 500);
    await refreshAll(db, { OPENROUTER_MANAGEMENT_KEY: 'test' }, new Date('2026-12-14T12:00:00Z'));
    const data = providerData(db, 'openrouter');
    assert.equal(data.snapshots.balance.amount, 8);
    assert.equal(data.usage.find((row) => row.day === '2026-12-01').amount, 4);
    assert.equal(data.state, 'incomplete');
    globalThis.fetch = async (url) => String(url).endsWith('/credits') ? response({}, 500) : response({
      data: { data: [{ date__day: '2026-12-14', credits_usage: 0 }], metadata: { truncated: true, row_count: 1 } },
    });
    await refreshAll(db, { OPENROUTER_MANAGEMENT_KEY: 'test' }, new Date('2026-12-14T12:15:00Z'));
    const after = providerData(db, 'openrouter');
    assert.equal(after.snapshots.balance.checkedAt, '2026-12-14T12:00:00.000Z');
    assert.deepEqual(after.usage.map(({ day, amount }) => [day, amount]), [['2026-12-01', 4], ['2026-12-14', 0]]);
  } finally { globalThis.fetch = originalFetch; db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('OpenRouter saves matching model totals and preserves them when the next breakout is truncated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-or-models-'));
  const db = openStore(join(dir, 'data.sqlite'));
  const originalFetch = globalThis.fetch;
  const day = '2026-12-14';
  let truncated = false;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith('/credits')) return response({ data: { total_credits: 10, total_usage: 2 } });
    const query = JSON.parse(options.body);
    assert.deepEqual(query.metrics, ['credits_usage']);
    assert.equal(query.granularity, 'day');
    if (query.dimensions) assert.deepEqual(query.dimensions, ['model']);
    const rows = query.dimensions
      ? [{ model: 'vendor/model-a', credits_usage: 1 }, { model: 'vendor/model-b', credits_usage: 2 }]
      : [{ credits_usage: truncated ? 4 : 3 }];
    return response({ data: {
      data: rows.map((row) => ({ date__day: day, ...row })),
      metadata: { row_count: rows.length, truncated: Boolean(query.dimensions && truncated) },
    } });
  };
  try {
    const env = { OPENROUTER_MANAGEMENT_KEY: 'test' };
    await refreshAll(db, env, new Date(`${day}T12:00:00Z`));
    const expected = [{ day, entries: [{ model: 'vendor/model-a', amount: 1 }, { model: 'vendor/model-b', amount: 2 }], stale: false }];
    assert.deepEqual(providerData(db, 'openrouter').modelDays, expected);
    truncated = true;
    await refreshAll(db, env, new Date(`${day}T12:15:00Z`));
    const data = providerData(db, 'openrouter');
    assert.equal(data.usage[0].amount, 4);
    assert.deepEqual(data.modelDays, [{ ...expected[0], stale: true }]);
    assert.match(data.message, /Выгрузка по моделям неполная/);
  } finally { globalThis.fetch = originalFetch; db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('HTTP loopback smoke has isolated credentials and validates Host and same-origin Origin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-http-'));
  const today = dayRange().today;
  const env = { PATH: process.env.PATH, Path: process.env.Path, SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE, TEMP: process.env.TEMP, PORT: '0', HOST: '127.0.0.1', DB_PATH: join(dir, 'test.sqlite') };
  env.GITHUB_COPILOT_QUOTA_SNAPSHOT = `${today}:250/1000`;
  const entry = fileURLToPath(new URL('../src/server.js', import.meta.url));
  const child = spawn(process.execPath, [entry], { cwd: dir, env, stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(5000) }),
      closed.then(([code]) => { throw new Error(`Server stopped on startup (${code})`); }),
    ]);
    const base = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(base, `expected a loopback URL in: ${line}`);
    const { port } = new URL(base);
    const responseValue = await fetch(base);
    assert.equal(responseValue.status, 200);
    const html = await responseValue.text();
    assert.match(html, /Расходы и квоты/);
    assert.match(html, /href="https:\/\/openrouter\.ai\/settings\/credits"/);
    assert.match(html, /href="https:\/\/chatgpt\.com\/codex\/settings\/usage"/);
    const dashboard = await fetch(`${base}/api/dashboard`);
    assert.equal(dashboard.status, 200);
    const { providers, copilotQuota } = await dashboard.json();
    assert.ok(Object.values(providers).every((provider) => provider.state === 'unavailable'));
    assert.deepEqual(copilotQuota, { date: today, used: 250, allowance: 1000, remaining: 750 });
    assert.match(await (await fetch(`${base}/app.js`)).text(), /api\/dashboard/);
    assert.equal((await fetch(`${base}/style.css`)).status, 200);
    assert.equal((await fetch(`${base}/.env`)).status, 404);
    assert.equal((await fetch(`${base}/api/refresh`, { method: 'POST', headers: { Origin: 'http://evil.example' } })).status, 403);
    assert.equal((await fetch(`${base}/api/refresh`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(`${base}/api/refresh`, { method: 'POST', headers: { Origin: base } })).status, 200);
    const hostCheck = await new Promise((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, path: '/api/dashboard', headers: { Host: 'evil.example' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end();
    });
    assert.equal(hostCheck, 403);
  } finally {
    lines.close();
    child.kill();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
});
