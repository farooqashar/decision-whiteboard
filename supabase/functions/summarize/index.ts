// Supabase Edge Function: summarize
// Loads recent notes on a board, asks Claude for a summary / consensus / decision,
// saves the result on the board row, and returns it.
//
// Required secrets: ANTHROPIC_API_KEY and ALLOWED_ORIGINS
// Optional secret:  ANTHROPIC_MODEL (defaults to claude-haiku-5-5)
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided automatically.

import { createClient } from "npm:@supabase/supabase-js@2";
import { allowedOrigin, capNotes, MAX_NOTES, MAX_PROMPT_CHARS, type Note } from "./limits.ts";

const cors = {
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

type Admission =
  | { status: "not_found" | "no_notes" | "cooldown" }
  | { status: "cached"; summary: unknown; summarized_at: string }
  | { status: "ready"; title: string; notes: Note[]; newest_note_at: string };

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
  const origin = allowedOrigin(req.headers.get("origin"), Deno.env.get("ALLOWED_ORIGINS"));
  const headers = new Headers({ Vary: "Origin" });
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    for (const [name, value] of Object.entries(cors)) headers.set(name, value);
  }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...Object.fromEntries(headers), "Content-Type": "application/json" },
    });
  const failure = (message: string, err?: unknown) => {
    console.error(message, err);
    return json({ error: "Could not summarize this board" }, 500);
  };

  if (!origin) return json({ error: "Origin not allowed" }, 403);
  if (req.method === "OPTIONS") return new Response("ok", { headers });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // Hosted Supabase sets CF-Connecting-IP; a forwarding proxy appends to X-Forwarded-For.
    const clientIp = req.headers.get("cf-connecting-ip")?.trim() ||
      req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || null;
    const { data: allowed, error: limitErr } = await supabase.rpc("take_summarize_ip_slot", {
      p_client_ip: clientIp,
    });
    if (limitErr) return failure("Could not check summarize IP quota", limitErr);
    if (!allowed) return json({ error: "Hourly summarize limit reached" }, 429);

    const boardId = (await req.json().catch(() => null))?.board_id;
    if (!boardId || typeof boardId !== "string") return json({ error: "board_id is required" }, 400);
    if (!UUID.test(boardId)) return json({ error: "Board not found" }, 404);

    const leaseArgs = { p_board_id: boardId, p_lease_id: crypto.randomUUID() };
    const { data: admission, error: boardErr } = await supabase.rpc("begin_summarize", {
      ...leaseArgs,
      p_note_limit: MAX_NOTES + 1,
    });
    const board = admission as Admission | null;
    if (boardErr || !board) return failure("Could not read summarize board", boardErr);
    if (board.status === "not_found") return json({ error: "Board not found" }, 404);
    if (board.status === "no_notes") return json({ error: "Add some notes first" }, 400);
    if (board.status === "cooldown") return json({ error: "Please wait before summarizing again" }, 429);
    if (board.status === "cached") {
      return json({ summary: board.summary, summarized_at: board.summarized_at });
    }
    if (board.status !== "ready") return failure("Unexpected summarize board status");

    let saved = false;
    try {
      const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
      if (!apiKey) return failure("ANTHROPIC_API_KEY secret is not set");
      const model = Deno.env.get("ANTHROPIC_MODEL") ?? "claude-haiku-5-5";
      const prefix = `Whiteboard topic: ${board.title}\n\nNotes:\n`;
      const notes = capNotes(board.notes, MAX_PROMPT_CHARS - SYSTEM_PROMPT.length - prefix.length);

      const aiRes = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        signal: AbortSignal.timeout(45_000),
        body: JSON.stringify({
          model,
          max_tokens: 1000,
          system: SYSTEM_PROMPT,
          messages: [{ role: "user", content: prefix + notes.text }],
        }),
      });

      if (!aiRes.ok) {
        console.error(`Claude API error (${aiRes.status})`, await aiRes.text().catch((err) => err));
        return json({ error: `Claude API error (${aiRes.status})` }, 502);
      }

      const ai = await aiRes.json();
      const text: string = ai.content?.find((b: { type: string }) => b.type === "text")?.text ?? "";
      const cleaned = text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();

      let summary;
      try {
        summary = JSON.parse(cleaned);
      } catch {
        if (ai.stop_reason === "max_tokens") {
          console.error("Claude summary was truncated at max_tokens before producing valid JSON");
          return json({ error: "Could not summarize this board" }, 502);
        }
        summary = { summary: cleaned, consensus: "", agreements: [], disagreements: [], open_questions: [], decision: "" };
      }
      summary.note_count = notes.count;
      summary.model = model;

      const { data: summarized_at, error: saveErr } = await supabase.rpc("finish_summarize", {
        ...leaseArgs,
        p_summary: summary,
        p_newest_note_at: board.newest_note_at,
      });
      if (saveErr || !summarized_at) return failure("Could not save board summary", saveErr);
      saved = true;
      return json({ summary, summarized_at });
    } finally {
      if (!saved) {
        const { error: releaseErr } = await supabase.rpc("finish_summarize", leaseArgs);
        if (releaseErr) console.error("Could not release summarize lease", releaseErr);
      }
    }
  } catch (err) {
    return failure("Summarize request failed", err);
  }
});
