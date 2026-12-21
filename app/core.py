"""
국민대 eCampus 알리미 v3 - 공통 모듈 (다중 사용자)

  - eCampus(코스모스/Moodle) 모바일 API: 공지, 성적(가중치 포함), 과제, 온라인 강의 진도, 마감
  - 국민대 홈페이지 게시판: 신청 가능한 프로그램 수집·분류·자격 추출
  - 요약(선택: Claude API), 자격 판정, 푸시(ntfy), 토큰 암호화, 저장소(S3/DynamoDB)
"""
from __future__ import annotations

import base64
import hashlib
import html as htmllib
import json
import os
import re
import secrets
import time
from datetime import datetime, timedelta, timezone

import requests

KST = timezone(timedelta(hours=9))
UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ecampus-notifier"


# ───────────────────────── 설정 ─────────────────────────
def env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


_SSM_LOADED = False


def load_ssm() -> None:
    """Lambda에서는 Parameter Store(/ecampus/...)의 값을 환경 변수로 불러옵니다."""
    global _SSM_LOADED
    prefix = os.environ.get("SSM_PREFIX")
    if _SSM_LOADED or not prefix:
        return
    import boto3
    ssm = boto3.client("ssm")
    token = None
    while True:
        kw = {"Path": prefix, "WithDecryption": True}
        if token:
            kw["NextToken"] = token
        res = ssm.get_parameters_by_path(**kw)
        for p in res["Parameters"]:
            os.environ.setdefault(p["Name"].rsplit("/", 1)[-1], p["Value"])
        token = res.get("NextToken")
        if not token:
            break
    _SSM_LOADED = True


class Cfg:
    def __init__(self) -> None:
        self.base = env("ECAMPUS_URL", "https://ecampus.kookmin.ac.kr").rstrip("/")
        self.kmu = env("KMU_URL", "https://www.kookmin.ac.kr").rstrip("/")
        self.service = env("ECAMPUS_SERVICE", "moodle_mobile_app")
        self.ntfy_server = env("NTFY_SERVER", "https://ntfy.sh").rstrip("/")
        self.app_url = env("APP_URL")
        self.notice_days = int(env("NOTICE_LOOKBACK_DAYS", "120"))
        self.program_days = int(env("PROGRAM_LOOKBACK_DAYS", "60"))
        self.boards = [x.strip() for x in env("KMU_BOARDS", "7,6,4,9,8").split(",") if x.strip()]
        self.anthropic_key = env("ANTHROPIC_API_KEY")
        self.llm_model = env("LLM_MODEL", "claude-haiku-5-5")
        self.max_summaries = int(env("MAX_SUMMARIES_PER_RUN", "10"))
        self.max_detail_fetch = int(env("MAX_DETAIL_FETCH_PER_RUN", "12"))
        self.token_key = env("TOKEN_KEY")
        self.bucket = env("S3_BUCKET")
        self.table = env("TABLE_NAME")


# ───────────────────────── 공통 도우미 ─────────────────────────
def html_to_text(s: str) -> str:
    s = re.sub(r"(?is)<(script|style|noscript)[^>]*>.*?</\1>", " ", s)
    s = re.sub(r"(?i)<br\s*/?>|</p>|</div>|</li>|</tr>|</h\d>", "\n", s)
    s = re.sub(r"(?i)<td[^>]*>", " ", s)
    s = re.sub(r"<[^>]+>", "", s)
    s = htmllib.unescape(s).replace("\xa0", " ")
    s = re.sub(r"[ \t]+", " ", s)
    s = re.sub(r"\n\s*\n+", "\n", s)
    return s.strip()


def sha(s: str, n: int = 16) -> str:
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:n]


def now_ts() -> int:
    return int(time.time())


# 날짜 해석: "2026.12.21.(월) 10시 ~ 2027.01.04.(월) 23시", "12월 21일 ~ 1월 4일 16:00", "~ 01.04" 등
DATE_RE = re.compile(
    r"(?:(?P<y>20\d{2})\s*[.\-/년]\s*)?(?P<m>\d{1,2})\s*[.\-/월]\s*(?P<d>\d{1,2})\s*(?:일|\.)?"
    r"(?:\s*\([월화수목금토일]\))?"
    r"(?:\s*(?:(?P<ampm>오전|오후)\s*)?(?P<h>\d{1,2})\s*(?::\s*(?P<mi>\d{2})|시)(?:\s*(?P<mi2>\d{1,2})\s*분)?)?"
)


def parse_dates(span: str, ref: datetime) -> list[datetime]:
    out: list[datetime] = []
    year = ref.year
    for m in DATE_RE.finditer(span):
        mo, d = int(m["m"]), int(m["d"])
        if not (1 <= mo <= 12 and 1 <= d <= 31):
            continue
        y = int(m["y"]) if m["y"] else year
        if not m["y"] and out and mo < out[-1].month:  # 12월 → 1월 넘어감
            y = out[-1].year + 1
        elif not m["y"] and not out and mo < ref.month - 6:
            y = ref.year + 1
        h = int(m["h"]) if m["h"] else None
        mi = int(m["mi"] or m["mi2"] or 0)
        if h is not None and m["ampm"] == "오후" and h < 12:
            h += 12
        try:
            dt = datetime(y, mo, d, h if h is not None and h < 24 else 23, mi if h is not None else 59, tzinfo=KST)
        except ValueError:
            continue
        if h is None:
            dt = dt.replace(hour=23, minute=59)
        year = y
        out.append(dt)
    return out


# ───────────────────────── 알림 (사용자별 ntfy 토픽) ─────────────────────────
class Notifier:
    def __init__(self, cfg: Cfg, topic: str | None) -> None:
        self.c = cfg
        self.topic = topic
        self.sent = 0
        self.log: list[str] = []

    def push(self, title: str, message: str, url: str = "", tags: str = "", priority: int = 3) -> None:
        self.sent += 1
        self.log.append(f"{title} | {message}")
        if not self.topic:
            return
        body = {"topic": self.topic, "title": title, "message": message, "priority": priority}
        click = url or self.c.app_url
        if click:
            body["click"] = click
        if tags:
            body["tags"] = [tags]
        try:
            requests.post(self.c.ntfy_server, json=body, timeout=15).raise_for_status()
        except Exception as e:
            print(f"  ! ntfy 실패: {e}")


# ───────────────────────── AI 요약 (선택) ─────────────────────────
class Summarizer:
    def __init__(self, cfg: Cfg, cache: dict) -> None:
        self.c = cfg
        self.cache = cache
        self.budget = cfg.max_summaries

    def _ask(self, prompt: str) -> dict | None:
        if not self.c.anthropic_key or self.budget <= 0:
            return None
        self.budget -= 1
        try:
            r = requests.post(
                "https://api.anthropic.com/v1/messages",
                headers={"x-api-key": self.c.anthropic_key, "anthropic-version": "2023-06-01",
                         "content-type": "application/json"},
                json={"model": self.c.llm_model, "max_tokens": 1200,
                      "messages": [{"role": "user", "content": prompt}]},
                timeout=60,
            )
            r.raise_for_status()
            text = "".join(b.get("text", "") for b in r.json().get("content", []))
            m = re.search(r"\{.*\}", text, re.S)
            return json.loads(m.group(0)) if m else None
        except Exception as e:
            print(f"  ! AI 요약 실패: {e}")
            return None

    def cached(self, key: str, prompt_fn, fallback_fn) -> dict:
        if key in self.cache and self.cache[key].get("_ai"):
            return self.cache[key]
        res = self._ask(prompt_fn())
        if res:
            res["_ai"] = True
        else:
            res = self.cache.get(key) or fallback_fn()
            res["_ai"] = False
        self.cache[key] = res
        return res


PROGRAM_PROMPT = """다음은 국민대학교 홈페이지 공지사항이야. 학생이 신청할 수 있는 프로그램인지 판단하고 정리해 줘.
오늘 날짜: {today} (한국시간)
게시판: {board}
제목: {title}
본문:
{body}

아래 JSON 형식으로만 답해. 모르면 null.
{{
 "applicable": true/false,          // 학생이 신청·지원할 수 있는 모집 공지면 true (결과발표·명단·단순안내는 false)
 "category": "장학"|"교육"|"해외"|"공모·행사"|"봉사"|"기타",
 "summary": "한두 문장 요약",
 "apply_start": "YYYY-MM-DDTHH:MM" 또는 null,
 "apply_end": "YYYY-MM-DDTHH:MM" 또는 null,
 "how_to_apply": ["신청 단계 1", "단계 2"],
 "documents": ["제출서류"],
 "benefit": "혜택/지원금 한 줄" 또는 null,
 "eligibility": {{
   "grades": [1,2,3,4] 또는 null,     // 대상 학년
   "min_semesters": 숫자 또는 null,    // 이수 학기 이상
   "min_gpa": 숫자 또는 null,          // 직전/누적 평점 이상
   "income_max": 숫자 또는 null,       // 소득구간 이하
   "enrollment": ["재학","휴학","졸업예정","졸업생"] 중 해당 또는 null,
   "nationality": "내국인"|"외국인"|null,
   "language": "어학 요건 요약" 또는 null,
   "majors": ["대상 학과/단과대"] 또는 null,
   "notes": "그 밖의 조건 한 줄" 또는 null
 }}
}}"""

ASSIGN_PROMPT = """다음은 대학 강좌의 과제 정보와 관련 공지야. 학생이 무엇을 언제까지 어떻게 제출하면 되는지 정리해 줘.
오늘 날짜: {today} (한국시간)
과목: {course}
과제명: {name}
마감: {due}  / 늦은 제출 허용 마감: {cutoff}
제출 방식(시스템 설정): {fmt}
과제 설명:
{intro}

관련 공지:
{notices}

아래 JSON 형식으로만 답해.
{{
 "summary": "무엇을 해야 하는지 한두 문장",
 "steps": ["진행 단계 1", "단계 2", "단계 3"],
 "format": "제출 형식(파일 종류·분량·파일명 규칙 등) 한 줄" 또는 null,
 "cautions": ["감점·주의사항"]
}}"""


# ───────────────────────── eCampus (Moodle) ─────────────────────────
class EcampusError(RuntimeError):
    pass


class TokenInvalid(EcampusError):
    pass


class Ecampus:
    """사용자 한 명의 eCampus 세션. 비밀번호가 아니라 모바일 API 토큰으로 동작합니다."""

    def __init__(self, cfg: Cfg, token: str = "", userid: int = 0) -> None:
        self.c = cfg
        self.s = requests.Session()
        self.s.headers["User-Agent"] = UA
        self.token = token
        self.userid = userid

    @staticmethod
    def get_token(cfg: Cfg, username: str, password: str) -> str:
        """아이디/비밀번호를 토큰으로 바꿉니다. 비밀번호는 어디에도 저장하지 않습니다."""
        r = requests.post(f"{cfg.base}/login/token.php", headers={"User-Agent": UA},
                          data={"username": username, "password": password, "service": cfg.service}, timeout=30)
        try:
            data = r.json()
        except ValueError:
            raise EcampusError(f"eCampus 응답이 올바르지 않아요 (HTTP {r.status_code}).")
        if "token" not in data:
            msg = data.get("error") or "로그인 실패"
            if data.get("errorcode") == "invalidlogin":
                msg = "아이디 또는 비밀번호가 맞지 않아요."
            raise EcampusError(msg)
        return data["token"]

    def site_info(self) -> dict:
        info = self.call("core_webservice_get_site_info")
        self.userid = int(info["userid"])
        return {"userid": self.userid, "fullname": info.get("fullname", ""), "username": info.get("username", "")}

    def call(self, fn: str, **params):
        flat: dict[str, object] = {}
        for k, v in params.items():
            if isinstance(v, (list, tuple)):
                for i, x in enumerate(v):
                    flat[f"{k}[{i}]"] = x
            else:
                flat[k] = v
        r = self.s.post(f"{self.c.base}/webservice/rest/server.php",
                        params={"wstoken": self.token, "wsfunction": fn, "moodlewsrestformat": "json"},
                        data=flat, timeout=40)
        data = r.json()
        if isinstance(data, dict) and data.get("exception"):
            if data.get("errorcode") in ("invalidtoken", "accessexception") and fn == "core_webservice_get_site_info":
                raise TokenInvalid("eCampus 연결이 만료됐어요. 앱에서 다시 연결해 주세요.")
            raise EcampusError(f"{fn}: {data.get('message') or data.get('errorcode')}")
        return data

    def try_call(self, fn: str, **params):
        try:
            return self.call(fn, **params)
        except Exception as e:
            print(f"  ! {fn} 사용 불가: {e}")
            return None

    def courses(self) -> tuple[list[dict], list[dict]]:
        """(현재 강좌, 전체 수강 이력)"""
        res = self.call("core_enrol_get_users_courses", userid=self.userid) or []
        cur, hist = [], []
        for c in res:
            end = c.get("enddate") or 0
            item = {"id": c["id"], "name": c.get("fullname") or c.get("shortname"),
                    "start": int(c.get("startdate") or 0), "end": int(end)}
            hist.append(item)
            if not (end and end < time.time() - 60 * 86400):
                cur.append(item)
        hist.sort(key=lambda x: x["start"])
        return cur, hist

    def notices(self, courses: list[dict]) -> list[dict]:
        if not courses:
            return []
        names = {c["id"]: c["name"] for c in courses}
        forums = self.try_call("mod_forum_get_forums_by_courses", courseids=list(names)) or []
        since = time.time() - self.c.notice_days * 86400
        out = []
        for f in forums:
            if f.get("type") != "news":
                continue
            d = self.try_call("mod_forum_get_forum_discussions", forumid=f["id"], sortorder=1, page=0, perpage=30)
            if d is None:
                d = self.try_call("mod_forum_get_forum_discussions_paginated", forumid=f["id"], page=0, perpage=30)
            for x in (d or {}).get("discussions", []):
                ts = x.get("created") or x.get("timemodified") or 0
                if ts < since:
                    continue
                did = x.get("discussion") or x.get("id")
                out.append({
                    "id": f"n{did}", "courseid": f["course"], "course": names.get(f["course"], ""),
                    "title": x.get("name") or x.get("subject") or "(제목 없음)",
                    "body": html_to_text(x.get("message", ""))[:4000],
                    "author": x.get("userfullname", ""), "ts": int(ts),
                    "url": f"{self.c.base}/mod/forum/discuss.php?d={did}",
                })
        return sorted(out, key=lambda n: n["ts"], reverse=True)

    def grades(self, courses: list[dict]) -> list[dict]:
        """채점된 항목과 아직 채점 안 된 항목(목표 학점 계산용)을 모두 가져옵니다."""
        out = []
        for c in courses:
            res = self.try_call("gradereport_user_get_grade_items", courseid=c["id"], userid=self.userid)
            for ug in (res or {}).get("usergrades", []):
                for g in ug.get("gradeitems", []):
                    if g.get("itemtype") == "category":
                        continue
                    shown = (g.get("gradeformatted") or "").strip()
                    graded = not (g.get("graderaw") is None and shown in ("", "-"))
                    w = g.get("weightraw")
                    out.append({
                        "id": f"g{c['id']}_{g.get('id')}", "courseid": c["id"], "course": c["name"],
                        "item": "강좌 총점" if g.get("itemtype") == "course" else (g.get("itemname") or "(항목)"),
                        "total": g.get("itemtype") == "course", "graded": graded,
                        "grade": shown if graded else "", "raw": g.get("graderaw"),
                        "max": g.get("grademax"), "min": g.get("grademin") or 0,
                        "weight": float(w) if isinstance(w, (int, float)) else None,
                        "range": g.get("rangeformatted", ""), "percent": g.get("percentageformatted", "") if graded else "",
                        "ts": int(g.get("gradedategraded") or g.get("gradedatesubmitted") or 0),
                        "url": f"{self.c.base}/grade/report/user/index.php?id={c['id']}",
                    })
        return out

    LECTURE_MODS = {"vod", "video", "xncommons", "ubvod", "movie", "econtents", "lcms", "hvp", "h5pactivity",
                    "scorm", "ubfile", "vimeo", "youtube", "zoom"}
    CLOSE_IDS = ("timeclose", "duedate", "viewend", "enddate", "deadline", "timeend", "cutoffdate")

    def lectures(self, courses: list[dict]) -> list[dict]:
        """완료(시청) 추적이 켜진 온라인 강의 중 아직 완료하지 않은 것."""
        out, now = [], now_ts()
        for c in courses:
            comp = self.try_call("core_completion_get_activities_completion_status", courseid=c["id"], userid=self.userid)
            if not comp:
                continue
            state = {st["cmid"]: st for st in comp.get("statuses", [])}
            contents = self.try_call("core_course_get_contents", courseid=c["id"]) or []
            for sec in contents:
                for m in sec.get("modules", []):
                    mod = (m.get("modname") or "").lower()
                    name = m.get("name", "")
                    is_lec = mod in self.LECTURE_MODS or (re.search(r"강의|동영상|영상|VOD|차시", name, re.I)
                                                         and mod not in ("assign", "forum", "quiz", "resource", "url", "folder", "page"))
                    st = state.get(m.get("id"))
                    if not is_lec or not st or not st.get("tracking"):
                        continue
                    done = int(st.get("state") or 0) in (1, 2)
                    opens = close = 0
                    for d in m.get("dates") or []:
                        did = (d.get("dataid") or "").lower()
                        lab = d.get("label") or ""
                        ts = int(d.get("timestamp") or 0)
                        if did in self.CLOSE_IDS or re.search(r"마감|종료|까지|Due|Close", lab, re.I):
                            close = ts
                        elif did in ("timeopen", "allowsubmissionsfromdate", "viewstart") or re.search(r"시작|Open", lab, re.I):
                            opens = ts
                    if done and not (close and close > now - 7 * 86400):
                        continue
                    if close and close < now - 21 * 86400:
                        continue
                    out.append({
                        "id": f"l{m.get('id')}", "course": c["name"], "title": name, "section": sec.get("name", ""),
                        "done": done, "opens": opens, "close": close, "modname": mod,
                        "url": m.get("url") or f"{self.c.base}/mod/{mod}/view.php?id={m.get('id')}",
                        "ts": close or opens or now,
                    })
        return out

    def assignments(self, courses: list[dict]) -> list[dict]:
        if not courses:
            return []
        names = {c["id"]: c["name"] for c in courses}
        res = self.try_call("mod_assign_get_assignments", courseids=list(names)) or {}
        now = now_ts()
        out = []
        for c in res.get("courses", []):
            for a in c.get("assignments", []):
                due = int(a.get("duedate") or 0)
                if due and due < now - 21 * 86400:
                    continue
                cfgs = {(x.get("plugin"), x.get("name")): x.get("value") for x in a.get("configs", [])}
                fmt = []
                if cfgs.get(("file", "enabled")) == "1":
                    n = cfgs.get(("file", "maxfilesubmissions"))
                    types = cfgs.get(("file", "filetypeslist"))
                    bits = ([f"최대 {n}개"] if n and n != "0" else []) + ([types] if types else [])
                    fmt.append("파일 업로드" + (f"({', '.join(bits)})" if bits else ""))
                if cfgs.get(("onlinetext", "enabled")) == "1":
                    lim = cfgs.get(("onlinetext", "wordlimit"))
                    fmt.append("온라인 텍스트 입력" + (f"({lim}단어 이내)" if lim and lim != "0" else ""))
                status = "unknown"
                st = self.try_call("mod_assign_get_submission_status", assignid=a["id"])
                if st:
                    sub = ((st.get("lastattempt") or {}).get("submission") or {})
                    team = ((st.get("lastattempt") or {}).get("teamsubmission") or {})
                    status = sub.get("status") or team.get("status") or "new"
                out.append({
                    "id": f"a{a['id']}", "courseid": c["id"], "course": names.get(c["id"], ""),
                    "title": a.get("name", ""), "intro": html_to_text(a.get("intro", ""))[:5000],
                    "due": due, "cutoff": int(a.get("cutoffdate") or 0),
                    "opens": int(a.get("allowsubmissionsfromdate") or 0),
                    "format": " · ".join(fmt) or "확인 필요",
                    "files": [{"name": f.get("filename"), "url": f.get("fileurl")} for f in a.get("introattachments", [])],
                    "status": status,  # new / draft / submitted / unknown
                    "url": f"{self.c.base}/mod/assign/view.php?id={a.get('cmid')}",
                    "ts": due or now,
                })
        return out

    def deadlines(self) -> list[dict]:
        now = now_ts()
        res = self.try_call("core_calendar_get_action_events_by_timesort",
                            timesortfrom=now - 14 * 86400, timesortto=now + 120 * 86400, limitnum=100)
        return [{
            "id": f"d{e['id']}", "course": (e.get("course") or {}).get("fullname", ""),
            "title": e.get("name", ""), "ts": int(e.get("timesort") or e.get("timestart") or 0),
            "url": e.get("url") or (e.get("action") or {}).get("url", ""),
            "modname": e.get("modulename", ""), "instance": e.get("instance"),
        } for e in (res or {}).get("events", [])]


ASSIGN_KW = re.compile(r"과제|레포트|리포트|보고서|제출|assignment|homework|HW|프로젝트|발표", re.I)


def summarize_assignment(a: dict, notices: list[dict], sm: Summarizer) -> None:
    rel = [n for n in notices if n["courseid"] == a["courseid"]
           and (a["title"][:12] in (n["title"] + n["body"]) or ASSIGN_KW.search(n["title"]))][:4]
    a["related"] = [{"title": n["title"], "url": n["url"], "ts": n["ts"], "body": n["body"][:2500]} for n in rel]
    fmt_dt = lambda t: datetime.fromtimestamp(t, KST).strftime("%Y-%m-%d %H:%M") if t else "없음"
    key = "A" + sha(a["id"] + a["intro"] + str(a["due"]) + "".join(n["title"] + n["body"] for n in rel))

    def prompt():
        return ASSIGN_PROMPT.format(
            today=datetime.now(KST).strftime("%Y-%m-%d"), course=a["course"], name=a["title"],
            due=fmt_dt(a["due"]), cutoff=fmt_dt(a["cutoff"]), fmt=a["format"], intro=a["intro"][:3500] or "(없음)",
            notices="\n---\n".join(f"[{n['title']}]\n{n['body'][:1500]}" for n in rel) or "(없음)")

    def fallback():
        text = a["intro"] or (rel[0]["body"] if rel else "")
        sents = [s.strip() for s in re.split(r"(?<=[.!?다])\s+|\n", text) if len(s.strip()) > 6]
        rel_text = "\n".join(n["body"] for n in rel)
        all_s = sents + [s.strip() for s in re.split(r"(?<=[.!?다])\s+|\n", rel_text) if len(s.strip()) > 6]
        summ = sents[:2]
        extra_fmt = [s for s in all_s if s not in summ and
                     re.search(r"파일명|파일\s*이름|PDF|pdf|zip|hwp|docx|분량|쪽|페이지|형식|함께\s*제출", s)]
        steps = []
        if a["opens"] and a["opens"] > now_ts():
            steps.append(f"{fmt_dt(a['opens'])}부터 제출할 수 있어요")
        steps.append("과제 설명과 첨부파일을 확인해요" if a["files"] else "과제 설명을 확인해요")
        for x in extra_fmt[:3]:
            steps.append(x.rstrip("."))
        steps.append(f"{a['format']} 방식으로 이캠퍼스에 제출해요")
        if a["due"]:
            steps.append(f"{fmt_dt(a['due'])}까지 제출 버튼을 눌러 최종 제출해요")
        cautions = list(dict.fromkeys(s for s in all_s if re.search(r"감점|지각|늦은|표절|복사|0점|불인정|주의|반드시", s)))[:4]
        if a["cutoff"] and a["cutoff"] > a["due"]:
            cautions.append(f"늦은 제출은 {fmt_dt(a['cutoff'])}까지만 받아요")
        return {"summary": " ".join(sents[:2])[:220] or a["title"], "steps": steps,
                "format": " · ".join([a["format"]] + [x.rstrip(".") for x in extra_fmt if re.search(r"파일명|파일\s*이름", x)][:1]), "cautions": cautions}

    a["guide"] = sm.cached(key, prompt, fallback)


# ───────────────────────── 학교 홈페이지 프로그램 ─────────────────────────
BOARD_NAMES = {"4": "학사공지", "6": "특강공지", "7": "장학공지", "8": "사회봉사", "9": "공모·행사"}
APPLY_KW = re.compile(r"모집|신청|접수|지원자|참가자|참여자|선발\s*(요강|공고|계획|안내)|추천\s*안내|수강생|참가\s*안내|공모")
EXCLUDE_KW = re.compile(r"결과|합격자|선발자\s*(발표|명단|안내)|최종\s*선발|명단|수상자|당첨|발표\s*안내|지급\s*안내|환수|취소\s*안내|"
                        r"선정\s*안내|선정자")
OVERSEAS_KW = re.compile(r"해외|국제교류|교환학생|방문학생|어학연수|파견|글로벌|WEST|유학|단기연수|Global|Exchange|해외인턴")
EDU_KW = re.compile(r"특강|교육|비교과|캠프|워크숍|세미나|멘토링|튜터링|스터디|아카데미|부트캠프|과정|강좌|역량|프로그램|챌린지|클래스")
CONTEST_KW = re.compile(r"공모|대회|경진|해커톤|콘테스트|서포터즈|기자단|홍보대사")


def classify(board: str, title: str, body: str) -> str | None:
    head = title + " " + body[:600]
    if OVERSEAS_KW.search(title) or (OVERSEAS_KW.search(head) and re.search(r"파견|교환|연수", head)):
        return "해외"
    if board == "7" or "장학" in title:
        return "장학"
    if board == "8" or "봉사" in title:
        return "봉사"
    if board == "9" or CONTEST_KW.search(title):
        return "공모·행사"
    if board == "6" or EDU_KW.search(title):
        return "교육"
    return None


def parse_program_rules(title: str, body: str, ref: datetime) -> dict:
    text = title + "\n" + body
    res: dict = {"applicable": bool(APPLY_KW.search(title)) and not EXCLUDE_KW.search(title)}
    # 신청기간: "신청기간 : ..." 같은 줄을 우선, 없으면 제목의 "(~1/8)" 표기
    start = end = None
    period = re.compile(r"(신청|접수|지원|모집|응모|참가\s*신청|제출)\s*(기간|기한|일정|일시|마감)\s*[:：]?")
    for m in period.finditer(text):
        line = text[m.end(): m.end() + 140].split("\n")[0]
        ds = parse_dates(line, ref)
        if ds:
            start, end = (ds[0], ds[-1]) if len(ds) > 1 else (None, ds[0])
            break
    if not end:
        m = re.search(r"\(\s*~\s*([^)]+)\)|([0-9]{1,2}\s*[./월]\s*[0-9]{1,2}\s*일?\s*(?:\([월화수목금토일]\))?)\s*까지", title)
        if m:
            ds = parse_dates((m.group(1) or m.group(2)).replace("/", "."), ref)
            end = ds[-1] if ds else None
    if start and end and start > end:
        start = None
    if start and (start.hour, start.minute) == (23, 59):
        start = start.replace(hour=0, minute=0)
    res["apply_start"] = start.strftime("%Y-%m-%dT%H:%M") if start else None
    res["apply_end"] = end.strftime("%Y-%m-%dT%H:%M") if end else None
    # 대상 조건
    el: dict = {}
    if re.search(r"전\s*학년", text):
        el["grades"] = None
    else:
        gs = sorted({int(g) for g in re.findall(r"([1-4])\s*학년", text[:2500])})
        rng = re.search(r"([1-4])\s*[~\-]\s*([1-4])\s*학년", text[:2500])
        up = re.search(r"([1-4])\s*학년\s*이상", text[:2500])
        if rng:
            gs = list(range(int(rng.group(1)), int(rng.group(2)) + 1))
        elif up:
            gs = list(range(int(up.group(1)), 5))
        el["grades"] = gs or None
    m = re.search(r"(\d)\s*(?:개\s*)?학기\s*이상\s*(?:이수|수료|등록|재학)", text)
    el["min_semesters"] = int(m.group(1)) if m else None
    m = re.search(r"평(?:점|균|점평균)[^0-9\n]{0,20}(\d\.\d{1,2})\s*(?:/\s*4\.5\s*)?이상", text)
    el["min_gpa"] = float(m.group(1)) if m else None
    m = re.search(r"(?:소득\s*)?(?:구간|분위)?\s*0?\s*[~\-]\s*(\d{1,2})\s*(?:구간|분위)", text) or \
        re.search(r"(\d{1,2})\s*(?:구간|분위)\s*이(?:하|내)", text)
    el["income_max"] = int(m.group(1)) if m else None
    if "외국인" in title or "International Student" in title or "유학생" in title:
        el["nationality"] = "외국인"
    elif "내국인" in text[:1500]:
        el["nationality"] = "내국인"
    else:
        el["nationality"] = None
    enr = [k for k, pat in {"재학": r"재학생", "휴학": r"휴학생(?!.*(불가|제외))", "졸업예정": r"졸업\s*예정",
                            "졸업생": r"졸업생"}.items() if re.search(pat, text[:2500])]
    el["enrollment"] = enr or None
    m = re.search(r"(TOEIC|TOEFL|IELTS|TOPIK|JLPT|HSK|OPIc|토익|토플)[^\n]{0,40}", text, re.I)
    el["language"] = m.group(0).strip()[:60] if m else None
    el["majors"] = None
    el["notes"] = None
    res["eligibility"] = el
    # 신청 방법 / 서류 / 혜택
    def grab(pat: str, n: int = 220) -> str | None:
        m = re.search(pat + r"\s*[:：]?\s*", text)
        if not m:
            return None
        chunk = text[m.end(): m.end() + n]
        chunk = re.split(r"\n\s*(?:\d{1,2}\s*[.)]|[가-하]\s*[.)]|[①-⑩■▶◦※□○])", chunk)[0]
        return re.sub(r"\s+", " ", chunk).strip() or None
    how = grab(r"(신청|지원|접수|참가)\s*방법")
    res["how_to_apply"] = [s.strip() for s in re.split(r"\s*(?:→|->|>|[①-⑩]|\d\)\s)", how or "") if s.strip()][:5] or (
        [how] if how else [])
    docs = grab(r"(제출\s*서류|구비\s*서류|지원\s*서류)", 160)
    res["documents"] = [d.strip() for d in re.split(r"[,·/]|\s-\s", docs or "") if 1 < len(d.strip()) < 40][:6]
    res["benefit"] = grab(r"(장학\s*금액|지원\s*금액|지원\s*내용|지원\s*내역|혜택|장학금\s*지급|지원금)", 90)
    sents = [s.strip() for s in re.split(r"\n|(?<=다\.)\s", body) if 8 < len(s.strip()) < 160]
    sents = [s for s in sents if s != title and title[:15] not in s and not re.fullmatch(r"[\d.\s:()월화수목금토일-]+", s)]
    bits = []
    if el.get("grades"):
        bits.append("·".join(map(str, el["grades"])) + "학년")
    if el.get("min_gpa"):
        bits.append(f"평점 {el['min_gpa']} 이상")
    if el.get("income_max") is not None:
        bits.append(f"소득 {el['income_max']}구간 이하")
    if el.get("language"):
        bits.append("어학 성적 필요")
    lead = (", ".join(bits) + " 대상. ") if bits else ""
    res["summary"] = (lead + (sents[0] if sents else ""))[:200].strip() or title
    return res


class KmuBoards:
    def __init__(self, cfg: Cfg) -> None:
        self.c = cfg
        self.s = requests.Session()
        self.s.headers["User-Agent"] = UA

    def list_board(self, board: str) -> list[dict]:
        url = f"{self.c.kmu}/user/kmuNews/notice/{board}/index.do"
        r = self.s.get(url, timeout=20)
        r.raise_for_status()
        html = r.text
        out, seen = [], set()
        pat = re.compile(r'<a[^>]+href="((?:https?://[^"/]+)?/user/kmuNews/notice/%s/(\d+)/view\.do[^"]*)"[^>]*>(.*?)</a>'
                         % re.escape(board), re.S)
        for m in pat.finditer(html):
            href, pid, inner = m.group(1), m.group(2), m.group(3)
            if pid in seen:
                continue
            seen.add(pid)
            lines = [l.strip() for l in html_to_text(re.sub(r"<(/?)(p|span|div|em|strong|li)\b", r"\n<\1\2", inner)).split("\n")
                     if l.strip()]
            date = None
            for l in lines:
                dm = re.search(r"(20\d{2})[.\-](\d{2})[.\-](\d{2})", l)
                if dm:
                    date = datetime(int(dm[1]), int(dm[2]), int(dm[3]), 9, tzinfo=KST)
                    break
            cand = [l for l in lines if not re.search(r"^(20\d{2}[.\-]\d{2}[.\-]\d{2}|조회수|\d+$)", l)
                    and l not in BOARD_NAMES.values() and len(l) > 4]
            title = max(cand, key=len) if cand else (lines[0] if lines else "")
            title = re.sub(r"\s*조회수.*$", "", title).strip()
            out.append({"pid": pid, "board": board, "title": title, "date": date,
                        "url": href if href.startswith("http") else self.c.kmu + href.split("?")[0] + "?currentPageNo=1"})
        return out

    def detail(self, url: str, title: str) -> str:
        r = self.s.get(url, timeout=20)
        r.raise_for_status()
        text = html_to_text(r.text)
        i = text.find(title[:20])
        if i >= 0:
            text = text[i:]
        for marker in ("이전글", "다음글", "\n목록\n"):
            j = text.find(marker, 50)
            if j > 0:
                text = text[:j]
        return text[:7000]


def collect_programs(cfg: Cfg, sm: Summarizer, cache: dict) -> list[dict]:
    kb = KmuBoards(cfg)
    ref = datetime.now(KST)
    since = ref - timedelta(days=cfg.program_days)
    fetch_budget = cfg.max_detail_fetch
    out = []
    for b in cfg.boards:
        try:
            posts = kb.list_board(b)
        except Exception as e:
            print(f"  ! 학교 게시판 {b} 읽기 실패: {e}")
            continue
        for p in posts:
            if p["date"] and p["date"] < since:
                continue
            cat0 = classify(b, p["title"], "")
            if b == "4" and not cat0:      # 학사공지는 프로그램성 글만
                continue
            if EXCLUDE_KW.search(p["title"]) or not APPLY_KW.search(p["title"]):
                continue
            bkey = "B" + b + "_" + p["pid"]
            body = cache.get(bkey, {}).get("body")
            if body is None:
                if fetch_budget <= 0:
                    continue  # 다음 실행 때 마저 읽음
                fetch_budget -= 1
                try:
                    body = kb.detail(p["url"], p["title"])
                except Exception as e:
                    print(f"  ! 본문 읽기 실패 {p['url']}: {e}")
                    continue
                cache[bkey] = {"body": body, "t": now_ts()}
                time.sleep(0.3)
            pref = p["date"] or ref
            rules = lambda p=p, body=body, pref=pref: parse_program_rules(p["title"], body, pref)
            info = sm.cached("P" + sha(p["pid"] + body), lambda p=p, body=body: PROGRAM_PROMPT.format(
                today=ref.strftime("%Y-%m-%d"), board=BOARD_NAMES.get(b, b), title=p["title"], body=body[:5000]),
                rules)
            if info.get("applicable") is False:
                continue
            cat = info.get("category") if info.get("category") in ("장학", "교육", "해외", "공모·행사", "봉사") \
                else (classify(b, p["title"], body) or "기타")
            out.append({
                "id": f"p{b}_{p['pid']}", "board": BOARD_NAMES.get(b, b), "category": cat,
                "title": p["title"], "url": p["url"],
                "ts": int(p["date"].timestamp()) if p["date"] else now_ts(),
                "summary": info.get("summary") or "", "apply_start": info.get("apply_start"),
                "apply_end": info.get("apply_end"), "how": info.get("how_to_apply") or [],
                "documents": info.get("documents") or [], "benefit": info.get("benefit"),
                "elig": info.get("eligibility") or {}, "body": body[:6000], "ai": bool(info.get("_ai")),
            })
    # 오래된 캐시 정리
    for k in [k for k, v in cache.items() if k.startswith("B") and v.get("t", 0) < now_ts() - 120 * 86400]:
        cache.pop(k, None)
    return sorted(out, key=lambda x: x["ts"], reverse=True)



# ───────────────────────── 자격 판정 (앱과 같은 규칙) ─────────────────────────
def judge(p: dict, prof: dict | None) -> str:
    """ok / check / no"""
    e, pr = p.get("elig") or {}, prof or {}
    ok = check = no = 0

    def cmp(cond, has, good):
        nonlocal ok, check, no
        if not cond:
            return
        if not has:
            check += 1
        elif good:
            ok += 1
        else:
            no += 1

    g = e.get("grades")
    cmp(bool(g), pr.get("grade") is not None, bool(g) and min(pr.get("grade") or 0, 4) in (g or []))
    cmp(bool(e.get("min_semesters")), pr.get("sems") is not None, (pr.get("sems") or 0) >= (e.get("min_semesters") or 0))
    cmp(bool(e.get("min_gpa")), pr.get("gpa") is not None, (pr.get("gpa") or 0) >= (e.get("min_gpa") or 0))
    cmp(e.get("income_max") is not None, pr.get("income") is not None,
        (pr.get("income") if pr.get("income") is not None else 99) <= (e.get("income_max") or 0))
    cmp(bool(e.get("nationality")), bool(pr.get("nat")), pr.get("nat") == e.get("nationality"))
    cmp(bool(e.get("enrollment")), bool(pr.get("status")), pr.get("status") in (e.get("enrollment") or []))
    if e.get("language"):
        check += 1
    if no:
        return "no"
    return "ok" if ok and not check else "check"


def apply_end_ts(p: dict) -> int | None:
    try:
        return int(datetime.fromisoformat(p["apply_end"]).replace(tzinfo=KST).timestamp()) if p.get("apply_end") else None
    except ValueError:
        return None


# ───────────────────────── 토큰 암호화 ─────────────────────────
def ensure_token_key(cfg: Cfg) -> None:
    """TOKEN_KEY가 없으면 처음 한 번 무작위로 만들어 Parameter Store(SecureString)에 저장합니다."""
    prefix = os.environ.get("SSM_PREFIX")
    if cfg.token_key or not prefix:
        return
    import boto3
    ssm = boto3.client("ssm")
    name = prefix.rstrip("/") + "/TOKEN_KEY"
    try:
        ssm.put_parameter(Name=name, Type="SecureString", Overwrite=False,
                          Value=base64.b64encode(secrets.token_bytes(32)).decode(),
                          Description="eCampus 토큰 암호화 키 (바꾸면 모든 사용자가 다시 연결해야 해요)")
    except ssm.exceptions.ParameterAlreadyExists:
        pass
    cfg.token_key = ssm.get_parameter(Name=name, WithDecryption=True)["Parameter"]["Value"]
    os.environ["TOKEN_KEY"] = cfg.token_key


def _key(cfg: Cfg) -> bytes:
    ensure_token_key(cfg)
    if not cfg.token_key:
        raise RuntimeError("TOKEN_KEY 가 설정되지 않았어요 (Parameter Store /ecampus/TOKEN_KEY).")
    try:
        k = base64.b64decode(cfg.token_key)
        if len(k) == 32:
            return k
    except Exception:
        pass
    return hashlib.sha256(cfg.token_key.encode()).digest()


def seal(cfg: Cfg, text: str) -> str:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    iv = secrets.token_bytes(12)
    return base64.b64encode(iv + AESGCM(_key(cfg)).encrypt(iv, text.encode(), b"ecampus-token")).decode()


def unseal(cfg: Cfg, blob: str) -> str:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    raw = base64.b64decode(blob)
    return AESGCM(_key(cfg)).decrypt(raw[:12], raw[12:], b"ecampus-token").decode()


# ───────────────────────── 저장소 ─────────────────────────
DEFAULT_DOC = {
    "profile": None,                       # 설문 (학년·평점·소득구간 등)
    "grad": None,                          # 졸업 요건 {req:{분류:학점}, courses:[{name,cat,credit,status}]}
    "targets": {},                         # 목표 학점 {courseid: {target, weights:{itemid:w}}}
    "marks": {"saved": {}, "applied": {}},  # 프로그램 관심/신청 완료
    "settings": {"brief": True, "program_alert": "eligible", "show_grade": False,
                 "lecture_alert": True, "assign_alert": True},
}


class Store:
    """S3: 사용자별 수집 결과(users/<sub>/...), 공용 상태(state/...)
       DynamoDB: pk=U#<sub>, sk=DOC | CRED | EV#<id>"""

    def __init__(self, cfg: Cfg) -> None:
        import boto3
        self.c = cfg
        self.s3 = boto3.client("s3")
        self.tbl = boto3.resource("dynamodb").Table(cfg.table)

    # S3
    def get_json(self, key: str, default=None):
        try:
            return json.loads(self.s3.get_object(Bucket=self.c.bucket, Key=key)["Body"].read())
        except Exception:
            return default

    def put_json(self, key: str, obj) -> None:
        self.s3.put_object(Bucket=self.c.bucket, Key=key, ContentType="application/json",
                           Body=json.dumps(obj, ensure_ascii=False).encode())

    def delete_prefix(self, prefix: str) -> None:
        res = self.s3.list_objects_v2(Bucket=self.c.bucket, Prefix=prefix)
        keys = [{"Key": o["Key"]} for o in res.get("Contents", [])]
        if keys:
            self.s3.delete_objects(Bucket=self.c.bucket, Delete={"Objects": keys})

    # DynamoDB
    def get_doc(self, sub: str) -> dict:
        it = self.tbl.get_item(Key={"pk": f"U#{sub}", "sk": "DOC"}).get("Item")
        doc = json.loads(it["doc"]) if it else {}
        merged = json.loads(json.dumps(DEFAULT_DOC))
        for k, v in doc.items():
            if isinstance(v, dict) and isinstance(merged.get(k), dict):
                merged[k].update(v)
            else:
                merged[k] = v
        merged["topic"] = (it or {}).get("topic") or ""
        merged["email"] = (it or {}).get("email") or ""
        return merged

    def put_doc(self, sub: str, doc: dict, email: str = "") -> None:
        topic = doc.pop("topic", "") or "kmu-" + secrets.token_urlsafe(12).replace("_", "x").replace("-", "y").lower()
        email = doc.pop("email", "") or email
        self.tbl.put_item(Item={"pk": f"U#{sub}", "sk": "DOC", "doc": json.dumps(doc, ensure_ascii=False),
                                "topic": topic, "email": email, "updated": now_ts()})
        doc["topic"], doc["email"] = topic, email

    def get_cred(self, sub: str) -> dict | None:
        return self.tbl.get_item(Key={"pk": f"U#{sub}", "sk": "CRED"}).get("Item")

    def put_cred(self, sub: str, item: dict) -> None:
        self.tbl.put_item(Item={"pk": f"U#{sub}", "sk": "CRED", **item})

    def update_cred(self, sub: str, **fields) -> None:
        expr = "SET " + ", ".join(f"#{k} = :{k}" for k in fields)
        self.tbl.update_item(Key={"pk": f"U#{sub}", "sk": "CRED"}, UpdateExpression=expr,
                             ExpressionAttributeNames={f"#{k}": k for k in fields},
                             ExpressionAttributeValues={f":{k}": v for k, v in fields.items()})

    def delete_item(self, sub: str, sk: str) -> None:
        self.tbl.delete_item(Key={"pk": f"U#{sub}", "sk": sk})

    def events(self, sub: str) -> list[dict]:
        from boto3.dynamodb.conditions import Key
        res = self.tbl.query(KeyConditionExpression=Key("pk").eq(f"U#{sub}") & Key("sk").begins_with("EV#"))
        return [json.loads(i["ev"]) for i in res.get("Items", [])]

    def put_event(self, sub: str, ev: dict) -> None:
        self.tbl.put_item(Item={"pk": f"U#{sub}", "sk": f"EV#{ev['id']}", "ev": json.dumps(ev, ensure_ascii=False)})

    def user_items(self, sub: str) -> list[dict]:
        from boto3.dynamodb.conditions import Key
        return self.tbl.query(KeyConditionExpression=Key("pk").eq(f"U#{sub}")).get("Items", [])

    def all_users(self) -> dict[str, dict]:
        """{sub: {"doc":..., "cred":..., "events":[...]}} (소규모 사용자 기준 전체 스캔)"""
        users: dict[str, dict] = {}
        kw: dict = {}
        while True:
            res = self.tbl.scan(**kw)
            for it in res.get("Items", []):
                sub = it["pk"][2:]
                u = users.setdefault(sub, {"doc": None, "cred": None, "events": []})
                if it["sk"] == "DOC":
                    u["doc"] = it
                elif it["sk"] == "CRED":
                    u["cred"] = it
                elif it["sk"].startswith("EV#"):
                    u["events"].append(json.loads(it["ev"]))
            if "LastEvaluatedKey" not in res:
                break
            kw["ExclusiveStartKey"] = res["LastEvaluatedKey"]
        return users


def collect_user(cfg: Cfg, token: str, userid: int, sm: Summarizer) -> dict:
    ec = Ecampus(cfg, token, userid)
    ec.site_info()  # 토큰 확인 (만료면 TokenInvalid)
    courses, history = ec.courses()
    notices = ec.notices(courses)
    grades = ec.grades(courses)
    assignments = ec.assignments(courses)
    lectures = ec.lectures(courses)
    deadlines = ec.deadlines()
    for a in assignments:
        summarize_assignment(a, notices, sm)
    aid = {str(a["id"])[1:] for a in assignments}
    lid = {str(l["id"])[1:] for l in lectures}
    deadlines = [d for d in deadlines if not (d.get("modname") == "assign" and str(d.get("instance")) in aid)]
    deadlines = [d for d in deadlines if str(d.get("cmid", "")) not in lid]
    for n in notices:
        n.pop("courseid", None)
    return {"courses": [c["name"] for c in courses], "history": history, "notices": notices, "grades": grades,
            "assignments": assignments, "lectures": lectures, "deadlines": deadlines}
