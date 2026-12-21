#!/usr/bin/env python3
"""
내 컴퓨터에서 점검하는 도구 (AWS 없이)

  python cli.py ecampus           eCampus 아이디/비밀번호로 연결되는지, 과제·강의·성적이 읽히는지 확인
  python cli.py programs          학교 홈페이지에서 신청 가능한 프로그램을 잘 골라내는지 확인
  python cli.py push <토픽>        ntfy 알림 테스트
"""
import getpass
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "app"))
from core import Cfg, Ecampus, Notifier, Summarizer, collect_programs, collect_user  # noqa: E402

cfg = Cfg()
cmd = sys.argv[1] if len(sys.argv) > 1 else ""
if cmd == "ecampus":
    u = input("eCampus 아이디: ").strip()
    pw = getpass.getpass("비밀번호 (저장 안 함): ")
    token = Ecampus.get_token(cfg, u, pw)
    info = Ecampus(cfg, token).site_info()
    print(f"✓ 로그인 성공: {info['fullname']}")
    d = collect_user(cfg, token, info["userid"], Summarizer(cfg, {}))
    print(f"  강좌 {len(d['courses'])} · 공지 {len(d['notices'])} · 성적 항목 {len(d['grades'])} · "
          f"과제 {len(d['assignments'])} · 온라인 강의 {len(d['lectures'])} · 기타 마감 {len(d['deadlines'])}")
    for a in d["assignments"][:5]:
        print(f"   📝 {a['course']} | {a['title']} | {a['status']}")
    for l in d["lectures"][:5]:
        print(f"   🎬 {l['course']} | {l['title']} | {'완료' if l['done'] else '미시청'} | {l['modname']}")
    if not d["lectures"]:
        print("   (온라인 강의가 0개면 Claude에게 알려 주세요. 학교 강의 모듈 이름에 맞춰 고칠 수 있어요.)")
elif cmd == "programs":
    ps = collect_programs(cfg, Summarizer(cfg, {}), {})
    print(f"✓ 프로그램 {len(ps)}개")
    for p in ps[:15]:
        print(f"   [{p['category']}] {p['title']}  (~{p['apply_end']})")
elif cmd == "push" and len(sys.argv) > 2:
    Notifier(cfg, sys.argv[2]).push("✅ 테스트", "알림이 잘 와요.")
    print("보냈어요.")
else:
    print(__doc__)
