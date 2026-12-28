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
| `supabase/migrations/0001_init.sql` | Initial tables and RLS setup |
| `supabase/migrations/0002_board_access.sql` | Board-scoped RPCs and Realtime Broadcast triggers |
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
3. Run [`supabase/migrations/0002_board_access.sql`](supabase/migrations/0002_board_access.sql) the same way to lock direct table access and enable board-scoped RPCs and Realtime Broadcast.
4. Run [`supabase/migrations/0003_summarize_rate_limit.sql`](supabase/migrations/0003_summarize_rate_limit.sql) before deploying the updated `summarize` function.
5. Check **Table Editor**: you should see `boards` and `notes`.

### 3. Supabase: add your function secrets
1. Get a key at [console.anthropic.com](https://console.anthropic.com) (add a few dollars of credit).
2. Supabase sidebar → **Edge Functions** → **Secrets** → add:
   - `ANTHROPIC_API_KEY` = your key
   - `ALLOWED_ORIGINS` = comma-separated exact site origins, including scheme and any port but no paths or trailing slashes (e.g. `https://your-app.ondigitalocean.app,http://localhost:5173`). Add your actual deployed origin before using Summarize; omit localhost unless you need it.
   - *(optional)* `ANTHROPIC_MODEL` = a different model ID (defaults to `claude-haiku-5-5`)

### 4. Supabase: create the Edge Function
1. **Edge Functions** → **Deploy a new function** → **Via Editor**.
2. Name it exactly **`summarize`**.
3. Replace the starter `index.ts` with [`supabase/functions/summarize/index.ts`](supabase/functions/summarize/index.ts), add [`limits.ts`](supabase/functions/summarize/limits.ts) beside it in the editor, then click **Deploy**.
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
| Summarize fails with 403 or a browser CORS error | Check that the site's exact origin is in `ALLOWED_ORIGINS` (step 3). |
| Summarize → "Could not summarize this board" | Check the function logs, database migration (step 2), and `ANTHROPIC_API_KEY` (step 3). |
| Summarize → Claude API error 404 | Model ID not available to your key. Set `ANTHROPIC_MODEL` to one listed in the Anthropic console. |
| Refreshing a board link → 404 | Set the Catchall document to `index.html` (step 6.5). |
| Notes from others don't appear live | Re-run `0002_board_access.sql` (it sets up Realtime Broadcast triggers). |
| Supabase project paused | Free projects pause after a week of inactivity. Click **Restore** in the dashboard. |

## Security notes (MVP)
- No logins: anyone with a board link can read it and add notes. Direct table reads/writes with the anon key are blocked by RLS; access goes through `security definer` RPCs scoped to a board id, and nobody can edit or delete from the browser.
- Only the Edge Function (service role) can write summaries. Your Claude key never reaches the browser.
- Summarize only allows configured browser origins, reuses unchanged summaries, waits 30 seconds between summaries on a board, and limits each client IP to 20 requests per UTC hour. Scripts can forge an `Origin`; set a monthly spend limit on your [Anthropic workspace](https://console.anthropic.com/settings/limits) as a backstop.

## Ideas for next steps
- Edit/delete your own notes (Supabase anonymous auth + an RLS policy on `auth.uid()`)
- Voting / 👍 reactions on notes
- Drag-and-drop canvas instead of a grid
- Summary history (a `summaries` table instead of one column)
