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
| `supabase/migrations/0001_init.sql` | Tables, security policies, realtime setup |
| `supabase/migrations/0002_summarize_limits.sql` | Summarize cooldown and daily call budget |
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
3. Do the same with [`supabase/migrations/0002_summarize_limits.sql`](supabase/migrations/0002_summarize_limits.sql). The `summarize` function refuses to run without it.
4. Check **Table Editor**: you should see `boards`, `notes` and `summarize_usage`.

### 3. Supabase: add your Claude API key
1. Get a key at [console.anthropic.com](https://console.anthropic.com) (add a few dollars of credit). Also set a monthly spend limit under **Settings → Limits** as a backstop.
2. Supabase sidebar → **Edge Functions** → **Secrets** → add:
   - `ANTHROPIC_API_KEY` = your key
   - *(optional)* `ANTHROPIC_MODEL` = a different model ID (defaults to `claude-haiku-5-5`)
   - *(optional)* `SUMMARIZE_DAILY_LIMIT` = Claude calls allowed per UTC day across all boards (default `100`)
   - *(optional)* `SUMMARIZE_COOLDOWN_SECONDS` = wait between summaries of the same board (default `60`)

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
6. Open the `*.ondigitalocean.app` URL, create a board, add notes, and click **Summarize**.

### 7. Optional: custom domain
DigitalOcean → your app → **Settings** → **Domains** → add e.g. `board.asharfarooq.xyz`, then create the CNAME record it shows you at your DNS provider.

Every push to `main` redeploys automatically.

---

## Run locally
```bash
npm install
cp .env.example .env.local   # fill in the two Supabase values
npm run dev                  # http://localhost:5173
```
The local site uses your hosted Supabase project, including the deployed `summarize` function.

## Troubleshooting
| Symptom | Fix |
| --- | --- |
| "Supabase isn't configured" banner | Env vars missing at build time. Add them in DigitalOcean and redeploy. |
| Summarize → 401 | Turn off "Verify JWT" on the `summarize` function (step 4). |
| Summarize → "ANTHROPIC_API_KEY secret is not set" | Add the secret (step 3). It takes effect right away. |
| Summarize → "Could not find the function public.claim_summarize" | Run `0002_summarize_limits.sql` (step 2). |
| Summarize → "just summarized" / "Daily summarize limit reached" | Spend limits working as intended. Raise `SUMMARIZE_COOLDOWN_SECONDS` / `SUMMARIZE_DAILY_LIMIT` if needed. |
| Summarize → Claude API error 404 | Model ID not available to your key. Set `ANTHROPIC_MODEL` to one listed in the Anthropic console. |
| Refreshing a board link → 404 | Set the Catchall document to `index.html` (step 6.5). |
| Notes from others don't appear live | Re-run the SQL (it adds tables to the `supabase_realtime` publication). |
| Supabase project paused | Free projects pause after a week of inactivity. Click **Restore** in the dashboard. |

## Security notes (MVP)
- No logins: anyone with a board link can read it and add notes. Nobody can edit or delete from the browser.
- Only the Edge Function (service role) can write summaries. Your Claude key never reaches the browser.
- Anyone can call Summarize, so Claude spend is capped server-side: a board with no new notes returns its saved summary without calling Claude, each board waits `SUMMARIZE_COOLDOWN_SECONDS` between calls, all boards share a `SUMMARIZE_DAILY_LIMIT`, and each prompt is capped at 40,000 characters of notes. Once the daily limit is hit, Summarize stops for everyone until the next UTC day. Set a spend limit in the Anthropic console too.

## Ideas for next steps
- Edit/delete your own notes (Supabase anonymous auth + an RLS policy on `auth.uid()`)
- Voting / 👍 reactions on notes
- Drag-and-drop canvas instead of a grid
- Summary history (a `summaries` table instead of one column)
