-- Apply before deploying the updated summarize function.
begin;

create table public.summarize_ip_limits (
  client_ip inet primary key,
  hour_start timestamptz not null,
  calls integer not null
);

create table public.summarize_board_state (
  board_id uuid primary key references public.boards(id) on delete cascade,
  lease_id uuid,
  lease_until timestamptz,
  last_note_at timestamptz
);

alter table public.summarize_ip_limits enable row level security;
alter table public.summarize_board_state enable row level security;
revoke all on public.summarize_ip_limits, public.summarize_board_state from public, anon, authenticated;
grant select, insert, update on public.summarize_ip_limits, public.summarize_board_state to service_role;

create function public.take_summarize_ip_slot(p_client_ip text)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  current_hour timestamptz := date_trunc('hour', statement_timestamp(), 'UTC');
  ip inet;
begin
  begin
    ip := coalesce(host(p_client_ip::inet)::inet, '0.0.0.0'::inet);
  exception when invalid_text_representation then
    ip := '0.0.0.0'::inet;
  end;

  insert into public.summarize_ip_limits as limits (client_ip, hour_start, calls)
  values (ip, current_hour, 1)
  on conflict (client_ip) do update
    set hour_start = excluded.hour_start,
        calls = case when limits.hour_start < excluded.hour_start then 1 else limits.calls + 1 end
    where limits.hour_start < excluded.hour_start
       or (limits.hour_start = excluded.hour_start and limits.calls < 20);
  return found;
end;
$$;

create function public.begin_summarize(p_board_id uuid, p_lease_id uuid, p_note_limit integer)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  board public.boards%rowtype;
  state public.summarize_board_state%rowtype;
  notes jsonb;
  newest_note_at timestamptz;
begin
  -- Serialize admission and completion on this board, not the AI call itself.
  select * into board from public.boards where id = p_board_id for no key update;
  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  select * into state from public.summarize_board_state where board_id = p_board_id;
  select max(n.created_at), jsonb_agg(
    jsonb_build_object('author', n.author, 'content', n.content) order by n.created_at desc, n.id desc
  ) into newest_note_at, notes
  from (
    select id, author, content, created_at from public.notes
    where board_id = p_board_id
    order by created_at desc, id desc
    limit p_note_limit
  ) n;

  if notes is null then
    return jsonb_build_object('status', 'no_notes');
  end if;
  if board.summary is not null and newest_note_at <= coalesce(state.last_note_at, board.summarized_at) then
    return jsonb_build_object(
      'status', 'cached', 'summary', board.summary, 'summarized_at', board.summarized_at
    );
  end if;
  if state.lease_until > clock_timestamp() or board.summarized_at > clock_timestamp() - interval '30 seconds' then
    return jsonb_build_object('status', 'cooldown');
  end if;

  insert into public.summarize_board_state as leases (board_id, lease_id, lease_until)
  values (p_board_id, p_lease_id, clock_timestamp() + interval '90 seconds')
  on conflict (board_id) do update set lease_id = excluded.lease_id, lease_until = excluded.lease_until;
  return jsonb_build_object('status', 'ready', 'title', board.title, 'notes', notes, 'newest_note_at', newest_note_at);
end;
$$;

create function public.finish_summarize(
  p_board_id uuid,
  p_lease_id uuid,
  p_summary jsonb default null,
  p_newest_note_at timestamptz default null
)
returns timestamptz
language plpgsql
set search_path = ''
as $$
declare
  saved_at timestamptz;
begin
  perform 1 from public.boards where id = p_board_id for no key update;
  if p_summary is null then
    update public.summarize_board_state set lease_id = null, lease_until = null
    where board_id = p_board_id and lease_id = p_lease_id;
    return null;
  end if;

  update public.summarize_board_state
    set lease_id = null, lease_until = null, last_note_at = p_newest_note_at
    where board_id = p_board_id and lease_id = p_lease_id and lease_until > clock_timestamp();
  if not found then
    return null;
  end if;

  update public.boards set summary = p_summary, summarized_at = clock_timestamp()
  where id = p_board_id returning summarized_at into saved_at;
  return saved_at;
end;
$$;

revoke all on function public.take_summarize_ip_slot(text) from public, anon, authenticated;
revoke all on function public.begin_summarize(uuid, uuid, integer) from public, anon, authenticated;
revoke all on function public.finish_summarize(uuid, uuid, jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.take_summarize_ip_slot(text) to service_role;
grant execute on function public.begin_summarize(uuid, uuid, integer) to service_role;
grant execute on function public.finish_summarize(uuid, uuid, jsonb, timestamptz) to service_role;

commit;
