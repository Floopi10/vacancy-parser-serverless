# Web3 Vacancy Parser for Telegram

A Telegram bot that collects remote Web3 jobs for community managers, moderators, ambassadors and designers from 20 crypto job boards and sends them to the chat. It has no server: the bot, its database and its code all live on Telegram's own serverless platform.

## What it does

- Reads 20 Web3-only sources: Cryptocurrency Jobs, Web3Vacancy, ChainJobs, a Telegram jobs channel and the job boards of Solana, BNB Chain, Avalanche, Sui, Monad, Coinbase and VC portfolios (Dragonfly, Multicoin, Electric Capital, Variant and others).
- Keeps a vacancy only when the title matches one of four roles (English and Russian keywords) and the location is remote, worldwide or in Africa.
- Searches 4 sources per `/now` request and rotates through the list, so an answer comes in seconds instead of waiting on every board.
- Sends up to 5 new vacancies per batch and remembers what each chat has already seen.
- Sends a daily digest at 10:00 Moscow time, started by the platform's own schedule.
- Lets only the first two chats that send `/start` use it.

Commands: `/start`, `/now` (next batch of sources), `/sources`, `/id`.

## How it works

```
cron 07:00 UTC (tgcloud.jsonc) ─▶ tasks/startDigest ─┐
Telegram user ── /now ─▶ handlers/message ───────────┤
                                                     ▼
             tasks/scanSource × 4   one source each: fetch, filter, store new vacancies
                                                     ▼
             tasks/deliver × n      one message each, then the summary
```

Telegram stops code that runs longer than about 3 seconds and never restarts a task, so a search is a chain of small tasks with its state in the database (`lib/digest.js`):

- a source that hangs or fails is reported as unavailable and does not hold up the rest; a network error or a 5xx is tried once more;
- on flood control the task waits as long as Telegram asks;
- a vacancy is claimed before it is sent, so it is never sent twice. If a task is cut off in the middle of sending, that vacancy is not sent again and the summary says "not confirmed";
- a day has one digest per chat, however often it is started.

No runtime dependencies. `npm test` runs the whole chain on SQLite with a scripted Telegram.

## Run it

1. Create a bot in BotFather, open it → Serverless → CLI Access, and copy the CLI token.
2. `npm ci`, then `npx tgcloud login`, `npx tgcloud push` and `npx tgcloud migrate`.
3. The full `push` also turns on the daily schedule; `npx tgcloud tasks` shows its next run. Set `"enabled": false` in `tgcloud.jsonc` to pause it.

To try a change, link a second folder to a test bot (`npx tgcloud login` there) and never log that folder in to the real one.

Never commit the bot token or the CLI token; `.tgcloud/` and `.env*` are ignored.

## Status

Built in September 2026, moved to background tasks in December 2026.
