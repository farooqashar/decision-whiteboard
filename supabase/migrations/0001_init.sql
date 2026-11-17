-- Decision Whiteboard: initial schema
-- Paste this whole file into Supabase Dashboard -> SQL Editor -> Run.

create table if not exists public.boards (
  id uuid primary key default gen_random_uuid(),
  title text not null check (char_length(title) between 1 and 120),
  summary jsonb,                    -- latest AI result
  summarized_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.notes (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references public.boards(id) on delete cascade,
  author text not null check (char_length(author) between 1 and 50),
  content text not null check (char_length(content) between 1 and 2000),
  created_at timestamptz not null default now()
);

create index if not exists notes_board_id_idx on public.notes(board_id, created_at);

-- Row Level Security: anyone with the link can read and add.
-- Nobody can edit or delete from the browser. Only the summarize
-- Edge Function (service role, which bypasses RLS) writes summaries.
alter table public.boards enable row level security;
alter table public.notes  enable row level security;

drop policy if exists "boards readable"   on public.boards;
drop policy if exists "boards insertable" on public.boards;
drop policy if exists "notes readable"    on public.notes;
drop policy if exists "notes insertable"  on public.notes;

create policy "boards readable"   on public.boards for select to anon, authenticated using (true);
create policy "boards insertable" on public.boards for insert to anon, authenticated
  with check (summary is null and summarized_at is null);

create policy "notes readable"    on public.notes for select to anon, authenticated using (true);
create policy "notes insertable"  on public.notes for insert to anon, authenticated with check (true);

-- Realtime: push new notes and summary updates to everyone viewing a board.
do $$
begin
  begin
    alter publication supabase_realtime add table public.notes;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.boards;
  exception when duplicate_object then null;
  end;
end $$;
