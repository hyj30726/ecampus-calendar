// 사용자 한 명 확인·알림 + 아침 브리핑
import {
  applyEndTs, Cfg, collectUser, hm, isoKstToTs, judge, kstParts, kstTs, Notifier, nowTs, sha, Summarizer,
  TokenInvalid, tsToIsoKst, unseal,
} from "./core.ts";
import { type Db, vapid } from "./db.ts";
import { fetchCalendar } from "./extcal.ts";

const DEFAULT_SETTINGS = { brief: true, program_alert: "eligible", show_grade: false, lecture_alert: true, assign_alert: true };
const gsig = (g: any) => sha(`${g.id}|${g.grade}|${g.percent}`, 20);
const evStart = (ev: any) => isoKstToTs(ev.start.length > 10 ? ev.start : ev.start + "T09:00");

export async function processUser(db: Db, c: Cfg, sm: Summarizer, uid: string, programs: any[], brief: boolean, tokenKey: string) {
  const u = await db.user(uid);
  if (!u) return "gone";
  const doc = u.doc || {};
  const st = { ...DEFAULT_SETTINGS, ...(doc.settings || {}) };
  const prof = doc.profile || null;
  const vk = u.subs?.length ? await vapid(db, c.appUrl || "mailto:push@example.com").catch(() => null) : null;
  const nt = new Notifier(c, u.topic, { subs: u.subs || [], vapid: vk, gone: (e) => db.delSub(e) });
  const now = nowTs();
  const ustate = await db.state(uid);
  let data = await db.data(uid);
  const prevExt = data.ext || [], prevExtStatus = data.ext_status;

  if (brief) {
    if (st.brief) await sendBrief(nt, doc, data, programs, u.events, ustate);
    await db.putState(uid, ustate);
    return `brief ${nt.sent}`;
  }

  // ── eCampus
  let status = "none";
  let fresh: any = null;
  if (u.token && u.link?.status !== "invalid") {
    try {
      const token = await unseal(tokenKey, u.token.token_enc);
      fresh = await collectUser(c, token, u.token.moodle_userid, sm);
      status = "ok";
      await db.updateLink(uid, { status: "ok", checked_at: new Date().toISOString() });
    } catch (e) {
      if (e instanceof TokenInvalid) {
        status = "invalid";
        await db.updateLink(uid, { status: "invalid", checked_at: new Date().toISOString() });
        await nt.push("🔌 eCampus 연결이 끊겼어요", "앱 > 내 정보에서 eCampus를 다시 연결해 주세요.", "", "electric_plug", 4);
      } else {
        status = "error";
        console.log(`  ! ${uid.slice(0, 8)} eCampus 오류: ${e}`);
      }
    }
  } else if (u.link) status = "invalid";

  if (fresh) {
    const first = !ustate.init_ecampus;
    const seenN = new Set<string>(ustate.notices || []);
    const seenG: Record<string, string> = { ...(ustate.grades || {}) };
    const graded = fresh.grades.filter((g: any) => g.graded);
    const sigs = Object.fromEntries(await Promise.all(graded.map(async (g: any) => [g.id, await gsig(g)])));
    const newN = fresh.notices.filter((n: any) => !seenN.has(n.id));
    const chgG = graded.filter((g: any) => seenG[g.id] !== sigs[g.id]);
    if (!first) {
      for (const n of newN.slice(0, 6).reverse()) await nt.push(`📢 ${n.course}`, `새 공지: ${n.title}`, n.url, "loudspeaker");
      for (const g of chgG.slice(0, 8)) {
        const verb = g.id in seenG ? "성적이 수정됐어요" : "성적이 등록됐어요";
        const tail = st.show_grade && g.grade ? ` → ${g.grade}` : "";
        await nt.push(`📊 ${g.course}`, `'${g.item}' ${verb}${tail}`, g.url, "bar_chart", 4);
      }
    }
    const newIds = first ? new Set<string>() : new Set<string>([...newN, ...chgG].map((x: any) => x.id));
    for (const x of [...fresh.notices, ...fresh.grades]) x.new = newIds.has(x.id);
    ustate.init_ecampus = true;
    ustate.notices = [...new Set([...seenN, ...fresh.notices.map((n: any) => n.id)])].sort().slice(-1500);
    ustate.grades = { ...seenG, ...sigs };

    // 마감 리마인더 (24시간 전 / 3시간 전)
    const rem: Record<string, number> = { ...(ustate.reminded || {}) };
    const items: any[] = [];
    if (st.assign_alert) for (const a of fresh.assignments) if (a.due && a.status !== "submitted")
      items.push(["📝", a.id, a.due, a.course, a.title, a.url, "제출 전이에요"]);
    if (st.lecture_alert) for (const l of fresh.lectures) if (l.close && !l.done)
      items.push(["🎬", l.id, l.close, l.course, l.title, l.url, "아직 다 듣지 않았어요 (출석 인정 마감)"]);
    for (const [icon, iid, due, course, title, url, msg] of items) {
      const left = due - now;
      if (left <= 0) continue;
      for (const [label, sec] of [["3h", 3 * 3600], ["24h", 24 * 3600]] as const) {
        const k = `${iid}:${due}:${label}`;
        if (left <= sec && !(k in rem)) {
          await nt.push(`${icon} 마감 ${Math.max(1, Math.round(left / 3600))}시간 전 · ${course}`, `'${title}' ${msg}`, url, "alarm_clock", 4);
          rem[k] = now;
          rem[`${iid}:${due}:24h`] = now;
          break;
        }
      }
    }
    ustate.reminded = Object.fromEntries(Object.entries(rem).filter(([, v]) => v > now - 30 * 86400));
    data = { ...fresh };
  }
  data.updated = now;
  data.ecampus = status;

  // ── 개인 캘린더 (iCloud·구글 공유 주소) : 30분마다 또는 주소가 바뀌면
  const cals = (Array.isArray(doc.cals) ? doc.cals : []).filter((x: any) => x && typeof x.url === "string").slice(0, 3);
  if (cals.length) {
    const sig = await sha(cals.map((x: any) => x.url).join("|"));
    if (ustate.ext_sig !== sig || now - (ustate.ext_at || 0) > 1800) {
      const res = await Promise.all(cals.map((x: any, i: number) =>
        fetchCalendar(x.url, now - 40 * 86400, now + 200 * 86400)
          .then((evs) => ({ i, ok: true, evs, msg: "" }))
          .catch((e) => ({ i, ok: false, evs: [] as any[], msg: String(e?.message || e).slice(0, 80) }))));
      const sameSig = ustate.ext_sig === sig;
      data.ext = res.flatMap((r) => r.ok ? r.evs.map((e: any) => ({ ...e, c: r.i })) : sameSig ? prevExt.filter((e: any) => e.c === r.i) : []).slice(0, 1500);
      data.ext_status = res.map((r) => r.ok ? `ok:${r.evs.length}` : r.msg);
      ustate.ext_sig = sig; ustate.ext_at = now;
    } else { data.ext = prevExt; data.ext_status = prevExtStatus; }
  } else { delete data.ext; delete data.ext_status; delete ustate.ext_sig; }

  // ── 학교 프로그램 (내 조건 기준)
  const seenP = new Set<string>(ustate.programs || []);
  if (ustate.init_programs) {
    const interests: string[] = prof?.interests || ["장학", "해외"];
    const picks: [any, string][] = [];
    for (const p of programs.filter((p) => !seenP.has(p.id))) {
      const lv = judge(p, { ...(prof || {}), _match: doc.marks?.match || {} });
      if (st.program_alert === "eligible" && (lv === "ok" || (lv === "check" && interests.includes(p.category)))) picks.push([p, lv]);
      else if (st.program_alert === "interest" && interests.includes(p.category) && lv !== "no") picks.push([p, lv]);
    }
    for (const [p, lv] of picks.slice(0, 5)) {
      const end = p.apply_end ? ` · ~${p.apply_end.slice(5, 10).replace("-", "/")}` : "";
      await nt.push(`🎓 ${p.category} · ${lv === "ok" ? "지원 가능" : "확인 필요"}`, `${p.title}${end}`, c.appUrl, "mortar_board");
    }
    data.new_programs = programs.filter((p) => !seenP.has(p.id)).map((p) => p.id);
  } else data.new_programs = [];
  if (programs.length) ustate.init_programs = true;   // 목록을 처음 받은 뒤부터 '새 프로그램'을 알려요
  ustate.programs = [...new Set([...seenP, ...programs.map((p) => p.id)])].sort().slice(-2000);

  // ── 개인 일정 알림
  const sent: Record<string, number> = { ...(ustate.ev_sent || {}) };
  for (const ev of u.events) {
    if (ev.remind == null || ev.done) continue;
    const s = evStart(ev);
    if (!s) continue;
    const at = s - ev.remind * 60, k = `${ev.id}:${at}`;
    if (at <= now && now < at + 3600 && !(k in sent)) {
      await nt.push(`🗓 ${ev.title}`, (ev.remind === 0 ? "지금" : `${hm(s)} 시작`) + (ev.memo ? ` · ${ev.memo.slice(0, 60)}` : ""), "", "calendar");
      sent[k] = now;
    }
  }
  ustate.ev_sent = Object.fromEntries(Object.entries(sent).filter(([, v]) => v > now - 14 * 86400));

  // ── 아침 브리핑: 사용자가 정한 시각(기본 08:00)부터 1시간 안에 하루 한 번
  if (st.brief) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(st.brief_time || "08:00")) || [, "8", "0"];
    const kp = kstParts(now), today = `${kp.y}-${kp.m}-${kp.d}`;
    const cur = kp.h * 60 + kp.mi, at = +m[1]! * 60 + +m[2]!;
    if (ustate.brief_day !== today && cur >= at && cur < at + 60) {
      ustate.brief_day = today;
      await sendBrief(nt, doc, data, programs, u.events, ustate);
    }
  }

  await db.putData(uid, data);
  await db.putState(uid, ustate);
  return `${status} push=${nt.sent}`;
}

export async function sendBrief(nt: Notifier, doc: any, data: any, programs: any[], events: any[], ustate: any) {
  const p = kstParts(nowTs());
  const t0 = kstTs(p.y, p.m, p.d), t1 = t0 + 86400, week = t0 + 7 * 86400;
  const lines: string[] = [], today: string[] = [];
  for (const a of data.assignments || []) if (a.due >= t0 && a.due < t1 && a.status !== "submitted") today.push(`📝 ${hm(a.due)} ${a.title} (${a.course})`);
  for (const l of data.lectures || []) if (l.close >= t0 && l.close < t1 && !l.done) today.push(`🎬 ${hm(l.close)} ${l.title} 시청 마감`);
  for (const d of data.deadlines || []) if (d.ts >= t0 && d.ts < t1) today.push(`⏰ ${hm(d.ts)} ${d.title}`);
  const todayStr = tsToIsoKst(t0).slice(0, 10);
  for (const x of data.ext || []) {
    if (x.d ? (x.s <= todayStr && todayStr < (x.e > x.s ? x.e : x.s + "~")) : (x.s >= t0 && x.s < t1)) today.push(`📅 ${x.d ? "" : hm(x.s) + " "}${x.t}`);
  }
  for (const ev of events) {
    const s = evStart(ev);
    if (s && s >= t0 && s < t1 && !ev.done) today.push(`🗓 ${ev.start.length > 10 ? hm(s) + " " : ""}${ev.title}`);
  }
  if (today.length) lines.push("오늘 마감·일정", ...today.slice(0, 6));
  const leftA = (data.assignments || []).filter((a: any) => a.due >= t1 && a.due < week && a.status !== "submitted").length;
  const leftL = (data.lectures || []).filter((l: any) => !l.done && (!l.close || l.close >= t1)).length;
  if (leftA || leftL) lines.push(`이번 주 남은 과제 ${leftA}개 · 안 들은 강의 ${leftL}개`);
  const saved = doc.marks?.saved || {};
  for (const pr of programs.filter((x) => saved[x.id] && (applyEndTs(x) ?? 0) >= t0 && (applyEndTs(x) ?? 0) < t0 + 3 * 86400).slice(0, 3))
    lines.push(`🎓 관심 프로그램 신청 마감 임박: ${pr.title.slice(0, 30)}`);
  const seen = new Set<string>(ustate.brief_seen || []);
  const freshOk = programs.filter((x) => !seen.has(x.id) && judge(x, { ...(doc.profile || {}), _match: doc.marks?.match || {} }) === "ok" && !((applyEndTs(x) ?? 9e12) < nowTs()));
  if (freshOk.length && ustate.brief_seen) lines.push(`🎓 새로 지원 가능한 프로그램 ${freshOk.length}개`);
  ustate.brief_seen = programs.map((x) => x.id).slice(-2000);
  await nt.push(`☀️ 오늘의 브리핑 · ${p.m}/${p.d}(${"일월화수목금토"[p.wd]})`,
    (lines.length ? lines : ["오늘은 마감이 없어요. 좋은 하루 보내세요!"]).join("\n"), "", "sunny");
}
