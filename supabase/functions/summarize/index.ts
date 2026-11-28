// Supabase Edge Function: summarize
// Loads a board's latest notes, asks Claude for a summary / consensus / decision,
// saves the result on the board row, and returns it.
//
// Required secrets: ANTHROPIC_API_KEY
//                   ALLOWED_ORIGINS  comma-separated origins of the site that may call this,
//                                    e.g. https://your-site.netlify.app,http://localhost:5173
// Optional secret:  ANTHROPIC_MODEL (defaults to claude-haiku-5-5)
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.
//
// Every call spends money on the Anthropic key, so before calling Claude this
// function checks the caller's origin, hands back the stored summary when no
// notes were added since, enforces a per-board cooldown, a per-IP hourly limit
// and a site-wide hourly limit (counted by public.summarize_hit, migration 0003),
// and caps how much text it sends. Errors go to the function logs; callers only
// get short, generic messages.

import { createClient } from "npm:@supabase/supabase-js@2";

const BOARD_COOLDOWN_SECONDS = 30;  // at most one summary per board per 30 seconds
const IP_LIMIT_PER_HOUR = 30;       // summaries per client IP per hour
const SITE_LIMIT_PER_HOUR = 300;    // summaries across all boards per hour
const MAX_NOTES = 200;              // newest notes sent to Claude
const MAX_NOTE_CHARS = 60_000;      // total characters of notes sent to Claude

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SYSTEM_PROMPT = `You help a group turn scattered thoughts into a decision.
You will receive notes written by different people on a shared whiteboard.
Respond with ONLY a JSON object, no markdown fences, with exactly these keys:
{
  "summary": "2-4 sentence neutral summary of what the group wrote",
  "consensus": "one sentence on where the group generally lands, or that there is no clear consensus",
  "agreements": ["points most people agree on"],
  "disagreements": ["points of real disagreement, naming who holds which view when clear"],
  "open_questions": ["questions that still need answers before deciding"],
  "decision": "a suggested decision or next step, phrased as a recommendation the group can accept or reject"
}
Base everything only on the notes. Keep each list item short. Use empty arrays when nothing applies.`;

// ---------- Helpers (pure, no I/O) ----------

// Turns a URL-ish string into its origin ("https://example.com"), or null.
function normalizeOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

// Parses the ALLOWED_ORIGINS secret. Entries that aren't http(s) origins are ignored.
function parseAllowedOrigins(raw: string | null | undefined): Set<string> {
  const allowed = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const origin = normalizeOrigin(part);
    if (origin) allowed.add(origin);
  }
  return allowed;
}

// The request's origin if it is on the allow-list, otherwise null.
function matchOrigin(requestOrigin: string | null, allowed: Set<string>): string | null {
  const origin = normalizeOrigin(requestOrigin);
  return origin && allowed.has(origin) ? origin : null;
}

type Note = { author: string; content: string };

// Picks what to send to Claude from notes ordered newest first: at most
// maxNotes, stopping before the total passes maxChars (the newest note is
// always kept). Returns the picked notes oldest first.
function capNotes<T extends Note>(newestFirst: T[], maxNotes: number, maxChars: number): T[] {
  const picked: T[] = [];
  let used = 0;
  for (const note of newestFirst.slice(0, maxNotes)) {
    const size = note.author.length + note.content.length + 10; // "12. [] " and a newline
    if (picked.length > 0 && used + size > maxChars) break;
    picked.push(note);
    used += size;
  }
  return picked.reverse();
}

// The user message for Claude: the topic, a line when the list is partial, then the notes.
function buildUserMessage(title: string, notes: Note[], totalNotes: number): string {
  const lines = notes.map((n, i) => `${i + 1}. [${n.author}] ${n.content}`).join("\n");
  const partial = notes.length < totalNotes
    ? `(Only the most recent ${notes.length} of ${totalNotes} notes are included below, so this is a partial view of the board.)\n\n`
    : "";
  return `Whiteboard topic: ${title}\n\n${partial}Notes:\n${lines}`;
}

// The client IP for rate limiting: the first x-forwarded-for entry. A script
// can fake this header, which is why the site-wide limit exists as well.
function clientIp(headers: Headers): string {
  const first = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return (first || "unknown").slice(0, 64);
}

// ---------- Request handler ----------

const BASE_CORS = {
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

function logError(step: string, detail?: unknown) {
  console.error(`summarize: ${step}`, detail ?? "");
}

Deno.serve(async (req) => {
  const allowed = parseAllowedOrigins(Deno.env.get("ALLOWED_ORIGINS"));
  const origin = matchOrigin(req.headers.get("origin"), allowed);
  if (!origin) {
    if (allowed.size === 0) logError("ALLOWED_ORIGINS secret is not set, so every request is refused");
    // No Access-Control-Allow-Origin header, so pages on other sites can't use the response.
    return new Response(JSON.stringify({ error: "Origin not allowed" }), {
      status: 403,
      headers: { "Content-Type": "application/json", "Vary": "Origin" },
    });
  }

  const cors = { ...BASE_CORS, "Access-Control-Allow-Origin": origin };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, "Content-Type": "application/json" },
    });

  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  try {
    const body = await req.json().catch(() => null);
    const board_id = body && typeof body === "object" ? (body as { board_id?: unknown }).board_id : undefined;
    if (!board_id || typeof board_id !== "string") {
      return json({ error: "board_id is required" }, 400);
    }
    if (!UUID_RE.test(board_id)) return json({ error: "Board not found" }, 404);

    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    if (!apiKey) return json({ error: "ANTHROPIC_API_KEY secret is not set" }, 500);
    const model = Deno.env.get("ANTHROPIC_MODEL") ?? "claude-haiku-5-5";

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: board, error: boardErr } = await supabase
      .from("boards").select("id, title, summary, summarized_at").eq("id", board_id).maybeSingle();
    if (boardErr) {
      logError("loading the board failed", boardErr);
      return json({ error: "Couldn't load the board" }, 500);
    }
    if (!board) return json({ error: "Board not found" }, 404);

    // The newest notes, plus the board's total note count.
    const { data: newest, count, error: notesErr } = await supabase
      .from("notes").select("author, content", { count: "exact" })
      .eq("board_id", board_id).order("created_at", { ascending: false }).limit(MAX_NOTES);
    if (notesErr) {
      logError("loading notes failed", notesErr);
      return json({ error: "Couldn't load the board's notes" }, 500);
    }
    const totalNotes = count ?? newest?.length ?? 0;
    if (!newest || newest.length === 0 || totalNotes === 0) {
      return json({ error: "Add some notes first" }, 400);
    }

    // No notes added since the last summary: hand back the stored one without
    // calling Claude. (Notes can't be edited or deleted from the site, so the
    // same count means the same notes.)
    if (board.summary && board.summary.note_count === totalNotes) {
      return json({ summary: board.summary, summarized_at: board.summarized_at, unchanged: true });
    }

    // Per-board cooldown since the last finished summary.
    if (board.summarized_at) {
      const ageSeconds = (Date.now() - Date.parse(board.summarized_at)) / 1000;
      const wait = Math.ceil(BOARD_COOLDOWN_SECONDS - ageSeconds);
      if (wait > 0) {
        return json({ error: `This board was just summarized. Try again in ${wait} seconds.` }, 429);
      }
    }

    // Counted limits, checked atomically in the database. The board bucket also
    // stops two clicks that arrive together from both reaching Claude. Each
    // bucket only counts calls the ones before it let through.
    const limits: Array<[string, number, number, (wait: number) => string]> = [
      [`ip:${clientIp(req.headers)}`, 3600, IP_LIMIT_PER_HOUR,
        (w) => `Too many summaries from your network. Try again in ${Math.ceil(w / 60)} minutes.`],
      // board.id is the database's spelling, so every spelling of one id shares a bucket.
      [`board:${board.id}`, BOARD_COOLDOWN_SECONDS, 1,
        (w) => `This board was just summarized. Try again in ${w} seconds.`],
      ["all", 3600, SITE_LIMIT_PER_HOUR,
        (w) => `Summaries are busy right now. Try again in ${Math.ceil(w / 60)} minutes.`],
    ];
    for (const [bucket, windowSeconds, limit, message] of limits) {
      const { data: wait, error: limitErr } = await supabase.rpc("summarize_hit", {
        p_bucket: bucket, p_window_seconds: windowSeconds, p_limit: limit,
      });
      if (limitErr || typeof wait !== "number") {
        // Fail closed: without the limits nothing caps the Anthropic bill.
        logError("rate limit check failed (is migration 0003 applied?)", limitErr ?? wait);
        return json({ error: "Summaries are unavailable right now" }, 503);
      }
      if (wait > 0) return json({ error: message(wait) }, 429);
    }

    const notes = capNotes(newest, MAX_NOTES, MAX_NOTE_CHARS);

    const aiRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1500,
        system: SYSTEM_PROMPT,
        messages: [{
          role: "user",
          content: buildUserMessage(board.title, notes, totalNotes),
        }],
      }),
    });

    if (!aiRes.ok) {
      logError(`Claude API error (${aiRes.status})`, await aiRes.text().catch(() => ""));
      return json({ error: `Claude API error (${aiRes.status})` }, 502);
    }

    const ai = await aiRes.json();
    const text: string = ai.content?.find((b: { type: string }) => b.type === "text")?.text ?? "";
    const cleaned = text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();

    let summary;
    try {
      summary = JSON.parse(cleaned);
    } catch {
      summary = null;
    }
    if (!summary || typeof summary !== "object" || Array.isArray(summary)) {
      summary = { summary: cleaned, consensus: "", agreements: [], disagreements: [], open_questions: [], decision: "" };
    }
    summary.note_count = totalNotes;
    if (notes.length < totalNotes) summary.notes_included = notes.length;
    summary.model = model;

    const summarized_at = new Date().toISOString();
    const { error: saveErr } = await supabase
      .from("boards").update({ summary, summarized_at }).eq("id", board_id);
    if (saveErr) {
      logError("saving the summary failed", saveErr);
      return json({ error: "Couldn't save the summary" }, 500);
    }

    return json({ summary, summarized_at });
  } catch (err) {
    logError("unexpected error", err);
    return json({ error: "Something went wrong while summarizing" }, 500);
  }
});
