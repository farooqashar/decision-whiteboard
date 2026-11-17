import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Routes, Route, Link } from "react-router-dom";
import Home from "./pages/Home.jsx";
import Board from "./pages/Board.jsx";
import { isConfigured } from "./supabase.js";
import "./styles.css";

function App() {
  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="brand">🧭 Decision Whiteboard</Link>
      </header>
      {!isConfigured ? (
        <main className="container">
          <div className="card warn">
            Supabase isn't configured. Set <code>VITE_SUPABASE_URL</code> and{" "}
            <code>VITE_SUPABASE_ANON_KEY</code> (see README).
          </div>
        </main>
      ) : (
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/b/:id" element={<Board />} />
          <Route path="*" element={<main className="container"><p>Page not found. <Link to="/">Go home</Link></p></main>} />
        </Routes>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
);
