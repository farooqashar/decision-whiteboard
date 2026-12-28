export const MAX_NOTES = 200;
export const MAX_PROMPT_CHARS = 60_000;

const PARTIAL_NOTICE = "\n\nInput is partial: some notes or note text were omitted.";

export function allowedOrigin(origin: string | null, allowList: string | undefined): string | null {
  if (!origin || origin === "null" || origin === "*") return null;
  return allowList?.split(",").some((entry) => entry.trim() === origin) ? origin : null;
}

export type Note = { author: string; content: string };

export function capNotes(notes: readonly Note[], availableChars: number) {
  const lines = notes.slice(0, MAX_NOTES).map((note) => `- [${note.author}] ${note.content}`);
  if (lines.length === notes.length && lines.join("\n").length <= availableChars) {
    return { text: lines.reverse().join("\n"), count: lines.length };
  }

  let remaining = availableChars - PARTIAL_NOTICE.length;
  const kept: string[] = [];
  for (const line of lines) {
    if (remaining <= 0) break;
    const truncated = line.slice(0, remaining).replace(/[\uD800-\uDBFF]$/, "");
    if (!truncated) break;
    kept.push(truncated);
    if (truncated.length < line.length) break;
    remaining -= line.length + 1;
  }
  return {
    text: kept.reverse().join("\n") + PARTIAL_NOTICE.slice(0, availableChars),
    count: kept.length,
  };
}
