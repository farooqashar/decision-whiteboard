# 🧭 Decision Whiteboard

A shared whiteboard where anyone with the link can drop their thoughts. Hit **Summarize** and Claude turns them into a summary, the group's consensus, agreements and disagreements, open questions, and a suggested decision.

**Stack:** Vite + React (static site on DigitalOcean App Platform) · Supabase (Postgres, Row Level Security, Realtime, an Edge Function) · Claude API

```
Browser (React)  ──read/write notes──▶  Supabase Postgres (RLS)
       │                                      ▲
       └──"Summarize"──▶ Edge Function ───────┘
                          └──▶ Claude API (key stays server-side)
```

## Project layout

| Path | What it is |
| --- | --- |
| `src/` | The React app: home page (`/`) and board page (`/b/:id`) |
| `supabase/migrations/0001_init.sql` | Tables and Row Level Security |
| `supabase/migrations/0002_board_access.sql` | Board functions the site calls (access by board id only) and live-update broadcasts |
| `supabase/migrations/0003_summarize_rate_limit.sql` | Rate-limit counters for the Summarize function |
| `supabase/functions/summarize/index.ts` | Edge Function that calls Claude and saves the result |
| `.do/app.yaml` | DigitalOcean App Platform spec (reference) |

---

## Deploy (all from the browser, no CLI needed)

### 1. Supabase: create the project
1. Go to [supabase.com/dashboard](https://supabase.com/dashboard) → **New project**. Pick a name, a database password, and a region near you (e.g. US East).
2. Wait a minute or two for it to finish provisioning.

### 2. Supabase: create the tables
1. Left sidebar → **SQL Editor** → **New query**.
2. Paste the entire contents of [`supabase/migrations/0001_init.sql`](supabase/migrations/0001_init.sql) and click **Run**.
3. Do the same, in order, for [`0002_board_access.sql`](supabase/migrations/0002_board_access.sql) and [`0003_summarize_rate_limit.sql`](supabase/migrations/0003_summarize_rate_limit.sql). On a project that's already running, run only the files it hasn't had yet; each one is safe to run again.
4. Check **Table Editor**: you should see `boards`, `notes` and `summarize_rate_limits`.

### 3. Supabase: add your Claude API key and allowed sites
1. Get a key at [console.anthropic.com](https://console.anthropic.com) (add a few dollars of credit). While you're there, set a monthly spend limit for the key's workspace, so a flood of Summarize clicks can't run up a big bill.
2. Supabase sidebar → **Edge Functions** → **Secrets** → add:
   - `ANTHROPIC_API_KEY` = your key
   - `ALLOWED_ORIGINS` = the addresses your site is served from, comma-separated, with no path, e.g. `https://your-app.ondigitalocean.app,https://board.example.com,http://localhost:5173`. Summarize refuses calls from any other site. You'll know the DigitalOcean address after step 6, so come back and add it then (keep `http://localhost:5173` if you run the site locally).
   - *(optional)* `ANTHROPIC_MODEL` = a different model ID (defaults to `claude-haiku-5-5`)

### 4. Supabase: create the Edge Function
1. **Edge Functions** → **Deploy a new function** → **Via Editor**.
2. Name it exactly **`summarize`**.
3. Replace the starter code with the contents of [`supabase/functions/summarize/index.ts`](supabase/functions/summarize/index.ts) and click **Deploy**.
4. In the function's **Details / Settings**, turn **off** "Verify JWT" (Enforce JWT verification). The board is public with no logins, and the newer Supabase publishable keys aren't JWTs, so leaving it on can cause 401 errors.

### 5. Supabase: copy your keys for the site
**Project Settings** → **API Keys** (or the **Connect** button at the top). Copy:
- **Project URL**, e.g. `https://abcd1234.supabase.co`
- **Publishable key** (`sb_publishable_…`) *or* the legacy **anon public** key. Either works, and it's safe in the browser.

### 6. DigitalOcean: deploy the site
1. Go to [cloud.digitalocean.com/apps](https://cloud.digitalocean.com/apps) → **Create App** → **GitHub** → authorize, then pick `farooqashar/decision-whiteboard`, branch `main`, and leave **Autodeploy** on.
2. It should detect a **Static Site**. Confirm or set:
   - Build command: `npm run build`
   - Output directory: `dist`
3. **Environment variables** (build-time) for the site component:
   - `VITE_SUPABASE_URL` = your Project URL
   - `VITE_SUPABASE_ANON_KEY` = your publishable/anon key
4. Choose the **Free** plan (static sites) and click **Create**.
5. After it deploys: **Settings** → your static site component → **Custom Pages** → set the **Catchall** document to `index.html`. Without this, refreshing a `/b/<id>` link returns 404.
   *(Or open **Settings → App Spec → Edit**, paste [`.do/app.yaml`](.do/app.yaml), and fill in the two values. It already includes the catchall.)*
6. Add the `*.ondigitalocean.app` address to the `ALLOWED_ORIGINS` secret (step 3).
7. Open the `*.ondigitalocean.app` URL, create a board, add notes, and click **Summarize**.

### 7. Optional: custom domain
DigitalOcean → your app → **Settings** → **Domains** → add e.g. `board.asharfarooq.xyz`, then create the CNAME record it shows you at your DNS provider. Add the new address to the `ALLOWED_ORIGINS` secret too (step 3).

Every push to `main` redeploys automatically.

---

## Run locally
```bash
npm install
cp .env.example .env.local   # fill in the two Supabase values
npm run dev                  # http://localhost:5173
```
The local site uses your hosted Supabase project, including the deployed `summarize` function. Summarize works locally only if `http://localhost:5173` is in the `ALLOWED_ORIGINS` secret.

## Troubleshooting
| Symptom | Fix |
| --- | --- |
| "Supabase isn't configured" banner | Env vars missing at build time. Add them in DigitalOcean and redeploy. |
| Summarize → 401 | Turn off "Verify JWT" on the `summarize` function (step 4). |
| Summarize → "ANTHROPIC_API_KEY secret is not set" | Add the secret (step 3). It takes effect right away. |
| Summarize → "Failed to send a request to the Edge Function" | The site's address isn't in the `ALLOWED_ORIGINS` secret (the function logs show a 403). Add it exactly as it appears in the address bar, e.g. `https://board.example.com` (step 3). |
| Summarize → "This board was just summarized" or "Too many summaries" | Rate limits: one summary per board every 30 seconds, 30 per hour per network, 300 per hour across the site. Wait, or change the numbers at the top of `index.ts` and redeploy. |
| Summarize → "Summaries are unavailable right now" | Run `0003_summarize_rate_limit.sql` (step 2). |
| Summarize → Claude API error 404 | Model ID not available to your key. Set `ANTHROPIC_MODEL` to one listed in the Anthropic console. |
| Summarize → any other error | The function's **Logs** tab in Supabase has the details; the browser only gets a short message. |
| Board link → "Board not found", or adding a note fails | Run `0002_board_access.sql` (step 2). The site reads and writes through the functions it creates. |
| Refreshing a board link → 404 | Set the Catchall document to `index.html` (step 6.5). |
| Notes from others don't appear live | Run `0002_board_access.sql` (step 2), and keep **Allow public access** on in Supabase's Realtime settings. Live updates use a public channel per board. |
| Supabase project paused | Free projects pause after a week of inactivity. Click **Restore** in the dashboard. |

## Security notes (MVP)
- No logins: anyone with a board link can read it and add notes. The tables can't be read directly with the public key; the site goes through functions that only return the board whose id is in the link, so nobody can list other boards. Board ids are random, so a link is as good as a password. Nobody can edit or delete from the browser.
- Only the Edge Function (service role) can write summaries. Your Claude key never reaches the browser.
- Summarize only accepts calls from the sites in `ALLOWED_ORIGINS`, skips the Claude call when no notes were added since the last summary, is rate limited per board, per network and site-wide, and sends at most the newest 200 notes (about 60,000 characters). A script can fake its origin and IP, so keep the monthly spend limit on the Anthropic key's workspace as a backstop.

## Ideas for next steps
- Edit/delete your own notes (Supabase anonymous auth + an RLS policy on `auth.uid()`)
- Voting / 👍 reactions on notes
- Drag-and-drop canvas instead of a grid
- Summary history (a `summaries` table instead of one column)
