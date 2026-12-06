alter table public.event_submissions
  add column if not exists wp_product_id bigint;
