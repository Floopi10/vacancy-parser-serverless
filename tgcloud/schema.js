import { table, integer, text, sql } from 'sdk/db';

export const subscriptions = table('subscriptions', {
  chatId: integer('chat_id').primaryKey(),
  sourceOffset: integer('source_offset').notNull().default(0),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});

// One row per vacancy and chat, so a vacancy is never offered twice. status:
//   queued  found, not sent yet (removed when its run ends)
//   sending claimed by a task; a row left here has an unknown outcome and is never sent again
//   sent    delivered (rows from before the background tasks are all this)
//   failed  Telegram refused it
export const deliveries = table('deliveries', {
  id: text('id').primaryKey(),
  chatId: integer('chat_id').notNull(),
  url: text('url').notNull(),
  sentAt: integer('sent_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
  status: text('status').notNull().default('sent'),
  runId: text('run_id'),
  body: text('body'),
  error: text('error'),
});

// One search for one chat: the daily one (id = chat:date, so a day has one) or a /now.
export const runs = table('runs', {
  id: text('id').primaryKey(),
  chatId: integer('chat_id').notNull(),
  sourceOffset: integer('source_offset').notNull().default(0),
  startedAt: integer('started_at', { mode: 'timestamp' }).notNull(),
  finishedAt: integer('finished_at', { mode: 'timestamp' }),
});

// How each source of a run ended. No row = its task was cut off.
export const runSources = table('run_sources', {
  id: text('id').primaryKey(),
  runId: text('run_id').notNull(),
  ok: integer('ok').notNull(),
  error: text('error'),
});

export const allowedUsers = table('allowed_users', {
  chatId: integer('chat_id').primaryKey(),
  addedAt: integer('added_at', { mode: 'timestamp' }).notNull().default(sql`(unixepoch())`),
});
