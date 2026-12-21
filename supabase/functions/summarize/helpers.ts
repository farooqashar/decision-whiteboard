export const MAX_NOTES = 200;
export const MAX_CHARS = 60_000;
export const BOARD_COOLDOWN_SECONDS = 30;
export const BOARD_COOLDOWN_MS = BOARD_COOLDOWN_SECONDS * 1_000;
export const IP_HOURLY_LIMIT = 20;

export interface NoteRow {
  author: string;
  content: string;
  created_at?: string;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/+$/, "");
}

export function parseAllowedOrigins(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  const origins = new Set<string>();
  for (const part of raw.split(",")) {
    const normalized = normalizeOrigin(part);
    if (normalized) origins.add(normalized);
  }
  return origins;
}

export function getAllowedOrigin(
  originHeader: string | null,
  allowedOrigins: Set<string>,
): string | null {
  if (!originHeader || allowedOrigins.size === 0) return null;
  const normalized = normalizeOrigin(originHeader);
  return allowedOrigins.has(normalized) ? normalized : null;
}

export function buildCorsHeaders(allowedOrigin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

export function getClientIp(headers: Headers): string {
  const cfIp = headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  return "unknown";
}

export function hasNoNewNotes(
  board: { summary: { latest_note_at?: string } | null; summarized_at: string | null },
  latestNoteCreatedAt: string | null,
): boolean {
  if (board.summary == null || !latestNoteCreatedAt) {
    return false;
  }
  const watermark =
    typeof board.summary.latest_note_at === "string"
      ? board.summary.latest_note_at
      : board.summarized_at;
  if (!watermark) return false;
  const watermarkMs = Date.parse(watermark);
  const latestNoteMs = Date.parse(latestNoteCreatedAt);
  if (Number.isNaN(watermarkMs) || Number.isNaN(latestNoteMs)) return false;
  return latestNoteMs <= watermarkMs;
}

export function isWithinCooldown(
  summarizedAt: string | null,
  nowMs = Date.now(),
  cooldownMs = BOARD_COOLDOWN_MS,
): boolean {
  if (!summarizedAt) return false;
  const summarizedMs = Date.parse(summarizedAt);
  if (Number.isNaN(summarizedMs)) return false;
  return nowMs - summarizedMs < cooldownMs;
}

export function buildNotesPrompt(
  notes: NoteRow[],
  options: { maxNotes?: number; maxChars?: number; totalNotes?: number } = {},
): { text: string; includedCount: number; truncated: boolean } {
  const maxNotes = options.maxNotes ?? MAX_NOTES;
  const maxChars = options.maxChars ?? MAX_CHARS;

  let truncated = false;
  let candidate = notes;
  if (candidate.length > maxNotes) {
    candidate = candidate.slice(-maxNotes);
    truncated = true;
  }
  if (options.totalNotes != null && options.totalNotes > candidate.length) {
    truncated = true;
  }

  // Keep the most recent notes that fit within maxChars, then restore chronological order.
  const keptReversed: NoteRow[] = [];
  let charTotal = 0;

  for (let i = candidate.length - 1; i >= 0; i--) {
    const note = candidate[i];
    const line = `[${note.author}] ${note.content}`;
    const overhead = keptReversed.length === 0 ? 8 : 9; // numbering + newline
    const lineCost = line.length + overhead;

    if (charTotal + lineCost <= maxChars) {
      keptReversed.push(note);
      charTotal += lineCost;
    } else if (keptReversed.length === 0) {
      const budget = Math.max(1, maxChars - overhead - note.author.length - 3);
      keptReversed.push({
        ...note,
        content: note.content.slice(0, budget),
      });
      truncated = true;
      break;
    } else {
      truncated = true;
      break;
    }
  }

  const kept = keptReversed.reverse();
  const text = kept
    .map((n, i) => `${i + 1}. [${n.author}] ${n.content}`)
    .join("\n");

  return {
    text,
    includedCount: kept.length,
    truncated,
  };
}
