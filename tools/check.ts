// 내 컴퓨터에서 점검하는 도구 (Deno 필요: https://deno.com)
//   deno run -A tools/check.ts ecampus    eCampus 로그인 → 과제·강의·성적이 읽히는지 (비밀번호 저장 안 함)
//   deno run -A tools/check.ts programs   학교 게시판에서 신청 가능한 프로그램을 잘 골라내는지
import { Cfg, collectPrograms, collectUser, Ecampus, Summarizer } from "../supabase/functions/_shared/core.ts";

const c = new Cfg();
const cmd = Deno.args[0];
if (cmd === "ecampus") {
  const u = prompt("eCampus 아이디:") || "";
  const pw = prompt("비밀번호 (화면에 보여요, 저장 안 함):") || "";
  const token = await Ecampus.getToken(c, u, pw);
  const info = await new Ecampus(c, token).siteInfo();
  console.log(`✓ 로그인 성공: ${info.fullname}`);
  const d = await collectUser(c, token, info.userid, new Summarizer(c, {}));
  console.log(`  강좌 ${d.courses.length} · 공지 ${d.notices.length} · 성적 항목 ${d.grades.length} · 과제 ${d.assignments.length} · 온라인 강의 ${d.lectures.length} · 기타 마감 ${d.deadlines.length}`);
  for (const a of d.assignments.slice(0, 5)) console.log(`   📝 ${a.course} | ${a.title} | ${a.status}`);
  for (const l of d.lectures.slice(0, 5)) console.log(`   🎬 ${l.course} | ${l.title} | ${l.done ? "완료" : "미시청"} | ${l.modname}`);
  if (!d.lectures.length) console.log("   (온라인 강의가 0개면 Claude에게 알려 주세요. 학교 강의 모듈 이름에 맞춰 고칠 수 있어요.)");
} else if (cmd === "programs") {
  const ps = await collectPrograms(c, new Summarizer(c, {}), {});
  console.log(`✓ 프로그램 ${ps.length}개`);
  for (const p of ps.slice(0, 15)) console.log(`   [${p.category}] ${p.title}  (~${p.apply_end})`);
} else {
  console.log("사용법: deno run -A tools/check.ts ecampus | programs");
}
