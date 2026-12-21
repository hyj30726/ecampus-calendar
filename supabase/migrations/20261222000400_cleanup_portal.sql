-- ON국민 자동 연결을 그만두면서, 임시로 보관했던 로그인 상태(암호화된 쿠키)를 모두 지워요.
delete from public.app_settings where key like 'otp:%';
