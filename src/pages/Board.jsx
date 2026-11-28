import { useEffect, useState } from "react";
import { useParams, Link } from "react-router-dom";
import { supabase } from "../supabase.js";
import { rememberBoard } from "./Home.jsx";

const NAME_KEY = "dw:name";
const COLORS = ["#fff4b8", "#d9f2ff", "#e3f9d9", "#ffe0e6", "#ece3ff", "#ffe8cc"];

function colorFor(name) {
  let h = 0;
  for (const c of name || "") h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
}

// Adds freshly loaded notes to the ones on screen, oldest first, one per id.
function mergeNotes(prev, fresh) {
  const byId = new Map(prev.map((n) => [n.id, n]));
  for (const n of fresh) byId.set(n.id, n);
  return [...byId.values()].sort((a, b) => {
    const d = Date.parse(a.created_at) - Date.parse(b.created_at);
    // Fall back to the text, which sorts the same way, if a browser can't parse it.
    return Number.isNaN(d) ? String(a.created_at).localeCompare(String(b.created_at)) : d;
  });
}

// Runs fn at most once at a time. Calls that arrive while it runs are folded
// into one more run afterwards, so a burst of events means at most two loads.
function coalesced(fn) {
  let running = false;
  let again = false;
  return async function run() {
    if (running) { again = true; return; }
    running = true;
    try {
      do { again = false; await fn(); } while (again);
    } finally {
      running = false;
    }
  };
}

function getSavedName() {
  try { return localStorage.getItem(NAME_KEY) || ""; } catch { return ""; }
}

export default function Board() {
  const { id } = useParams();
  const [board, setBoard] = useState(null);
  const [notes, setNotes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [name, setName] = useState(getSavedName);
  const [text, setText] = useState("");
  const [posting, setPosting] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  // Initial load
  useEffect(() => {
    let cancelled = false;
    (async () => {
      setLoading(true);
      // The tables aren't readable directly; these functions only return the
      // board whose id is in the link (migration 0002).
      const [{ data: b, error: bErr }, { data: n }] = await Promise.all([
        supabase.rpc("get_board", { p_id: id }).maybeSingle(),
        supabase.rpc("get_board_notes", { p_board_id: id }),
      ]);
      if (cancelled) return;
      if (bErr || !b) { setNotFound(true); setLoading(false); return; }
      setBoard(b);
      setNotes(n || []);
      rememberBoard(b);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [id]);

  // Realtime: new notes and summary updates from anyone, broadcast by the
  // database to a topic named after the board id (migration 0002). The topic
  // uses the id as the database spells it, so a link with an upper-case id
  // still gets updates. Anyone with the link can also send to this public
  // channel, so an event is only a nudge: reload what's stored rather than
  // showing the event's payload.
  const boardId = board?.id;
  useEffect(() => {
    if (!boardId) return;
    let cancelled = false;
    const reloadNotes = coalesced(async () => {
      const { data } = await supabase.rpc("get_board_notes", { p_board_id: boardId });
      if (!cancelled && data) setNotes((prev) => mergeNotes(prev, data));
    });
    const reloadSummary = coalesced(async () => {
      const { data } = await supabase.rpc("get_board", { p_id: boardId }).maybeSingle();
      if (!cancelled && data) {
        setBoard((prev) => (prev
          ? { ...prev, summary: data.summary, summarized_at: data.summarized_at }
          : prev));
      }
    });
    const channel = supabase
      .channel(`board:${boardId}`)
      .on("broadcast", { event: "note_added" }, reloadNotes)
      .on("broadcast", { event: "summary_updated" }, reloadSummary)
      .subscribe((status) => {
        // Catch up on anything that landed before the channel was ready, or
        // while it was disconnected.
        if (status === "SUBSCRIBED") { reloadNotes(); reloadSummary(); }
      });
    return () => { cancelled = true; supabase.removeChannel(channel); };
  }, [boardId]);

  async function addNote(e) {
    e.preventDefault();
    const author = name.trim();
    const content = text.trim();
    if (!author || !content) return;
    try { localStorage.setItem(NAME_KEY, author); } catch { /* ignore */ }
    setPosting(true);
    setError("");
    const { data, error } = await supabase
      .rpc("add_note", { p_board_id: id, p_author: author, p_content: content }).single();
    setPosting(false);
    if (error) return setError(error.message);
    setNotes((prev) => (prev.some((x) => x.id === data.id) ? prev : [...prev, data]));
    setText("");
  }

  async function summarize() {
    setSummarizing(true);
    setError("");
    const { data, error } = await supabase.functions.invoke("summarize", { body: { board_id: id } });
    setSummarizing(false);
    if (error) {
      let msg = error.message;
      try { const body = await error.context.json(); if (body?.error) msg = body.error; } catch { /* ignore */ }
      return setError(msg);
    }
    setBoard((prev) => ({ ...prev, summary: data.summary, summarized_at: data.summarized_at }));
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* ignore */ }
  }

  if (loading) return <main className="container"><p className="muted">Loading board…</p></main>;
  if (notFound) return <main className="container"><p>Board not found. <Link to="/">Make a new one</Link></p></main>;

  const s = board.summary;
  const newSinceSummary = s?.note_count != null ? notes.length - s.note_count : 0;

  return (
    <main className="container board-layout">
      <section className="board-main">
        <div className="board-head">
          <h1>{board.title}</h1>
          <button className="secondary" onClick={copyLink}>{copied ? "Copied!" : "Copy share link"}</button>
        </div>

        <form className="card composer" onSubmit={addNote}>
          <input
            className="name"
            placeholder="Your name"
            value={name}
            maxLength={50}
            onChange={(e) => setName(e.target.value)}
          />
          <textarea
            placeholder="Add a thought, idea, concern, or vote…"
            value={text}
            maxLength={2000}
            rows={3}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) addNote(e); }}
          />
          <div className="row end">
            <span className="muted small">⌘/Ctrl + Enter to post</span>
            <button disabled={posting || !name.trim() || !text.trim()}>{posting ? "Adding…" : "Add note"}</button>
          </div>
        </form>

        {error && <p className="error">{error}</p>}

        {notes.length === 0 ? (
          <p className="muted">No notes yet. Share the link and start adding thoughts.</p>
        ) : (
          <div className="notes-grid">
            {notes.map((n) => (
              <article key={n.id} className="note" style={{ background: colorFor(n.author) }}>
                <p>{n.content}</p>
                <footer>— {n.author}</footer>
              </article>
            ))}
          </div>
        )}
      </section>

      <aside className="card summary">
        <div className="row between">
          <h2>AI summary</h2>
          <button onClick={summarize} disabled={summarizing || notes.length === 0}>
            {summarizing ? "Thinking…" : s ? "Re-summarize" : "Summarize"}
          </button>
        </div>

        {!s && <p className="muted">Once people have added notes, click Summarize to get the group's consensus and a suggested decision.</p>}

        {s && (
          <div className="summary-body">
            {newSinceSummary > 0 && (
              <p className="pill">{newSinceSummary} new note{newSinceSummary > 1 ? "s" : ""} since this summary</p>
            )}
            {s.decision && (
              <div className="decision">
                <h4>Suggested decision</h4>
                <p>{s.decision}</p>
              </div>
            )}
            {s.consensus && (<><h4>Consensus</h4><p>{s.consensus}</p></>)}
            {s.summary && (<><h4>Summary</h4><p>{s.summary}</p></>)}
            <List title="Agreements" items={s.agreements} />
            <List title="Disagreements" items={s.disagreements} />
            <List title="Open questions" items={s.open_questions} />
            {board.summarized_at && (
              <p className="muted small">
                Based on {s.notes_included ? `the latest ${s.notes_included} of ` : ""}{s.note_count} notes · {new Date(board.summarized_at).toLocaleString()}
              </p>
            )}
          </div>
        )}
      </aside>
    </main>
  );
}

function List({ title, items }) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return (
    <>
      <h4>{title}</h4>
      <ul>{items.map((x, i) => <li key={i}>{x}</li>)}</ul>
    </>
  );
}
