// 사용자의 개인 캘린더(iCloud·구글·아웃룩 iCal 공유 주소)를 읽어 앱 달력용 일정으로 펼쳐요.
import ICAL from "npm:ical.js@2";
import { kstTs, sha } from "./core.ts";

export interface ExtEvent { id: string; t: string; s: number | string; e: number | string; d?: 1; c?: number }

/** webcal:// → https://, 내부 주소·IP 주소는 막아요 */
export function normalizeCalUrl(raw: string): string | null {
  let u: URL;
  try { u = new URL(String(raw || "").trim().replace(/^webcals?:\/\//i, "https://")); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || /(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(h) ||
    /supabase\.(co|in|net)$/.test(h)) return null;
  return u.href.length <= 1000 ? u.href : null;
}

async function readCapped(r: Response, max = 3_000_000) {
  const rd = r.body!.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    n += value.length;
    if (n > max) { await rd.cancel(); throw new Error("캘린더가 너무 커요 (3MB 초과)"); }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let i = 0;
  for (const p of parts) { all.set(p, i); i += p.length; }
  return new TextDecoder().decode(all);
}

function toTs(t: any): number {
  const tzid = t.zone?.tzid;
  if (tzid === "UTC" || (tzid && tzid !== "floating" && ICAL.TimezoneService.has(tzid))) return t.toUnixTime();
  return kstTs(t.year, t.month, t.day, t.hour, t.minute);   // 시간대 정보가 없으면 한국 시간으로
}
const dateStr = (t: any) => `${t.year}-${String(t.month).padStart(2, "0")}-${String(t.day).padStart(2, "0")}`;

export function expandIcs(text: string, fromTs: number, toTsLimit: number, max = 600): Promise<ExtEvent[]> {
  return (async () => {
    if (!/BEGIN:VCALENDAR/i.test(text)) throw new Error("캘린더(iCal) 주소가 아니에요");
    const comp = new ICAL.Component(ICAL.parse(text));
    for (const tz of comp.getAllSubcomponents("vtimezone")) {
      try { ICAL.TimezoneService.register(tz); } catch { /* 무시 */ }
    }
    const out: ExtEvent[] = [];
    const vevents = comp.getAllSubcomponents("vevent");
    // 반복 일정의 '수정된 회차'는 본 일정이 처리해요
    const masters = vevents.filter((v: any) => !v.hasProperty("recurrence-id"));
    const exceptions = vevents.filter((v: any) => v.hasProperty("recurrence-id"));
    const events = masters.map((v: any) => new ICAL.Event(v));
    for (const ex of exceptions) {
      const uid = ex.getFirstPropertyValue("uid");
      const m = events.find((e: any) => e.uid === uid);
      if (m) { try { m.relateException(ex); } catch { /* 무시 */ } }
    }
    for (const ev of events) {
      if (out.length >= max) break;
      if (String(ev.component.getFirstPropertyValue("status") || "").toUpperCase() === "CANCELLED") continue;
      const title = String(ev.summary || "(제목 없음)").slice(0, 80);
      const push = async (s: any, e: any) => {
        const allDay = !!s.isDate;
        const st = toTs(s), en = e ? toTs(e) : st + (allDay ? 86400 : 3600);
        if (en < fromTs || st > toTsLimit) return;
        out.push(allDay
          ? { id: await sha(ev.uid + dateStr(s), 12), t: title, s: dateStr(s), e: e ? dateStr(e) : dateStr(s), d: 1 }
          : { id: await sha(ev.uid + st, 12), t: title, s: st, e: Math.max(en, st) });
      };
      if (!ev.isRecurring()) { await push(ev.startDate, ev.endDate); continue; }
      const it = ev.iterator();
      let n: any, guard = 0;
      while ((n = it.next()) && guard++ < 3000 && out.length < max) {
        const o = ev.getOccurrenceDetails(n);
        const st = toTs(o.startDate);
        if (st > toTsLimit) break;
        if (String(o.item.component.getFirstPropertyValue("status") || "").toUpperCase() === "CANCELLED") continue;
        await push(o.startDate, o.endDate);
      }
    }
    return out;
  })();
}

export async function fetchCalendar(url: string, fromTs: number, toTsLimit: number): Promise<ExtEvent[]> {
  const u = normalizeCalUrl(url);
  if (!u) throw new Error("https 캘린더 주소만 쓸 수 있어요");
  const r = await fetch(u, { redirect: "follow", signal: AbortSignal.timeout(10_000), headers: { accept: "text/calendar,*/*" } });
  if (r.url && !normalizeCalUrl(r.url)) { await r.body?.cancel(); throw new Error("허용되지 않는 주소로 이동했어요"); }
  if (!r.ok) { await r.body?.cancel(); throw new Error(r.status === 404 ? "주소를 찾을 수 없어요 (404)" : `캘린더를 읽지 못했어요 (${r.status})`); }
  return expandIcs(await readCapped(r), fromTs, toTsLimit);
}
