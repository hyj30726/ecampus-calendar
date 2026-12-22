// 포스터 이미지만 있어 자동으로 조건을 못 읽은 학교 공지들을 직접 조사해 채운 값이에요. (2026-12-22 조사)
// 필드
//  start/end   : 신청 시작·마감 (한국 시간 "YYYY-MM-DDTHH:mm")
//  el          : 자격 조건 (grades=현재 학년, next_sems=2027-1학기에 몇 번째 학기인지, min_gpa, income_max, enrollment, open=누구나 가능 설명)
//  reqs        : 앱이 확인할 수 없는 특정 대상 조건 → 기본은 '조건 미달'로 숨기고, 본인이 '해당돼요'를 누르면 보여요
//  note        : 참고 사항,  benefit: 혜택,  src: 확인한 출처,  basis: 몇 년도 공고 기준인지(올해 공고를 못 찾았을 때)
//  result      : 결과(최종 합격자) 발표일 "YYYY-MM-DD",  result_note: 발표 일정 설명
//  exclude     : 학생 대상이 아니라 목록에서 뺌
export interface ProgramOverride {
  start?: string; end?: string; result?: string; result_note?: string; result_est?: boolean; benefit?: string; note?: string; src?: string; basis?: string; exclude?: boolean;
  el?: Record<string, unknown>; reqs?: string[];
}

export const PROGRAM_OVERRIDES: Record<string, ProgramOverride> = {
  p7_12755: { // 종근당고촌재단 생활비 장학생
    el: { next_sems: [3], income_max: 2 }, benefit: "생활비 월 50만원 (졸업 때까지 최대 3년)",
    note: "서울 소재 4년제 2학년 1학기 진학 예정자, 소득 2분위 이하, 주 1회 2시간 멘토링 봉사 가능자, 타 기관 생활비 장학금 미수혜자",
    basis: "2024년 공고 기준 (매년 같은 조건) — 2027년 세부는 원문 포스터 확인",
    src: "https://architecture.snu.ac.kr/wp-content/uploads/2023/12/20231227_012859.pdf",
  },
  p7_12753: { // 부산진구장학회
    el: { min_gpa: 3.5 }, reqs: ["보호자가 부산진구에 3년 이상 계속 거주"], benefit: "학업장려금 350만원",
    note: "부산진구장학회 사무국 직접 방문(대리 가능) 접수", src: "https://cse.snu.ac.kr/en/community/notice/24596",
  },
  p7_12747: { // 선암장학재단
    el: { grades: [2, 3], min_gpa: 3.5 }, benefit: "연 400만원 (졸업 때까지 최대 2년)",
    note: "가정형편이 어려운 학생 우선(소득분위 최우선 평가), 휴학하면 자격 상실, 수여식·워크숍 필수",
    basis: "2021년 공고 기준(2021년 3학년 재학생 대상) — 2027년 학년 조건은 원문 확인",
    src: "https://che.jbnu.ac.kr/che/8296/subview.do",
  },
  p7_12739: { // DB김준기문화재단 드림리더 4기
    result_note: "결과는 이메일·문자로 개별 안내",
    start: "2026-12-14T00:00", end: "2027-01-07T23:59", el: { next_sems: [5, 6] },
    benefit: "생활비 장학금 학기당 400만원 (최대 2년 4회)",
    note: "전공 무관 4년제 학부생. 1년간 봉사활동 기획·수행 필수, 2027년 해외 체류형·인턴십 프로그램 예정자 불가, 타 장학금 중복 불가",
    src: "https://www.yonsei.ac.kr/bbs/sc/58/945044/artclView.do",
  },
  p7_12738: { // 봉앤설 선순환장학금 엘리멘탈 트랙
    result: "2027-02-04", result_est: true, result_note: "작년엔 1/28 최종 발표 → 올해는 2월 초 예상",
    end: "2027-01-08T23:59", el: { min_gpa: 3.0 }, reqs: ["이주배경 학생(외국인·다문화·중도입국 가정)"],
    benefit: "최대 2학기 등록금 + 성장지원금", note: "이메일(scholar@bongnsul.com) 제출, 다문화 가정은 소득 8분위 이하",
    src: "https://www.dongguk.edu/article/INTSTUNOTICE/detail/26762794",
  },
  p7_12718: { // 용운장학재단 제40기
    result: "2027-01-29", result_note: "인터뷰 대상자 발표 1/29 → 인터뷰 2/13 → 최종 2월 말",
    start: "2026-12-21T00:00", end: "2027-01-22T15:00", el: { next_sems: [3], min_gpa: 3.5 },
    benefit: "학기당 400만원 생활비 (정규학기 최대 6학기)",
    note: "2027년 1학기에 2학년 1학기 등록(복학 포함) 예정자. 2027-1 휴학 예정자 불가, 다른 장학금과 중복 불가(국가장학금은 가능)",
    src: "https://www.yonsei.ac.kr/bbs/sc/58/1016047/download.do",
  },
  p7_12707: { // 소망교회 소망장학생
    result: "2027-01-15", result_est: true, result_note: "작년 일정: 1차 합격 1/16 → 면접 1/24 → 2차(최종) 합격 2/4",
    el: { grades: [1, 2, 3], enrollment: ["재학"] }, reqs: ["기독교인 (출석교회 담임목사 추천서 필요)"],
    note: "휴학생·휴학 예정자 불가, 수여식·수련회 필수, 다른 장학금과 중복 불가", basis: "2026학년도 공고(12/22~1/3 접수) 기준",
    src: "https://mse.snu.ac.kr/wp-content/uploads/2025/12/2026학년도-소망장학생-모집.pdf",
  },
  p7_12690: { // DB보험금융공모전 IFC
    result: "2027-04-30", result_note: "심사 발표 4월 말 → PT대회·시상식 5/14",
    start: "2026-12-01T00:00", end: "2027-02-28T23:59", el: { enrollment: ["재학", "휴학"], open: "대학생 개인 또는 2인 팀" },
    benefit: "총상금 5천만원 + 해외 금융탐방, 입상 시 DB손해보험·DB증권 입사 우대",
    note: "신청서 12/1~2/28, 응모작 2/1~2/28 (dbifc.co.kr)", src: "https://www.yonsei.ac.kr/bbs/sc/58/944789/artclView.do",
  },
  p7_12685: { // 재일한국인본국투자협회
    reqs: ["재일한국인(대한민국 국적 보유·보유했던) 또는 그 자녀"], benefit: "연 500만원 (다른 장학금과 중복 가능)",
    src: "https://www.koreancenter.or.kr/news/articleView.html?idxno=1451694",
  },
  p7_12677: { // 협성문화재단 건설노동자 자녀
    result: "2027-02-04", result_note: "서류 합격 1/25 → 면접 1/28~2/3 → 최종 2/4",
    start: "2026-12-14T00:00", end: "2027-01-04T23:59", el: { next_sems: [3, 4, 5, 6] },
    reqs: ["부모가 건설근로자공제회 적립 총 600일 이상 + 2026년 100일 이상"], benefit: "등록금 + 학기당 생활비 50만원",
    note: "등기우편, 마감일 도착분까지 인정", src: "https://cse.snu.ac.kr/en/community/notice/25961",
  },
  p7_12676: { // 협성문화재단 부산·울산·경남 고교 출신
    result: "2027-02-04", result_note: "서류 합격 1/25 → 면접 1/28~2/3 → 최종 2/4",
    start: "2026-12-14T00:00", end: "2027-01-04T23:59", el: { next_sems: [3, 4, 5, 6], min_gpa: 3.2 },
    reqs: ["부산·울산·경남 지역 고등학교 출신"], benefit: "등록금 + 학기당 생활비 50만원",
    note: "직전 학기 12학점 이상 이수, 등기우편 마감일 도착분까지 인정", src: "https://www.yonsei.ac.kr/bbs/sc/58/1015770/download.do",
  },
  p7_12672: { // 청년창업농장학금
    result: "2027-02-05", result_est: true,
    result_note: "선발 결과 2027년 2월 초 농어촌희망재단 홈페이지 발표",
    start: "2026-12-01T10:00", end: "2027-01-05T17:00", el: { next_sems: [5, 6, 7, 8] },
    reqs: ["졸업 후 수혜기간만큼 농림축산식품 분야 의무종사"], benefit: "등록금 전액 + 학업장려금 250만원",
    note: "일반대 3·4학년, 만 40세 미만, 직전 학기 12학점 이상·70점 이상. 다른 장학금과 중복 불가",
    src: "https://www.mafra.go.kr/bbs/home/792/582409/artclView.do",
  },
  p7_12700: { // 바로바로론 사랑나눔장학금
    el: { min_gpa: 3.8 }, reqs: ["기초생활수급자·차상위 등 저소득층"], benefit: "1인 100만원",
    basis: "2021년 공고 기준 — 이번 공고 세부는 원문 포스터 확인", src: "https://www.syu.ac.kr/?p=102945",
  },
  p9_12731: { // 대한민국 바로알림단 22기
    result: "2027-01-28", result_note: "합격자 발표 1/28, 발대식 2월 중",
    start: "2026-12-14T09:00", end: "2027-01-14T17:00", el: { open: "만 18세 이상 누구나" },
    benefit: "활동비·1365 봉사실적·활동 확인증", note: "활동 2027.2.1~7.15, 2분 자기소개 영상 제출 (PC 지원)",
    src: "https://linkareer.com/activity/371020",
  },
  p9_12730: { // 서울청년정책네트워크
    result: "2027-01-22", result_est: true, result_note: "작년엔 접수 마감 6일 뒤(1/29) 발표 → 올해는 1/22 전후 예상, 활동 시작 1/30",
    start: "2026-12-14T10:00", end: "2027-01-15T17:00", el: { open: "서울 거주·생활권(서울 소재 대학생 포함) 만 19~39세" },
    benefit: "활동증명서, 봉사시간, 우수자 서울시장 표창", note: "청년몽땅정보통에서 신청, 활동 2027.1.30~",
    src: "https://opcl.kr/event-details/6cZJgqIBGedfapFaAVqH/",
  },
  p8_12725: { // 충청 유니버시아드 자원봉사자
    end: "2026-12-31T23:59", el: { open: "2009년 8월 1일 이전 출생자 누구나" },
    note: "대회 2027.8.1~12 충청권, 타 지역 거주자는 교통·숙박 자부담", src: "https://linkareer.com/activity/342134",
  },
  p8_12692: { // 같이에듀 7기 멘토
    start: "2026-12-03T00:00", end: "2026-12-28T14:00", el: { enrollment: ["재학", "휴학"] },
    benefit: "수료장학금 200만원 + 활동비", note: "2027년 졸업예정자 불가, 2~11월 주 2회 90분 1:1 온라인 학습멘토링",
    src: "https://linkareer.com/activity/367265",
  },
  p9_12693: { exclude: true, note: "교수 대상 간담회" },
};
