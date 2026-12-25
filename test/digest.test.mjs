import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import * as schema from '../tgcloud/schema.js';
import message from '../tgcloud/handlers/message.js';
import startDigest from '../tgcloud/tasks/startDigest.js';
import scanSource from '../tgcloud/tasks/scanSource.js';
import deliver from '../tgcloud/tasks/deliver.js';
import { botError, db, hang, reset, world } from './fake-sdk.mjs';

const CHAT = 111;
const TASKS = { startDigest, scanSource, deliver };
const RealDate = Date;
// new Date() follows the test clock too
globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [world.now])); } static now() { return world.now; } };

const item = (n) => `<item><title>Community Manager at Firm${n}</title><link>https://jobs.test/${n}</link><location>Remote</location></item>`;
const feed = (...numbers) => ({ ok: true, status: 200, text: async () => numbers.map(item).join(''), json: async () => ({}) });
const refused = (status) => ({ ok: false, status, statusText: 'x' });
const isFeed = (url) => url.includes('cryptocurrencyjobs');
const vacancies = () => world.messages.filter((m) => m.text.includes('Open vacancy')).map((m) => m.text.match(/jobs\.test\/(\d+)/)[1]);
const summaries = () => world.messages.filter((m) => m.text.startsWith('Daily digest'));

// Runs one task as the platform does: a throw or a cut-off ends it, and it is not started again.
async function runTask({ name, input }) {
  let timer;
  const before = world.enqueues;
  await Promise.race([
    TASKS[name](input, { task: { name } }).catch((e) => console.error('task threw', name, e)),
    new Promise((resolve) => { timer = setTimeout(resolve, 60); }),
  ]);
  clearTimeout(timer);
  assert.ok(world.enqueues - before <= 4, `${name} put ${world.enqueues - before} tasks in the queue`);
}
async function drain(limit = 200) {
  for (let i = 0; world.queue.length; i += 1) {
    assert.ok(i < limit, 'the chain never ends');
    world.queue.sort((a, b) => a.at - b.at);
    const task = world.queue.shift();
    world.now = Math.max(world.now, task.at);
    await runTask(task);
  }
}
async function digest() { await runTask({ name: 'startDigest', input: {} }); await drain(); }

beforeEach(async () => {
  reset([schema.subscriptions, schema.deliveries, schema.runs, schema.runSources, schema.allowedUsers]);
  await db.insert(schema.allowedUsers).values({ chatId: CHAT }).run();
  world.fetch = async (url) => (isFeed(url) ? feed(1, 2) : feed());
});

test('sends every new vacancy once, then one summary', async () => {
  await digest();
  assert.deepEqual(vacancies().sort(), ['1', '2']);
  assert.equal(summaries().length, 1);
  assert.match(summaries()[0].text, /sent 2 new/);
  assert.match(summaries()[0].text, /Scanned 20 of 20 sources\.$/);
});

test('every search reads all the sources', async () => {
  const read = new Set();
  world.fetch = async (url) => { read.add(url); return feed(); };
  await digest();
  assert.equal(read.size, 20);
  read.clear();
  world.now += 86400_000;
  await digest();
  assert.equal(read.size, 20);
});

test('a second start on the same day does nothing', async () => {
  await digest();
  const count = world.messages.length;
  await digest();
  assert.equal(world.messages.length, count);
});

test('a vacancy seen before, also by the old version, is not sent again', async () => {
  await db.insert(schema.deliveries).values({ id: `${CHAT}:https://jobs.test/1`, chatId: CHAT, url: 'https://jobs.test/1' }).run();
  await digest();
  assert.deepEqual(vacancies(), ['2']);
  for (let day = 1; day <= 5; day += 1) {
    world.now += 86400_000;
    await digest();
  }
  assert.deepEqual(vacancies(), ['2']);
  assert.equal(summaries().length, 6);
});

test('at most five a run; the rest can come later', async () => {
  world.fetch = async (url) => (isFeed(url) ? feed(1, 2, 3, 4) : url.includes('t.me') || url.includes('solana') ? feed() : { ok: true, json: async () => ({}), text: async () =>
    [5, 6, 7, 8].map((n) => `<job><title>Moderator</title><url>https://jobs.test/${n}</url><location>Remote</location></job>`).join('') });
  await digest();
  assert.equal(vacancies().length, 5);
  assert.equal(await db.$count(schema.deliveries), 5);
});

test('a source that hangs is cut off, the others still arrive', async () => {
  world.fetch = async (url) => (isFeed(url) ? feed(1) : url.includes('web3vacancy') ? hang() : feed());
  await digest();
  assert.deepEqual(vacancies(), ['1']);
  assert.match(summaries()[0].text, /Scanned 19 of 20 sources\. Unavailable: Web3Vacancy\./);
});

test('a 5xx is tried once more, a 4xx is not', async () => {
  const calls = {};
  world.fetch = async (url) => {
    calls[url] = (calls[url] ?? 0) + 1;
    if (isFeed(url)) return calls[url] === 1 ? refused(502) : feed(1);
    return url.includes('web3vacancy') ? refused(404) : feed();
  };
  await digest();
  assert.deepEqual(vacancies(), ['1']);
  assert.equal(Object.entries(calls).find(([u]) => u.includes('web3vacancy'))[1], 1);
  assert.match(summaries()[0].text, /Scanned 19 of 20 sources\. Unavailable: Web3Vacancy\./);
});

test('flood control: waits as long as asked and loses or repeats nothing', async () => {
  let refusals = 2;
  let allowedAt = 0;
  world.send = async () => {
    assert.ok(world.now >= allowedAt, 'sent before Telegram allowed it');
    if (refusals > 0) { refusals -= 1; allowedAt = world.now + 40_000; throw botError(429, { retry_after: 40 }); }
  };
  await digest();
  assert.deepEqual(vacancies().sort(), ['1', '2']);
  assert.equal(summaries().length, 1);
});

test('flood control on the summary: it comes later, once', async () => {
  let once = true;
  world.send = async (m) => { if (m.text.startsWith('Daily') && once) { once = false; throw botError(429, { retry_after: 5 }); } };
  await digest();
  assert.equal(summaries().length, 1);
});

test('one refused vacancy does not stop the rest', async () => {
  world.send = async (m) => { if (m.text.includes('jobs.test/1')) throw botError(400); };
  await digest();
  assert.deepEqual(vacancies(), ['2']);
  assert.match(summaries()[0].text, /Not delivered or not confirmed: 1\./);
});

test('cut off while sending: never sent twice, the watchdog finishes the run', async () => {
  const tries = [];
  world.send = async (m) => { if (m.text.includes('jobs.test/1')) { tries.push(1); await hang(); } };
  await digest();
  world.now += 5 * 86400_000;
  await digest();
  assert.equal(tries.length, 1);
  assert.deepEqual(vacancies(), ['2']);
  assert.match(summaries()[0].text, /not confirmed: 1\./);
});

test('one user blocked the bot: the other still gets the digest', async () => {
  await db.insert(schema.allowedUsers).values({ chatId: 222 }).run();
  world.send = async (m) => { if (m.chat_id === CHAT) throw botError(403); };
  await digest();
  assert.equal(vacancies().length, 2);
  assert.ok(world.messages.every((m) => m.chat_id === 222));
});

test('/now answers at once, a repeated update or a second /now starts nothing', async () => {
  const now = (id) => message({ chat: { id: CHAT }, message_id: id, text: '/now' });
  await now(5);
  await now(5);
  await now(6);
  assert.match(world.messages[0].text, /Searching/);
  assert.equal(world.messages.filter((m) => m.text.includes('already running')).length, 1);
  await drain();
  assert.deepEqual(vacancies().sort(), ['1', '2']);
  assert.equal(summaries().length, 1);
});

test('/sources answers', async () => {
  await message({ chat: { id: CHAT }, message_id: 1, text: '/sources' });
  assert.match(world.messages[0].text, /Sources \(20\)/);
});
