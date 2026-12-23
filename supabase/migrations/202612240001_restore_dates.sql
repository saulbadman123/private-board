-- Lets a restore keep each post's original date. The application's role still gets the database's clock;
-- only the project owner (SQL Editor) can insert a row with its own date.
begin;

create or replace function public.prepare_entry() returns trigger
language plpgsql set search_path = '' as $$
begin
  if exists(select 1 from unnest(new.tags) as t where char_length(t) not between 1 and 24 or t <> lower(btrim(t))) then
    raise exception 'Invalid tags' using errcode = '23514';
  end if;
  if (select count(distinct t) from unnest(new.tags) as t) <> cardinality(new.tags) then
    raise exception 'Duplicate tags' using errcode = '23514';
  end if;
  if current_user = 'service_role' then
    new.created_at := now();
  end if;
  new.search_document := to_tsvector('pg_catalog.simple', coalesce(new.title, '') || ' ' || coalesce(new.markdown, '') || ' ' || coalesce(new.drawing_caption, '') || ' ' || array_to_string(new.tags, ' '));
  return new;
end;
$$;

commit;
