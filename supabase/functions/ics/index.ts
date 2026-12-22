// GET /functions/v1/ics?k=<개인 구독 키>  → 아이폰·구글 캘린더 구독용 .ics
import { SupabaseDb } from "../_shared/db.ts";
import { buildIcs } from "./build.ts";

const db = new SupabaseDb();
Deno.serve(async (req) => {
  const k = new URL(req.url).searchParams.get("k") || "";
  if (!/^[a-f0-9]{32,64}$/.test(k)) return new Response("not found", { status: 404 });
  const { data: prof } = await db.sb.from("profiles").select("user_id,doc").eq("feed_key", k).maybeSingle();
  if (!prof) return new Response("not found", { status: 404 });
  const uid = (prof as any).user_id;
  const [data, ev, shared] = await Promise.all([
    db.data(uid), db.sb.from("events").select("id,title,start,memo,done").eq("user_id", uid), db.shared("programs"),
  ]);
  const body = buildIcs(data || {}, ev.data || [], shared?.items || [], (prof as any).doc?.marks?.saved || {}, (prof as any).doc?.marks?.applied || {}, (prof as any).doc?.marks?.result || {});
  return new Response(body, { headers: { "content-type": "text/calendar; charset=utf-8", "cache-control": "no-store", "content-disposition": 'inline; filename="e-calendar.ics"' } });
});
