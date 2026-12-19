import { useEffect, useState } from "react";
import { useParams, Link } from "react-router-dom";
import { supabase } from "../supabase.js";
import { rememberBoard } from "./Home.jsx";

const NAME_KEY = "dw:name";
const COLORS = ["#fff4b8", "#d9f2ff", "#e3f9d9", "#ffe0e6", "#ece3ff", "#ffe8cc"];

function colorFor(name) {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length];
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
      const [{ data: b, error: bErr }, { data: n }] = await Promise.all([
        supabase.from("boards").select("*").eq("id", id).maybeSingle(),
        supabase.from("notes").select("*").eq("board_id", id).order("created_at"),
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

  // Realtime: new notes and summary updates from anyone
  useEffect(() => {
    const channel = supabase
      .channel(`board-${id}`)
      .on("postgres_changes",
        { event: "INSERT", schema: "public", table: "notes", filter: `board_id=eq.${id}` },
        (payload) => setNotes((prev) =>
          prev.some((x) => x.id === payload.new.id) ? prev : [...prev, payload.new]))
      .on("postgres_changes",
        { event: "UPDATE", schema: "public", table: "boards", filter: `id=eq.${id}` },
        (payload) => setBoard((prev) => ({ ...prev, ...payload.new })))
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [id]);

  async function addNote(e) {
    e.preventDefault();
    const author = name.trim();
    const content = text.trim();
    if (!author || !content) return;
    try { localStorage.setItem(NAME_KEY, author); } catch { /* ignore */ }
    setPosting(true);
    setError("");
    const { data, error } = await supabase
      .from("notes").insert({ board_id: id, author, content }).select().single();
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
                Based on {s.notes_included != null && s.notes_included < s.note_count
                  ? `the latest ${s.notes_included} of ${s.note_count}`
                  : s.note_count} notes · {new Date(board.summarized_at).toLocaleString()}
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
