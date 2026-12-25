// The platform stops any code that runs longer than about 3 seconds, and a task that was stopped or
// threw is not started again. So a search is a chain of small tasks with its state in the database:
//   startDigest (cron) or /now -> scanSource, one per source -> deliver, one vacancy each -> summary
// A task puts the next one in the queue BEFORE its own risky work, and a late "deliver" (the
// watchdog) closes a run whose chain broke.
import { api, db, tasks } from 'sdk';
import { and, eq, inArray, isNull, sql } from 'sdk/db';
import { allowedUsers, deliveries, runs, runSources, subscriptions } from '../schema.js';
import { BATCH_SIZE, nextBatch, nextOffset, rolesFor, scan } from './vacancies.js';

const MAX_RESULTS = 5;
const MAX_USERS = 2;
const SCAN_WAIT_S = 90;     // after this, a source with no result counts as unavailable
const WATCHDOG_S = 150;
const BUSY_S = 300;         // one search per chat at a time
const GIVE_UP_S = 3600;     // stop trying to deliver a run this old
const MAX_DELAY_S = 86000;  // a task can wait 24 hours at most

export function escapeHtml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function format(vacancy) {
  return `<b>${escapeHtml(vacancy.title)}</b>\n🏢 ${escapeHtml(vacancy.company || 'Company not specified')}\n📍 ${escapeHtml(vacancy.location || 'Location not specified')}\n🎯 ${escapeHtml(rolesFor(vacancy).join(', '))}\n🔗 <a href="${escapeHtml(vacancy.url)}">Open vacancy</a>\n<i>Source: ${escapeHtml(vacancy.source)}</i>`;
}
async function tell(chatId, text) {
  await api.sendMessage({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true });
}
const ageOf = (run) => (Date.now() - run.startedAt.getTime()) / 1000;
const getRun = (runId) => db.select().from(runs).where(eq(runs.id, runId)).get();

export async function isAllowed(chatId) {
  return Boolean(await db.select().from(allowedUsers).where(eq(allowedUsers.chatId, chatId)).get());
}

export async function admit(chatId) {
  if (await isAllowed(chatId)) return true;
  if ((await db.$count(allowedUsers)) >= MAX_USERS) return false;
  await db.insert(allowedUsers).values({ chatId }).onConflictDoNothing({ target: allowedUsers.chatId }).run();
  return isAllowed(chatId);
}

/** Starts a search. "started", "busy" (another is going on) or "duplicate" (this run already exists). */
export async function startRun(chatId, runId) {
  if (await getRun(runId)) return 'duplicate';
  // conditions take plain values only: a Date is refused by the platform's db, so unix seconds
  const recent = Math.floor(Date.now() / 1000) - BUSY_S;
  const active = await db.select().from(runs).where(and(eq(runs.chatId, chatId), isNull(runs.finishedAt), sql`${runs.startedAt} > ${recent}`)).get();
  if (active) return 'busy';

  await db.insert(subscriptions).values({ chatId }).onConflictDoNothing({ target: subscriptions.chatId }).run();
  const { sourceOffset } = await db.select().from(subscriptions).where(eq(subscriptions.chatId, chatId)).get();
  const created = await db.insert(runs).values({ id: runId, chatId, sourceOffset, startedAt: new Date() })
    .onConflictDoNothing({ target: runs.id }).run();
  if (!created.rowsAffected) return 'duplicate';

  await tasks.enqueue('deliver', { runId }, { delay: WATCHDOG_S });
  // left behind by a run that never ended: they may be found and sent again
  await db.delete(deliveries).where(and(eq(deliveries.chatId, chatId), eq(deliveries.status, 'queued'))).run();
  await db.update(subscriptions).set({ sourceOffset: nextOffset(sourceOffset), updatedAt: new Date() }).where(eq(subscriptions.chatId, chatId)).run();
  await tasks.enqueue('scanSource', { runId, index: 0 });
  return 'started';
}

export async function startDaily() {
  const day = new Date().toISOString().slice(0, 10);
  for (const user of await db.select().from(allowedUsers).all()) {
    try {
      console.log('daily digest', user.chatId, await startRun(user.chatId, `${user.chatId}:${day}`));
    } catch (error) {
      console.error('daily digest did not start', user.chatId, String(error?.message ?? error));
    }
  }
}

async function recordSource(runId, index, ok, error = null) {
  await db.insert(runSources).values({ id: `${runId}:${index}`, runId, ok, error })
    .onConflictDoNothing({ target: runSources.id }).run();
}

export async function scanOne({ runId, index, attempt = 0 }) {
  const run = await getRun(runId);
  if (!run || run.finishedAt) return;
  if (attempt === 0) {
    if (index + 1 < BATCH_SIZE) await tasks.enqueue('scanSource', { runId, index: index + 1 });
    else await tasks.enqueue('deliver', { runId });
  }
  let found;
  try {
    found = await scan(nextBatch(run.sourceOffset)[index]);
  } catch (error) {
    const message = String(error?.message ?? error).slice(0, 200);
    // a 4xx answer stays the same a moment later; a network error or a 5xx gets one more try
    if (attempt === 0 && !(error?.status >= 400 && error.status < 500)) {
      await tasks.enqueue('scanSource', { runId, index, attempt: 1 }, { delay: 10 });
    } else {
      await recordSource(runId, index, 0, message);
    }
    return;
  }
  const byId = new Map(found.map((vacancy) => [`${run.chatId}:${vacancy.url}`, vacancy]));
  const ids = [...byId.keys()];
  for (let i = 0; i < ids.length; i += 50) {
    const known = await db.select().from(deliveries).where(inArray(deliveries.id, ids.slice(i, i + 50))).all();
    for (const row of known) byId.delete(row.id);
  }
  const fresh = [...byId].slice(0, MAX_RESULTS)
    .map(([id, vacancy]) => ({ id, chatId: run.chatId, url: vacancy.url, status: 'queued', runId, body: format(vacancy) }));
  if (fresh.length) await db.insert(deliveries).values(fresh).onConflictDoNothing({ target: deliveries.id }).run();
  await recordSource(runId, index, 1);
}

const inRun = (runId, status) => and(eq(deliveries.runId, runId), eq(deliveries.status, status));

/** One step: wait for the sources, or send one vacancy, or finish with the summary. */
export async function deliverOne({ runId }) {
  const run = await getRun(runId);
  if (!run || run.finishedAt) return;
  const age = ageOf(run);
  const scanned = await db.$count(runSources, eq(runSources.runId, runId));
  if (scanned < BATCH_SIZE && age < SCAN_WAIT_S) {
    await tasks.enqueue('deliver', { runId }, { delay: 10 });
    return;
  }
  const taken = (await db.$count(deliveries, inRun(runId, 'sent'))) + (await db.$count(deliveries, inRun(runId, 'sending')));
  const next = taken < MAX_RESULTS && age < GIVE_UP_S
    ? await db.select().from(deliveries).where(inRun(runId, 'queued')).limit(1).get()
    : null;
  if (!next) return finish(run);

  // Claim first: of two tasks at the same row only one gets it, and a task cut off in the middle of
  // sending leaves the row claimed, so the vacancy cannot come twice.
  const claim = await db.update(deliveries).set({ status: 'sending' })
    .where(and(eq(deliveries.id, next.id), eq(deliveries.status, 'queued'))).run();
  if (claim.rowsAffected) {
    const settle = (values) => db.update(deliveries).set(values).where(eq(deliveries.id, next.id)).run();
    try {
      await tell(run.chatId, next.body);
      await settle({ status: 'sent', sentAt: new Date(), body: null });
    } catch (error) {
      const message = String(error?.description ?? error?.message ?? error).slice(0, 200);
      console.error('vacancy not sent', next.id, message);
      const wait = error?.parameters?.retry_after;
      if (wait) {
        await settle({ status: 'queued' });
        await tasks.enqueue('deliver', { runId }, { delay: Math.min(wait + 1, MAX_DELAY_S) });
        return;
      }
      if (error?.code === 403) {  // the user blocked the bot: nothing more will get through
        await settle({ status: 'queued' });
        return close(run);
      }
      // 4xx = surely not delivered; anything else = unknown, and stays "sending"
      await settle(error?.code >= 400 && error.code < 500 ? { status: 'failed', error: message } : { error: message });
    }
  }
  await tasks.enqueue('deliver', { runId }, { delay: 1 });  // Telegram asks for at most one message a second per chat
}

async function close(run) {
  const closed = await db.update(runs).set({ finishedAt: new Date() }).where(and(eq(runs.id, run.id), isNull(runs.finishedAt))).run();
  if (!closed.rowsAffected) return false;
  await db.delete(deliveries).where(inRun(run.id, 'queued')).run();
  return true;
}

async function finish(run) {
  if (!(await close(run))) return;
  const sent = await db.$count(deliveries, inRun(run.id, 'sent'));
  const failed = await db.$count(deliveries, inRun(run.id, 'failed'));
  const unknown = await db.$count(deliveries, inRun(run.id, 'sending'));
  const read = await db.$count(runSources, and(eq(runSources.runId, run.id), eq(runSources.ok, 1)));
  const names = nextBatch(run.sourceOffset).map(([name]) => name).join(', ');
  const lines = [sent ? `Daily digest: sent ${sent} new vacancy matches.` : 'Daily digest: no new matching vacancies in this batch.'];
  lines.push(`Scanned: ${escapeHtml(names)}.${read < BATCH_SIZE ? ` Sources unavailable: ${BATCH_SIZE - read}.` : ''}`);
  if (failed + unknown) lines.push(`Not delivered or not confirmed: ${failed + unknown}.`);
  try {
    await tell(run.chatId, lines.join('\n'));
  } catch (error) {
    const wait = error?.parameters?.retry_after;
    if (!wait || ageOf(run) > GIVE_UP_S) return console.error('summary not sent', run.id, String(error?.description ?? error));
    await db.update(runs).set({ finishedAt: null }).where(eq(runs.id, run.id)).run();
    await tasks.enqueue('deliver', { runId: run.id }, { delay: Math.min(wait + 1, MAX_DELAY_S) });
  }
}
