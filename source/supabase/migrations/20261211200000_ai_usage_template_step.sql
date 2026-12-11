-- Plantilla IA: the internal requests of one template (clip choice, look batches) are recorded as
-- 'template_step' — visible in usage, not counted against the monthly template quota
-- (account_status counts kind = 'template' only).
alter table public.ai_usage drop constraint ai_usage_kind_check;
alter table public.ai_usage add constraint ai_usage_kind_check check (kind = any (array['template'::text, 'chat'::text, 'roto'::text, 'template_step'::text]));
