# Humble Steam Redeemer

Web GUI to export your Humble Bundle library via headless Playwright, check Steam ownership, filter by platform/key status/ownership, and redeem keys in bulk.

## Quick Start (Docker — Recommended)

Pull the pre-built image from GitHub Container Registry and mount `./data` for persistent sessions and exports:

```bash
docker run -d \
  --name humble-steam-redeem \
  -p 3000:3000 \
  -v "${PWD}/data:/app/data" \
  ghcr.io/jollyjoyce1995/humble-steam-redeem:latest
```

Then open **<http://localhost:3000>**.

> Or build the image locally:
> ```bash
> docker build -t humble-steam-redeem .
> docker run -d --name humble-steam-redeem -p 3000:3000 -v "${PWD}/data:/app/data" humble-steam-redeem
> ```

## Quick Start (Local Node.js)

Requires **Node.js 22.18+** (or Node 25+):

```bash
npm install
npx playwright install chromium
npm start
```

Then open **<http://localhost:3000>**.

## How to Use

1. **Sign in to Humble Bundle** (email/password + verification code, or paste your `ory_session` cookie) and click **Export / Refresh Games**.
2. **Sign in to Steam** via **QR code** (Steam Mobile App) or **username/password + 2FA**. Optionally add a Steam Web API key for full DLC ownership matching.
3. **Filter & Browse** games grouped by month (newest first), using search and the multiselect **Platform**, **Key Status**, and **Steam Ownership** filters.
4. **Redeem** individual games, checked selections, a whole month, or all unowned keys. Unrevealed Humble keys are revealed automatically in headless mode, and Steam rate limits are handled automatically.

## Data Storage

All runtime files live inside `./data` (or `/app/data` in Docker) so you can back up or delete everything in one place:

- `data/.state/humble-cookies.json` — Humble Bundle session cookies
- `data/.state/steam-cookies.json` — Steam session cookies & refresh token
- `data/.state/steam-applist-cache.json` — Cached Steam store app list (24h)
- `data/config.json` — Saved Steam Web API key
- `data/humble-games.json` — Exported Humble Bundle library
- `data/redeemed.json`, `data/already_owned.json`, `data/errored.json` — Redemption logs

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Web server port |
| `HOST` | `0.0.0.0` | Web server bind address |
| `DATA_DIR` | `./data` | Directory for all state, config, exports, and JSON logs |
| `HUMBLE_HEADLESS` | `true` | Set to `false` locally to inspect Playwright visually |
| `STEAM_API_KEY` | — | Optional Steam Web API key |
