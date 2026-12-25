// Stand-in for the platform SDK: a real SQLite database through Drizzle (the SDK's query builder
// follows it), a task queue with a clock of its own, and a Telegram and an internet the test scripts.
import { DatabaseSync } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import { getTableConfig, sqliteTable } from 'drizzle-orm/sqlite-core';
import * as orm from 'drizzle-orm';
const { sql } = orm;
export const { and, inArray, isNull } = orm;
export { sql };
// like the platform, conditions refuse a Date
const plain = (op) => (column, value) => {
  if (value instanceof Date) throw new TypeError('db: unsupported value type: object');
  return op(column, value);
};
export const eq = plain(orm.eq);
export const gt = plain(orm.gt);
export { integer, text } from 'drizzle-orm/sqlite-core';

export const table = sqliteTable;
let base;
export const db = drizzle(async (query, params, method) => {
  const statement = base.prepare(query);
  if (method === 'run') return { rows: [], rowsAffected: Number(statement.run(...params).changes) };
  statement.setReturnArrays(true);
  const rows = statement.all(...params);
  return { rows: method === 'get' ? rows[0] : rows };
});

export const world = {};
export function reset(tables) {
  base = new DatabaseSync(':memory:');
  for (const t of tables) {
    const { name, columns } = getTableConfig(t);
    base.exec(`CREATE TABLE ${name} (${columns.map((c) => {
      const d = c.default;
      const value = d === undefined ? '' : ` DEFAULT ${typeof d === 'object' ? '(unixepoch())' : typeof d === 'string' ? `'${d}'` : d}`;
      return `${c.name} ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}${c.notNull ? ' NOT NULL' : ''}${value}`;
    }).join(', ')})`);
  }
  Object.assign(world, { now: Date.UTC(2026, 11, 24, 7), queue: [], messages: [], fetch: null, send: null, enqueues: 0 });
}
Date.now = () => world.now;

export const tasks = {
  async enqueue(name, input = {}, { delay = 0 } = {}) {
    if (delay > 86400) throw new Error('a task can be set up to 24 hours ahead');
    world.enqueues += 1;
    world.queue.push({ name, input: structuredClone(input), at: world.now + delay * 1000 });
  },
};
export const api = {
  async sendMessage(message) {
    await world.send?.(message);
    world.messages.push(message);
  },
};
export const fetch = (url) => world.fetch(url);
export const hang = () => new Promise(() => {});
export const botError = (code, parameters = {}) => Object.assign(new Error(`Bot API ${code}`), { code, description: `error ${code}`, parameters });
