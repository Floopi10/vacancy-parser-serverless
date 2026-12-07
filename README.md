# Web3 Vacancy Parser for Telegram

A Telegram bot that collects remote Web3 jobs for community managers, moderators, ambassadors and designers from 20 crypto job boards and sends them to the chat. It has no server: the bot, its database and its code all live on Telegram's own serverless platform.

## What it does

- Reads 20 Web3-only sources: Cryptocurrency Jobs, Web3Vacancy, ChainJobs, a Telegram jobs channel and the job boards of Solana, BNB Chain, Avalanche, Sui, Monad, Coinbase and VC portfolios (Dragonfly, Multicoin, Electric Capital, Variant and others).
- Keeps a vacancy only when the title matches one of four roles (English and Russian keywords) and the location is remote, worldwide or in Africa.
- Searches 4 sources per `/now` request and rotates through the list, so an answer comes in seconds instead of waiting on every board.
- Sends up to 5 new vacancies per batch and remembers what each chat has already seen.
- Sends a daily digest at 10:00 Moscow time, started by GitHub Actions.
- Lets only the first two chats that send `/start` use it.

Commands: `/start`, `/now` (next batch of sources), `/sources`, `/id`.

## How it works

```
GitHub Actions cron 07:00 UTC ──▶ tgcloud run ──▶ Telegram Serverless (V8 isolate)
Telegram user ── /now ─────────────────────────────▶ handlers/message.js
                                                       ├─ lib/vacancies.js  fetch RSS / JSON / Getro boards / t.me page, filter
                                                       ├─ schema.js         seen vacancies, allowed chats
                                                       └─ Bot API           send cards with company, role, location, link
```

About 300 lines of JavaScript, no runtime dependencies.

## Run it

1. Create a bot in BotFather, open it → Serverless → CLI Access, and copy the CLI token.
2. `npm ci`, then `npx tgcloud login`, `npx tgcloud push` and `npx tgcloud migrate`.
3. For the daily digest, add the CLI token as the repository secret `TGCLOUD_TOKEN` and run Actions → "Daily Web3 vacancy digest" once to test.

Never commit the bot token or the CLI token; `.tgcloud/` and `.env*` are ignored.

## Status

Built in September 2026. GitHub turned the daily schedule off after 60 days without commits; it comes back when the workflow is re-enabled in the Actions tab.
