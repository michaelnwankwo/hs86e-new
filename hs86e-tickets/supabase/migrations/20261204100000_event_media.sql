alter table public.event_submissions
  add column if not exists flyer_url text,
  add column if not exists gallery_urls text[] not null default '{}';

insert into storage.buckets (id, name, public)
values ('event-media', 'event-media', true)
on conflict (id) do nothing;