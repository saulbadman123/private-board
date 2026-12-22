-- Photo posts: a third entry kind that reuses the drawing columns and the private `drawings` bucket.
-- drawing_caption holds the photo's description. Apply BEFORE deploying a build that offers photos.
-- Existing rows all still satisfy the new checks; no entry or Storage object is touched.
begin;

alter table public.entries
  drop constraint entries_kind_check,
  drop constraint entries_check,
  drop constraint entries_height_check,
  add constraint entries_kind_check check (kind in ('note', 'drawing', 'photo')),
  add constraint entries_check check (
    (kind = 'note' and markdown is not null and char_length(btrim(markdown)) > 0
      and drawing_caption is null and object_key is null and image_mime is null
      and width is null and height is null and image_bytes is null and image_sha256 is null)
    or
    (kind in ('drawing', 'photo') and markdown is null and object_key is not null and image_mime is not null
      and width is not null and height is not null and image_bytes is not null and image_sha256 is not null)
  ),
  -- Widths stay 1-1600 for every image. Drawing paper stops at 1200 high; portrait photos need 1600.
  add constraint entries_height_check check (height between 1 and 1600),
  add constraint entries_drawing_height_check check (kind <> 'drawing' or height <= 1200),
  add constraint entries_photo_mime_check check (kind <> 'photo' or image_mime = 'image/webp');

create function public.post_photo(
  p_board_id uuid,p_token_hash text,p_request_id uuid,p_request_hash text,
  p_title text,p_caption text,p_tags text[],p_object_key text,
  p_width integer,p_height integer,p_mime text,p_bytes integer,p_sha256 text
)
returns table(entry jsonb,replayed boolean)
language plpgsql security invoker set search_path='' as $$
declare v_entry public.entries;v_replayed boolean:=false;
begin
  perform 1 from public.board_sessions
    where token_hash=p_token_hash and board_id=p_board_id and expires_at>clock_timestamp()
    for share;
  if not found then raise exception 'Board locked' using errcode='42501';end if;
  if p_object_key is distinct from p_board_id::text||'/'||p_request_id::text||'/'||p_sha256||'.webp' then
    raise exception 'Invalid drawing path' using errcode='22023';
  end if;
  if not exists(select 1 from storage.objects where bucket_id='drawings' and name=p_object_key) then
    raise exception 'Photo object is not stored' using errcode='22023';
  end if;
  insert into public.entries(board_id,kind,title,drawing_caption,tags,excerpt,object_key,width,height,image_mime,image_bytes,image_sha256,request_id,request_hash)
    values(p_board_id,'photo',p_title,p_caption,p_tags,coalesce(p_caption,''),p_object_key,p_width,p_height,p_mime,p_bytes,p_sha256,p_request_id,p_request_hash)
    on conflict(board_id,request_id) do nothing returning * into v_entry;
  if not found then
    select * into strict v_entry from public.entries where board_id=p_board_id and request_id=p_request_id;
    if v_entry.kind<>'photo' or v_entry.request_hash<>p_request_hash
      or v_entry.title is distinct from p_title or v_entry.drawing_caption is distinct from p_caption or v_entry.tags is distinct from p_tags then
      raise exception 'Submission conflict' using errcode='P0001';
    end if;
    v_replayed:=true;
  end if;
  return query select jsonb_build_object('id',v_entry.id,'board_id',v_entry.board_id,'kind',v_entry.kind,
    'title',v_entry.title,'drawing_caption',v_entry.drawing_caption,'tags',v_entry.tags,'created_at',v_entry.created_at,
    'width',v_entry.width,'height',v_entry.height,'image_mime',v_entry.image_mime,'image_bytes',v_entry.image_bytes),v_replayed;
end;
$$;

revoke all on function public.post_photo(uuid,text,uuid,text,text,text,text[],text,integer,integer,text,integer,text) from public,anon,authenticated;
grant execute on function public.post_photo(uuid,text,uuid,text,text,text,text[],text,integer,integer,text,integer,text) to service_role;

commit;
