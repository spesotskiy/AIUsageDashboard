import { execFile as execFileCallback, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { win32 } from 'node:path';
import { addDays, dayRange, utcDate } from './dates.js';
import { failProvider, providerData, saveProvider, unavailableProvider } from './store.js';

const TIMEOUT_MS = 12_000;
const execFile = promisify(execFileCallback);
const fetchJson = async (url, options = {}) => {
  const response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const isoDay = (value) => {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/);
  if (!match) return null;
  if (!Number.isFinite(Date.parse(value))) return null;
  const date = new Date(`${match[1]}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && utcDate(date) === match[1] ? match[1] : null;
};

export function parseOpenRouterAnalytics(payload, { start, end, byModel = false } = {}) {
  const rows = payload?.data?.data;
  const metadata = payload?.data?.metadata;
  if (!Array.isArray(rows) || !metadata || typeof metadata.truncated !== 'boolean') throw new Error('Invalid analytics payload');
  const buckets = new Map();
  let invalid = false;
  for (const row of rows) {
    const day = isoDay(row?.date__day ?? row?.created_at__day ?? row?.date);
    const model = typeof row?.model === 'string' ? row.model.trim() : null;
    const key = byModel ? JSON.stringify([day, model || null]) : day;
    if (!day || !finite(row?.credits_usage) || (start && day < start) || (end && day > end)
      || (byModel && row.model !== null && !model)) {
      invalid = true;
      if (day) buckets.set(key, null);
      continue;
    }
    if (buckets.has(key)) {
      invalid = true;
      buckets.set(key, null);
    } else {
      const item = { day, amount: row.credits_usage, unit: 'credits_usd' };
      if (byModel) item.model = model;
      buckets.set(key, item);
    }
  }
  const usage = [...buckets.values()].filter(Boolean).sort((a, b) => a.day.localeCompare(b.day));
  const rangeDays = !byModel && start && end ? (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1 : null;
  const warnings = Boolean(payload.data.warnings?.length || metadata.warnings?.length);
  const rowMismatch = metadata.row_count !== rows.length;
  const missingDays = rangeDays !== null && usage.length < rangeDays;
  return {
    usage,
    truncated: metadata.truncated || warnings || rowMismatch || invalid || missingDays,
    coverageStart: usage[0]?.day ?? null,
    coverageEnd: usage.at(-1)?.day ?? null,
  };
}

export function parseGithubReport(report, { requireDay = true, expected } = {}) {
  const period = report?.timePeriod;
  if (!Number.isInteger(period?.year) || !Number.isInteger(period?.month)
    || (requireDay ? !Number.isInteger(period.day) : period.day != null)
    || !Array.isArray(report.usageItems)) throw new Error('Invalid GitHub report');
  const day = `${period.year}-${String(period.month).padStart(2, '0')}-${String(period.day ?? 1).padStart(2, '0')}`;
  const reportedPeriod = requireDay ? day : day.slice(0, 7);
  if (!isoDay(day) || (expected && expected !== reportedPeriod)) throw new Error('GitHub timePeriod mismatch');
  const rows = [];
  for (const item of report.usageItems) {
    if (typeof item?.product !== 'string') throw new Error('Invalid GitHub product');
    const product = item.product.toLowerCase();
    if (product !== 'copilot ai credits' && product !== 'copilot') continue;
    const unit = item.unitType?.toLowerCase();
    if (unit !== 'ai-credits' && unit !== 'credits') throw new Error('Unsupported Copilot unit');
    if (!finite(item.grossQuantity)) throw new Error('Invalid GitHub quantity');
    rows.push({
      model: typeof item.model === 'string' ? item.model.trim() || null : null,
      credits: item.grossQuantity,
      overage: finite(item.netAmount) ? item.netAmount : null,
    });
  }
  return rows;
}

export function readCopilotQuotaSnapshot(value, now) {
  const match = value?.match(/^(\d{4}-\d{2}-\d{2}):(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/);
  if (!match) return null;
  const [, date, usedText, allowanceText] = match;
  const today = utcDate(now);
  const used = Number(usedText);
  const allowance = Number(allowanceText);
  if (!isoDay(date) || date > today || date.slice(0, 7) !== today.slice(0, 7)
    || !finite(used) || !finite(allowance) || allowance <= 0 || used > allowance) return null;
  return { date, used, allowance, remaining: allowance - used };
}

async function withLimit(tasks, limit = 2) {
  let next = 0;
  let failed = 0;
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next++;
      try {
        if (!await tasks[index]()) failed++;
      } catch { failed++; }
    }
  }));
  return failed;
}

function reconcileOpenRouterModels(totals, modelUsage) {
  const byDay = new Map();
  for (const { day, model, amount } of modelUsage) {
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day).push({ model, amount });
  }
  const modelDays = [];
  for (const { day, amount } of totals) {
    const entries = byDay.get(day) ?? [];
    const combined = entries.reduce((sum, entry) => sum + entry.amount, 0);
    if (Math.abs(combined - amount) <= 1e-8 && (entries.length || amount === 0)) modelDays.push({ day, entries });
  }
  return modelDays;
}

async function openRouter(db, env, now) {
  const provider = 'openrouter';
  const key = env.OPENROUTER_MANAGEMENT_KEY;
  if (!key) return unavailableProvider(db, provider, now);
  const range = dayRange(now);
  const start = addDays(range.today, -30);
  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  const analytics = (options) => fetchJson('https://openrouter.ai/api/v1/analytics/query', {
    method: 'POST', headers,
    body: JSON.stringify({
      metrics: ['credits_usage'], granularity: 'day',
      time_range: { start: `${start}T00:00:00Z`, end: `${range.tomorrow}T00:00:00Z` },
      ...options,
    }),
  });
  const [balanceResult, totalsResult, modelsResult] = await Promise.allSettled([
    fetchJson('https://openrouter.ai/api/v1/credits', { headers }),
    analytics({ limit: 100 }),
    analytics({ dimensions: ['model'], limit: 1000 }),
  ]);
  let anySuccess = false;
  const messages = [];
  if (balanceResult.status === 'fulfilled') {
    const data = balanceResult.value?.data;
    if (finite(data?.total_credits) && finite(data?.total_usage)) {
      saveProvider(db, { provider, now, snapshots: { balance: { amount: data.total_credits - data.total_usage, currency: 'USD', checkedAt: now.toISOString() } }, state: 'available' });
      anySuccess = true;
    } else messages.push('Некорректный ответ баланса');
  } else messages.push('Баланс OpenRouter не обновлён');
  if (totalsResult.status === 'fulfilled') {
    try {
      const parsed = parseOpenRouterAnalytics(totalsResult.value, { start, end: range.today });
      let modelDays = [];
      if (modelsResult.status === 'fulfilled') {
        try {
          const models = parseOpenRouterAnalytics(modelsResult.value, { start, end: range.today, byModel: true });
          if (models.truncated) messages.push('Выгрузка по моделям неполная');
          else {
            modelDays = reconcileOpenRouterModels(parsed.usage, models.usage);
            if (modelDays.length < parsed.usage.length) messages.push('Расход по моделям не сходится с итогом за некоторые дни');
          }
        } catch { messages.push('Ответ аналитики по моделям некорректен'); }
      } else messages.push('Расход по моделям не обновлён');
      saveProvider(db, {
        provider, now, usage: parsed.usage, modelDays,
        snapshots: { analyticsCoverage: { actualStart: parsed.coverageStart, actualEnd: parsed.coverageEnd, checkedAt: now.toISOString() } },
        state: parsed.truncated ? 'incomplete' : 'available',
        message: parsed.truncated ? 'Аналитика неполная; отсутствующие дни не считаются нулём' : null,
      });
      anySuccess = true;
    } catch { messages.push('Ответ аналитики некорректен'); }
  } else messages.push('Аналитика OpenRouter не обновлена');
  if (messages.length) failProvider(db, provider, messages.join('; '), now, anySuccess ? 'incomplete' : 'error');
}

function summarizeGithub(rows) {
  return {
    credits: rows.reduce((sum, row) => sum + row.credits, 0),
    overageUsd: rows.every((row) => row.overage !== null) ? rows.reduce((sum, row) => sum + row.overage, 0) : null,
  };
}

function githubModelEntries(rows) {
  const models = new Map();
  for (const row of rows) {
    if (!models.has(row.model)) models.set(row.model, []);
    models.get(row.model).push(row);
  }
  return [...models].map(([model, modelRows]) => {
    const { credits, overageUsd } = summarizeGithub(modelRows);
    return { model, amount: credits, overageUsd };
  });
}

async function githubCopilot(db, env, now) {
  const provider = 'github';
  const token = env.GITHUB_TOKEN, username = env.GITHUB_USERNAME;
  if (!token || !username) return unavailableProvider(db, provider, now);
  if (!/^[A-Za-z0-9-]{1,39}$/.test(username)) return failProvider(db, provider, 'Некорректный GitHub username', now);
  const range = dayRange(now);
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' };
  const fetchDay = async (day) => {
    const response = await fetchJson(`https://api.github.com/users/${encodeURIComponent(username)}/settings/billing/ai_credit/usage?year=${day.slice(0, 4)}&month=${Number(day.slice(5, 7))}&day=${Number(day.slice(8, 10))}`, { headers });
    const rows = parseGithubReport(response, { expected: day });
    const { credits, overageUsd } = summarizeGithub(rows);
    const usage = [{ day, amount: credits, unit: 'ai_credits' }];
    if (overageUsd !== null) usage.push({ day, amount: overageUsd, unit: 'usd_overage' });
    const modelDays = [{ day, entries: githubModelEntries(rows) }];
    saveProvider(db, { provider, now, usage, modelDays, state: 'available' });
    return overageUsd !== null;
  };
  const cached = providerData(db, provider);
  const cachedOverage = new Set(cached.usage.filter((row) => row.unit === 'usd_overage').map((row) => row.day));
  const cachedModels = new Set(cached.modelDays.map((row) => row.day));
  const recent = addDays(range.today, -2);
  const days = new Set([range.today, addDays(range.today, -1), recent]);
  for (let day = range.weekStart; day <= range.today; day = addDays(day, 1)) {
    if (!cachedOverage.has(day) || !cachedModels.has(day)) days.add(day);
  }
  // Use spare requests to load older days in the selected calendar month.
  for (let day = addDays(range.weekStart, -1); day >= range.monthStart && days.size < 7; day = addDays(day, -1)) {
    if (!cachedModels.has(day)) days.add(day);
  }
  const outcomes = await Promise.allSettled([
    withLimit([...days].map((day) => () => fetchDay(day))),
    (async () => {
      const response = await fetchJson(`https://api.github.com/users/${encodeURIComponent(username)}/settings/billing/ai_credit/usage?year=${range.today.slice(0, 4)}&month=${Number(range.today.slice(5, 7))}`, { headers });
      const month = range.today.slice(0, 7);
      const totals = summarizeGithub(parseGithubReport(response, { requireDay: false, expected: month }));
      const previous = providerData(db, provider).snapshots.monthToDate;
      const previousMonth = previous?.month === month ? previous : null;
      const checkedAt = now.toISOString();
      const monthToDate = {
        month, credits: totals.credits, checkedAt,
        overageUsd: totals.overageUsd ?? previousMonth?.overageUsd ?? null,
        overageCheckedAt: totals.overageUsd === null ? previousMonth?.overageCheckedAt ?? null : checkedAt,
      };
      saveProvider(db, { provider, now, snapshots: { monthToDate } });
      return totals.overageUsd !== null;
    })(),
  ]);
  const failedDays = outcomes[0].status === 'rejected' || outcomes[0].value > 0;
  const failedMonth = outcomes[1].status === 'rejected' || !outcomes[1].value;
  if (failedDays || failedMonth) {
    const messages = [];
    if (failedDays) messages.push('Часть дневных данных не обновлена');
    if (failedMonth) messages.push('Месячные данные не обновлены целиком');
    const savedThisCycle = providerData(db, provider).last_success === now.toISOString();
    failProvider(db, provider, messages.join('. '), now, savedThisCycle ? 'incomplete' : 'error');
  }
}

const accountEnv = () => Object.fromEntries(['PATH', 'SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'CODEX_HOME'].flatMap((key) => process.env[key] === undefined ? [] : [[key, process.env[key]]]));

export function readCodexUsage(command, args = ['app-server', '--listen', 'stdio://'], timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'], env: accountEnv() });
    let expected = 0;
    const pending = new Map([[2, 'limits'], [3, 'activity']]);
    const result = { limits: null, activity: null };
    const hasResult = () => result.limits !== null || result.activity !== null;
    let failure;
    const fail = (reason) => {
      if (failure) return;
      failure = new Error(reason);
      child.kill();
    };
    const timer = setTimeout(() => {
      if (!hasResult()) return fail('Codex timeout');
      if (pending.has(2)) result.limitsTimedOut = true;
      child.kill();
    }, timeoutMs);
    const send = (message) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (failure || !pending.size) return;
      let message;
      try { message = JSON.parse(line); } catch { return fail('Invalid Codex JSONL'); }
      if (!message || message.method) return;
      if (expected === 2) {
        const key = pending.get(message.id);
        if (!key) return;
        pending.delete(message.id);
        if (!message.error && message.result) result[key] = message.result;
        if (!pending.size) child.stdin.end();
        return;
      }
      if (message.id !== expected) return;
      if (message.error || !message.result) return fail('Codex protocol failed');
      expected++;
      if (message.id === 0) {
        send({ method: 'initialized', params: {} });
        send({ method: 'account/read', id: 1, params: { refreshToken: false } });
      } else {
        if (message.result.account?.type !== 'chatgpt') return fail('Codex account is not ChatGPT');
        send({ method: 'account/rateLimits/read', id: 2 });
        send({ method: 'account/usage/read', id: 3 });
      }
    });
    child.stdin.on('error', () => fail('Codex stdio pipe failed'));
    lines.on('error', () => fail('Codex stdio pipe failed'));
    child.on('error', (error) => fail(error?.code === 'ENOENT' ? 'Codex not found' : 'Codex spawn failed'));
    child.on('close', () => {
      clearTimeout(timer);
      lines.close();
      if (failure && !hasResult()) reject(failure);
      else if (!hasResult()) reject(new Error('Codex exited before completing the request'));
      else resolve(result);
    });
    send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'local_usage_dashboard', title: 'Local Usage Dashboard', version: '1.0.0' } } });
  });
}

export function parseRateWindows(limits) {
  const map = limits?.rateLimitsByLimitId;
  const buckets = map && typeof map === 'object' && !Array.isArray(map) ? Object.entries(map) : [];
  const windowsFor = ([bucket, limit]) => Object.entries({ primary: limit?.primary, secondary: limit?.secondary }).flatMap(([kind, value]) => {
    if (!finite(value?.usedPercent)) return [];
    const reset = new Date(finite(value.resetsAt) ? value.resetsAt * 1000 : NaN);
    return [{
      bucketId: bucket, bucket: limit.limitName || bucket, kind,
      remainingPercent: Math.max(0, Math.min(100, 100 - value.usedPercent)),
      windowDurationMins: finite(value.windowDurationMins) ? value.windowDurationMins : null,
      resetsAt: Number.isFinite(reset.getTime()) ? reset.toISOString() : null,
    }];
  });
  const windows = buckets.flatMap(windowsFor);
  if (windows.length || !limits?.rateLimits) return windows;
  return windowsFor([limits.rateLimits.limitId || 'codex', limits.rateLimits]);
}

export function parseCodexDailyTokens(activity) {
  const buckets = activity?.dailyUsageBuckets;
  if (!Array.isArray(buckets)) return null;
  const usage = [];
  const days = new Set();
  for (const bucket of buckets) {
    const day = isoDay(bucket?.startDate);
    if (!day || day !== bucket.startDate || days.has(day) || !Number.isSafeInteger(bucket.tokens) || bucket.tokens < 0) return null;
    days.add(day);
    usage.push({ day, amount: bucket.tokens, unit: 'codex_tokens' });
  }
  return usage;
}

export async function resolveCodexPath(env, run = execFile) {
  if (!env.CODEX_PATH) return null;
  if (env.CODEX_PATH.toLowerCase() !== 'auto') {
    if (!/^[A-Za-z]:[\\/].+\.exe$/i.test(env.CODEX_PATH)) throw new Error('invalid-path');
    return env.CODEX_PATH;
  }
  const root = env.SystemRoot || env.WINDIR || process.env.SystemRoot || process.env.WINDIR;
  if (!/^[a-z]:[\\/]/i.test(root)) throw new Error('powershell-unavailable');
  const powershell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = `(Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop |
    Where-Object { $_.PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' -and $_.Status -eq 'Ok' } |
    Select-Object -First 1).InstallLocation`;
  let stdout;
  try {
    ({ stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: TIMEOUT_MS, encoding: 'utf8', env: accountEnv(),
    }));
  } catch (error) {
    if (error?.killed || error?.code === 'ETIMEDOUT') throw new Error('powershell-timeout');
    if (error?.code === 'ENOENT') throw new Error('powershell-unavailable');
    throw new Error('package-query-failed');
  }
  const location = String(stdout).trim();
  if (!location) throw new Error('not-installed');
  if (!/^[a-z]:\\(?:Program Files\\)?WindowsApps\\OpenAI\.Codex_\d+(?:\.\d+){3}_(?:x64|arm64|x86)__2p2nqsd0c76g0$/i.test(location)) {
    throw new Error('untrusted-install-path');
  }
  return win32.join(location, 'app', 'resources', 'codex.exe');
}

const codexErrors = new Map([
  ['invalid-path', 'Путь Codex CLI должен быть абсолютным путём к .exe'],
  ['untrusted-install-path', 'Не удалось безопасно определить расположение Codex'],
  ['not-installed', 'Приложение Codex не установлено'],
  ['powershell-unavailable', 'Не удалось запустить Windows PowerShell для поиска Codex'],
  ['Codex not found', 'Codex CLI не найден по указанному пути'],
  ['Codex spawn failed', 'Не удалось запустить Codex CLI'],
  ['Codex account is not ChatGPT', 'Войдите в Codex через аккаунт ChatGPT'],
]);
const temporaryCodexErrors = new Map([
  ['powershell-timeout', 'Поиск приложения Codex превысил время ожидания'],
  ['package-query-failed', 'Не удалось определить установленное приложение Codex'],
  ['Codex timeout', 'Запрос к Codex превысил время ожидания'],
  ['Codex protocol failed', 'Codex вернул ошибку при подключении'],
  ['Invalid Codex JSONL', 'Не удалось разобрать ответ Codex'],
  ['Codex stdio pipe failed', 'Соединение с Codex прервано'],
]);

export async function refreshCodex(db, env, now = new Date(), dependencies = {}) {
  if (!env.CODEX_PATH) {
    unavailableProvider(db, 'chatgpt', now);
    return { retryable: false };
  }
  try {
    const command = await resolveCodexPath(env, dependencies.run);
    const { limits, activity, limitsTimedOut } = await (dependencies.readUsage ?? readCodexUsage)(command);
    const windows = parseRateWindows(limits);
    const usage = parseCodexDailyTokens(activity);
    const limitsMessage = limitsTimedOut ? temporaryCodexErrors.get('Codex timeout') : 'Окна лимитов Codex не обновились';
    if (!windows.length && usage === null) {
      failProvider(db, 'chatgpt', limitsMessage, now);
      return { retryable: true };
    }
    const tokenReport = usage === null ? 'unavailable' : usage.length ? 'available' : 'empty';
    const message = !windows.length ? limitsMessage
      : tokenReport === 'unavailable' ? 'Дневной отчёт Codex о токенах недоступен' : null;
    saveProvider(db, {
      provider: 'chatgpt', now, usage: usage ?? [],
      snapshots: { tokenReport, ...(windows.length ? { windows } : {}) },
      state: message ? 'incomplete' : 'available', message,
    });
    return { retryable: !windows.length };
  } catch (error) {
    const code = error?.code === 'ENOENT' ? 'Codex not found' : error?.message;
    const message = codexErrors.get(code) ?? temporaryCodexErrors.get(code) ?? 'Временно не удалось получить данные Codex';
    failProvider(db, 'chatgpt', message, now);
    return { retryable: !codexErrors.has(code) };
  }
}

export async function refreshOtherProviders(db, env, now = new Date()) {
  await Promise.allSettled([openRouter(db, env, now), githubCopilot(db, env, now)]);
}

export async function refreshAll(db, env = process.env, now = new Date()) {
  await Promise.allSettled([refreshOtherProviders(db, env, now), refreshCodex(db, env, now)]);
  return Object.fromEntries(['openrouter', 'github', 'chatgpt'].map((name) => [name, providerData(db, name)]));
}
