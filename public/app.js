const money = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'USD', maximumFractionDigits: 2, signDisplay: 'negative' });
const number = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const zeroMoney = money.format(0);
const DAY_MS = 86_400_000;
let dashboard;
let period = 'today';

const stateText = (data) => {
  if (data.state === 'error') return data.last_success ? 'Ошибка · сохранённые данные' : 'Недоступно · ошибка';
  if (data.state === 'incomplete') return data.stale ? 'Неполные и устаревшие данные' : 'Неполные данные';
  if (data.state === 'stale') return 'Устарело';
  if (data.state === 'available') return 'Доступно';
  return 'Недоступно';
};
const startFor = (ranges) => period === 'today' ? ranges.today : period === 'week' ? ranges.weekStart : ranges.monthStart;
const utcTime = (value) => `${new Date(value).toLocaleString('ru-RU', { timeZone: 'UTC' })} UTC`;
const saved = (at, data) => at && (at !== data.last_attempt || data.stale) ? ` · сохранено ${utcTime(at)}` : '';

function appendModelDetails(cell, report, formatAmount) {
  if (!report?.entries.length) return;
  const list = document.createElement('ul');
  list.className = 'day-models';
  if (report.stale) {
    const note = document.createElement('small');
    note.textContent = 'Модели из предыдущей выгрузки';
    cell.append(note);
  }
  for (const { model, amount, overageUsd } of [...report.entries].sort((a, b) => b.amount - a.amount)) {
    const item = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = model ?? 'Модель не указана';
    const value = document.createElement('span');
    value.textContent = formatAmount(amount);
    if (overageUsd != null && money.format(overageUsd) !== zeroMoney) {
      const note = document.createElement('small');
      note.textContent = `Перерасход: ${money.format(overageUsd)}`;
      value.append(note);
    }
    item.append(name, value);
    list.append(item);
  }
  cell.append(list);
}

const hasModelSpend = (report) => report && !report.stale
  && report.entries.some(({ amount, overageUsd }) => amount || overageUsd);

function renderDailyTable(providers, start, today) {
  const usageByDay = (provider, unit) => new Map(providers[provider].usage
    .filter((item) => item.unit === unit)
    .map((item) => [item.day, item.amount]));
  const github = usageByDay('github', 'ai_credits');
  const overage = usageByDay('github', 'usd_overage');
  const openrouter = usageByDay('openrouter', 'credits_usd');
  const openai = new Map(providers.chatgpt.weeklyUsage?.map((sample) => [sample.day, sample]));
  const openaiTokens = usageByDay('chatgpt', 'codex_tokens');
  const modelDays = (provider) => new Map(providers[provider].modelDays?.map((report) => [report.day, report]));
  const githubModels = modelDays('github');
  const openrouterModels = modelDays('openrouter');
  const rows = [];
  const firstDay = Date.parse(start);
  for (let date = Date.parse(today); date >= firstDay; date -= DAY_MS) {
    const day = new Date(date).toISOString().slice(0, 10);
    const delta = openai.get(day);
    const tokens = openaiTokens.get(day);
    const githubAmount = github.get(day);
    const overageAmount = overage.get(day);
    const openrouterAmount = openrouter.get(day);
    const githubDay = githubModels.get(day);
    const openrouterDay = openrouterModels.get(day);
    if (!(delta?.amount || tokens || githubAmount || overageAmount || openrouterAmount
      || hasModelSpend(githubDay) || hasModelSpend(openrouterDay))) continue;

    const row = document.createElement('tr');
    const dayCell = document.createElement('th');
    dayCell.scope = 'row';
    dayCell.textContent = day;

    const openaiCell = document.createElement('td');
    openaiCell.textContent = delta ? `${number.format(delta.amount)}%` : 'Квота: —';
    if (delta) {
      const note = document.createElement('small');
      note.textContent = 'между замерами';
      openaiCell.title = `${utcTime(delta.fromAt)} — ${utcTime(delta.toAt)}`;
      openaiCell.append(note);
    }
    const tokenCount = document.createElement('small');
    tokenCount.textContent = `Токены: ${tokens === undefined ? '—' : number.format(tokens)}`;
    openaiCell.append(tokenCount);
    const githubCell = document.createElement('td');
    const githubTotal = document.createElement('strong');
    githubTotal.textContent = githubAmount === undefined ? '—' : number.format(githubAmount);
    githubCell.append(githubTotal);
    if (overageAmount !== undefined && money.format(overageAmount) !== zeroMoney) {
      const note = document.createElement('small');
      note.textContent = `Перерасход: ${money.format(overageAmount)}`;
      githubCell.append(note);
    }
    appendModelDetails(githubCell, githubDay, (amount) => number.format(amount));
    const openrouterCell = document.createElement('td');
    const openrouterTotal = document.createElement('strong');
    openrouterTotal.textContent = openrouterAmount === undefined ? '—' : money.format(openrouterAmount);
    openrouterCell.append(openrouterTotal);
    appendModelDetails(openrouterCell, openrouterDay, (amount) => money.format(amount));

    row.append(dayCell, openaiCell, githubCell, openrouterCell);
    rows.push(row);
  }
  document.querySelector('#days').replaceChildren(...rows);
  document.querySelector('#days-status').textContent = rows.length ? '' : 'За выбранный период нет записей с ненулевым расходом.';
}

function countdown(resetAt, now) {
  if (!Number.isFinite(resetAt)) return null;
  const minutes = Math.ceil((resetAt - now) / 60_000);
  if (minutes <= 0) return null;
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const remainder = minutes % 60;
  return [
    days ? `${number.format(days)} дн.` : '',
    hours ? `${number.format(hours)} ч` : '',
    remainder ? `${number.format(remainder)} мин` : '',
  ].filter(Boolean).join(' ');
}

function renderCopilotReset() {
  const remaining = countdown(Date.parse(dashboard.copilotResetAt), Date.now());
  document.querySelector('[data-provider="github"]').querySelector('.reset').textContent = remaining ?? '—';
}

function renderCodexWindows(data, offline = false) {
  const windows = data.snapshots?.windows ?? [];
  const now = Date.now();
  const checkedAt = Object.hasOwn(data, 'windowsUpdatedAt') ? data.windowsUpdatedAt : data.last_success;
  const checkedTime = Date.parse(checkedAt);
  const oldSnapshot = !Number.isFinite(checkedTime) || now - checkedTime > 15 * 60_000;
  const failed = offline || data.state === 'error' || data.state === 'unavailable'
    || (data.state === 'incomplete' && checkedAt !== data.last_attempt);
  const items = windows.map((window) => {
    const durationMins = window.windowDurationMins;
    const kind = durationMins === 10080 ? 'Недельное окно'
      : window.kind === 'primary' ? 'Основное окно'
        : window.kind === 'secondary' ? 'Дополнительное окно' : 'Окно';
    const duration = durationMins && durationMins !== 10080
      ? ` · ${durationMins === 300 ? '5 часов' : `${number.format(durationMins)} мин`}` : '';
    const bucket = (window.bucketId ?? window.bucket) === 'codex' ? '' : `${window.bucket} · `;
    const item = document.createElement('li');
    item.append(`${bucket}${kind}${duration}: `);
    const resetAt = window.resetsAt == null ? NaN : Date.parse(window.resetsAt);
    const remainingTime = countdown(resetAt, now);
    if (window.resetsAt != null && !remainingTime) {
      item.append('Ожидаем данные нового окна');
      return item;
    }
    const remaining = document.createElement('strong');
    remaining.className = 'window-remaining';
    remaining.textContent = oldSnapshot ? '—' : `${number.format(window.remainingPercent)}%`;
    const reset = document.createElement('span');
    reset.className = 'window-reset';
    reset.textContent = remainingTime ? `До сброса: ${remainingTime}` : 'Время сброса не указано';
    item.append('осталось ', remaining, reset);
    return item;
  });
  if (!items.length) {
    const unavailable = document.createElement('li');
    unavailable.textContent = 'Недоступно';
    items.push(unavailable);
  }
  const card = document.querySelector('[data-provider="chatgpt"]');
  card.querySelector('.windows').replaceChildren(...items);
  const status = card.querySelector('.state');
  if (offline) status.textContent = 'Сервер недоступен';
  else if (windows.length && oldSnapshot && data.state === 'available') status.textContent = 'Лимиты устарели';
  const notices = [];
  if (failed && !offline && data.message) notices.push(data.message);
  if (windows.length && (oldSnapshot || failed)) {
    const stamp = Number.isFinite(checkedTime) ? `замер ${utcTime(checkedAt)}` : 'время замера неизвестно';
    notices.push(`${oldSnapshot ? 'Лимиты устарели' : 'Сохранённые лимиты'} · ${stamp}`);
  }
  card.querySelector('.codex-error').textContent = notices.join('. ');
}

function render() {
  if (!dashboard) return;
  const { providers, ranges } = dashboard;
  const start = startFor(ranges);
  document.querySelector('#period-label').textContent = `${start} — ${ranges.today} UTC`;
  for (const [name, data] of Object.entries(providers)) {
    const card = document.querySelector(`[data-provider="${name}"]`);
    card.querySelector('.state').textContent = stateText(data);
    card.querySelector('.state').title = data.message || '';
    card.querySelector('.updated').textContent = data.last_success
      ? `Последнее успешное обновление: ${utcTime(data.last_success)}`
      : 'Последнее успешное обновление: нет';
    const filtered = data.usage.filter((item) => item.day >= start && item.day <= ranges.today);
    const total = (unit) => filtered.filter((item) => item.unit === unit).reduce((sum, item) => sum + item.amount, 0);
    const coverage = (unit, dayLabel = 'UTC-дней') => {
      const count = new Set(filtered.filter((item) => item.unit === unit).map((item) => item.day)).size;
      const expected = (Date.parse(ranges.today) - Date.parse(start)) / DAY_MS + 1;
      return `${count}/${expected} ${dayLabel}${count < expected ? ' · неполное покрытие' : ''}`;
    };
    const spend = card.querySelector('.spend');
    if (name === 'openrouter') {
      spend.textContent = filtered.some((item) => item.unit === 'credits_usd') ? `${money.format(total('credits_usd'))} · ${coverage('credits_usd')}` : 'Нет данных';
      const balance = data.snapshots.balance;
      card.querySelector('.balance').textContent = balance ? `${money.format(balance.amount)}${saved(balance.checkedAt, data) ? ' · сохранено' : ''}` : 'Недоступно';
    } else if (name === 'github') {
      const monthly = data.snapshots.monthToDate?.month === ranges.today.slice(0, 7) ? data.snapshots.monthToDate : null;
      if (period === 'month' && monthly) spend.textContent = `${number.format(monthly.credits)} AI Credits · месячный отчёт${saved(monthly.checkedAt, data)}`;
      else spend.textContent = filtered.some((item) => item.unit === 'ai_credits') ? `${number.format(total('ai_credits'))} AI Credits · ${coverage('ai_credits')}` : 'Нет данных';
      const hasMonthlyOverage = period === 'month' && typeof monthly?.overageUsd === 'number';
      const overageAmount = hasMonthlyOverage
        ? monthly.overageUsd
        : filtered.some((item) => item.unit === 'usd_overage') ? total('usd_overage') : null;
      const overage = card.querySelector('.overage');
      overage.closest('.line').hidden = overageAmount !== null && money.format(overageAmount) === zeroMoney;
      overage.textContent = overageAmount === null ? 'Нет данных'
        : hasMonthlyOverage ? `${money.format(overageAmount)} · месячный отчёт${saved(monthly.overageCheckedAt, data)}`
        : `${money.format(overageAmount)} · ${coverage('usd_overage')}`;
      const quota = dashboard.copilotQuota;
      card.querySelector('.balance').textContent = quota ? `${number.format(quota.remaining)} AI Credits` : 'Не подтверждён';
      card.querySelector('.quota-label').textContent = quota
        ? `остаток квоты · снимок GitHub от ${quota.date}`
        : 'остаток квоты';
      renderCopilotReset();
    } else {
      renderCodexWindows(data);
      const tokenCount = card.querySelector('.tokens');
      const tokenLine = tokenCount.closest('.line');
      tokenLine.hidden = !filtered.some((item) => item.unit === 'codex_tokens');
      if (!tokenLine.hidden) {
        tokenCount.textContent = `${number.format(total('codex_tokens'))} · ${coverage('codex_tokens', 'дней отчёта')}`;
      }
    }
  }
  renderDailyTable(providers, start, ranges.today);
  document.querySelector('#refresh-time').textContent = dashboard.lastRefresh
    ? `Последняя проверка: ${utcTime(dashboard.lastRefresh)}`
    : 'Лимиты Codex — каждые 5 минут; остальные источники — каждые 15 минут';
}

async function load() {
  const response = await fetch('/api/dashboard');
  if (!response.ok) throw new Error('dashboard unavailable');
  dashboard = await response.json();
  render();
}
document.querySelectorAll('[data-period]').forEach((button) => button.addEventListener('click', () => {
  document.querySelector('.period .selected')?.classList.remove('selected');
  button.classList.add('selected');
  period = button.dataset.period;
  render();
}));
document.querySelector('#refresh').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = 'Обновление…';
  try {
    const response = await fetch('/api/refresh', { method: 'POST' });
    if (!response.ok) throw new Error('refresh failed');
    await load();
  } catch { document.querySelector('#days-status').textContent = 'Не удалось обновить данные.'; }
  finally { button.disabled = false; button.innerHTML = '<span aria-hidden="true">↻</span> Обновить'; }
});
load().catch(() => { document.querySelector('#days-status').textContent = 'Не удалось загрузить локальный дашборд.'; });
setInterval(() => load().catch(() => {
  if (!dashboard) return;
  renderCopilotReset();
  renderCodexWindows(dashboard.providers.chatgpt, true);
}), 5000);
