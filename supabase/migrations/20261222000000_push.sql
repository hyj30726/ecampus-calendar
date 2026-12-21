-- 웹 푸시 구독 (기기마다 하나). 앱은 api 함수를 통해서만 등록·삭제해요.
create table if not exists public.push_subs (
  endpoint text primary key check (endpoint ~ '^https://' and length(endpoint) < 1000),
  user_id uuid not null references auth.users on delete cascade,
  p256dh text not null check (length(p256dh) < 200),
  auth text not null check (length(auth) < 100),
  created_at timestamptz not null default now()
);
create index if not exists push_subs_user on public.push_subs (user_id);
alter table public.push_subs enable row level security;
grant all on public.push_subs to service_role;
revoke all on public.push_subs from anon, authenticated;
