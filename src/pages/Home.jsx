import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { supabase } from "../supabase.js";

const RECENT_KEY = "dw:recentBoards";

export function rememberBoard(board) {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) || "[]")
      .filter((b) => b.id !== board.id);
    list.unshift({ id: board.id, title: board.title });
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 10)));
  } catch { /* storage unavailable */ }
}

function loadRecent() {
  try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch { return []; }
}

export default function Home() {
  const navigate = useNavigate();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [recent, setRecent] = useState([]);

  useEffect(() => setRecent(loadRecent()), []);

  async function createBoard(e) {
    e.preventDefault();
    const t = title.trim();
    if (!t) return;
    setBusy(true);
    setError("");
    const { data, error } = await supabase
      .from("boards").insert({ title: t }).select("id, title").single();
    setBusy(false);
    if (error) return setError(error.message);
    rememberBoard(data);
    navigate(`/b/${data.id}`);
  }

  return (
    <main className="container narrow">
      <h1>Turn scattered thoughts into a decision</h1>
      <p className="muted">
        Make a board, share the link, let everyone drop their thoughts, then let AI
        summarize where the group lands.
      </p>

      <form className="card" onSubmit={createBoard}>
        <label htmlFor="title">What are you deciding?</label>
        <div className="row">
          <input
            id="title"
            value={title}
            maxLength={120}
            placeholder="e.g. Where should the team offsite be?"
            onChange={(e) => setTitle(e.target.value)}
          />
          <button disabled={busy || !title.trim()}>{busy ? "Creating…" : "New board"}</button>
        </div>
        {error && <p className="error">{error}</p>}
      </form>

      {recent.length > 0 && (
        <section>
          <h3>Your recent boards</h3>
          <ul className="recent">
            {recent.map((b) => (
              <li key={b.id}><Link to={`/b/${b.id}`}>{b.title}</Link></li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}
