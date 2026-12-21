# 이캠 캘린더: 국민대 eCampus + 학교 프로그램, 개인별 일정 관리

이메일로 가입한 **사람마다 따로** 쓰는 앱이에요. 각자 eCampus를 연결하면:

| 기능 | 내용 |
|---|---|
| 할 일 | 과제(요약·진행 단계·원문), **온라인 강의 미시청 경고**, 기타 마감, 내 일정을 한 목록에 |
| 알림 | 새 공지·성적, 과제·강의 마감 24시간/3시간 전, 새 프로그램(내 조건에 맞는 것만), 개인 일정 알림 |
| 아침 브리핑 | 매일 오전 8시: 오늘 마감·일정 / 이번 주 남은 과제·강의 / 관심 프로그램 마감 임박 |
| 프로그램 | 장학·교육·해외·공모·봉사 모집 공고를 모아 내 학년·평점·소득구간 등과 비교 → 지원 가능 / 확인 필요 / 조건 미달 |
| 학업 | 성적, **목표 학점 계산기**(남은 평가에서 몇 점 필요한지), **졸업 요건 체크**(영역별 남은 학점) |
| 내 일정 | 직접 추가·수정·완료, 알림 설정. 계정에 저장돼서 폰·PC 어디서나 보여요 |

```
📱 앱 (GitHub Pages: hyj30726.github.io/ecampus-calendar)
   └─ Supabase (서울 리전, 무료)
        ├─ Auth: 이메일 가입·로그인
        ├─ Postgres: 설정·일정·연결 상태·수집 결과 (행 단위 보안: 내 데이터만)
        ├─ Edge Function api: eCampus 연결(토큰 암호화), 새로고침, 테스트 알림, 탈퇴
        └─ pg_cron → Edge Function checker (서울에서 실행)
             5분마다: 학교 프로그램 갱신 + 사용자마다 eCampus 확인 → ntfy 푸시
             매일 08:00: 아침 브리핑
GitHub main push → Actions → DB 스키마·함수·인증 설정·앱 화면 자동 배포
```

## 보안과 책임
- eCampus **비밀번호는 저장하지 않아요.** 연결할 때 한 번 써서 eCampus 모바일 접속 토큰으로 바꾼 뒤 버려요.
  토큰은 AES-256-GCM으로 암호화해서 앱에서 읽을 수 없는 테이블에 보관해요.
- 모든 테이블에 행 단위 보안(RLS)이 걸려 있어 각 사용자는 **자기 데이터만** 읽고 쓸 수 있어요.
  토큰·설정·알림 기록 테이블은 앱에서 아예 접근할 수 없고, 서버 함수만 접근해요.
- 탈퇴하면 그 사람의 일정·설정·토큰·수집 데이터가 전부 삭제돼요.
- 친구들의 접속 토큰을 회원님 Supabase에 보관하게 되므로 운영 책임이 생겨요. 소수 지인끼리 쓰는 규모를 권장해요.
- 이 저장소는 공개여도 괜찮아요. 비밀값은 GitHub Secrets와 Supabase 안에만 있어요.

---

## 설치

### 1. 저장소 준비 (GitHub)
1. 저장소 **Settings → General → 맨 아래 Danger Zone → Change visibility → Make public**
   (무료 계정은 공개 저장소만 GitHub Pages를 쓸 수 있어요)
2. **Settings → Pages → Build and deployment → Source**를 **GitHub Actions**로 바꿔요.

### 2. Supabase 프로젝트
1. https://supabase.com 에서 **GitHub 계정으로 로그인**해요 (카드 필요 없음).
2. **New project**를 눌러요.
   - Name: `ecampus`
   - Database Password: **Generate**로 만들고 **어딘가에 꼭 저장**해요 (3단계에서 써요)
   - Region: **Northeast Asia (Seoul)**
3. 만들어지면 주소창의 `https://supabase.com/dashboard/project/`**`abcdefghijklmnopqrst`** 부분(20자)이 **프로젝트 ID**예요.
4. https://supabase.com/dashboard/account/tokens 에서 **Generate new token**으로 액세스 토큰을 만들어요.

### 3. GitHub Secrets 넣기
저장소 **Settings → Secrets and variables → Actions → New repository secret**으로 3개를 넣어요.

| 이름 | 값 |
|---|---|
| `SUPABASE_ACCESS_TOKEN` | 2-4에서 만든 토큰 (`sbp_`로 시작) |
| `SUPABASE_PROJECT_REF` | 2-3의 프로젝트 ID (20자) |
| `SUPABASE_DB_PASSWORD` | 2-2에서 저장한 DB 비밀번호 |

### 4. 배포
**Actions → "배포 (Supabase + GitHub Pages)" → Run workflow**를 눌러요. 3~5분 걸려요.
끝나면 로그 마지막에 앱 주소가 나와요: `https://hyj30726.github.io/ecampus-calendar/`

이후에는 main에 push할 때마다 자동으로 다시 배포돼요.

### 5. 사용
앱 주소를 휴대폰에서 열고 **홈 화면에 추가**해요 (아이폰은 Safari 공유 → 홈 화면에 추가).
회원가입 → eCampus 연결 → 내 정보 설문(9문항) → ntfy 알림 구독 순서로 진행돼요.
친구에게는 앱 주소만 알려 주면 각자 가입해서 써요.

---

## 알아 두실 점
- **이메일 인증 없이 가입돼요.** Supabase 기본 메일 서버는 프로젝트 팀원에게만, 시간당 2통까지만 보내서
  처음에는 인증 단계를 꺼 두었어요. **비밀번호 찾기 메일**도 같은 이유로 팀원(본인)에게만 가요.
  친구들도 비밀번호 찾기를 쓰게 하려면 **Authentication → Emails → SMTP Settings**에 Gmail 등 메일 서버를 연결하세요.
- **일주일 동안 활동이 없으면 일시 정지될 수 있어요.** 5분마다 확인 작업이 DB를 쓰기 때문에 보통은 괜찮지만,
  혹시 멈추면 Supabase에서 메일이 오고 대시보드에서 **Restore**를 누르면 돼요.
- **백업이 없어요.** 무료 플랜이라 자동 백업이 없어요.
- **AI 요약(선택)**: Supabase **Edge Functions → Secrets**에 `ANTHROPIC_API_KEY`를 넣으면 과제·프로그램을 Claude가 요약해요. 없으면 규칙 기반으로 정리해요.
- **온라인 강의 진도**: eCampus의 "활동 완료" 정보로 판단해요. 강의가 안 잡히면 아래 점검 도구 결과를 Claude에게 보여 주세요.
- **목표 학점**: 성적 항목의 비중이 eCampus에 없으면 강의계획서를 보고 앱에서 직접 입력해요. 상대평가 과목은 실제 학점과 다를 수 있어요.
- **졸업 요건**: ON국민 포털 자료는 자동으로 못 가져와요. 영역별 필요 학점을 한 번 입력하고 eCampus 수강 이력을 불러와 영역만 정해 주세요.

## 내 컴퓨터에서 점검 (선택, Deno 필요)
```bash
deno run -A tools/check.ts ecampus     # eCampus 로그인 → 과제·강의·성적이 읽히는지 (비밀번호 저장 안 함)
deno run -A tools/check.ts programs    # 학교 게시판에서 프로그램을 잘 골라내는지
```

## 문제 해결
- 확인 작업 로그: Supabase **Edge Functions → checker → Logs**
- 예약 실행 기록: **Integrations → Cron → Jobs** (`ecampus-check`, `ecampus-brief`)
- 사용자 관리: **Authentication → Users**
- 비용: 무료 플랜 한도 안에서 돌아가요 (Edge Function 월 50만 회 중, 5분 간격이면 사용자 1명당 월 약 9천 회).
