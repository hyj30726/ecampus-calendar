// 앱 일정을 iCal(.ics)로 만들어요. 아이폰 캘린더에 '구독'하면 기본 캘린더 위젯·잠금화면에도 보여요.
import { isoKstToTs } from "../_shared/core.ts";

const esc = (s: string) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const utc = (ts: number) => new Date(ts * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const ymd = (s: string) => s.replace(/-/g, "").slice(0, 8);
const nextDay = (s: string) => { const d = new Date(s.slice(0, 10) + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };

function fold(line: string) {
  // 한 줄 75바이트 제한 (한글이 잘리지 않게 글자 단위로)
  const enc = new TextEncoder();
  const out: string[] = [];
  let cur = "", n = 0;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (n + b > (out.length ? 74 : 75)) { out.push(cur); cur = ""; n = 0; }
    cur += ch; n += b;
  }
  out.push(cur);
  return out.join("\r\n ");
}

export function buildIcs(data: any, events: any[], programs: any[], saved: Record<string, unknown>, applied: Record<string, unknown> = {}, resultDates: Record<string, string> = {}, now = Math.floor(Date.now() / 1000)) {
  const L: string[] = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//e-calendar//KO", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "X-WR-CALNAME:e-캠린더", "X-WR-TIMEZONE:Asia/Seoul", "REFRESH-INTERVAL;VALUE=DURATION:PT30M", "X-PUBLISHED-TTL:PT30M"];
  const stamp = utc(now);
  const add = (uid: string, title: string, f: { s?: number; e?: number; day?: string; desc?: string; url?: string }) => {
    L.push("BEGIN:VEVENT", `UID:${uid}@e-calendar`, `DTSTAMP:${stamp}`);
    if (f.day) L.push(`DTSTART;VALUE=DATE:${ymd(f.day)}`, `DTEND;VALUE=DATE:${ymd(nextDay(f.day))}`);
    else L.push(`DTSTART:${utc(f.s!)}`, `DTEND:${utc(f.e ?? f.s! + 1800)}`);
    L.push(`SUMMARY:${esc(title)}`);
    if (f.desc) L.push(`DESCRIPTION:${esc(f.desc)}`);
    if (f.url && /^https?:\/\//.test(f.url)) L.push(`URL:${esc(f.url)}`);
    L.push("TRANSP:TRANSPARENT", "END:VEVENT");
  };
  const keep = (ts: number) => ts > now - 60 * 86400 && ts < now + 365 * 86400;
  for (const a of data.assignments || []) {
    if (!a.due || !keep(a.due)) continue;
    const done = a.status === "submitted";
    add(`a-${a.id}`, `${done ? "✓ " : "📝 "}${a.title} 마감`, { s: a.due - 1800, e: a.due, desc: `${a.course}\n${done ? "제출 완료" : "아직 제출 전이에요"}`, url: a.url });
  }
  for (const l of data.lectures || []) {
    if (!l.close || !keep(l.close)) continue;
    add(`l-${l.id}`, `${l.done ? "✓ " : "🎬 "}${l.title} 출석 마감`, { s: l.close - 1800, e: l.close, desc: `${l.course}\n${l.done ? "시청 완료" : "아직 다 듣지 않았어요"}`, url: l.url });
  }
  for (const d of data.deadlines || []) {
    if (!d.ts || !keep(d.ts)) continue;
    add(`d-${d.id}`, `⏰ ${d.title}`, { s: d.ts - 1800, e: d.ts, desc: d.course || "", url: d.url });
  }
  for (const ev of events || []) {
    if (ev.start.length > 10) { const s = isoKstToTs(ev.start)!; add(`e-${ev.id}`, `${ev.done ? "✓ " : ""}${ev.title}`, { s, e: s + 3600, desc: ev.memo || "" }); }
    else add(`e-${ev.id}`, `${ev.done ? "✓ " : ""}${ev.title}`, { day: ev.start, desc: ev.memo || "" });
  }
  for (const p of programs || []) {
    if (applied?.[p.id]) {   // 신청 완료: 결과 발표일만
      const r = resultDates?.[p.id] || p.result;
      if (r && /^\d{4}-\d{2}-\d{2}$/.test(r)) add(`r-${p.id}`, `📣 ${p.title} 결과 발표`, { day: r, desc: p.result_note || "", url: p.url });
      continue;
    }
    if (!saved?.[p.id] || !p.apply_end) continue;
    const s = isoKstToTs(p.apply_end);
    if (s && keep(s)) add(`p-${p.id}`, `🎓 ${p.title} 신청 마감`, { s: s - 1800, e: s, desc: p.category || "", url: p.url });
  }
  L.push("END:VCALENDAR");
  return L.map(fold).join("\r\n") + "\r\n";
}
