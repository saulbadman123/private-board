-- Replies: a note can point at another post on the same board.
-- Apply before deploying the code that uses it. The previous build keeps working against this schema.
begin;

-- No foreign key on purpose: "on delete set null" is an UPDATE, which the immutability trigger rejects,
-- and "cascade" would delete the replies along with their parent. A missing parent is shown as removed.
alter table public.entries add column reply_to uuid;
alter table public.entries add constraint entries_reply_is_note check (reply_to is null or kind='note');
create index entries_replies on public.entries(board_id,reply_to,created_at,id) where reply_to is not null;

drop function public.post_note(uuid,text,uuid,text,text,text,text[],text);
create function public.post_note(
  p_board_id uuid, p_token_hash text, p_request_id uuid, p_request_hash text,
  p_title text, p_markdown text, p_tags text[], p_excerpt text, p_reply_to uuid default null
)
returns table(entry jsonb, replayed boolean)
language plpgsql security invoker set search_path = '' as $$
declare v_entry public.entries; v_replayed boolean := false;
begin
  -- Share-lock the grant so revocation cannot race an authorized transaction.
  perform 1 from public.board_sessions
    where token_hash=p_token_hash and board_id=p_board_id and expires_at>clock_timestamp()
    for share;
  if not found then raise exception 'Board locked' using errcode='42501'; end if;

  insert into public.entries(board_id,kind,title,markdown,tags,excerpt,request_id,request_hash,reply_to)
    values(p_board_id,'note',p_title,p_markdown,p_tags,p_excerpt,p_request_id,p_request_hash,p_reply_to)
    on conflict(board_id,request_id) do nothing returning * into v_entry;
  if found then
    -- Checked only for a new note: a retry of a saved one still succeeds after its parent is removed.
    if p_reply_to is not null and not exists(select 1 from public.entries where board_id=p_board_id and id=p_reply_to and id<>v_entry.id) then
      raise exception 'Parent not on this board' using errcode='23503';
    end if;
  else
    select * into strict v_entry from public.entries where board_id=p_board_id and request_id=p_request_id;
    if v_entry.kind<>'note' or v_entry.request_hash<>p_request_hash
      or v_entry.title is distinct from p_title or v_entry.markdown is distinct from p_markdown
      or v_entry.tags is distinct from p_tags or v_entry.reply_to is distinct from p_reply_to then
      raise exception 'Submission conflict' using errcode='P0001';
    end if;
    v_replayed := true;
  end if;
  return query select jsonb_build_object(
    'id',v_entry.id,'board_id',v_entry.board_id,'kind',v_entry.kind,'title',v_entry.title,
    'markdown',v_entry.markdown,'tags',v_entry.tags,'created_at',v_entry.created_at,'reply_to',v_entry.reply_to
  ),v_replayed;
end;
$$;
revoke all on function public.post_note(uuid,text,uuid,text,text,text,text[],text,uuid) from public,anon,authenticated;
grant execute on function public.post_note(uuid,text,uuid,text,text,text,text[],text,uuid) to service_role;

-- A changed result type needs a new function. Everything else is as in 202610160004.
drop function public.search_board_entries(uuid,text,text,text[],timestamptz,timestamptz,text,timestamptz,uuid,real,timestamptz);
create function public.search_board_entries(
  p_board_id uuid, p_query text default '', p_kind text default 'all',
  p_tags text[] default '{}', p_from timestamptz default null, p_to timestamptz default null,
  p_sort text default 'newest', p_at timestamptz default null, p_id uuid default null,
  p_rank real default null, p_snapshot timestamptz default null
) returns table (
  id uuid, board_id uuid, kind text, title text, tags text[], created_at timestamptz,
  excerpt text, width integer, height integer, drawing_caption text,
  rank_key text, snapshot_at timestamptz, reply_to uuid
) language plpgsql stable security invoker set search_path = '' set extra_float_digits = 3 as $$
declare v_order text; v_cursor text;
begin
  -- Only these fixed SQL fragments are concatenated. Every user value is bound.
  -- Separate order clauses let PostgreSQL use the board/date index for date sorts.
  if p_sort='newest' then
    v_order:='m.created_at desc,m.id desc';
    v_cursor:='(m.created_at,m.id)<($8,$9)';
  elsif p_sort='oldest' then
    v_order:='m.created_at asc,m.id asc';
    v_cursor:='(m.created_at,m.id)>($8,$9)';
  elsif p_sort='relevance' and p_query<>'' then
    v_order:='m.score desc,m.created_at desc,m.id desc';
    v_cursor:='(m.score<$10 or (m.score=$10 and (m.created_at,m.id)<($8,$9)))';
  else
    raise exception 'Invalid search order' using errcode='22023';
  end if;
  return query execute '
  with settings as (
    select pg_catalog.plainto_tsquery(''pg_catalog.simple'',$2) as query,
      coalesce($11,pg_catalog.statement_timestamp()) as snapshot
  ), matches as not materialized (
    select e.*, s.snapshot,
      case when $7=''relevance'' then pg_catalog.ts_rank_cd(e.search_document,s.query) else null::real end as score
    from public.entries e cross join settings s
    where e.board_id=$1 and e.created_at<=s.snapshot
      and ($2='''' or e.search_document @@ s.query)
      and ($3=''all'' or e.kind=$3)
      and (pg_catalog.cardinality($4)=0 or e.tags @> $4)
      and ($5 is null or e.created_at>=$5)
      and ($6 is null or e.created_at<$6)
  )
  select m.id,m.board_id,m.kind,m.title,m.tags,m.created_at,m.excerpt,
    m.width,m.height,m.drawing_caption,m.score::text,m.snapshot,m.reply_to
  from matches m
  where $8 is null or '||v_cursor||'
  order by '||v_order||' limit 21'
  using p_board_id,p_query,p_kind,p_tags,p_from,p_to,p_sort,p_at,p_id,p_rank,p_snapshot;
end;
$$;
revoke all on function public.search_board_entries(uuid,text,text,text[],timestamptz,timestamptz,text,timestamptz,uuid,real,timestamptz) from public,anon,authenticated;
grant execute on function public.search_board_entries(uuid,text,text,text[],timestamptz,timestamptz,text,timestamptz,uuid,real,timestamptz) to service_role;

comment on function public.search_board_entries(uuid,text,text,text[],timestamptz,timestamptz,text,timestamptz,uuid,real,timestamptz) is
  'Server-only board-scoped search, 20 + 1 summaries, exact float/timestamp cursor. No full bodies or storage keys.';
commit;
