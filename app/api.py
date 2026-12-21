"""
앱 API (API Gateway HTTP API + Cognito JWT 인증, CloudFront /api/* 로 같은 주소에서 제공)

  GET    /api/me                 내 모든 데이터 (설정·일정·eCampus 수집 결과·학교 프로그램)
  PUT    /api/me/doc             profile / grad / targets / marks / settings 일부 저장
  POST   /api/me/ecampus         {username, password} → 토큰으로 바꿔 암호화 보관 (비밀번호 저장 안 함)
  DELETE /api/me/ecampus         eCampus 연결 해제
  POST   /api/me/events          개인 일정 추가·수정
  DELETE /api/me/events/{id}     개인 일정 삭제
  POST   /api/me/refresh         지금 확인 (1분에 한 번)
  POST   /api/me/test-push       테스트 알림
  DELETE /api/me                 내 데이터 전부 삭제 (회원 탈퇴 전)
"""
from __future__ import annotations

import base64
import json
import os
import re
import secrets
import time

import requests

from core import Cfg, Ecampus, EcampusError, Notifier, Store, load_ssm, now_ts, seal

MAX_EVENTS = 500


def resp(code: int, body) -> dict:
    return {"statusCode": code, "headers": {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"},
            "body": json.dumps(body, ensure_ascii=False)}


def err(code: int, msg: str) -> dict:
    return resp(code, {"error": msg})


def clean_event(ev: dict) -> dict:
    title = str(ev.get("title") or "").strip()[:80]
    start = str(ev.get("start") or "")
    if not title:
        raise ValueError("일정 제목을 입력해 주세요.")
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?", start):
        raise ValueError("날짜 형식이 올바르지 않아요.")
    end = str(ev.get("end") or "")
    if end and not re.fullmatch(r"\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?", end):
        end = ""
    remind = ev.get("remind")
    remind = int(remind) if remind not in (None, "", "none") and str(remind).lstrip("-").isdigit() else None
    color = ev.get("color") if ev.get("color") in ("ink", "blue", "gray") else "ink"
    return {"id": re.sub(r"[^a-zA-Z0-9_-]", "", str(ev.get("id") or ""))[:24] or secrets.token_hex(6),
            "title": title, "start": start, "end": end, "memo": str(ev.get("memo") or "")[:500],
            "remind": remind, "color": color, "done": bool(ev.get("done"))}


def handler(event, context=None):
    load_ssm()
    cfg = Cfg()
    store = Store(cfg)
    method = event.get("requestContext", {}).get("http", {}).get("method", "GET")
    path = event.get("rawPath", "")
    claims = (event.get("requestContext", {}).get("authorizer", {}).get("jwt", {}) or {}).get("claims", {})
    sub, email = claims.get("sub"), claims.get("email", "")
    if not sub:
        return err(401, "로그인이 필요해요.")
    raw = event.get("body") or ""
    if event.get("isBase64Encoded") and raw:
        raw = base64.b64decode(raw).decode()
    try:
        body = json.loads(raw) if raw else {}
    except ValueError:
        return err(400, "요청 형식이 올바르지 않아요.")

    try:
        # ── 내 데이터 전체
        if method == "GET" and path == "/api/me":
            doc = store.get_doc(sub)
            if not doc.get("topic"):
                store.put_doc(sub, doc, email)
            cred = store.get_cred(sub)
            data = store.get_json(f"users/{sub}/data.json", {}) or {}
            programs = (store.get_json("state/programs.json", {}) or {}).get("items", [])
            newp = set(data.get("new_programs", []))
            for p in programs:
                p["new"] = p["id"] in newp
            return resp(200, {
                "email": email, "doc": {k: v for k, v in doc.items() if k not in ("topic", "email")},
                "topic": doc.get("topic"), "ntfy": cfg.ntfy_server,
                "ecampus": None if not cred else {"username": cred.get("username"), "fullname": cred.get("fullname"),
                                                  "status": cred.get("status"), "linked": int(cred.get("linked", 0))},
                "events": store.events(sub), "data": data, "programs": programs, "ai": bool(cfg.anthropic_key),
            })

        if method == "PUT" and path == "/api/me/doc":
            doc = store.get_doc(sub)
            for k in ("profile", "grad", "targets", "marks", "settings"):
                if k in body:
                    if k == "settings" and isinstance(body[k], dict):
                        doc["settings"].update({kk: body[k][kk] for kk in body[k]
                                                if kk in ("brief", "program_alert", "show_grade", "lecture_alert", "assign_alert")})
                    else:
                        doc[k] = body[k]
            if len(json.dumps(doc, ensure_ascii=False)) > 300_000:
                return err(413, "저장할 내용이 너무 커요.")
            store.put_doc(sub, doc, email)
            return resp(200, {"ok": True})

        # ── eCampus 연결
        if method == "POST" and path == "/api/me/ecampus":
            u, pw = str(body.get("username") or "").strip(), str(body.get("password") or "")
            if not u or not pw:
                return err(400, "eCampus 아이디와 비밀번호를 입력해 주세요.")
            try:
                token = Ecampus.get_token(cfg, u, pw)
                info = Ecampus(cfg, token).site_info()
            except EcampusError as e:
                return err(400, str(e))
            except requests.RequestException:
                return err(502, "eCampus에 접속하지 못했어요. 잠시 후 다시 시도해 주세요.")
            finally:
                pw = ""  # noqa: F841 - 비밀번호는 이 요청 안에서만 쓰고 버립니다
            store.put_cred(sub, {"token": seal(cfg, token), "userid": info["userid"], "username": u,
                                 "fullname": info.get("fullname", ""), "status": "ok", "linked": now_ts()})
            store.put_json(f"users/{sub}/state.json", {})  # 새 계정이면 첫 확인은 조용히 기록만
            _kick(sub)
            return resp(200, {"ok": True, "fullname": info.get("fullname", "")})

        if method == "DELETE" and path == "/api/me/ecampus":
            store.delete_item(sub, "CRED")
            data = store.get_json(f"users/{sub}/data.json", {}) or {}
            store.put_json(f"users/{sub}/data.json", {"updated": now_ts(), "ecampus": "none",
                                                      "new_programs": data.get("new_programs", [])})
            return resp(200, {"ok": True})

        # ── 개인 일정
        if method == "POST" and path == "/api/me/events":
            try:
                ev = clean_event(body)
            except ValueError as e:
                return err(400, str(e))
            if len(store.events(sub)) >= MAX_EVENTS and not body.get("id"):
                return err(400, "일정은 최대 500개까지 저장할 수 있어요.")
            store.put_event(sub, ev)
            return resp(200, ev)

        m = re.fullmatch(r"/api/me/events/([A-Za-z0-9_-]{1,24})", path)
        if method == "DELETE" and m:
            store.delete_item(sub, f"EV#{m.group(1)}")
            return resp(200, {"ok": True})

        # ── 새로고침 / 테스트 알림
        if method == "POST" and path == "/api/me/refresh":
            cred = store.get_cred(sub)
            if cred and now_ts() - int(cred.get("refreshed", 0)) < 60:
                return err(429, "방금 확인했어요. 1분 뒤에 다시 시도해 주세요.")
            if cred:
                store.update_cred(sub, refreshed=now_ts())
            _kick(sub)
            return resp(202, {"ok": True})

        if method == "POST" and path == "/api/me/test-push":
            doc = store.get_doc(sub)
            Notifier(cfg, doc.get("topic")).push("✅ 알림 연결 완료", "이제 과제·성적·프로그램 알림을 받을 수 있어요.",
                                                tags="white_check_mark")
            return resp(200, {"ok": True})

        # ── 탈퇴 전 데이터 삭제
        if method == "DELETE" and path == "/api/me":
            for it in store.user_items(sub):
                store.delete_item(sub, it["sk"])
            store.delete_prefix(f"users/{sub}/")
            return resp(200, {"ok": True})

        return err(404, "없는 요청이에요.")
    except Exception as e:  # 예상 못 한 오류는 내용 없이
        print("API error:", repr(e))
        return err(500, "서버 오류가 났어요. 잠시 후 다시 시도해 주세요.")


def _kick(sub: str) -> None:
    """확인 Lambda를 이 사용자만 대상으로 비동기 실행."""
    fn = os.environ.get("CHECKER_FUNCTION")
    if not fn:
        return
    import boto3
    boto3.client("lambda").invoke(FunctionName=fn, InvocationType="Event",
                                  Payload=json.dumps({"mode": "check", "user": sub}).encode())
