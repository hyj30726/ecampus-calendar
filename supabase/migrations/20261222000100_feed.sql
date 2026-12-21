-- 캘린더 구독(위젯) 주소용 개인 키. 키는 서버만 바꿀 수 있어요.
alter table public.profiles add column if not exists feed_key text unique default encode(extensions.gen_random_bytes(20), 'hex');
update public.profiles set feed_key = encode(extensions.gen_random_bytes(20), 'hex') where feed_key is null;
revoke update on public.profiles from authenticated;
grant update (doc, updated_at) on public.profiles to authenticated;

-- 아침 브리핑은 이제 5분마다 도는 확인에서 각자 정한 시각에 보내요.
do $$ begin perform cron.unschedule('ecampus-brief'); exception when others then null; end $$;
