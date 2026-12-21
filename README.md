# 이캠 캘린더 v3: 국민대 eCampus + 학교 프로그램, 개인별 일정 관리

이메일로 가입한 **사람마다 따로** 쓰는 앱이에요. 각자 eCampus를 연결하면:

| 기능 | 내용 |
|---|---|
| 할 일 | 과제(요약·진행 단계·원문), **온라인 강의 미시청 경고**, 기타 마감, 내 일정을 한 목록에 |
| 알림 | 새 공지·성적, 과제·강의 마감 24시간/3시간 전, 새 프로그램(내 조건에 맞는 것만), 개인 일정 알림 |
| 아침 브리핑 | 매일 오전 8시 "오늘 마감·일정 / 이번 주 남은 과제·강의 / 관심 프로그램 마감 임박" |
| 프로그램 | 장학·교육·해외·공모·봉사 모집 공고만 모아서 내 학년·평점·소득구간 등과 비교 → 지원 가능 / 확인 필요 / 조건 미달 |
| 학업 | 성적, **목표 학점 계산기**(남은 평가에서 몇 점 필요한지), **졸업 요건 체크**(영역별 남은 학점) |
| 내 일정 | 직접 추가·수정·완료 표시, 색상·알림 설정. 계정에 저장돼서 폰·PC 어디서나 보여요 |

```
📱 앱 (CloudFront)  ──  /api/*  ──▶  API Gateway (Cognito 로그인 확인) ─▶ Lambda(api)
                                                                         │
 Cognito: 이메일 가입·로그인                    DynamoDB: 사용자 설정·일정·암호화된 eCampus 토큰
                                                S3: 사용자별 수집 결과, 학교 프로그램
EventBridge 5분 ─▶ Lambda(checker, 서울) ─▶ eCampus / 국민대 홈페이지 ─▶ 사용자별 ntfy 푸시
EventBridge 08:00 ─▶ 아침 브리핑
GitHub main push ─▶ Actions(OIDC) ─▶ Lambda 2개 + 앱 화면 배포
```

## 보안과 책임 (꼭 읽어 주세요)
- eCampus **비밀번호는 저장하지 않아요.** 연결할 때 한 번 써서 eCampus 모바일 접속 토큰으로 바꾼 뒤 버려요.
  토큰은 AES-256-GCM으로 암호화해서 DynamoDB에 보관하고, 암호 키는 Parameter Store(`/ecampus/TOKEN_KEY`)에만 있어요.
- API는 모두 Cognito 로그인이 필요하고, 각 사용자는 **자기 데이터만** 읽고 쓸 수 있어요.
- 회원 탈퇴를 하면 그 사람의 일정·설정·토큰·수집 데이터가 전부 삭제돼요.
- **친구들의 계정 정보를 회원님 AWS에 보관하게 되므로**, 운영자로서 관리 책임이 생겨요.
  학교 정보시스템 이용 규정도 확인해 주세요. 소수 지인끼리 쓰는 규모를 권장해요.
- 사용자별 알림 주소(ntfy 토픽)는 추측하기 어려운 무작위 값이에요. 알림에는 기본적으로 점수가 표시되지 않아요.

---

## 설치

### 1. 깃허브
저장소 `ecampus-calendar`를 만들고(Private 권장) 이 폴더를 push해요.

### 2. AWS (CloudFormation 한 번)
1. 콘솔 리전을 **서울(ap-northeast-2)** 로 바꿔요.
2. **CloudFormation → 스택 생성**에서 `infra/aws-setup.yaml`을 올려요. 스택 이름은 `ecampus` 추천.
3. 파라미터를 입력해요.
   - `GitHubOwner`: 내 깃허브 아이디 / `GitHubRepo`: `ecampus-calendar`
   - `CreateOIDCProvider`: IAM 자격 증명 공급자에 `token.actions.githubusercontent.com`이 이미 있으면 `false`
   - `CheckIntervalMinutes` (기본 5), `BriefHourKST` (기본 8)
4. IAM 리소스 생성 승인에 체크하고 생성해요. 10분 정도 걸려요.

### 3. 비밀값 (CloudShell에서)
```bash
aws ssm put-parameter --type SecureString --name /ecampus/TOKEN_KEY --value "$(openssl rand -base64 32)"
# 선택: AI 요약 (과제·프로그램 요약이 자연스러워져요)
aws ssm put-parameter --type SecureString --name /ecampus/ANTHROPIC_API_KEY --value 'sk-ant-...'
```
⚠️ `TOKEN_KEY`를 바꾸거나 지우면 모든 사용자가 eCampus를 다시 연결해야 해요.

### 4. 깃허브 변수 → 배포
**Settings → Secrets and variables → Actions → Variables**에 스택 **출력** 값을 넣어요.

| 변수 | 출력 이름 |
|---|---|
| `AWS_ROLE_ARN` | `RoleArn` |
| `AWS_REGION` | `Region` (`ap-northeast-2`) |
| `S3_BUCKET` | `BucketName` |
| `CLOUDFRONT_ID` | `DistributionId` |
| `LAMBDA_NAME` | `LambdaName` |
| `API_LAMBDA_NAME` | `ApiLambdaName` |
| `COGNITO_CLIENT_ID` | `CognitoClientId` |

**Actions → "AWS 배포" → Run workflow**를 누르면 끝이에요. 이후에는 main에 push할 때마다 자동으로 배포돼요.

### 5. 사용
`AppUrl`을 휴대폰에서 열고 **홈 화면에 추가**해요 (아이폰은 Safari 공유 → 홈 화면에 추가).
회원가입 → 이메일 인증 코드 → eCampus 연결 → 내 정보 설문(9문항) → ntfy 알림 구독 순서로 진행돼요.
친구에게는 `AppUrl`만 알려 주면 각자 가입해서 써요.

---

## 기능별 메모
- **온라인 강의 진도**: eCampus의 "활동 완료" 정보로 판단해요. 학교 강의 모듈 이름이 달라서 강의가 안 잡히면
  `python cli.py ecampus` 결과를 Claude에게 보여 주세요. `app/core.py`의 `LECTURE_MODS`에 추가하면 돼요.
- **목표 학점**: 성적 항목의 비중(가중치)이 eCampus에 없으면 강의계획서를 보고 앱에서 직접 입력해요. 상대평가 과목은 실제 학점과 다를 수 있어요.
- **졸업 요건**: ON국민 포털 자료는 자동으로 못 가져와요. 영역별 필요 학점을 한 번 입력하고, eCampus 수강 이력을 불러와 영역만 정해 주면 남은 학점을 계산해요.
- **아침 브리핑 시각**: CloudFormation 파라미터 `BriefHourKST`로 바꿔요 (스택 업데이트).
- **이메일 발송 한도**: Cognito 기본 메일은 하루 50통이에요. 사용자가 많아지면 SES 연동이 필요해요.

## 내 컴퓨터에서 점검
```bash
pip install -r requirements.txt
python cli.py ecampus     # 아이디/비밀번호 입력 → 과제·강의·성적이 읽히는지 (비밀번호 저장 안 함)
python cli.py programs    # 학교 게시판에서 프로그램을 잘 골라내는지
```

## 비용 (지인 몇 명 기준, 대략)
Lambda·API Gateway·DynamoDB·Cognito(월 1만 명까지 무료)·S3·CloudFront 모두 프리 티어 안팎이에요. 보통 월 0원~몇백 원 수준이에요.
AI 요약을 켜면 Anthropic API 사용료가 따로 들어요 (한 번 요약한 글은 캐시).

## 문제 해결
- 로그는 **CloudWatch → 로그 그룹**의 `/aws/lambda/ecampus-checker`, `/aws/lambda/ecampus-api`에서 볼 수 있어요.
- 앱 상단에 "eCampus 연결이 끊겼어요"가 뜨면, 내 정보 → 다시 연결을 눌러요. 학교 비밀번호를 바꾸면 토큰이 만료돼요.
- 사용자 관리(강제 탈퇴 등)는 **Cognito 콘솔 → 사용자 풀**에서 할 수 있어요.
