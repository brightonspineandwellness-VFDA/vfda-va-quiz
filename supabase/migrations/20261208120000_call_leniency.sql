-- Call practice: challenge level setting (Admin -> Call practice).
--   gentle   = one mild objection on challenging calls
--   standard = one main objection, two at most (the default)
--   hard     = up to two firmer objections
-- The more lenient grading needs no database change: each call records the
-- rules it was graded with in practice_calls.feedback.grading_version.
--
-- Only adds a column with a default. Nothing the quizzes use is altered.
-- Safe to run more than once.

alter table public.call_practice_settings
  add column if not exists challenge_level text not null default 'standard';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'call_practice_settings_challenge_level_check'
  ) then
    alter table public.call_practice_settings
      add constraint call_practice_settings_challenge_level_check
      check (challenge_level in ('gentle', 'standard', 'hard'));
  end if;
end $$;
