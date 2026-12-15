# NBA Stats API

RESTful API backend for NBA statistics application using ESPN APIs. Built with an **API-first architecture** where all data transformation and processing happens on the backend, providing clean, pre-processed data to the frontend.

Monorepo documentation index: [`../docs/README.md`](../docs/README.md).

## Features

- **API-First Design**: All data extraction, transformation, and caching centralized on backend
- **Games Scoreboard**: Get games for any date with live scores, status, and featured games
- **Game Details**: Detailed game information with boxscore, player statistics, and pre-calculated top performers
- **Player Statistics**: Season statistics with pre-calculated top players by category
- **Team Information**: Team details, leaders, recent games, and schedules
- **Team Standings**: Current NBA standings with pre-formatted display values
- **Home Dashboard**: Aggregated data for home page (top performers, season leaders)
- **News Feed** — ESPN NBA summaries translated into Chinese on ECS via `/api/v2/nba/translated-news`
- **Caching**: In-memory caching for improved performance and reduced API calls

## Tech Stack

- Node.js
- Express.js
- ESPN API (Scoreboard, Summary, Player Stats, Standings, Team Info)
- In-memory caching with Map-based cache

## Architecture

### API-First Pattern

This backend follows an **API-first design pattern**:

1. **Data Fetching**: Backend fetches raw data from ESPN APIs
2. **Data Transformation**: All data extraction, flattening, and processing happens on backend
3. **Pre-calculation**: Derived data (top performers, leaders, featured games) is pre-calculated
4. **Clean Responses**: Frontend receives only the data it needs, in a clean, consistent format
5. **Caching**: Responses are cached to reduce redundant API calls

### Benefits

- **Simplified Frontend**: Frontend only consumes clean data, no complex processing
- **Better Performance**: Calculations done once on backend, cached for multiple requests
- **Maintainability**: All data logic centralized in one place
- **iOS-Ready**: Clean API structure makes it easy to build mobile apps
- **Consistency**: All endpoints follow the same pattern

## Getting Started

### Installation

```bash
npm install
```

### Environment Variables

**Quick Setup:**

1. Copy the example environment file:
   ```bash
   cp .env.example .env
   ```

2. The `.env` file is already configured with default values for local development.

**Manual Setup:**

If you prefer to create `.env` manually, use the following content:

```env
# Server Configuration
PORT=3000
NODE_ENV=development

# CORS Configuration
# For local development, use http://localhost:5173 (Vite default port)
CORS_ORIGIN=http://localhost:5173
```

**Environment Variables:**
- `PORT`: Server port (default: 3000)
- `NODE_ENV`: Environment (development/production)
- `CORS_ORIGIN`: Frontend URL for CORS (required for production)

**Note**: 
- The `.env` file is gitignored and won't be committed to the repository
- The project uses `dotenv` to automatically load environment variables from `.env` file
- Swish production runs on [ECS](#deployment). Keep production configuration in the service environment. For local testing, set `DISABLE_NEWS_CRON=true` and `DISABLE_PUSH_CRON=true` to avoid running duplicate jobs.

### Push notifications (Swish / Expo)

- `POST /api/v1/notifications/register` stores Expo push tokens. With **PostgreSQL** configured, tokens persist in table `push_tokens` (run `migrations/003_create_push_tokens.sql` on your DB). Without a DB, tokens are kept in memory only (lost on restart; not shared across instances).
- `POST /api/v1/notifications/unregister` accepts the current Expo token in the JSON body and returns `data.registered=false` on success. The mobile switch waits for this response before clearing its local preference.
- **Delivery remains paused** with `DISABLE_PUSH_CRON=true`. Registration and opt-out remain available. The old scheduler and subscription transfer are unconfirmed. Keep delivery paused until the owner approves resuming it after those checks.
- When enabled, checks run every minute for all subscribers. A final can trigger an MVP alert only if this process observed the game live within the previous 15 minutes. Deduplication is in memory. One active scheduler is essential.
- Season defaults for standings / ESPN stats scraping: `config/seasonDefaults.js` or env `NBA_STANDINGS_SEASON_YEAR`, `NBA_STANDINGS_SEASON_TYPE`, `NBA_ESPN_STATS_SEASON`.

### Database (PostgreSQL)

Optional but recommended for production: **news v2**, **push tokens**, **cached team basics** (`teams`), **cached standings** (`standings_snapshot_meta`, `standings_entries`), and **league calendar phase** (`league_seasons`). When Postgres is configured, **`GET /api/v1/nba/teams`** (used by Swish and other clients) fills and then serves the full team list from the DB when all 30 rows exist and are within TTL — no client changes. **`GET /api/v1/nba/teams/:abbrev`** upserts one row after each ESPN fetch. **`GET /api/v1/nba/standings`** persists a snapshot after each ESPN fetch and can serve from the DB within a short TTL (see `standingsService`). **`GET .../teams/by-id/:teamId`** is optional for diagnostics or future callers.

- ECS uses private PostgreSQL 17 RDS. Verify the target and `search_path=swish_v1,public` before applying reviewed migrations. Never copy a development database URL into production.
- **Migrations** (from repo root `nba-stats-api/`):
  - `npm run migrate` — runs every `migrations/*.sql` in lexical order.
  - `npm run migrate:league-seasons` — runs only [`migrations/004_create_league_seasons.sql`](./migrations/004_create_league_seasons.sql).
- The app does not auto-run migrations on boot.
- **`league_seasons`** — one row with `is_current = true` drives `seasonMeta` / postseason UI when present (see [`../docs/API_V1_SCHEMAS.md`](../docs/API_V1_SCHEMAS.md)). Flip phase with SQL `UPDATE` (examples in the migration file comments).
- **`GET /api/v1/app/config`** — returns `leagueSeason` (ESPN-shaped summary) or `null` if no DB row / DB off.

### Running

**Development:**
```bash
npm run dev
```

**Lint (ESLint 9 flat config, `eslint.config.mjs`):**
```bash
npm run lint
npm run lint:fix   # auto-fix where possible
```

**Production:**
```bash
npm start
```

Server runs on `http://localhost:3000` (or PORT from .env)

## API Endpoints

**Versioning:** Prefer **`/api/v1/nba/...`** (wrapped `{ success, data, meta }`). Examples below show the legacy **`/api/nba/...`** path for historical compatibility; replace the prefix with `/api/v1` for new clients.

### Games

#### Get Games for a Date
```
GET /api/nba/games/today?date=20251210&featured=true
```

**Query Parameters:**
- `date` (optional): Date in YYYYMMDD format (defaults to today)
- `featured` (optional): Set to `true` to get featured games separated from other games

**Response (without featured):**
```json
{
  "date": "2025-12-10",
  "totalGames": 5,
  "games": [
    {
      "gameId": "401809835",
      "gameStatus": 3,
      "gameStatusText": "Final",
      "homeTeam": {...},
      "awayTeam": {...}
    }
  ]
}
```

**Response (with featured=true):**
```json
{
  "date": "2025-12-10",
  "totalGames": 5,
  "games": [...],
  "featured": [
    {
      "gameId": "401809835",
      "featuredReason": "overtime",
      ...
    }
  ],
  "other": [...]
}
```

**Featured Game Reasons:**
- `overtime`: Games that went to overtime
- `marquee`: Marquee matchups (e.g., GSW vs LAL)
- `closest`: Best game (closest score for completed games)
- `live`: Currently live games

#### Get Game Details with Boxscore
```
GET /api/nba/games/:gameId
```

**Response:**
```json
{
  "gameId": "401809835",
  "gameStatus": 3,
  "homeTeam": {...},
  "awayTeam": {...},
  "boxscore": {
    "teams": [
      {
        "teamName": "Oklahoma City Thunder",
        "teamLogo": "...",
        "starters": [...],
        "bench": [...],
        "topPerformers": {
          "points": [
            {
              "name": "Player Name",
              "stats": {"points": 30},
              "teamName": "Oklahoma City Thunder",
              "teamLogo": "...",
              "teamAbbreviation": "OKC"
            }
          ],
          "rebounds": [...],
          "assists": [...]
        }
      }
    ]
  }
}
```

**Note**: `topPerformers` includes team info (teamName, teamLogo, teamAbbreviation) for each player.

### Players

#### Get Player Details
```
GET /api/nba/players/:playerId
```

#### Get Player Bio
```
GET /api/nba/players/:playerId/bio
```

#### Get Current Season Stats
```
GET /api/nba/players/:playerId/stats/current
```

#### Get Regular Season Stats (All Seasons)
```
GET /api/nba/players/:playerId/stats
```

**Response:**
```json
{
  "playerId": "123456",
  "statistics": [
    {
      "season": "2025-26",
      "stats": {...}
    }
  ]
}
```

**Note**: Seasons are returned from newest to oldest.

#### Get Advanced Stats
```
GET /api/nba/players/:playerId/stats/advanced
```

#### Get Game Log (Last 5 Games)
```
GET /api/nba/players/:playerId/gamelog
```

### Player Statistics

#### Get Top Players by Stat Category
```
GET /api/nba/stats/players?season=2026|2&position=all-positions&limit=100&sort=offensive.avgPoints:desc
```

**Query Parameters:**
- `season`: Season in format "YYYY|type" (e.g., "2026|2" for regular season, "2026|3" for postseason)
- `position`: Position filter (all-positions, guard, forward, center)
- `page`: Page number (default: 1)
- `limit`: Items per page (default: 50, max: 100)
- `sort`: Sort field (e.g., "offensive.avgPoints:desc")

**Response:**
```json
{
  "topPlayersByStat": {
    "avgPoints": {
      "players": [
        {
          "id": "123456",
          "name": "Player Name",
          "team": "Team Name",
          "headshot": "...",
          "stats": {
            "avgPoints": {"value": "30.5", "displayValue": "30.5"}
          }
        }
      ]
    },
    "avgRebounds": {...},
    "avgAssists": {...}
  },
  "metadata": {
    "season": "2025-26",
    "totalPlayers": 450
  }
}
```

**Note**: Returns only top 9 players per category, pre-calculated on backend.

### Teams

#### Get Team Details
```
GET /api/nba/teams/:teamAbbreviation
```

**Response:**
```json
{
  "team": {
    "id": "1",
    "name": "Warriors",
    "abbreviation": "GSW",
    "record": {
      "wins": 24,
      "losses": 1
    }
  },
  "players": [
    {
      "id": "123456",
      "name": "Player Name",
      "position": "PG",
      "stats": {...}
    }
  ]
}
```

#### Get Team Leaders
```
GET /api/nba/teams/:teamAbbreviation/leaders
```

**Response:**
```json
{
  "offense": {
    "points": {
      "name": "Player Name",
      "value": "30.5"
    },
    "assists": {...},
    "rebounds": {...}
  },
  "defense": {
    "steals": {...},
    "blocks": {...}
  }
}
```

#### Get Recent Games
```
GET /api/nba/teams/:teamAbbreviation/recent-games?seasontype=2
```

**Query Parameters:**
- `seasontype`: Season type (2 = Regular Season, 3 = Postseason)

**Response:**
```json
{
  "last5Games": [
    {
      "id": "401809835",
      "date": "2025-12-10T00:00:00Z",
      "homeTeam": {...},
      "awayTeam": {...},
      "won": true
    }
  ],
  "next3Games": [...]
}
```

#### Get Team Schedule
```
GET /api/nba/teams/:teamAbbreviation/schedule
```

### Standings

#### Get Team Standings
```
GET /api/nba/standings?season=2026&seasonType=2
```

**Query Parameters:**
- `season`: Season year (default: 2026)
- `seasonType`: Season type (2 = Regular Season, 3 = Postseason)

**Response:**
```json
{
  "seasonDisplayName": "2025-26 Regular Season",
  "standings": {
    "East": [
      {
        "teamName": "Boston Celtics",
        "wins": 24,
        "losses": 1,
        "winPercent": 0.96,
        "winPercentDisplay": ".960",
        "gamesBehind": 0,
        "gamesBehindDisplay": "-"
      }
    ],
    "West": [...]
  }
}
```

**Note**: `winPercentDisplay` and `gamesBehindDisplay` are pre-formatted for display.

### Home Dashboard

#### Get Home Page Data
```
GET /api/nba/home?date=20251210
```

**Query Parameters:**
- `date` (optional): Date in YYYYMMDD format (defaults to today)

**Response:**
```json
{
  "todayTopPerformers": {
    "points": [
      {
        "id": "123456",
        "name": "Player Name",
        "team": "Team Name",
        "teamAbbreviation": "GSW",
        "headshot": "...",
        "points": 45
      }
    ],
    "rebounds": [...],
    "assists": [...]
  },
  "seasonLeaders": {
    "points": [
      {
        "id": "123456",
        "name": "Player Name",
        "team": "Team Name",
        "headshot": "...",
        "value": "34.7",
        "statType": "avgPoints"
      }
    ],
    "rebounds": [...],
    "assists": [...]
  }
}
```

### News

Use `GET /api/v2/nba/translated-news` for completed translations. The following example describes the deprecated feed.

#### Legacy news
```
GET /api/nba/news
```

**Response:**
```json
{
  "tweets": [
    {
      "id": "1234567890",
      "text": "Tweet content...",
      "author": "Shams Charania",
      "authorHandle": "@ShamsCharania",
      "avatar": "...",
      "timestamp": "2025-12-10T12:00:00Z",
      "images": [...],
      "imageLinks": [...]
    }
  ]
}
```

**Note**: News is cached and refreshed every 5 minutes via cron job.

## Data Models

The API returns data in consistent, well-structured formats. See frontend data models for TypeScript-style JSDoc definitions:
- `gameModels.js` - Game-related types
- `playerModels.js` - Player detail types
- `playerStatsModels.js` - Player stats types
- `standingsModels.js` - Standings types
- `teamModels.js` - Team-related types

## Caching Strategy

- **Games**: 5 seconds cache for live games, 5 minutes for completed games
- **Player Stats**: 5 minutes cache
- **Team Data**: 30 minutes cache
- **Standings**: 30 minutes cache
- **News**: 5 minutes cache (refreshed via cron)

## Deployment

### Swish game and player writing · 2026-12-14

The ECS recap and daily notes use `gpt-6.2-sol` through the existing gateway. News translation still uses `GPT_MODEL`. A 16-model sample included two comeback games and two player lines. The finalists also wrote from a real top ten. The gateway rejected some `gpt-6.3-astra` requests with HTTP 402. This was a small editorial comparison, not a latency or pricing benchmark.

- Keep `scope=all&insight=false` for the full ranking. Fetch `scope=briefs` separately on the same date. Up to ten rows, only finished players eligible, optional `insight`. Persist accepted notes by game and player. Model changes and cache expiry do not regenerate saved content. Use the local statistical line when absent.
- The existing game collector keeps verified scoring, misses, steals and rebounds from the last five minutes of the final period in `closingPlays`. All period totals must reconcile and every event in the final period must match the running score. A missing or inconsistent feed leaves the boxscore available. No extra upstream call is needed to read a recap.
- Recaps use the last lead change, opportunity to tie, or late challenge and response. Without those events they use standout players and verified changes in the score. Check player credits and clocks against games 401910105, 401910110 and 401910113. The checks cannot establish every attribution or name translation. `source=stats` indicates a statistical fallback.
- Run `npm test -- tests/unit/closingPlays.test.mjs tests/unit/swishEditorial.test.mjs tests/integration/swishBriefs.test.mjs` for the focused regression suite.

#### Durable editorial results

Apply [editorial.sql](scripts/swish/editorial.sql) as swish_admin on the dedicated RDS before deploying. With `SWISH_RDS_FINALS=true`, the first request for a completed game or a finished daily leader generates missing content on demand. The API reads `swish_v1.ai_editorial` by `game:<gameId>` or `brief:<gameId>:<playerId>` and commits accepted results before returning them. The API role has SELECT and INSERT only. A row does not expire. Corrections require explicit review.

When an approved correction exists in `swish_v1.nba_snapshots` (kind `recap`, entity ID equal to the game ID), the finalized game uses its `summary` and `fetched_at` only if `score` matches the final away and home scores. Store the model and reviewed text together. This leaves the original AI row untouched and avoids a second generation. Clear the API response cache on publication. To revert, redeploy the prior reader or retire the reviewed snapshot through the maintenance process.

Overlapping requests use PostgreSQL transaction locks. Busy records and database failures can temporarily return statistical text. Such fallbacks are never stored as AI output. Failed or interrupted generations without a committed row can retry. Model usage logs record gateway-reported token counts when provided. No budget cutoff is applied.

### Swish production on ECS

Deployment snapshot, 2026-12-14, code `7b69c51` on `codex-improve-openai-insights`. Nginx serves `https://api.swishinsight.com` and proxies API requests to `swish-api.service` on loopback port 3101. A Git push alone does not deploy the ECS service. Railway job shutdown remains unverified.

| Workload | Configuration and behavior |
| --- | --- |
| Finished games | `swish-finals.timer` runs separately every 15 minutes. `SWISH_RDS_FINALS=true` enables reads of collected finals. |
| Game recaps | `GET /api/v1/nba/games/:gameId/summary` generates on demand. Inspect `data.source` for `ai`, `stats` or `fallback`. A successful HTTP response alone does not prove model use. |
| Daily rankings | `GET /api/v1/nba/todayTopPerformers?date=20261214&scope=all&insight=false` returns the full available list without per-player AI. Omitting the scope retains the five-player default. |
| News | `DISABLE_NEWS_CRON=false`, `NEWS_SOURCE=espn`. Fetch up to ten summaries every five minutes, deduplicate by source ID and translate up to five pending items every three minutes by default. The legacy feed remains the code path when the source is unset. |
| Notifications | `DISABLE_PUSH_CRON=true`. Test via mocks in `tests/unit/ecsJobs.test.mjs`. Do not send a test broadcast. |

Keep the RDS connection separate from the root-only AI environment file. Required AI settings for this deployment are `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `GPT_MODEL`, `GPT_MAX_TOKENS` and `GPT_TEMPERATURE`. Keep values out of Git and logs.

Before deploying, run `npm test` and `npm run lint`, record the commit and back up affected files. After restart check service health, a known game, completed translations and the push pause flag. Restore the saved files and configuration on failure. Keep the pause in effect through rollback.

<details>
<summary>Historical Railway setup, superseded for Swish</summary>

1. **Install Railway CLI** (optional but recommended):
   ```bash
   npm i -g @railway/cli
   ```

2. **Deploy via Railway Dashboard**:
   - Go to [railway.app](https://railway.app)
   - Click "New Project"
   - Select "Deploy from GitHub repo" (connect your GitHub account)
   - Select the `nba-stats-api` directory
   - Railway will automatically detect Node.js and deploy

3. **Set Environment Variables** in Railway:
   - `CORS_ORIGIN`: Your frontend URL (e.g., `https://your-frontend.vercel.app`)
   - `NODE_ENV`: `production` (optional, Railway sets this automatically)
   - `PORT`: Railway automatically provides this (no need to set manually)

4. **Railway build (Nixpacks + Puppeteer)**  
   Nixpacks sees **`puppeteer`** in `package.json` (used by [`services/newsService.js`](./services/newsService.js) for some Nitter instances). By default it adds a long **`apt-get install`** for GUI libraries and Chromium; on Railway that step often crawls (**`Ign:`** = mirror retries toward `archive.ubuntu.com`).  
   - **[`nixpacks.toml`](./nixpacks.toml)** sets **`aptPkgs = []`** so the Dockerfile **omits apt entirely** for that layer, adds **`chromium` via `nixPkgs`**, and sets **`PUPPETEER_SKIP_CHROMIUM_DOWNLOAD`** + **`PUPPETEER_EXECUTABLE_PATH=/root/.nix-profile/bin/chromium`** so Puppeteer uses the Nix-built browser (Nix binary cache is usually far faster than apt here).  
   - **Transient apt errors** (if you ever re-enable apt): **Redeploy** on mirror blips.  
   - Override **`PUPPETEER_EXECUTABLE_PATH`** in Railway Variables only if your image puts Chromium somewhere else.

5. **Get Your API URL**:
   - Railway will provide a URL like: `https://your-app-name.up.railway.app`
   - Use this URL in your frontend's `VITE_API_URL` environment variable

</details>

### Other Deployment Options

The backend can also be deployed to:
- Heroku
- Render
- AWS EC2
- DigitalOcean
- Any Node.js hosting platform

**Important**: Set the `CORS_ORIGIN` environment variable to your frontend URL in production.

## Project Structure

```
nba-stats-api/
├── services/          # Service layer (data fetching & transformation)
│   ├── nbaService.js          # ESPN API integration
│   ├── playerService.js        # Player data transformation
│   ├── teamService.js          # Team data transformation
│   ├── standingsService.js     # Standings transformation
│   ├── espnScraperService.js  # Player stats scraping
│   └── newsService.js          # News/tweets service
├── utils/             # Utility functions
│   └── gameTransformer.js     # Game data transformation
├── server.js          # Express server & routes
└── package.json
```

## License

ISC
