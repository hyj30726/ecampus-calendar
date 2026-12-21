// 예약 실행 (pg_cron → pg_net). 요청 한 번의 CPU 한도(2초)를 넘지 않게 사람마다 따로 실행해요.
//   {"mode":"setup"}                    배포 직후 1회: 비밀값 생성, 함수 주소 저장
//   {"mode":"dispatch", "brief"?: true} 5분마다 / 아침 8시: 학교 프로그램 갱신 + 사용자별 실행 요청
//   {"mode":"programs"}                 학교 프로그램 수집 (25분에 한 번만 실제 수집)
//   {"mode":"user", "user": uid, "brief"?: true}
import { Cfg, collectPrograms, htmlToText, nowTs, Summarizer } from "../_shared/core.ts";
import { type Db, ensureSecrets } from "../_shared/db.ts";
import { processUser } from "../_shared/process.ts";

const json = (code: number, body: unknown) =>
  new Response(JSON.stringify(body), { status: code, headers: { "content-type": "application/json" } });

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;
export const background = (p: Promise<unknown>) => {
  const safe = p.catch((e) => console.log("background error:", String(e)));
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(safe); else return safe;
};

async function loadCache(db: Db) { return (await db.shared("cache")) || {}; }
async function saveCache(db: Db, sm: Summarizer) {
  if (!sm.dirty) return;
  const latest = (await db.shared("cache")) || {};
  await db.putShared("cache", { ...latest, ...sm.cache });
}

export function makeChecker(db: Db, opts: { baseUrl: string; serviceKey: string; setupToken?: string; selfFetch?: typeof fetch }) {
  const call = opts.selfFetch ?? fetch;
  return async (req: Request): Promise<Response> => {
    const body = await req.json().catch(() => ({}));
    const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const secret = await db.setting("cron_secret");
    const okCron = !!secret && req.headers.get("x-cron-secret") === secret;
    const okAdmin = (!!opts.serviceKey && bearer === opts.serviceKey) ||
      (!!opts.setupToken && opts.setupToken.length >= 32 && req.headers.get("x-setup-token") === opts.setupToken);
    if (body.mode === "setup") {
      if (!okAdmin) return json(401, { error: "unauthorized" });
      await ensureSecrets(db, opts.baseUrl);
      return json(200, { ok: true });
    }
    if (!okCron && !okAdmin) return json(401, { error: "unauthorized" });
    const c = new Cfg();
    const tokenKey = await ensureSecrets(db, opts.baseUrl);
    const cronSecret = (await db.setting("cron_secret"))!;
    const self = (payload: unknown) => call(`${opts.baseUrl}/functions/v1/checker`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cron-secret": cronSecret, "x-region": "ap-northeast-2" },
      body: JSON.stringify(payload),
    }).then(async (r) => { const t = await r.text(); return `${r.status} ${t.slice(0, 120)}`; });

    if (body.mode === "dispatch") {
      const work = (async () => {
        const out: Record<string, string> = {};
        if (!body.brief) out.programs = await self({ mode: "programs" });
        const users = await db.users();
        for (let i = 0; i < users.length; i += 6) {
          const chunk = users.slice(i, i + 6);
          const rs = await Promise.all(chunk.map((u) => self({ mode: "user", user: u, brief: !!body.brief }).catch((e) => `err ${e}`)));
          chunk.forEach((u, j) => (out[u.slice(0, 8)] = rs[j]));
        }
        console.log("dispatch", JSON.stringify(out));
        return out;
      })();
      const bg = background(work);
      if (bg) return json(200, { ok: true, results: await bg });   // 테스트 환경: 끝날 때까지 기다림
      return json(202, { ok: true });
    }

    if (body.mode === "diag" && okAdmin) {
      // eCampus 로그인 화면 구조 확인용 (계정 정보 없이 공개 페이지만 읽어요)
      const out: any = {};
      for (const path of ["/login/index.php", "/"]) {
        try {
          const r = await fetch(`${c.base}${path}`, { redirect: "manual", headers: { "user-agent": "Mozilla/5.0 (iPhone)" } });
          const html = await r.text();
          const forms = [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].map((m) => ({
            attrs: m[1].replace(/\s+/g, " ").trim().slice(0, 300),
            inputs: [...m[2].matchAll(/<input\b([^>]*)>/gi)].map((i) => {
              const a = i[1];
              const g = (k: string) => (new RegExp(`${k}\\s*=\\s*["']([^"']*)["']`, "i").exec(a) || [])[1];
              return { name: g("name"), type: g("type"), id: g("id"), value: (g("value") || "").slice(0, 40) };
            }),
          }));
          const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
            .filter((t) => /login|sso|portal|submit|action|chk|separate|별도/i.test(t)).map((t) => t.replace(/\s+/g, " ").slice(0, 1500));
          const srcs = [...html.matchAll(/<script\b[^>]*src=["']([^"']+)["']/gi)].map((m) => m[1]).filter((u) => !/jquery|moodle|yui|require/i.test(u));
          out[path] = { status: r.status, location: r.headers.get("location"), forms, scripts: scripts.slice(0, 6), srcs: srcs.slice(0, 10) };
        } catch (e) { out[path] = { error: String(e) }; }
      }
      return json(200, out);
    }

    if (body.mode === "diag2" && okAdmin) {
      // 가짜 계정으로 로그인 과정을 따라가며 단계별 응답 구조만 기록 (실제 계정 정보 없음)
      const hops: any[] = [];
      const jar = new Map<string, string>();
      const keep = (r: Response) => { for (const sc of r.headers.getSetCookie()) { const kv = sc.split(";")[0]; const i = kv.indexOf("="); if (i > 0) jar.set(kv.slice(0, i), kv.slice(i + 1)); } };
      const ck = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
      const brief = (html: string) => ({
        forms: [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].map((m) => m[1].replace(/\s+/g, " ").slice(0, 200) + " | inputs: " +
          [...m[2].matchAll(/<input\b[^>]*name=["']([^"']+)["'][^>]*>/gi)].map((i) => i[1]).join(",")),
        scripts: [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1].replace(/\s+/g, " "))
          .filter((t) => /location|submit|login|sso|encrypt|rsa|crypt|alert/i.test(t) && !/M\.cfg|videojs/.test(t)).map((t) => t.slice(0, 700)).slice(0, 4),
        text: htmlToText(html).slice(0, 300),
      });
      const r0 = await fetch(`${c.base}/login/index.php`, { headers: { "user-agent": "Mozilla/5.0 (iPhone)" } });
      keep(r0);
      const h0 = await r0.text();
      const lt = /name=["']logintoken["'][^>]*value=["']([^"']*)["']/i.exec(h0)?.[1] ?? "";
      const loginScript = [...h0.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).find((t) => /form-login|loginbutton|submitHandler/.test(t)) || "";
      const at = loginScript.indexOf("form-login");
      hops.push({ step: "login-page-script", script: loginScript.replace(/\s+/g, " ").slice(Math.max(0, at - 100), at + 2500) });
      let url = `${c.base}/magicsso/requestAuth.php`;
      let init: RequestInit = { method: "POST", body: new URLSearchParams({ anchor: "", logintoken: lt, loginId: "diag_nouser_0000", loginPwd: "diag-not-a-password" }),
        headers: { "content-type": "application/x-www-form-urlencoded", referer: `${c.base}/login/index.php` } };
      for (let i = 0; i < 8; i++) {
        const r = await fetch(url, { ...init, redirect: "manual", headers: { "user-agent": "Mozilla/5.0 (iPhone)", ...(init.headers || {}), cookie: ck() } });
        keep(r);
        const loc = r.headers.get("location");
        const html = r.status >= 300 && r.status < 400 ? "" : await r.text();
        hops.push({ step: i, url: url.replace(/[?].*$/, "?…"), status: r.status, location: loc, cookies: [...jar.keys()], ...(html ? brief(html) : {}) });
        if (!loc) break;
        url = new URL(loc, url).toString(); init = {};
      }
      return json(200, { hops });
    }

    if (body.mode === "programs") {
      const cur = (await db.shared("programs")) || { updated: 0, items: [], ids: [] };
      if (nowTs() - (cur.updated || 0) < 25 * 60 && !body.force) return json(200, { ok: true, skipped: true, count: cur.items.length });
      const cache = await loadCache(db);
      const sm = new Summarizer(c, cache);
      const items = await collectPrograms(c, sm, cache);
      const old = new Set<string>(cur.ids || []);
      for (const p of items) p.new = !old.has(p.id);
      await db.putShared("programs", { updated: nowTs(), items, ids: [...new Set([...old, ...items.map((p) => p.id)])].slice(-3000) });
      sm.dirty = true;
      await saveCache(db, sm);
      return json(200, { ok: true, count: items.length });
    }

    if (body.mode === "user" && typeof body.user === "string") {
      const programs = ((await db.shared("programs")) || {}).items || [];
      const sm = new Summarizer(c, await loadCache(db));
      const r = await processUser(db, c, sm, body.user, programs, !!body.brief, tokenKey);
      await saveCache(db, sm);
      return json(200, { ok: true, result: r });
    }
    return json(400, { error: "unknown mode" });
  };
}
