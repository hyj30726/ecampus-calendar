// 예약 실행 (pg_cron → pg_net). 요청 한 번의 CPU 한도(2초)를 넘지 않게 사람마다 따로 실행해요.
//   {"mode":"setup"}                    배포 직후 1회: 비밀값 생성, 함수 주소 저장
//   {"mode":"dispatch", "brief"?: true} 5분마다 / 아침 8시: 학교 프로그램 갱신 + 사용자별 실행 요청
//   {"mode":"programs"}                 학교 프로그램 수집 (25분에 한 번만 실제 수집)
//   {"mode":"user", "user": uid, "brief"?: true}
import { vapid } from "../_shared/db.ts";
import { Cfg, collectPrograms, Ecampus, htmlToText, Notifier, nowTs, Summarizer, unseal, WebFlow } from "../_shared/core.ts";
import { type Db, ensureSecrets } from "../_shared/db.ts";
import { processUser } from "../_shared/process.ts";
import { PORTAL, portalLogin } from "../_shared/portal.ts";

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
      // 가짜 계정으로 로그인 과정을 끝까지 따라가며 단계만 기록 (실제 계정 정보 없음)
      const hops: any[] = [];
      let result = "";
      try { await Ecampus.webLoginToken(c, "diag_nouser_0000", "diag-not-a-password", (h) => hops.push(h)); result = "token?!"; }
      catch (e) { result = String((e as Error).message); }
      return json(200, { result, hops });
    }

    if (body.mode === "diag3" && okAdmin) {
      // 계정 없이: 앱 연결 서비스 이름 후보 확인 + SSO 오류 화면 원문 일부
      const names = ["moodle_mobile_app", "local_mobile", "coursemos", "local_coursemos", "coursemos_mobile_app", "coursemos_app",
        "ubion", "local_ubion", "ubion_mobile", "ubapp", "local_ubapp", "kookmin", "kmu", "ecampus", "kmu_ecampus", "mobile_app", "moodle_mobile"];
      const svc: Record<string, string> = {};
      await Promise.all(names.map(async (n) => {
        const r = await fetch(`${c.base}/admin/tool/mobile/launch.php?service=${n}&passport=12345&urlscheme=moodlemobile`, { redirect: "manual", headers: { "user-agent": "Mozilla/5.0 (iPhone)" } });
        const t = r.status >= 300 && r.status < 400 ? (r.headers.get("location") || "") : (await r.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
        const err = /(오류|error)[^.]{0,0}/i.test(t) ? (/<p class="errormessage">|errormessage/.test(t) ? "" : "") : "";
        svc[n] = `${r.status} ${t.slice(0, 90)}${err}`;
      }));
      // 공개 설정 전체 (앱 관련)
      const pc = await Ecampus.publicConfig(c);
      let ssoPage = "";
      try {
        const flow = new WebFlow();
        const p0 = await flow.go(`${c.base}/login/index.php`);
        const lt = /name=["']logintoken["'][^>]*value=["']([^"']*)["']/i.exec(p0.html)?.[1] ?? "";
        const res = await flow.go(`${c.base}/magicsso/requestAuth.php`, { method: "POST", referer: `${c.base}/login/index.php`,
          body: new URLSearchParams({ anchor: "", logintoken: lt, loginId: "diag_nouser_0000", loginPwd: "diag-not-a-password" }) });
        ssoPage = res.html.replace(/diag-not-a-password/g, "***").replace(/\s+/g, " ").slice(0, 2500);
      } catch (e) { ssoPage = String(e); }
      return json(200, { publicConfig: pc && { typeoflogin: pc.typeoflogin, launchurl: pc.launchurl, httpswwwroot: pc.httpswwwroot, sitename: pc.sitename, identityproviders: pc.identityproviders, tool_mobile_disabledfeatures: pc.tool_mobile_disabledfeatures, mobilecssurl: pc.mobilecssurl, keys: Object.keys(pc) }, svc, ssoPage });
    }

    if (body.mode === "diag_portal_explore" && okAdmin) {
      // 연결된 사용자로 로그인한 뒤 '구조'만 확인해요 (주소·메뉴 이름·JSON 키). 성적 값이나 이름은 출력하지 않아요.
      const out: any = {};
      const key = await db.setting("token_key");
      for (const uid of await db.users()) {
        const pl = await db.portal(uid);
        if (!pl || pl.status === "invalid" || !key) continue;
        const hops: any[] = [];
        try {
          const wf = await portalLogin(pl.username, await unseal(key, pl.pw_enc), (h) => hops.push({ ...h, text: undefined }));
          out.login = "ok";
          out.hops = hops.slice(-8);
          const home = await wf.go(`${PORTAL}/por/mn`).catch((e) => ({ url: "err " + e, status: 0, html: "" }));
          const h = home.html || "";
          out.home = { url: home.url, status: home.status, len: h.length,
            scripts: [...h.matchAll(/<script[^>]*src=["']([^"']+)["']/gi)].map((m) => m[1]).slice(0, 30),
            urls: [...new Set([...h.matchAll(/["'`](\/?(?:por|restapi|[a-z]+\/restapi)[A-Za-z0-9_\-\/.?=&]*)["'`]/g)].map((m) => m[1]))].slice(0, 80) };
          for (const u of (body.try || [])) {
            const r = await wf.go(new URL(u, PORTAL + "/por/").href).catch((e) => ({ url: "err", status: 0, html: String(e) }));
            const t = r.html || "";
            let shape: any = null;
            try { const j = JSON.parse(t); const keys = (o: any, d = 0): any => Array.isArray(o) ? (o.length ? [keys(o[0], d + 1), `×${o.length}`] : []) : o && typeof o === "object" && d < 4 ? Object.fromEntries(Object.entries(o).slice(0, 40).map(([k, v]) => [k, typeof v === "object" ? keys(v, d + 1) : (/(nm|name|title|menu)/i.test(k) && /성적|학점|평점|학적|메뉴|조회/.test(String(v)) ? String(v).slice(0, 30) : typeof v)])) : typeof o; shape = keys(j); } catch (_) { /* html */ }
            out[u] = { final: r.url.replace(/[?].*$/, ""), status: r.status, len: t.length, shape,
              menu: shape ? null : [...new Set([...t.matchAll(/(?:pgmId|menuId)[=:"' ]+([A-Z]?\d{5,8})[^<]{0,80}?(성적[^<"']{0,20}|학점[^<"']{0,20}|평점[^<"']{0,20})/g)].map((m) => m[1] + " " + m[2]))].slice(0, 30),
              calls: [...new Set([...t.matchAll(/(?:comm|url)\s*[(:]\s*["'`]([^"'`]{4,120})["'`]/g)].map((m) => m[1]))].slice(0, 40),
              words: [...new Set(t.match(/(성적|학점|평점)[가-힣 ]{0,12}/g) || [])].slice(0, 30) };
          }
        } catch (e) { out.login = String((e as Error).message || e).slice(0, 160); out.hops = hops.slice(-8); }
        break;
      }
      return json(200, out);
    }

    if (body.mode === "diag_fetch" && okAdmin) {
      // 공개 페이지 원문 일부 (구조 파악용, 포털 도메인만)
      const out: Record<string, unknown> = {};
      for (const u of (body.urls || []).slice(0, 6)) {
        if (!/^https:\/\/portal\.kookmin\.ac\.kr\//.test(u)) continue;
        try {
          const r = await fetch(u, { headers: { "user-agent": "Mozilla/5.0", "x-requested-with": "XMLHttpRequest" } });
          const t = await r.text();
          out[u] = { status: r.status, len: t.length, body: t.replace(/\s+/g, " ").slice(0, body.max || 12000) };
        } catch (e) { out[u] = String(e); }
      }
      return json(200, out);
    }

    if (body.mode === "diag_portal2" && okAdmin) {
      // 로그인 페이지 안의 스크립트에서 로그인 관련 부분만 (공개 페이지)
      const h = await (await fetch("https://portal.kookmin.ac.kr/por/ln", { headers: { "user-agent": "Mozilla/5.0" } })).text();
      const inl = [...h.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
      const pick: string[] = [];
      for (const js of inl) {
        for (const m of js.matchAll(/[^\n]*(rsa|RSA|login|Login|LOGIN|ajax|url\s*:|\.json|\.do|encrypt|modulus|exponent|pubKey|publicKey|submit|sso|SSO)[^\n]*/g)) pick.push(m[0].trim().slice(0, 220));
      }
      const extra: Record<string, string[]> = {};
      for (const f of ["js/common/common.outside.js?_v=6", "js/natural_js/natural.config.js"]) {
        try {
          const js = await (await fetch("https://portal.kookmin.ac.kr/por/" + f, { headers: { "user-agent": "Mozilla/5.0" } })).text();
          extra[f] = [...js.matchAll(/[^\n;]*(rsa|RSA|login|Login|encrypt|modulus|\.json|restapi|contextPath|sso)[^\n;]*/g)].map((m) => m[0].trim().slice(0, 200)).slice(0, 40);
        } catch (e) { extra[f] = [String(e)]; }
      }
      return json(200, { inlineCount: inl.length, pick: [...new Set(pick)].slice(0, 120), extra });
    }

    if (body.mode === "diag_portal" && okAdmin) {
      // ON국민 포털 구조 파악 (계정 없이, 공개 페이지의 주소·폼·스크립트 이름만)
      const hops: any[] = [];
      const wf = new WebFlow((h) => hops.push(h));
      const urls = body.urls || ["https://portal.kookmin.ac.kr/", "https://portal.kookmin.ac.kr/por/ln", "https://ktis.kookmin.ac.kr/"];
      const out: any = {};
      for (const u of urls) {
        try {
          const r = await wf.go(u, {}, 8);
          const h = r.html || "";
          const scripts = [...h.matchAll(/<script[^>]*src=["']([^"']+)["']/gi)].map((m) => m[1]).slice(0, 25);
          const forms = [...h.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].map((m) => ({
            attrs: m[1].replace(/\s+/g, " ").slice(0, 200), inputs: [...m[2].matchAll(/name=["']([^"']+)["']/gi)].map((x) => x[1]).slice(0, 20) }));
          const paths = [...new Set([...h.matchAll(/["'`](\/[A-Za-z0-9_\-\/.]+(?:\.do|\.jsp|\.json|api\/[A-Za-z0-9_\-\/]+))["'`]/g)].map((m) => m[1]))].slice(0, 60);
          let jsPaths: string[] = [];
          for (const sc of scripts.filter((x) => !/jquery|polyfill|vendor|chunk-vendors/i.test(x)).slice(0, 4)) {
            try {
              const js = await (await fetch(new URL(sc, r.url).href, { headers: { "user-agent": "Mozilla/5.0" } })).text();
              jsPaths.push(...[...js.matchAll(/["'`](\/[A-Za-z0-9_\-\/.]{3,80}(?:\.do|\.json|api\/[A-Za-z0-9_\-\/]+|sso[A-Za-z0-9_\-\/.]*))["'`]/g)].map((m) => m[1]));
            } catch (_) { /* */ }
          }
          jsPaths = [...new Set(jsPaths)].filter((x) => /sung|grade|scor|sj|login|sso|auth|api/i.test(x)).slice(0, 80);
          out[u] = { final: r.url, status: r.status, title: /<title>([^<]*)/i.exec(h)?.[1], len: h.length, scripts, forms, paths, jsPaths, text: htmlToText(h).slice(0, 300) };
        } catch (e) { out[u] = { error: String(e).slice(0, 200) }; }
      }
      return json(200, { hops: hops.slice(0, 30), out });
    }

    if (body.mode === "diag_push" && okAdmin) {
      // 사용자별 알림 등록 상태와 실제 발송 결과 (개인정보 없이 개수·상태만)
      const out: any[] = [];
      for (const uid of await db.users()) {
        const u = await db.user(uid);
        const subs = u?.subs || [];
        const row: any = { user: uid.slice(0, 4), linked: u?.link?.status || "none", devices: subs.map((s) => new URL(s.endpoint).host) };
        if (subs.length && body.send) {
          const vk = await vapid(db, c.appUrl || "mailto:push@example.com");
          const nt = new Notifier(c, null, { subs, vapid: vk, gone: (e: string) => db.delSub(e) });
          await nt.push("🔔 e-캠린더 알림 확인", "이 알림이 보이면 알림 설정이 끝난 거예요.");
          row.send = nt.results;
        }
        out.push(row);
      }
      return json(200, { vapidSubject: c.appUrl, users: out });
    }

    if (body.mode === "diag_ntfy" && okAdmin) {
      // 무작위 테스트 토픽으로 보내고 다시 읽어 와서 서버→ntfy 경로가 되는지 확인
      const topic = "kmu-diag-" + crypto.randomUUID().slice(0, 12);
      const send = await fetch(c.ntfy, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ topic, title: "diag", message: "ping" }) });
      const sendTxt = (await send.text()).slice(0, 200);
      const poll = await fetch(`${c.ntfy}/${topic}/json?poll=1`);
      const pollTxt = (await poll.text()).slice(0, 300);
      const users = await db.users();
      const topics = await Promise.all(users.map(async (u) => { const r = await db.user(u); return r?.topic ? r.topic.slice(0, 7) + "…(" + r.topic.length + ")" : null; }));
      return json(200, { ntfy: c.ntfy, sendStatus: send.status, sendTxt, pollStatus: poll.status, received: pollTxt.includes("ping"), users: users.length, topicShapes: topics });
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
