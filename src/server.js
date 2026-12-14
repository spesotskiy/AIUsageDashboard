import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { openStore, providerData } from './store.js';
import { readCopilotQuotaSnapshot } from './providers.js';
import { createScheduler } from './scheduler.js';
import { dayRange, resetAtNextMonth } from './dates.js';

const root = dirname(fileURLToPath(import.meta.url));
let fileEnv = {};
try {
  fileEnv = parseEnv(await readFile('.env', 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw new Error('Не удалось загрузить локальный .env');
}
const env = { ...fileEnv, ...process.env };

const host = env.HOST || '127.0.0.1';
if (host !== '127.0.0.1') throw new Error('Разрешён только HOST=127.0.0.1');
const port = Number(env.PORT || 4317);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Некорректный PORT');
const db = openStore(env.DB_PATH || './data/usage.sqlite');
const getProviders = () => Object.fromEntries(['openrouter', 'github', 'chatgpt'].map((name) => [name, providerData(db, name)]));
let lastRefresh = null;
let stopping = false;
const scheduler = createScheduler(db, env, { onRefresh: () => { lastRefresh = new Date().toISOString(); } });
let boundHost;
let localUrl;
const resources = {
  'GET /': ['../public/index.html', 'text/html; charset=utf-8'],
  'GET /app.js': ['../public/app.js', 'text/javascript; charset=utf-8'],
  'GET /style.css': ['../public/style.css', 'text/css; charset=utf-8'],
};

const server = createServer(async (req, res) => {
  try {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    if ((req.headers.host !== localUrl.host && req.headers.host !== boundHost) || req.headers['x-forwarded-host']) {
      res.writeHead(403);
      return res.end('Запрещённый Host');
    }
    const url = new URL(req.url, localUrl);
    if (url.origin !== localUrl.origin) {
      res.writeHead(400);
      return res.end('Некорректный URL');
    }
    const resource = resources[`${req.method} ${url.pathname}`];
    if (resource) {
      const file = await readFile(resolve(root, resource[0]));
      res.writeHead(200, { 'Content-Type': resource[1] });
      return res.end(file);
    }
    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      const now = new Date();
      const providers = getProviders();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      const copilotQuota = readCopilotQuotaSnapshot(env.GITHUB_COPILOT_QUOTA_SNAPSHOT, now);
      return res.end(JSON.stringify({ providers, ranges: dayRange(now), copilotResetAt: resetAtNextMonth(now), copilotQuota, lastRefresh }));
    }
    if (req.method === 'POST' && url.pathname === '/api/refresh') {
      if (req.headers.origin !== localUrl.origin) {
        res.writeHead(403);
        return res.end('Запрещённый Origin; требуется same-origin Origin');
      }
      if (stopping) {
        res.writeHead(503);
        return res.end('Сервер завершает работу');
      }
      await scheduler.refresh();
      const providers = getProviders();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ providers, lastRefresh }));
    }
    res.writeHead(404);
    res.end('Not found');
  } catch {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    if (!res.writableEnded) res.end('Внутренняя ошибка локального сервера');
    console.error('Ошибка локального HTTP-сервера');
  }
});

server.listen(port, host, () => {
  if (stopping) return;
  boundHost = `${host}:${server.address().port}`;
  localUrl = new URL(`http://${boundHost}`);
  console.log(`Локальный дашборд: http://${boundHost}`);
  scheduler.start();
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  if (stopping) return;
  stopping = true;
  await Promise.allSettled([new Promise((done) => server.close(done)), scheduler.stop()]);
  db.close();
});
