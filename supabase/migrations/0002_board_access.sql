-- Decision Whiteboard: capability-based board access
-- Paste this whole file into Supabase Dashboard -> SQL Editor -> Run
-- after running 0001_init.sql.

-- Remove direct anon/authenticated table access so the public anon key cannot
-- enumerate boards or notes. All browser access goes through the RPCs below,
-- which require knowing a board's UUID.
drop policy if exists "boards readable"   on public.boards;
drop policy if exists "boards insertable" on public.boards;
drop policy if exists "notes readable"    on public.notes;
drop policy if exists "notes insertable"  on public.notes;

-- RPCs scoped to a single board id (or creating a board/note).
create or replace function public.get_board(p_id uuid)
returns setof public.boards
language sql
security definer
set search_path = public
as $$
  select *
  from public.boards
  where id = p_id
  limit 1;
$$;

create or replace function public.get_board_notes(p_board_id uuid)
returns setof public.notes
language sql
security definer
set search_path = public
as $$
  select *
  from (
    select *
    from public.notes
    where board_id = p_board_id
    order by created_at desc, id desc
    limit 500
  ) recent
  order by created_at asc, id asc;
$$;

create or replace function public.create_board(p_title text)
returns table (id uuid, title text)
language sql
security definer
set search_path = public
as $$
  insert into public.boards (title)
  values (btrim(p_title))
  returning boards.id, boards.title;
$$;

create or replace function public.add_note(
  p_board_id uuid,
  p_author text,
  p_content text
)
returns setof public.notes
language sql
security definer
set search_path = public
as $$
  insert into public.notes (board_id, author, content)
  values (p_board_id, btrim(p_author), btrim(p_content))
  returning *;
$$;

revoke all on function public.get_board(uuid) from public;
revoke all on function public.get_board_notes(uuid) from public;
revoke all on function public.create_board(text) from public;
revoke all on function public.add_note(uuid, text, text) from public;

grant execute on function public.get_board(uuid) to anon, authenticated;
grant execute on function public.get_board_notes(uuid) to anon, authenticated;
grant execute on function public.create_board(text) to anon, authenticated;
grant execute on function public.add_note(uuid, text, text) to anon, authenticated;

-- Realtime: stop publishing table changes via Postgres Changes (which relies on
-- SELECT policies) and broadcast per-board events from triggers instead.
do $$
begin
  if exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notes'
  ) then
    alter publication supabase_realtime drop table public.notes;
  end if;
  if exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'boards'
  ) then
    alter publication supabase_realtime drop table public.boards;
  end if;
end $$;

create or replace function public.broadcast_note_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform realtime.send(
    jsonb_build_object('id', new.id),
    'note_added',
    'board:' || new.board_id::text,
    false
  );
  return new;
end;
$$;

create or replace function public.broadcast_board_summary()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform realtime.send(
    jsonb_build_object('id', new.id),
    'summary_updated',
    'board:' || new.id::text,
    false
  );
  return new;
end;
$$;

revoke all on function public.broadcast_note_insert() from public;
revoke all on function public.broadcast_board_summary() from public;

drop trigger if exists notes_broadcast_insert on public.notes;
create trigger notes_broadcast_insert
  after insert on public.notes
  for each row
  execute function public.broadcast_note_insert();

drop trigger if exists boards_broadcast_summary on public.boards;
create trigger boards_broadcast_summary
  after update of summary, summarized_at on public.boards
  for each row
  when (new.summary is distinct from old.summary or new.summarized_at is distinct from old.summarized_at)
  execute function public.broadcast_board_summary();
