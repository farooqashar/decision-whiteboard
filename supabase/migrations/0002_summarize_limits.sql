-- Decision Whiteboard: spend controls for the summarize Edge Function.
-- Paste this whole file into Supabase Dashboard -> SQL Editor -> Run (after 0001_init.sql).

-- When the last summarize call was accepted. Used for the per-board cooldown.
alter table public.boards add column if not exists summarize_started_at timestamptz;

drop policy if exists "boards insertable" on public.boards;
create policy "boards insertable" on public.boards for insert to anon, authenticated
  with check (summary is null and summarized_at is null and summarize_started_at is null);

-- Global count of accepted summarize calls per UTC day.
-- RLS on with no policies: only the service role (the Edge Function) can touch it.
create table if not exists public.summarize_usage (
  day date primary key,
  calls integer not null default 0
);
alter table public.summarize_usage enable row level security;
revoke all on public.summarize_usage from anon, authenticated;

-- Atomically decides whether a summarize call may spend an Anthropic request.
-- Returns 'ok', 'not_found', 'empty' (no notes), 'unchanged' (no new notes since the last summary),
-- 'cooldown' (board summarized too recently) or 'budget' (daily limit reached).
create or replace function public.claim_summarize(
  p_board_id uuid,
  p_cooldown_seconds integer,
  p_daily_limit integer
) returns text
language plpgsql
set search_path = public
as $$
declare
  b public.boards%rowtype;
  used integer;
  total bigint;
begin
  select * into b from public.boards where id = p_board_id for update;
  if not found then return 'not_found'; end if;

  select count(*) into total from public.notes n where n.board_id = p_board_id;
  if total = 0 then return 'empty'; end if;

  -- summary.note_count is the board's note count when the notes were loaded.
  -- Notes are never deleted, so an equal count means nothing new was posted.
  if b.summary is not null and coalesce((b.summary->>'note_count')::bigint, -1) >= total then
    return 'unchanged';
  end if;

  if b.summarize_started_at is not null
     and b.summarize_started_at > now() - make_interval(secs => p_cooldown_seconds) then
    return 'cooldown';
  end if;

  if p_daily_limit <= 0 then return 'budget'; end if;

  insert into public.summarize_usage as u (day, calls)
  values ((now() at time zone 'utc')::date, 1)
  on conflict (day) do update set calls = u.calls + 1
  where u.calls < p_daily_limit
  returning u.calls into used;
  if used is null then return 'budget'; end if;

  update public.boards set summarize_started_at = now() where id = p_board_id;
  return 'ok';
end $$;

revoke all on function public.claim_summarize(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.claim_summarize(uuid, integer, integer) to service_role;
