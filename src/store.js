import { DatabaseSync } from 'node:sqlite';
import { dirname, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

export function openStore(file) {
  const path = file === ':memory:' ? file : resolve(file);
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS provider_status (
      provider TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      last_success TEXT,
      last_attempt TEXT,
      message TEXT
    );
    CREATE TABLE IF NOT EXISTS daily_usage (
      provider TEXT NOT NULL,
      day TEXT NOT NULL,
      amount REAL NOT NULL,
      unit TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider, day, unit)
    );
    CREATE TABLE IF NOT EXISTS daily_models (
      provider TEXT NOT NULL,
      day TEXT NOT NULL,
      models_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider, day)
    );
    CREATE TABLE IF NOT EXISTS snapshots (
      provider TEXT NOT NULL,
      name TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (provider, name)
    );
    CREATE TABLE IF NOT EXISTS codex_weekly_samples (
      day TEXT PRIMARY KEY,
      sampled_at TEXT NOT NULL,
      window_kind TEXT NOT NULL,
      resets_at TEXT NOT NULL,
      remaining_percent REAL NOT NULL
    );
  `);
  return db;
}

export function saveProvider(db, { provider, usage = [], modelDays = [], snapshots = {}, state = 'available', message = null, now = new Date() }) {
  const at = now.toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const upsert = db.prepare(`INSERT INTO daily_usage(provider,day,amount,unit,updated_at)
      VALUES(?,?,?,?,?) ON CONFLICT(provider,day,unit) DO UPDATE SET amount=excluded.amount,updated_at=excluded.updated_at`);
    for (const item of usage) upsert.run(provider, item.day, item.amount, item.unit, at);
    const models = db.prepare(`INSERT INTO daily_models(provider,day,models_json,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(provider,day) DO UPDATE SET models_json=excluded.models_json,updated_at=excluded.updated_at
      WHERE excluded.updated_at >= daily_models.updated_at`);
    for (const { day, entries } of modelDays) models.run(provider, day, JSON.stringify(entries), at);
    const snap = db.prepare(`INSERT INTO snapshots(provider,name,value_json,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(provider,name) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`);
    for (const [name, value] of Object.entries(snapshots)) snap.run(provider, name, JSON.stringify(value), at);
    if (provider === 'chatgpt') {
      const weeklyWindow = snapshots.windows?.find((window) => window.bucketId === 'codex'
        && window.windowDurationMins === 7 * 24 * 60 && window.resetsAt > at);
      if (weeklyWindow) {
        db.prepare(`INSERT INTO codex_weekly_samples(day,sampled_at,window_kind,resets_at,remaining_percent)
          VALUES(?,?,?,?,?)
          ON CONFLICT(day) DO UPDATE SET sampled_at=excluded.sampled_at,window_kind=excluded.window_kind,
            resets_at=excluded.resets_at,remaining_percent=excluded.remaining_percent
          WHERE excluded.sampled_at >= codex_weekly_samples.sampled_at`)
          .run(at.slice(0, 10), at, weeklyWindow.kind, weeklyWindow.resetsAt, weeklyWindow.remainingPercent);
      }
    }
    db.prepare(`INSERT INTO provider_status(provider,state,last_success,last_attempt,message) VALUES(?,?,?,?,?)
      ON CONFLICT(provider) DO UPDATE SET state=excluded.state,last_success=excluded.last_success,last_attempt=excluded.last_attempt,message=excluded.message`)
      .run(provider, state, at, at, message);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function failProvider(db, provider, message, now = new Date(), state = 'error') {
  const previous = db.prepare('SELECT last_success FROM provider_status WHERE provider=?').get(provider);
  db.prepare(`INSERT INTO provider_status(provider,state,last_success,last_attempt,message) VALUES(?,?,?,?,?)
    ON CONFLICT(provider) DO UPDATE SET state=excluded.state,last_attempt=excluded.last_attempt,message=excluded.message`)
    .run(provider, state, previous?.last_success ?? null, now.toISOString(), message);
}

export function unavailableProvider(db, provider, now = new Date()) {
  const previous = db.prepare('SELECT last_success FROM provider_status WHERE provider=?').get(provider);
  db.prepare(`INSERT INTO provider_status(provider,state,last_success,last_attempt,message) VALUES(?,?,?,?,?)
    ON CONFLICT(provider) DO UPDATE SET state=excluded.state,last_attempt=excluded.last_attempt,message=excluded.message`)
    .run(provider, 'unavailable', previous?.last_success ?? null, now.toISOString(), 'Источник не настроен');
}

export function providerData(db, provider) {
  const status = db.prepare('SELECT * FROM provider_status WHERE provider=?').get(provider) ?? {
    provider, state: 'unavailable', last_success: null, last_attempt: null, message: null,
  };
  const usage = db.prepare('SELECT day,amount,unit FROM daily_usage WHERE provider=? ORDER BY day').all(provider);
  const stored = db.prepare('SELECT name,value_json,updated_at FROM snapshots WHERE provider=?').all(provider);
  const snapshots = Object.fromEntries(stored.map(({ name, value_json }) => [name, JSON.parse(value_json)]));
  const stale = Boolean(status.last_success && Date.now() - Date.parse(status.last_success) > 30 * 60_000);
  if (status.state === 'available' && stale) status.state = 'stale';
  const data = { ...status, stale, usage, snapshots };
  if (provider === 'openrouter' || provider === 'github') {
    const unit = provider === 'openrouter' ? 'credits_usd' : 'ai_credits';
    const rows = db.prepare(`
      SELECT models.day, models.models_json, models.updated_at < usage.updated_at AS stale
      FROM daily_models AS models
      JOIN daily_usage AS usage ON usage.provider=models.provider AND usage.day=models.day AND usage.unit=?
      WHERE models.provider=? ORDER BY models.day
    `).all(unit, provider);
    return { ...data, modelDays: rows.map((row) => ({ day: row.day, entries: JSON.parse(row.models_json), stale: Boolean(row.stale) })) };
  }
  if (provider !== 'chatgpt') return data;
  const weeklyUsage = db.prepare(`
    SELECT sample.day, previous.remaining_percent - sample.remaining_percent AS amount,
      previous.sampled_at AS fromAt, sample.sampled_at AS toAt
    FROM codex_weekly_samples AS sample
    JOIN codex_weekly_samples AS previous ON previous.day = date(sample.day, '-1 day')
      AND previous.window_kind = sample.window_kind AND previous.resets_at = sample.resets_at
    WHERE previous.remaining_percent >= sample.remaining_percent
    ORDER BY sample.day
  `).all();
  const windowsUpdatedAt = stored.find(({ name }) => name === 'windows')?.updated_at ?? null;
  return { ...data, windowsUpdatedAt, weeklyUsage };
}
