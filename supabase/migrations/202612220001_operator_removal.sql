-- Lets the project owner delete entries and boards directly (Table Editor or SQL Editor).
-- The application still has no DELETE on entries or boards. Editing and TRUNCATE stay blocked.
-- Image files live in Storage and are not deleted by this: remove them there.
begin;

drop trigger immutable_entries on public.entries;
create trigger immutable_entries before update on public.entries for each row execute function public.reject_entry_mutation();
drop trigger guard_board_change on public.boards;
create trigger guard_board_change before update on public.boards for each row execute function public.guard_board_change();

-- Deleting a board takes its entries and sessions with it.
alter table public.entries drop constraint entries_board_id_fkey,
  add constraint entries_board_id_fkey foreign key (board_id) references public.boards(id) on delete cascade;
alter table public.board_sessions drop constraint board_sessions_board_id_fkey,
  add constraint board_sessions_board_id_fkey foreign key (board_id) references public.boards(id) on delete cascade;

commit;
