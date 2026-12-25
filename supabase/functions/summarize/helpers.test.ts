import test from "node:test";
import assert from "node:assert/strict";
import {
  buildCorsHeaders,
  buildNotesPrompt,
  getAllowedOrigin,
  getClientIp,
  hasNoNewNotes,
  isWithinCooldown,
  parseAllowedOrigins,
} from "./helpers.ts";

test("parseAllowedOrigins normalizes comma-separated origins", () => {
  const origins = parseAllowedOrigins(" https://app.example.com/ , http://localhost:5173/ , ");
  assert.deepEqual([...origins], ["https://app.example.com", "http://localhost:5173"]);
  assert.equal(parseAllowedOrigins(undefined).size, 0);
  assert.equal(parseAllowedOrigins("").size, 0);
});

test("getAllowedOrigin matches only configured origins", () => {
  const allowed = parseAllowedOrigins("https://app.example.com,http://localhost:5173");
  assert.equal(getAllowedOrigin("https://app.example.com", allowed), "https://app.example.com");
  assert.equal(getAllowedOrigin("https://app.example.com/", allowed), "https://app.example.com");
  assert.equal(getAllowedOrigin("https://evil.example.com", allowed), null);
  assert.equal(getAllowedOrigin(null, allowed), null);
  assert.equal(getAllowedOrigin("https://app.example.com", new Set()), null);
});

test("buildCorsHeaders echoes the matched origin and sets Vary: Origin", () => {
  const headers = buildCorsHeaders("https://app.example.com");
  assert.equal(headers["Access-Control-Allow-Origin"], "https://app.example.com");
  assert.equal(headers["Vary"], "Origin");
});

test("getClientIp prefers cf-connecting-ip and falls back to x-real-ip / x-forwarded-for", () => {
  assert.equal(
    getClientIp(new Headers({ "cf-connecting-ip": "192.0.2.5", "x-forwarded-for": "1.2.3.4" })),
    "192.0.2.5",
  );
  assert.equal(
    getClientIp(new Headers({ "x-forwarded-for": "203.0.113.10, 10.0.0.1" })),
    "203.0.113.10",
  );
  assert.equal(getClientIp(new Headers({ "x-real-ip": "198.51.100.7" })), "198.51.100.7");
  assert.equal(getClientIp(new Headers()), "unknown");
});

test("hasNoNewNotes detects unchanged boards using latest_note_at or summarized_at fallback", () => {
  const boardWithWatermark = {
    summary: { summary: "ok", latest_note_at: "2026-01-01T11:59:50.000Z" },
    summarized_at: "2026-01-01T12:00:00.000Z",
  };
  // Note posted during generation (after latest_note_at, before summarized_at) must NOT be treated as summarized
  assert.equal(hasNoNewNotes(boardWithWatermark, "2026-01-01T11:59:55.000Z"), false);
  assert.equal(hasNoNewNotes(boardWithWatermark, "2026-01-01T11:59:50.000Z"), true);

  const legacyBoard = { summary: { summary: "ok" }, summarized_at: "2026-01-01T12:00:00.000Z" };
  assert.equal(hasNoNewNotes(legacyBoard, "2026-01-01T11:59:59.000Z"), true);
  assert.equal(hasNoNewNotes(legacyBoard, "2026-01-01T12:00:01.000Z"), false);
  assert.equal(hasNoNewNotes({ summary: null, summarized_at: null }, "2026-01-01T11:00:00.000Z"), false);
});

test("isWithinCooldown enforces per-board cooldown window", () => {
  const now = Date.parse("2026-01-01T12:00:30.000Z");
  assert.equal(isWithinCooldown("2026-01-01T12:00:10.000Z", now, 30_000), true);
  assert.equal(isWithinCooldown("2026-01-01T12:00:00.000Z", now, 30_000), false);
  assert.equal(isWithinCooldown(null, now, 30_000), false);
});

test("buildNotesPrompt keeps all notes when within caps", () => {
  const res = buildNotesPrompt([
    { author: "Ada", content: "First" },
    { author: "Bob", content: "Second" },
  ]);
  assert.equal(res.truncated, false);
  assert.equal(res.includedCount, 2);
  assert.equal(res.text, "1. [Ada] First\n2. [Bob] Second");
});

test("buildNotesPrompt caps note count keeping latest notes in chronological order", () => {
  const notes = [
    { author: "A", content: "one" },
    { author: "B", content: "two" },
    { author: "C", content: "three" },
  ];
  const res = buildNotesPrompt(notes, { maxNotes: 2, totalNotes: 3 });
  assert.equal(res.truncated, true);
  assert.equal(res.includedCount, 2);
  assert.equal(res.text, "1. [B] two\n2. [C] three");
});

test("buildNotesPrompt caps total characters keeping latest notes", () => {
  const notes = [
    { author: "A", content: "x".repeat(40) },
    { author: "B", content: "y".repeat(40) },
    { author: "C", content: "z".repeat(40) },
  ];
  const res = buildNotesPrompt(notes, { maxChars: 110 });
  assert.equal(res.truncated, true);
  assert.equal(res.includedCount, 2);
  assert.ok(res.text.length <= 110);
  assert.ok(res.text.includes("[B]"));
  assert.ok(res.text.includes("[C]"));
  assert.ok(!res.text.includes("[A]"));
});
