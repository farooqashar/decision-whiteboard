// Supabase Edge Function: summarize
// Loads every note on a board, asks Claude for a summary / consensus / decision,
// saves the result on the board row, and returns it.
//
// Required secret:  ANTHROPIC_API_KEY
// Optional secret:  ANTHROPIC_MODEL (defaults to claude-haiku-5-5)
// Optional secret:  SUMMARIZE_DAILY_LIMIT (Claude calls per UTC day across all boards, default 100)
// Optional secret:  SUMMARIZE_COOLDOWN_SECONDS (per-board wait between calls, default 60)
// Requires supabase/migrations/0002_summarize_limits.sql.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.

import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MAX_NOTES_CHARS = 40_000;

const intEnv = (name: string, fallback: number) => {
  const n = Number.parseInt(Deno.env.get(name) ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  try {
    const { board_id } = await req.json().catch(() => ({}));
    if (!board_id || typeof board_id !== "string") {
      return json({ error: "board_id is required" }, 400);
    }

    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    if (!apiKey) return json({ error: "ANTHROPIC_API_KEY secret is not set" }, 500);
    const model = Deno.env.get("ANTHROPIC_MODEL") ?? "claude-haiku-5-5";

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { data: board, error: boardErr } = await supabase
      .from("boards").select("id, title, summary, summarized_at").eq("id", board_id).single();
    if (boardErr || !board) return json({ error: "Board not found" }, 404);

    const { data: claim, error: claimErr } = await supabase.rpc("claim_summarize", {
      p_board_id: board_id,
      p_cooldown_seconds: intEnv("SUMMARIZE_COOLDOWN_SECONDS", 60),
      p_daily_limit: intEnv("SUMMARIZE_DAILY_LIMIT", 100),
    });
    if (claimErr) return json({ error: claimErr.message }, 500);
    if (claim === "not_found") return json({ error: "Board not found" }, 404);
    if (claim === "empty") return json({ error: "Add some notes first" }, 400);
    if (claim === "unchanged") {
      return json({ summary: board.summary, summarized_at: board.summarized_at });
    }
    if (claim === "cooldown") {
      return json({ error: "This board was just summarized. Try again in a minute." }, 429);
    }
    if (claim === "budget") {
      return json({ error: "Daily summarize limit reached. Try again tomorrow." }, 429);
    }
    if (claim !== "ok") return json({ error: "Unexpected limiter result" }, 500);

    const { data: notes, count: noteCount, error: notesErr } = await supabase
      .from("notes").select("author, content, created_at", { count: "exact" })
      .eq("board_id", board_id).order("created_at", { ascending: false }).limit(500);
    if (notesErr) return json({ error: notesErr.message }, 500);
    if (!notes || notes.length === 0) return json({ error: "Add some notes first" }, 400);

    // Keep the newest notes that fit, so new notes are always summarized.
    const total = noteCount ?? notes.length;
    const lines: string[] = [];
    let used = 0;
    for (const [i, n] of notes.entries()) {
      const line = `${total - i}. [${n.author}] ${n.content}`;
      if (used + line.length + 1 > MAX_NOTES_CHARS) break;
      lines.push(line);
      used += line.length + 1;
    }
    const included = lines.length;
    lines.reverse();
    if (included < total) lines.unshift(`(${total - included} earlier notes omitted for length)`);
    const notesText = lines.join("\n");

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
          content: `Whiteboard topic: ${board.title}\n\nNotes:\n${notesText}`,
        }],
      }),
    });

    if (!aiRes.ok) {
      const detail = await aiRes.text();
      return json({ error: `Claude API error (${aiRes.status})`, detail }, 502);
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
    summary.note_count = total;
    summary.notes_included = included;
    summary.model = model;

    const summarized_at = new Date().toISOString();
    const { error: saveErr } = await supabase
      .from("boards").update({ summary, summarized_at }).eq("id", board_id);
    if (saveErr) return json({ error: saveErr.message }, 500);

    return json({ summary, summarized_at });
  } catch (err) {
    return json({ error: String(err) }, 500);
  }
});
