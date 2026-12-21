-- 이캠 캘린더 (Supabase) 초기 스키마
-- 원칙: 사용자는 자기 행만 읽고 쓸 수 있어요(RLS). 토큰·상태·설정 테이블은 정책이 없어 앱에서 접근 불가,
--       Edge Function(service role)만 접근해요.

create extension if not exists pg_cron with schema pg_catalog;
create extension if not exists pg_net with schema extensions;
create extension if not exists pgcrypto with schema extensions;

-- ── 사용자 설정 문서 (설문·목표 학점·졸업 요건·관심/신청 표시·알림 설정) ──
create table public.profiles (
  user_id    uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  doc        jsonb not null default '{}'::jsonb,
  topic      text  not null default ('kmu-' || encode(extensions.gen_random_bytes(9), 'hex')),
  updated_at timestamptz not null default now(),
  constraint doc_size check (pg_column_size(doc) < 300000)
);
alter table public.profiles enable row level security;
create policy "own profile read"   on public.profiles for select using (auth.uid() = user_id);
create policy "own profile insert" on public.profiles for insert with check (auth.uid() = user_id);
create policy "own profile update" on public.profiles for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- ── 개인 일정 ──
create table public.events (
  user_id  uuid not null default auth.uid() references auth.users (id) on delete cascade,
  id       text not null check (id ~ '^[A-Za-z0-9_-]{1,24}$'),
  title    text not null check (char_length(title) between 1 and 80),
  start    text not null check (start ~ '^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$'),
  memo     text not null default '' check (char_length(memo) <= 500),
  remind   int  check (remind is null or remind between 0 and 10080),
  color    text not null default 'ink' check (color in ('ink', 'blue', 'gray')),
  done     boolean not null default false,
  primary key (user_id, id)
);
alter table public.events enable row level security;
create policy "own events" on public.events for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create or replace function public.events_limit() returns trigger language plpgsql as $$
begin
  if (select count(*) from public.events where user_id = new.user_id) >= 500 then
    raise exception '일정은 최대 500개까지 저장할 수 있어요.';
  end if;
  return new;
end $$;
create trigger events_limit before insert on public.events for each row execute function public.events_limit();

-- ── eCampus 연결 상태 (앱에서 읽기만) / 토큰 (앱에서 접근 불가) ──
create table public.ecampus_links (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  username     text not null,
  fullname     text not null default '',
  status       text not null default 'ok',     -- ok / invalid / error
  linked_at    timestamptz not null default now(),
  checked_at   timestamptz,
  refreshed_at timestamptz
);
alter table public.ecampus_links enable row level security;
create policy "own link read" on public.ecampus_links for select using (auth.uid() = user_id);

create table public.ecampus_tokens (
  user_id       uuid primary key references auth.users (id) on delete cascade,
  token_enc     text not null,     -- AES-256-GCM 암호문 (키는 app_settings.token_key)
  moodle_userid int  not null
);
alter table public.ecampus_tokens enable row level security;   -- 정책 없음 = 앱에서 접근 불가

-- ── 수집 결과 (앱에서 읽기만) / 알림 기록 (앱에서 접근 불가) ──
create table public.user_data (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.user_data enable row level security;
create policy "own data read" on public.user_data for select using (auth.uid() = user_id);

create table public.user_state (
  user_id uuid primary key references auth.users (id) on delete cascade,
  state   jsonb not null default '{}'::jsonb
);
alter table public.user_state enable row level security;

-- ── 공용: 학교 프로그램 (로그인한 사용자 읽기), 요약 캐시·설정 (접근 불가) ──
create table public.shared (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.shared enable row level security;
create policy "programs read" on public.shared for select to authenticated using (key = 'programs');

create table public.app_settings (
  key   text primary key,
  value text not null
);
alter table public.app_settings enable row level security;

-- ── 앱(Data API) 접근 권한: 프로젝트에서 '새 테이블 자동 공개'가 꺼져 있어도 동작하게 직접 부여 ──
-- 실제로 무엇을 읽고 쓸 수 있는지는 위의 행 단위 보안(RLS) 정책이 정해요.
grant usage on schema public to anon, authenticated, service_role;
grant select, insert, update on public.profiles to authenticated;
grant select, insert, update, delete on public.events to authenticated;
grant select on public.ecampus_links, public.user_data, public.shared to authenticated;
grant all on all tables in schema public to service_role;
revoke all on public.ecampus_tokens, public.user_state, public.app_settings from anon, authenticated;

-- ── 새 사용자 → 프로필 자동 생성 ──
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (user_id) values (new.id) on conflict do nothing;
  return new;
end $$;
create trigger on_auth_user_created after insert on auth.users for each row execute function public.handle_new_user();

-- ── 예약 실행: 5분마다 확인, 매일 08:00 KST(23:00 UTC) 아침 브리핑 ──
-- 함수 주소와 비밀값은 배포 후 checker 'setup'이 app_settings에 채워요. 그 전에는 아무 일도 하지 않아요.
create or replace function public.call_checker(body jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  base   text := (select value from public.app_settings where key = 'base_url');
  secret text := (select value from public.app_settings where key = 'cron_secret');
begin
  if base is null or secret is null then
    return;
  end if;
  perform net.http_post(
    url := base || '/functions/v1/checker',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', secret,
                                  'x-region', 'ap-northeast-2'),
    body := body,
    timeout_milliseconds := 10000
  );
end $$;
revoke all on function public.call_checker(jsonb) from public, anon, authenticated;

select cron.schedule('ecampus-check', '*/5 * * * *', $$ select public.call_checker('{"mode":"dispatch"}'::jsonb) $$);
select cron.schedule('ecampus-brief', '0 23 * * *', $$ select public.call_checker('{"mode":"dispatch","brief":true}'::jsonb) $$);
