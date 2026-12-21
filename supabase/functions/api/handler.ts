// 앱이 호출하는 기능 (로그인 필수). 일정·설정 읽기/쓰기는 앱이 DB에 직접 해요(행 단위 보안 규칙).
//   link {username,password} / unlink / refresh / test_push / delete_account
import { Cfg, Ecampus, EcampusError, Notifier, seal } from "../_shared/core.ts";
import { vapid } from "../_shared/db.ts";
import { fetchCalendar } from "../_shared/extcal.ts";
import { maskText, otpPieces, otpStructure, portalLogin } from "../_shared/portal.ts";
import { type Db, ensureSecrets } from "../_shared/db.ts";
import { background } from "../checker/handler.ts";

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization, x-client-info, apikey, content-type, x-region",
  "access-control-allow-methods": "POST, OPTIONS",
};
const json = (code: number, body: unknown) =>
  new Response(JSON.stringify(body), { status: code, headers: { ...CORS, "content-type": "application/json; charset=utf-8" } });

export function makeApi(db: Db, opts: {
  baseUrl: string;
  getUser: (jwt: string) => Promise<{ id: string; email?: string } | null>;
  kick: (uid: string) => Promise<unknown>;
}) {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const user = jwt ? await opts.getUser(jwt).catch(() => null) : null;
    if (!user) return json(401, { error: "로그인이 필요해요." });
    const uid = user.id;
    const body = await req.json().catch(() => ({}));
    const c = new Cfg();
    try {
      switch (body.action) {
        case "link": {
          const username = String(body.username || "").trim(), password = String(body.password || "");
          if (!username || !password) return json(400, { error: "eCampus 아이디와 비밀번호를 입력해 주세요." });
          let token: string, info: { userid: number; fullname: string };
          try {
            token = await Ecampus.getToken(c, username, password);   // 비밀번호는 여기서만 쓰고 저장하지 않아요
            info = await new Ecampus(c, token).siteInfo();
          } catch (e) {
            if (e instanceof EcampusError) return json(400, { error: e.message });
            return json(502, { error: "eCampus에 접속하지 못했어요. 잠시 후 다시 시도해 주세요." });
          }
          const key = await ensureSecrets(db, opts.baseUrl);
          await db.saveLink(uid, { username, fullname: info.fullname }, { token_enc: await seal(key, token), moodle_userid: info.userid });
          await db.putState(uid, {});   // 새로 연결하면 첫 확인은 조용히 기록만
          background(Promise.resolve().then(() => opts.kick(uid)));
          return json(200, { ok: true, fullname: info.fullname });
        }
        case "unlink": {
          await db.deleteLink(uid);
          const data = await db.data(uid);
          await db.putData(uid, { updated: Math.floor(Date.now() / 1000), ecampus: "none", new_programs: data.new_programs || [] });
          return json(200, { ok: true });
        }
        case "refresh": {
          const u = await db.user(uid);
          const last = await db.setting(`refresh:${uid}`);
          if (last && Date.now() - +last < 60_000) return json(429, { error: "방금 확인했어요. 1분 뒤에 다시 시도해 주세요." });
          await db.setSetting(`refresh:${uid}`, String(Date.now()));
          if (u) background(Promise.resolve().then(() => opts.kick(uid)));
          return json(202, { ok: true });
        }
        case "push_key": {
          const v = await vapid(db, c.appUrl || "mailto:push@example.com");
          return json(200, { key: v.publicKey });
        }
        case "push_sub": {
          const s = body.sub || {};
          const ok = typeof s.endpoint === "string" && /^https:\/\/[^\s]{10,990}$/.test(s.endpoint) &&
            typeof s.keys?.p256dh === "string" && s.keys.p256dh.length < 200 && typeof s.keys?.auth === "string" && s.keys.auth.length < 100;
          if (!ok) return json(400, { error: "알림 등록 정보가 올바르지 않아요." });
          await db.addSub(uid, { endpoint: s.endpoint, p256dh: s.keys.p256dh, auth: s.keys.auth });
          return json(200, { ok: true });
        }
        case "push_unsub": {
          if (typeof body.endpoint === "string") await db.delSub(body.endpoint, uid);
          return json(200, { ok: true });
        }
        case "test_push": {
          const u = await db.user(uid);
          const subs = u?.subs || [];
          const vk = subs.length ? await vapid(db, c.appUrl || "mailto:push@example.com") : null;
          const nt = new Notifier(c, u?.topic || null, { subs, vapid: vk, gone: (e) => db.delSub(e) });
          const n = await nt.push("✅ 알림 연결 완료", "이제 과제·성적·프로그램 알림을 받을 수 있어요.", "", "white_check_mark");
          return json(200, { ok: n > 0, delivered: n, devices: subs.length, results: nt.results });
        }
        case "portal_start": {
          // 불러올 때마다 아이디·비밀번호를 받아 로그인만 하고 저장하지 않아요. (로그인은 한 번만 시도)
          const username = String(body.username || "").trim(), password = String(body.password || "");
          if (!username || !password || username.length > 40 || password.length > 100) return json(400, { error: "통합아이디와 비밀번호를 입력해 주세요." });
          const hops: any[] = [];
          try {
            const wf = await portalLogin(username, password, (h) => hops.push({ ...h, text: undefined, script: undefined }));
            const last = wf.lastPage || { url: "", html: "" };
            const pieces = await otpPieces(wf, last.html, username).catch((e) => ({ error: String(e).slice(0, 80) }));
            return json(200, { stage: /\/por\/otp/.test(last.url) ? "otp" : "unknown", pieces, structure: otpStructure(last.html, last.url, username), hops: hops.slice(-5).map((h) => JSON.parse(JSON.stringify(h, (_k, v) => typeof v === "string" ? maskText(v, username) : v))) });
          } catch (e) {
            if (e instanceof EcampusError) return json(400, { error: e.message });
            console.log("portal_start:", String(e).slice(0, 200));
            return json(502, { error: "ON국민에 접속하지 못했어요. (" + String((e as Error)?.message || e).slice(0, 60) + ")" });
          }
        }
        case "feed": {
          // 캘린더 구독 키 확인 / 새로 만들기(이전 주소는 더 이상 안 열려요)
          if (body.reset) {
            const k = [...crypto.getRandomValues(new Uint8Array(20))].map((b) => b.toString(16).padStart(2, "0")).join("");
            await db.setFeedKey(uid, k);
          }
          return json(200, { key: await db.feedKey(uid) });
        }
        case "cal_test": {
          try {
            const now = Math.floor(Date.now() / 1000);
            const evs = await fetchCalendar(String(body.url || ""), now - 40 * 86400, now + 200 * 86400);
            return json(200, { ok: true, count: evs.length });
          } catch (e) {
            return json(400, { error: String((e as Error)?.message || e).slice(0, 120) });
          }
        }
        case "delete_account": {
          await db.deleteUser(uid);
          return json(200, { ok: true });
        }
      }
      return json(400, { error: "없는 요청이에요." });
    } catch (e) {
      console.log("api error:", String(e));
      return json(500, { error: "서버 오류가 났어요. 잠시 후 다시 시도해 주세요." });
    }
  };
}
