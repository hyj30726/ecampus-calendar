"""
정기 확인 (EventBridge)
  {"mode": "check"}            5분마다: 학교 프로그램 1회 수집 + 모든 사용자 eCampus 확인·알림
  {"mode": "brief"}            매일 아침 8시: 사용자별 오늘의 브리핑
  {"mode": "check", "user": s} 앱의 '지금 새로고침' (한 사용자만)
"""
from __future__ import annotations

import json
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

from core import (KST, Cfg, Notifier, Store, Summarizer, TokenInvalid, apply_end_ts, collect_programs,
                  collect_user, judge, load_ssm, now_ts, sha, unseal, DEFAULT_DOC)


def doc_from_item(item: dict | None) -> dict:
    doc = json.loads(json.dumps(DEFAULT_DOC))
    if item:
        for k, v in json.loads(item.get("doc") or "{}").items():
            if isinstance(v, dict) and isinstance(doc.get(k), dict):
                doc[k].update(v)
            else:
                doc[k] = v
    return doc


def hm(ts: int) -> str:
    d = datetime.fromtimestamp(ts, KST)
    return f"{d.hour:02d}:{d.minute:02d}"


def ev_start(ev: dict) -> int | None:
    try:
        s = ev["start"] if len(ev["start"]) > 10 else ev["start"] + "T09:00"
        return int(datetime.fromisoformat(s).replace(tzinfo=KST).timestamp())
    except Exception:
        return None


def gsig(g: dict) -> str:
    return sha(f"{g['id']}|{g['grade']}|{g['percent']}", 20)


# ───────────────────────── 사용자 한 명 ─────────────────────────
def process_user(cfg: Cfg, store: Store, sm: Summarizer, sub: str, u: dict, programs: list[dict], mode: str) -> str:
    doc = doc_from_item(u.get("doc"))
    topic = (u.get("doc") or {}).get("topic")
    st = doc["settings"]
    prof = doc.get("profile")
    nt = Notifier(cfg, topic)
    now = now_ts()
    ustate = store.get_json(f"users/{sub}/state.json", {}) or {}
    data = store.get_json(f"users/{sub}/data.json", {}) or {}

    if mode == "brief":
        if st.get("brief", True):
            send_brief(nt, doc, data, programs, u.get("events", []), ustate)
            store.put_json(f"users/{sub}/state.json", ustate)
        return f"brief {nt.sent}"

    # ── eCampus
    cred = u.get("cred")
    ecampus_status = "none"
    new_data = None
    if cred and cred.get("status") != "invalid":
        try:
            token = unseal(cfg, cred["token"])
            new_data = collect_user(cfg, token, int(cred.get("userid") or 0), sm)
            ecampus_status = "ok"
            if cred.get("status") != "ok":
                store.update_cred(sub, status="ok", checked=now)
        except TokenInvalid as e:
            ecampus_status = "invalid"
            store.update_cred(sub, status="invalid", checked=now)
            nt.push("🔌 eCampus 연결이 끊겼어요", "앱 > 내 정보에서 eCampus를 다시 연결해 주세요.", tags="electric_plug", priority=4)
        except Exception as e:
            ecampus_status = "error"
            print(f"  ! {sub[:8]} eCampus 오류: {e}")
    elif cred:
        ecampus_status = "invalid"

    if new_data is not None:
        first = not ustate.get("init_ecampus")
        seen_n = set(ustate.get("notices", []))
        seen_g = dict(ustate.get("grades", {}))
        graded = [g for g in new_data["grades"] if g["graded"]]
        new_n = [n for n in new_data["notices"] if n["id"] not in seen_n]
        chg_g = [g for g in graded if seen_g.get(g["id"]) != gsig(g)]
        if not first:
            for n in reversed(new_n[:6]):
                nt.push(f"📢 {n['course']}", f"새 공지: {n['title']}", n["url"], "loudspeaker")
            for g in chg_g[:8]:
                verb = "성적이 수정됐어요" if g["id"] in seen_g else "성적이 등록됐어요"
                tail = f" → {g['grade']}" if st.get("show_grade") and g["grade"] else ""
                nt.push(f"📊 {g['course']}", f"'{g['item']}' {verb}{tail}", g["url"], "bar_chart", 4)
        new_ids = set() if first else {x["id"] for x in new_n + chg_g}
        for lst in (new_data["notices"], new_data["grades"]):
            for x in lst:
                x["new"] = x["id"] in new_ids
        ustate["init_ecampus"] = True
        ustate["notices"] = sorted(seen_n | {n["id"] for n in new_data["notices"]})[-1500:]
        ustate["grades"] = {**seen_g, **{g["id"]: gsig(g) for g in graded}}

        # 마감 리마인더: 미제출 과제, 미시청 강의 (24시간 전 / 3시간 전)
        rem = dict(ustate.get("reminded", {}))
        items = []
        if st.get("assign_alert", True):
            items += [("📝", a["id"], a["due"], a["course"], a["title"], a["url"], "제출 전이에요")
                      for a in new_data["assignments"] if a["due"] and a["status"] != "submitted"]
        if st.get("lecture_alert", True):
            items += [("🎬", l["id"], l["close"], l["course"], l["title"], l["url"], "아직 다 듣지 않았어요 (출석 인정 마감)")
                      for l in new_data["lectures"] if l["close"] and not l["done"]]
        for icon, iid, due, course, title, url, msg in items:
            left = due - now
            if left <= 0:
                continue
            for label, sec in (("3h", 3 * 3600), ("24h", 24 * 3600)):
                k = f"{iid}:{due}:{label}"
                if left <= sec and k not in rem:
                    hrs = max(1, round(left / 3600))
                    nt.push(f"{icon} 마감 {hrs}시간 전 · {course}", f"'{title}' {msg}", url, "alarm_clock", 4)
                    rem[k] = now
                    rem[f"{iid}:{due}:24h"] = now
                    break
        ustate["reminded"] = {k: v for k, v in rem.items() if v > now - 30 * 86400}
        data = {**new_data}
    data["updated"] = now
    data["ecampus"] = ecampus_status

    # ── 학교 프로그램 (내 조건 기준)
    seen_p = set(ustate.get("programs", []))
    if ustate.get("init_programs"):
        policy = st.get("program_alert", "eligible")
        interests = (prof or {}).get("interests") or ["장학", "교육", "해외"]
        fresh = [p for p in programs if p["id"] not in seen_p]
        picks = []
        for p in fresh:
            lv = judge(p, prof)
            if policy == "eligible" and (lv == "ok" or (lv == "check" and p["category"] in interests)):
                picks.append((p, lv))
            elif policy == "interest" and p["category"] in interests and lv != "no":
                picks.append((p, lv))
        for p, lv in picks[:5]:
            end = f" · ~{p['apply_end'][5:10].replace('-', '/')}" if p.get("apply_end") else ""
            head = "지원 가능" if lv == "ok" else "확인 필요"
            nt.push(f"🎓 {p['category']} · {head}", f"{p['title']}{end}", cfg.app_url, "mortar_board")
        data["new_programs"] = [p["id"] for p in fresh]
    else:
        data["new_programs"] = []
    ustate["init_programs"] = True
    ustate["programs"] = sorted(seen_p | {p["id"] for p in programs})[-2000:]

    # ── 개인 일정 알림
    sent = dict(ustate.get("ev_sent", {}))
    for ev in u.get("events", []):
        if ev.get("remind") is None:
            continue
        s = ev_start(ev)
        if not s:
            continue
        at = s - int(ev["remind"]) * 60
        k = f"{ev['id']}:{at}"
        if at <= now < at + 3600 and k not in sent:
            when = "지금" if int(ev["remind"]) == 0 else f"{hm(s)} 시작"
            nt.push(f"🗓 {ev.get('title', '일정')}", f"{when}" + (f" · {ev['memo'][:60]}" if ev.get("memo") else ""),
                    tags="calendar")
            sent[k] = now
    ustate["ev_sent"] = {k: v for k, v in sent.items() if v > now - 14 * 86400}

    store.put_json(f"users/{sub}/data.json", data)
    store.put_json(f"users/{sub}/state.json", ustate)
    return f"{ecampus_status} push={nt.sent}"


# ───────────────────────── 아침 브리핑 ─────────────────────────
def send_brief(nt: Notifier, doc: dict, data: dict, programs: list[dict], events: list[dict], ustate: dict) -> None:
    now = datetime.now(KST)
    t0 = int(now.replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    t1, week = t0 + 86400, t0 + 7 * 86400
    lines = []
    today = []
    for a in data.get("assignments", []):
        if a["due"] and t0 <= a["due"] < t1 and a["status"] != "submitted":
            today.append(f"📝 {hm(a['due'])} {a['title']} ({a['course']})")
    for l in data.get("lectures", []):
        if l["close"] and t0 <= l["close"] < t1 and not l["done"]:
            today.append(f"🎬 {hm(l['close'])} {l['title']} 시청 마감")
    for d in data.get("deadlines", []):
        if t0 <= d["ts"] < t1:
            today.append(f"⏰ {hm(d['ts'])} {d['title']}")
    for ev in events:
        s = ev_start(ev)
        if s and t0 <= s < t1:
            today.append(f"🗓 {'' if len(ev['start']) <= 10 else hm(s) + ' '}{ev.get('title', '')}")
    if today:
        lines.append("오늘 마감·일정")
        lines += today[:6]
    left_a = sum(1 for a in data.get("assignments", []) if a["due"] and t1 <= a["due"] < week and a["status"] != "submitted")
    left_l = sum(1 for l in data.get("lectures", []) if not l["done"] and (not l["close"] or l["close"] >= t1))
    if left_a or left_l:
        lines.append(f"이번 주 남은 과제 {left_a}개 · 안 들은 강의 {left_l}개")
    prof = doc.get("profile")
    saved = doc.get("marks", {}).get("saved", {})
    soon = [p for p in programs if p["id"] in saved and (apply_end_ts(p) or 0) and t0 <= apply_end_ts(p) < t0 + 3 * 86400]
    for p in soon[:3]:
        lines.append(f"🎓 관심 프로그램 신청 마감 임박: {p['title'][:30]}")
    seen = set(ustate.get("brief_seen", []))
    fresh_ok = [p for p in programs if p["id"] not in seen and judge(p, prof) == "ok" and
                not ((apply_end_ts(p) or 9e12) < now.timestamp())]
    if fresh_ok and ustate.get("brief_seen") is not None:
        lines.append(f"🎓 새로 지원 가능한 프로그램 {len(fresh_ok)}개")
    ustate["brief_seen"] = [p["id"] for p in programs][-2000:]
    if not lines:
        lines = ["오늘은 마감이 없어요. 좋은 하루 보내세요!"]
    nt.push(f"☀️ 오늘의 브리핑 · {now.month}/{now.day}({'월화수목금토일'[now.weekday()]})", "\n".join(lines),
            tags="sunny")


# ───────────────────────── 핸들러 ─────────────────────────
def handler(event, context=None):
    load_ssm()
    cfg = Cfg()
    store = Store(cfg)
    mode = (event or {}).get("mode", "check")
    only = (event or {}).get("user")
    t0 = time.time()
    cache = store.get_json("state/cache.json", {}) or {}
    sm = Summarizer(cfg, cache)

    pstate = store.get_json("state/programs.json", {}) or {}
    programs = pstate.get("items", [])
    if mode == "check" and not only and now_ts() - pstate.get("updated", 0) > 240:
        try:
            programs = collect_programs(cfg, sm, cache)
            for p in programs:
                p["new"] = p["id"] not in set(pstate.get("ids", []))
            store.put_json("state/programs.json", {"updated": now_ts(), "items": programs,
                                                   "ids": sorted(set(pstate.get("ids", [])) | {p["id"] for p in programs})[-3000:]})
        except Exception as e:
            print(f"! 학교 프로그램 수집 실패: {e}")

    users = store.all_users()
    if only:
        users = {only: users.get(only, {"doc": None, "cred": None, "events": []})}
    results = {}

    def one(item):
        sub, u = item
        try:
            return sub, process_user(cfg, store, sm, sub, u, programs, mode)
        except Exception:
            traceback.print_exc()
            return sub, "error"

    with ThreadPoolExecutor(max_workers=4) as ex:
        for sub, r in ex.map(one, users.items()):
            results[sub[:8]] = r
    store.put_json("state/cache.json", cache)
    print(json.dumps({"mode": mode, "users": len(users), "programs": len(programs),
                      "sec": round(time.time() - t0, 1), "results": results}, ensure_ascii=False))
    return {"ok": True, "users": len(users)}
