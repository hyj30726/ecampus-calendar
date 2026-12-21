// 앱이 호출하는 기능 (로그인 필수). 일정·설정 읽기/쓰기는 앱이 DB에 직접 해요(행 단위 보안 규칙).
//   link {username,password} / unlink / refresh / test_push / delete_account
import { Cfg, Ecampus, EcampusError, Notifier, seal } from "../_shared/core.ts";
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
        case "test_push": {
          const u = await db.user(uid);
          await new Notifier(c, u?.topic || null).push("✅ 알림 연결 완료", "이제 과제·성적·프로그램 알림을 받을 수 있어요.", "", "white_check_mark");
          return json(200, { ok: true });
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
