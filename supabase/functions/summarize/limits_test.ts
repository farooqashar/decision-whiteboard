import { allowedOrigin, capNotes, MAX_NOTES } from "./limits.ts";

function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
}

Deno.test("allowedOrigin echoes only an exact configured origin", () => {
  const allowList = " https://board.example , http://localhost:5173 ";
  assert(allowedOrigin("https://board.example", allowList) === "https://board.example", "should echo the deployed origin");
  assert(allowedOrigin("http://localhost:5173", allowList) === "http://localhost:5173", "should echo localhost when allowed");
  assert(allowedOrigin("https://board.example.evil", allowList) === null, "should reject a different host");
  assert(allowedOrigin("https://board.example/", allowList) === null, "should not normalize the origin");
  assert(allowedOrigin("https://board.example", "*") === null, "should not support wildcards");
  assert(allowedOrigin("*", "*") === null, "should not echo a wildcard as an origin");
});

Deno.test("allowedOrigin rejects missing origins and an unset or empty allow-list", () => {
  assert(allowedOrigin(null, "https://board.example") === null, "should reject a missing origin");
  assert(allowedOrigin("null", "null") === null, "should reject opaque origins");
  assert(allowedOrigin("https://board.example", undefined) === null, "should reject when the allow-list is unset");
  assert(allowedOrigin("https://board.example", " , ") === null, "should reject when the allow-list is empty");
});

Deno.test("capNotes keeps complete notes in chronological order when they fit", () => {
  const notes = [{ author: "Pat", content: "New" }, { author: "Sam", content: "Old" }];
  const text = "- [Sam] Old\n- [Pat] New";
  const complete = capNotes(notes, text.length);
  assert(complete.text === text && complete.count === 2, "should keep both notes in chronological order");
  const empty = capNotes([], 100);
  assert(empty.text === "" && empty.count === 0, "should return no text for empty input");
});

Deno.test("capNotes keeps only the newest 200 notes and includes a partial notice", () => {
  const notes = Array.from({ length: MAX_NOTES + 1 }, (_, i) => ({
    author: "Sam",
    content: `note <${i}>`,
  }));
  const { text, count } = capNotes(notes, 60_000);
  assert(count === MAX_NOTES, "should keep exactly 200 notes");
  assert(text.includes("note <0>") && text.includes("note <199>"), "should keep the newest notes");
  assert(!text.includes("note <200>"), "should omit the oldest note");
  assert(text.includes("Input is partial"), "should disclose omitted notes");
});

Deno.test("capNotes includes formatting and the partial notice in the character budget", () => {
  const notes = [
    { author: "Sam", content: "x".repeat(60_000) + "truncated" },
    { author: "Pat", content: "older note" },
  ];
  const { text, count } = capNotes(notes, 60_000);
  assert(text.length === 60_000, "should fit the whole budget");
  assert(count === 1 && text.startsWith("- [Sam] x"), "should keep part of the newest note");
  assert(text.includes("Input is partial"), "should disclose truncation");
  assert(!/older note|truncated/.test(text), "should omit the oldest text");
});

Deno.test("capNotes does not split an emoji at the truncation boundary", () => {
  const { text } = capNotes([{ author: "Sam", content: "😀".repeat(100) }], 80);
  assert(text === text.toWellFormed(), "should not split surrogate pairs");
  assert(text.length <= 80, "should stay within the budget");
  assert(text.includes("Input is partial"), "should disclose truncation");
});
