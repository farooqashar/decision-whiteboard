-- Decision Whiteboard: per-IP rate limiting for the summarize Edge Function
-- Paste this whole file into Supabase Dashboard -> SQL Editor -> Run.

create table if not exists public.summarize_rate_limits (
  ip text not null,
  window_start timestamptz not null,
  request_count integer not null default 1 check (request_count >= 1),
  primary key (ip, window_start)
);

-- Service-role only: RLS enabled with no anon/authenticated policies.
alter table public.summarize_rate_limits enable row level security;

revoke all on table public.summarize_rate_limits from public, anon, authenticated;

create or replace function public.check_summarize_rate_limit(
  p_ip text,
  p_limit integer default 20
)
returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_window timestamptz := date_trunc('hour', now());
  v_count integer;
begin
  delete from public.summarize_rate_limits
  where window_start < v_window - interval '2 hours';

  insert into public.summarize_rate_limits (ip, window_start, request_count)
  values (p_ip, v_window, 1)
  on conflict (ip, window_start)
  do update set request_count = public.summarize_rate_limits.request_count + 1
  returning request_count into v_count;

  return v_count <= p_limit;
end;
$$;

revoke all on function public.check_summarize_rate_limit(text, integer) from public, anon, authenticated;
grant execute on function public.check_summarize_rate_limit(text, integer) to service_role;

-- Atomically claim the per-board cooldown slot before calling Claude so
-- overlapping requests cannot start duplicate paid generations.
create or replace function public.claim_board_summarize(
  p_board_id uuid,
  p_cooldown_seconds integer default 30
)
returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_rows integer;
begin
  update public.boards
  set summarized_at = now()
  where id = p_board_id
    and (
      summarized_at is null
      or summarized_at <= now() - make_interval(secs => p_cooldown_seconds)
    );
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$$;

revoke all on function public.claim_board_summarize(uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_board_summarize(uuid, integer) to service_role;
