import test from 'node:test';
import assert from 'node:assert/strict';
import { createScheduler } from '../src/scheduler.js';

function clock() {
  let time = 0, id = 0;
  const timers = new Map();
  return {
    now: () => new Date(time),
    setTimer(fn, delay) { const key = ++id; timers.set(key, { at: time + delay, fn }); return key; },
    clearTimer(key) { timers.delete(key); },
    async advance(ms) {
      const end = time + ms;
      while (true) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        time = next[1].at;
        timers.delete(next[0]);
        next[1].fn();
        await new Promise(setImmediate);
      }
      time = end;
      await new Promise(setImmediate);
    },
    timerDelays() { return [...timers.values()].map(({ at }) => at - time).sort((a, b) => a - b); },
  };
}
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const make = (c, codexRefresh, otherRefresh = async () => {}) => createScheduler({}, {}, {
  now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, codexRefresh, otherRefresh,
});

test('startup and independent 5/15 minute schedules', async () => {
  const c = clock(), calls = [];
  const scheduler = make(c, async () => { calls.push(['codex', c.now().getTime()]); return { retryable: false }; },
    async () => calls.push(['other', c.now().getTime()]));
  scheduler.start();
  await c.advance(0);
  assert.deepEqual(calls.map(([name]) => name).sort(), ['codex', 'other']);
  assert.deepEqual(c.timerDelays(), [300_000, 900_000]);
  await c.advance(300_000);
  assert.equal(calls.filter(([name]) => name === 'codex').length, 2);
  assert.equal(calls.filter(([name]) => name === 'other').length, 1);
  await c.advance(600_000);
  assert.equal(calls.filter(([name]) => name === 'other').length, 2);
  await scheduler.stop();
});

test('Codex retries 1/2/5 minutes, then regular cadence; success resets retries', async () => {
  const c = clock(); let retryable = true, calls = 0;
  const scheduler = make(c, async () => { calls++; return { retryable }; });
  scheduler.start(); await c.advance(0);
  assert.deepEqual(c.timerDelays(), [60_000, 900_000]);
  await c.advance(60_000); assert.deepEqual(c.timerDelays(), [120_000, 840_000]);
  await c.advance(120_000); assert.deepEqual(c.timerDelays(), [300_000, 720_000]);
  await c.advance(300_000); assert.deepEqual(c.timerDelays(), [300_000, 420_000]);
  retryable = false;
  await c.advance(300_000); assert.deepEqual(c.timerDelays(), [120_000, 300_000]);
  retryable = true;
  await c.advance(300_000); assert.deepEqual(c.timerDelays(), [60_000, 720_000]);
  assert.equal(calls, 6);
  await scheduler.stop();
});

test('manual refresh joins active groups once and does not disturb schedules', async () => {
  const c = clock(), cd = deferred(), od = deferred(); let cc = 0, oc = 0;
  const scheduler = make(c, () => { cc++; return cd.promise; }, () => { oc++; return od.promise; });
  scheduler.start(); await Promise.resolve();
  const manual = scheduler.refresh();
  assert.equal(cc, 1); assert.equal(oc, 1);
  cd.resolve({ retryable: false }); od.resolve();
  await Promise.all([manual, c.advance(0)]);
  assert.deepEqual(c.timerDelays(), [300_000, 900_000]);
  await scheduler.stop();
});

test('manual refresh while idle preserves existing planned timers without duplicating them', async () => {
  const c = clock(); let cc = 0, oc = 0;
  const scheduler = make(c, async () => { cc++; return { retryable: false }; }, async () => { oc++; });
  scheduler.start(); await c.advance(0);
  await scheduler.refresh();
  assert.equal(cc, 2);
  assert.equal(oc, 2);
  assert.deepEqual(c.timerDelays(), [300_000, 900_000]);
  await c.advance(300_000);
  assert.equal(cc, 3);
  assert.deepEqual(c.timerDelays(), [300_000, 600_000]);
  await scheduler.stop();
});

test('a manual Codex failure starts retries and manual recovery cancels a pending retry', async () => {
  const c = clock();
  let retryable = false;
  const scheduler = make(c, async () => ({ retryable }));
  scheduler.start();
  await c.advance(0);
  await c.advance(60_000);
  retryable = true;
  await scheduler.refresh();
  assert.deepEqual(c.timerDelays(), [60_000, 840_000]);
  retryable = false;
  await scheduler.refresh();
  assert.deepEqual(c.timerDelays(), [300_000, 840_000]);
  await scheduler.stop();
});

test('other-provider cadence continues while Codex is pending; stop waits and cancels timers', async () => {
  const c = clock(), cd = deferred(); let cc = 0, oc = 0, closed = false;
  const scheduler = make(c, () => { cc++; return cd.promise; }, async () => { oc++; });
  scheduler.start(); await Promise.resolve(); await c.advance(0);
  await c.advance(900_000);
  assert.equal(cc, 1); assert.equal(oc, 2);
  const stopped = scheduler.stop().then(() => { closed = true; });
  await Promise.resolve(); assert.equal(closed, false);
  cd.resolve({ retryable: false }); await stopped;
  assert.equal(closed, true); assert.deepEqual(c.timerDelays(), []);
});

test('permanent Codex failures use only normal cadence and rejections are contained', async () => {
  const c = clock(); let calls = 0;
  const scheduler = make(c, async () => { calls++; throw new Error('permanent'); });
  scheduler.start(); await c.advance(0);
  assert.deepEqual(c.timerDelays(), [300_000, 900_000]);
  await c.advance(300_000); assert.equal(calls, 2);
  await scheduler.stop();
});
