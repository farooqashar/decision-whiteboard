// Supabase Edge Function: summarize
// Loads the latest notes on a board, asks Claude for a summary / consensus / decision,
// saves the result on the board row, and returns it.
//
// Required secrets: ANTHROPIC_API_KEY, ALLOWED_ORIGINS (comma-separated origins)
// Optional secret:  ANTHROPIC_MODEL (defaults to claude-haiku-5-5)
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.

import { createClient } from "npm:@supabase/supabase-js@2";
import {
  BOARD_COOLDOWN_SECONDS,
  IP_HOURLY_LIMIT,
  MAX_NOTES,
  buildCorsHeaders,
  buildNotesPrompt,
  getAllowedOrigin,
  getClientIp,
  hasNoNewNotes,
  isWithinCooldown,
  parseAllowedOrigins,
} from "./helpers.ts";

const json = (
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...extraHeaders, "Content-Type": "application/json" },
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
  const rawAllowedOrigins = Deno.env.get("ALLOWED_ORIGINS");
  const allowedOrigins = parseAllowedOrigins(rawAllowedOrigins);
  if (allowedOrigins.size === 0) {
    console.error("ALLOWED_ORIGINS secret is not set; rejecting request");
  }

  const matchedOrigin = getAllowedOrigin(req.headers.get("origin"), allowedOrigins);
  if (!matchedOrigin) {
    return json({ error: "Origin not allowed" }, 403, { Vary: "Origin" });
  }

  const cors = buildCorsHeaders(matchedOrigin);

  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405, cors);

  try {
    const { board_id } = await req.json().catch(() => ({}));
    if (!board_id || typeof board_id !== "string") {
      return json({ error: "board_id is required" }, 400, cors);
    }

    const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
    if (!apiKey) return json({ error: "ANTHROPIC_API_KEY secret is not set" }, 500, cors);
    const model = Deno.env.get("ANTHROPIC_MODEL") ?? "claude-haiku-5-5";

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const clientIp = getClientIp(req.headers);
    const { data: allowed, error: rateErr } = await supabase.rpc(
      "check_summarize_rate_limit",
      { p_ip: clientIp, p_limit: IP_HOURLY_LIMIT },
    );
    if (rateErr) {
      console.error("Rate limit check failed:", rateErr);
      return json({ error: "Rate limit check failed" }, 500, cors);
    }
    if (!allowed) {
      return json({ error: "Rate limit exceeded. Try again later." }, 429, cors);
    }

    const { data: board, error: boardErr } = await supabase
      .from("boards")
      .select("id, title, summary, summarized_at")
      .eq("id", board_id)
      .single();
    if (boardErr || !board) return json({ error: "Board not found" }, 404, cors);

    const { data: recentNotes, count: totalNotes, error: notesErr } = await supabase
      .from("notes")
      .select("author, content, created_at", { count: "exact" })
      .eq("board_id", board_id)
      .order("created_at", { ascending: false })
      .limit(MAX_NOTES);
    if (notesErr) {
      console.error("Failed to load notes:", notesErr);
      return json({ error: "Failed to load notes" }, 500, cors);
    }
    if (!recentNotes || recentNotes.length === 0) {
      return json({ error: "Add some notes first" }, 400, cors);
    }

    const latestNoteCreatedAt = recentNotes[0].created_at;
    if (hasNoNewNotes(board, latestNoteCreatedAt)) {
      return json(
        { summary: board.summary, summarized_at: board.summarized_at },
        200,
        cors,
      );
    }

    if (isWithinCooldown(board.summarized_at)) {
      return json({ error: "Please wait before summarizing again" }, 429, cors);
    }

    const { data: claimed, error: claimErr } = await supabase.rpc(
      "claim_board_summarize",
      { p_board_id: board_id, p_cooldown_seconds: BOARD_COOLDOWN_SECONDS },
    );
    if (claimErr) {
      console.error("Failed to claim board cooldown:", claimErr);
      return json({ error: "Rate limit check failed" }, 500, cors);
    }
    if (!claimed) {
      return json({ error: "Please wait before summarizing again" }, 429, cors);
    }

    const chronologicalNotes = [...recentNotes].reverse();
    const noteCount = totalNotes ?? chronologicalNotes.length;
    const { text: notesText, includedCount, truncated } = buildNotesPrompt(
      chronologicalNotes,
      { totalNotes: noteCount },
    );

    const partialNotice = truncated
      ? `\n(Partial view: showing the latest ${includedCount} of ${noteCount} notes due to size limits.)\n`
      : "\n";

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
          content: `Whiteboard topic: ${board.title}\n${partialNotice}Notes:\n${notesText}`,
        }],
      }),
    });

    if (!aiRes.ok) {
      const detail = await aiRes.text();
      console.error(`Claude API error (${aiRes.status}):`, detail);
      return json({ error: `Claude API error (${aiRes.status})` }, 502, cors);
    }

    const ai = await aiRes.json();
    if (ai.stop_reason === "max_tokens") {
      console.error("Claude response truncated at max_tokens");
      return json({ error: "Claude API error (truncated)" }, 502, cors);
    }
    const text: string = ai.content?.find((b: { type: string }) => b.type === "text")?.text ?? "";
    const cleaned = text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();

    let summary;
    try {
      summary = JSON.parse(cleaned);
    } catch {
      summary = { summary: cleaned, consensus: "", agreements: [], disagreements: [], open_questions: [], decision: "" };
    }
    summary.note_count = noteCount;
    summary.latest_note_at = latestNoteCreatedAt;
    summary.model = model;

    const summarized_at = new Date().toISOString();
    const { error: saveErr } = await supabase
      .from("boards").update({ summary, summarized_at }).eq("id", board_id);
    if (saveErr) {
      console.error("Failed to save summary:", saveErr);
      return json({ error: "Failed to save summary" }, 500, cors);
    }

    return json({ summary, summarized_at }, 200, cors);
  } catch (err) {
    console.error("Unexpected summarize error:", err);
    return json({ error: "Internal server error" }, 500, cors);
  }
});
