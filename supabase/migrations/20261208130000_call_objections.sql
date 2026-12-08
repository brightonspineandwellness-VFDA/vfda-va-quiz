-- Call practice objection list: the objections and patient questions in each
-- office's phone scripts (Texting & Phone Scripts, Master Phone Script and any
-- other card with call scripts), with the office's scripted answer and the
-- card quote. Challenging practice calls use only these, rotating per VA;
-- the grader checks the VA's handling against the office's answer.
-- Read from the cards' stored text by src/lib/call-practice/objections.ts.
--
--   office_call_objections        one objection (VFDA can edit, add, remove)
--   office_call_objection_status  when each office's scripts were last read
--
-- Re-reading the scripts (new card upload, or VFDA's button) replaces only
-- items nobody has touched: VFDA's edits, additions and removals stay
-- (removed items are kept, hidden, so they aren't added back).
--
-- Only NEW tables. Nothing the quizzes use is altered. Safe to run more than once.

create table if not exists public.office_call_objections (
  id                 uuid primary key default gen_random_uuid(),
  office_id          uuid not null references public.offices (id) on delete cascade,
  objection          text not null check (length(trim(objection)) > 0),  -- the patient's words
  answer             text not null default '',                           -- the office's scripted answer
  source_card        text,                                               -- card title
  source_quote       text,                                               -- exact words from the card
  source_document_id uuid references public.office_documents (id) on delete set null,
  -- card: read from a card. vfda: added by VFDA.
  origin             text not null default 'card' check (origin in ('card', 'vfda')),
  edited_by          uuid references public.profiles (id) on delete set null,
  edited_at          timestamptz,                                        -- set = VFDA edited it; kept on re-read
  removed_at         timestamptz,                                        -- set = VFDA removed it; hidden, kept on re-read
  position           integer not null default 0,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create index if not exists office_call_objections_office on public.office_call_objections (office_id, position);

create table if not exists public.office_call_objection_status (
  office_id   uuid primary key references public.offices (id) on delete cascade,
  read_at     timestamptz,           -- last time the phone scripts were read
  cards       text[] not null default '{}',  -- the cards that were read
  found       integer not null default 0,    -- objections found in the scripts
  error       text,
  updated_at  timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['office_call_objections', 'office_call_objection_status'] loop
    execute format('drop trigger if exists set_updated_at on public.%I', t);
    execute format(
      'create trigger set_updated_at before update on public.%I for each row execute function private.set_updated_at()', t);
  end loop;
end $$;

alter table public.office_call_objections enable row level security;
alter table public.office_call_objection_status enable row level security;

-- VFDA manages; a doctor reads their own office's list. The server writes
-- extractions with the service role.
drop policy if exists "admin manages call objections" on public.office_call_objections;
create policy "admin manages call objections" on public.office_call_objections
  for all to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));

drop policy if exists "doctor reads own call objections" on public.office_call_objections;
create policy "doctor reads own call objections" on public.office_call_objections
  for select to authenticated
  using (private.is_doctor_of_office(office_id));

drop policy if exists "admin manages call objection status" on public.office_call_objection_status;
create policy "admin manages call objection status" on public.office_call_objection_status
  for all to authenticated
  using ((select private.is_admin()))
  with check ((select private.is_admin()));
