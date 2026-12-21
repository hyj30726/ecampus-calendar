-- ON국민 성적 연결. 비밀번호는 서버 키로 암호화(AES-256-GCM)한 값만 저장하고, 앱에서는 읽을 수 없어요.
create table if not exists public.portal_links (
  user_id uuid primary key references auth.users on delete cascade,
  username text not null,
  pw_enc text not null,
  status text not null default 'ok',
  message text,
  linked_at timestamptz not null default now(),
  checked_at timestamptz
);
alter table public.portal_links enable row level security;
drop policy if exists "own portal link" on public.portal_links;
create policy "own portal link" on public.portal_links for select to authenticated using (user_id = auth.uid());
revoke all on public.portal_links from anon, authenticated;
grant select (user_id, username, status, message, linked_at, checked_at) on public.portal_links to authenticated;
grant all on public.portal_links to service_role;
