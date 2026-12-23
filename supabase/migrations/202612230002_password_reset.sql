-- Lets the project owner give a board a new password (scripts/ops.mjs password).
-- The application still has no UPDATE on boards. Changing a password signs everyone out of that board.
begin;

create or replace function public.guard_board_change() returns trigger
language plpgsql set search_path = '' as $$
begin
  -- The owner may delist a board or replace its password. Nothing else changes.
  if tg_op = 'UPDATE'
     and (new.id, new.title, new.created_at) is not distinct from (old.id, old.title, old.created_at)
     and (old.listed or not new.listed) then
    return new;
  end if;
  raise exception 'Boards are immutable except for delisting or a new password' using errcode = '42501';
end;
$$;

create function public.end_board_sessions() returns trigger
language plpgsql set search_path = '' as $$
begin
  delete from public.board_sessions where board_id = new.id;
  return null;
end;
$$;
create trigger board_password_changed after update of password_hash on public.boards
  for each row when (old.password_hash is distinct from new.password_hash)
  execute function public.end_board_sessions();

commit;
