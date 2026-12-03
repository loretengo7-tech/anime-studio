-- Bug triage (status / staff note) only through the admin panel, so every change is in the audit log.
-- The app only files reports (insert) and reads its own; nobody updates them directly anymore.
drop policy if exists "staff triage" on public.bug_reports;
revoke update on public.bug_reports from authenticated;
