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
-- Returns 'ok', 'not_found', 'unchanged' (no new notes since the last summary),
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
begin
  select * into b from public.boards where id = p_board_id for update;
  if not found then return 'not_found'; end if;

  if b.summarized_at is not null and not exists (
    select 1 from public.notes n where n.board_id = p_board_id and n.created_at > b.summarized_at
  ) then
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
