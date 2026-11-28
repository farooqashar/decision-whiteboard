-- Decision Whiteboard: board ids are the access key
-- Run this after 0001_init.sql (Supabase Dashboard -> SQL Editor -> paste -> Run).
--
-- 0001 let the public anon key read every board and note, because its SELECT
-- policies were `using (true)`. This migration removes direct table access for
-- the browser. The site now goes through the functions below, which only ever
-- return the board whose id you pass in, so a board link still works but
-- nobody can list other boards. Live updates move from Postgres Changes (which
-- needs table SELECT) to Realtime Broadcast on a topic named after the board id.
-- Safe to run more than once.

-- 1. No direct reads or writes from the browser. RLS stays on, so with no
--    policies the anon and authenticated roles see and change nothing.
drop policy if exists "boards readable"   on public.boards;
drop policy if exists "boards insertable" on public.boards;
drop policy if exists "notes readable"    on public.notes;
drop policy if exists "notes insertable"  on public.notes;

-- 2. Functions the site calls with supabase.rpc(). They run as the table
--    owner (security definer), with an empty search_path and fully qualified
--    names, so they can't be pointed at other objects.
create or replace function public.get_board(p_id uuid)
returns setof public.boards
language sql
stable
security definer
set search_path = ''
as $$
  select b.* from public.boards b where b.id = p_id;
$$;

create or replace function public.get_board_notes(p_board_id uuid)
returns setof public.notes
language sql
stable
security definer
set search_path = ''
as $$
  -- The newest 1000 notes, oldest first.
  select latest.* from (
    select n.* from public.notes n
    where n.board_id = p_board_id
    order by n.created_at desc
    limit 1000
  ) latest
  order by latest.created_at;
$$;

create or replace function public.create_board(p_title text)
returns setof public.boards
language sql
volatile
security definer
set search_path = ''
as $$
  insert into public.boards (title) values (p_title) returning *;
$$;

create or replace function public.add_note(p_board_id uuid, p_author text, p_content text)
returns setof public.notes
language sql
volatile
security definer
set search_path = ''
as $$
  insert into public.notes (board_id, author, content)
  values (p_board_id, p_author, p_content)
  returning *;
$$;

revoke all on function public.get_board(uuid)                 from public;
revoke all on function public.get_board_notes(uuid)           from public;
revoke all on function public.create_board(text)              from public;
revoke all on function public.add_note(uuid, text, text)      from public;
grant execute on function public.get_board(uuid)              to anon, authenticated;
grant execute on function public.get_board_notes(uuid)        to anon, authenticated;
grant execute on function public.create_board(text)           to anon, authenticated;
grant execute on function public.add_note(uuid, text, text)   to anon, authenticated;

-- 3. Live updates: broadcast new notes and new summaries to the topic
--    `board:<board id>`. These are public broadcasts, so anyone who knows the
--    board id can listen, which matches the link-sharing model. A broadcast
--    failure never blocks the insert or update that triggered it.
create or replace function public.broadcast_note_added()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    perform realtime.send(
      to_jsonb(new),
      'note_added',
      'board:' || new.board_id::text,
      false
    );
  exception when others then
    raise warning 'broadcast_note_added failed: %', sqlerrm;
  end;
  return null;
end;
$$;

create or replace function public.broadcast_summary_updated()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.summary is distinct from old.summary
     or new.summarized_at is distinct from old.summarized_at then
    begin
      perform realtime.send(
        jsonb_build_object('id', new.id, 'summary', new.summary, 'summarized_at', new.summarized_at),
        'summary_updated',
        'board:' || new.id::text,
        false
      );
    exception when others then
      raise warning 'broadcast_summary_updated failed: %', sqlerrm;
    end;
  end if;
  return null;
end;
$$;

revoke all on function public.broadcast_note_added()      from public, anon, authenticated;
revoke all on function public.broadcast_summary_updated() from public, anon, authenticated;

drop trigger if exists notes_broadcast_added on public.notes;
create trigger notes_broadcast_added
  after insert on public.notes
  for each row execute function public.broadcast_note_added();

drop trigger if exists boards_broadcast_summary on public.boards;
create trigger boards_broadcast_summary
  after update of summary, summarized_at on public.boards
  for each row execute function public.broadcast_summary_updated();

-- 4. Stop Postgres Changes for these tables. It no longer reaches anon
--    viewers, and leaving the tables in the publication would keep sending
--    row data to anyone who could read it.
do $$
begin
  if exists (select 1 from pg_publication_tables
             where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'notes') then
    alter publication supabase_realtime drop table public.notes;
  end if;
  if exists (select 1 from pg_publication_tables
             where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'boards') then
    alter publication supabase_realtime drop table public.boards;
  end if;
end $$;
