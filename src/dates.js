export function utcDate(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function addDays(date, amount) {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + amount);
  return utcDate(value);
}

export function dayRange(now = new Date()) {
  const today = utcDate(now);
  const weekday = new Date(`${today}T00:00:00.000Z`).getUTCDay();
  const weekStart = addDays(today, -((weekday + 6) % 7));
  return {
    today,
    weekStart,
    monthStart: `${today.slice(0, 7)}-01`,
    tomorrow: addDays(today, 1),
  };
}

export function resetAtNextMonth(now = new Date()) {
  const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return first.toISOString();
}
