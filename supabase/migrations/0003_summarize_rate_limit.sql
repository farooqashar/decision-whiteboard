-- Decision Whiteboard: rate limits for the summarize Edge Function
-- Run this after 0002_board_access.sql (Supabase Dashboard -> SQL Editor -> paste -> Run).
--
-- Every Summarize click costs a Claude API call on the project's key, so the
-- function counts calls here before it calls Claude: per board (a short
-- cooldown), per client IP, and across the whole site. Only the Edge Function's
-- service role can touch this table or call the function; the public anon key
-- can't. Safe to run more than once.

create table if not exists public.summarize_rate_limits (
  bucket       text primary key,           -- 'board:<id>', 'ip:<address>' or 'all'
  window_start timestamptz not null,       -- when the bucket's current window began
  hits         integer not null default 0  -- calls counted in that window
);

alter table public.summarize_rate_limits enable row level security;
-- No policies on purpose, so anon and authenticated see and change nothing.
revoke all on table public.summarize_rate_limits from anon, authenticated;

-- Counts one call for p_bucket. A window starts at the bucket's first call and
-- lasts p_window_seconds; up to p_limit calls are allowed in it, so a limit of 1
-- works as a cooldown. Returns 0 when this call is allowed, otherwise the whole
-- seconds until the window ends. The insert-or-update locks the bucket's row,
-- so two calls that arrive together can't both slip under the limit.
create or replace function public.summarize_hit(p_bucket text, p_window_seconds integer, p_limit integer)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_start timestamptz;
  v_hits  integer;
begin
  -- Housekeeping: windows last an hour at most, so day-old rows are finished.
  delete from public.summarize_rate_limits
  where window_start < now() - interval '1 day';

  insert into public.summarize_rate_limits as r (bucket, window_start, hits)
  values (p_bucket, now(), 1)
  on conflict (bucket) do update set
    window_start = case
      when r.window_start <= now() - make_interval(secs => p_window_seconds) then now()
      else r.window_start end,
    hits = case
      when r.window_start <= now() - make_interval(secs => p_window_seconds) then 1
      else r.hits + 1 end
  returning r.window_start, r.hits into v_start, v_hits;

  if v_hits <= p_limit then
    return 0;
  end if;
  return greatest(1, ceil(extract(epoch from
    (v_start + make_interval(secs => p_window_seconds)) - now()))::integer);
end;
$$;

revoke all on function public.summarize_hit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.summarize_hit(text, integer, integer) to service_role;
