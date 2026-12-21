// ON국민 포털 로그인 (통합아이디) — 학교 로그인 화면과 같은 방식(RSA 암호화 → SSO)으로 접속해요.
import { EcampusError, htmlToText, WebFlow } from "./core.ts";

export const PORTAL = "https://portal.kookmin.ac.kr";

const bitLen = (n: bigint) => n.toString(2).length;
function modPow(b: bigint, e: bigint, m: bigint) {
  let r = 1n;
  b %= m;
  while (e > 0n) { if (e & 1n) r = (r * b) % m; e >>= 1n; b = (b * b) % m; }
  return r;
}
/** jsbn RSAKey.encrypt 와 같은 결과 (PKCS#1 v1.5, 16진수) */
export function rsaEncryptHex(text: string, modHex: string, expHex: string): string {
  const n = BigInt("0x" + modHex), e = BigInt("0x" + expHex);
  const k = (bitLen(n) + 7) >> 3;
  const m = new TextEncoder().encode(text);
  if (m.length > k - 11) throw new Error("message too long");
  const ps = new Uint8Array(k - 3 - m.length);
  for (let i = 0; i < ps.length; i++) { let b = 0; while (!b) b = crypto.getRandomValues(new Uint8Array(1))[0]; ps[i] = b; }
  const em = new Uint8Array(k);
  em[1] = 2; em.set(ps, 2); em.set(m, 3 + ps.length);
  const c = modPow(BigInt("0x" + [...em].map((x) => x.toString(16).padStart(2, "0")).join("")), e, n);
  const h = c.toString(16);
  return h.length & 1 ? "0" + h : h;
}

const inputVal = (html: string, id: string) =>
  new RegExp(`<input[^>]*(?:id|name)=["']${id}["'][^>]*value=["']([^"']*)["']`, "i").exec(html)?.[1] ??
  new RegExp(`<input[^>]*value=["']([^"']*)["'][^>]*(?:id|name)=["']${id}["']`, "i").exec(html)?.[1] ?? "";

export function jsRedirect(html: string, base: string): string | null {
  const m = /(?:location\.href|location|window\.location|top\.location|document\.location)(?:\.href)?\s*=\s*["']([^"']+)["']/.exec(html) ||
    /location\.replace\(\s*["']([^"']+)["']\s*\)/.exec(html) ||
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]+url=([^"'>\s]+)/i.exec(html);
  if (!m) return null;
  try { const u = new URL(m[1], base); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; }
}

/** 로그인 뒤 포털 화면들을 돌며 '구조'만 모아요 (주소, 메뉴 이름, 호출 경로, JSON 키). 값·이름은 담지 않아요. */
export async function portalStructure(wf: WebFlow, extra: string[] = []) {
  const out: any = { pages: {} };
  const seen = new Set<string>();
  const shape = (o: any, d = 0): any => Array.isArray(o) ? (o.length ? [shape(o[0], d + 1), `×${o.length}`] : [])
    : o && typeof o === "object" && d < 4 ? Object.fromEntries(Object.entries(o).slice(0, 40).map(([k, v]) => [k, v && typeof v === "object" ? shape(v, d + 1) : typeof v])) : typeof o;
  const look = async (u: string) => {
    const url = new URL(u, PORTAL + "/por/").href;
    if (seen.has(url) || seen.size > 14) return;
    seen.add(url);
    const r = await wf.go(url).catch((e) => ({ url: "err", status: 0, html: String(e).slice(0, 80) }));
    const t = r.html || "";
    let json: any = null;
    try { json = shape(JSON.parse(t)); } catch (_) { /* html */ }
    const menus: string[] = [];
    for (const m of t.matchAll(/([A-Z]\d{6})["'\s,:]{1,6}[^<>"']{0,60}?["']?((?:[가-힣]+\s?){0,3}(?:성적|학점|평점)(?:\s?[가-힣]+){0,3})/g)) menus.push(`${m[1]} ${m[2]}`);
    for (const m of t.matchAll(/((?:[가-힣]+\s?){0,3}(?:성적|학점|평점)(?:\s?[가-힣]+){0,3})[^<>]{0,80}?pgmId[=:"' ]+([A-Z]?\d{5,8})/g)) menus.push(`${m[2]} ${m[1]}`);
    out.pages[url.replace(/[?].*$/, "") + (url.includes("pgmId=") ? "?pgmId=" + /pgmId=([A-Z0-9]+)/.exec(url)![1] : "")] = {
      final: r.url.replace(/[?].*$/, ""), status: r.status, len: t.length, json,
      title: /<title>([^<]{0,60})/i.exec(t)?.[1],
      scripts: [...t.matchAll(/<script[^>]*src=["']([^"']+)["']/gi)].map((m) => m[1].replace(/[?].*$/, "")).filter((x) => !/jquery|swiper|rsa\/|natural_js\/lib/.test(x)).slice(0, 15),
      calls: [...new Set([...t.matchAll(/(?:comm|url|ajax|href)\s*[(:=]\s*["'`]((?:\/|[a-z]+\/)[^"'`\s]{3,100})["'`]/g)].map((m) => m[1].replace(/[?].*$/, "")))].slice(0, 40),
      menus: [...new Set(menus)].slice(0, 30),
      words: [...new Set(t.match(/(?:성적|학점|평점|학기)[가-힣]{0,8}/g) || [])].slice(0, 25),
    };
    return t;
  };
  const home = await look(`${PORTAL}/por/mn`);
  for (const p of ["/por/", ...extra]) await look(p);
  // 첫 화면의 메뉴 스크립트·REST 경로 중 메뉴로 보이는 것 한두 개
  const firstCalls = Object.values(out.pages).flatMap((p: any) => p.calls).filter((c: string) => /menu|mn|restapi/i.test(c)).slice(0, 4);
  for (const c of firstCalls) await look(c);
  out.homeHasLogin = /p-userln0101|rsaPublicKey/.test(home || "");
  return out;
}

const SSO_CODES: Record<string, string> = {
  "8885": "아이디 또는 비밀번호가 맞지 않아요.", "8884": "로그인 정보가 올바르지 않아요.",
  "8886": "계정이 잠겼어요. ON국민에서 비밀번호 찾기로 다시 설정해 주세요.", "8887": "비밀번호가 만료됐어요. ON국민에서 새 비밀번호를 만들어 주세요.",
  "8888": "로그인 세션이 만료됐어요. 다시 시도해 주세요.",
};

/** 로그인에 성공하면 쿠키가 담긴 WebFlow 를 돌려줘요. 실패하면 EcampusError (code: portal-…) */
export async function portalLogin(username: string, password: string, trace?: (h: any) => void): Promise<WebFlow> {
  const wf = new WebFlow(trace);
  const ln = await wf.go(`${PORTAL}/por/ln`);
  const frag = await wf.go(`${PORTAL}/por/pg?pgmId=P002427`, { referer: `${PORTAL}/por/ln` }).catch(() => ({ html: "" }));
  const all = ln.html + (frag as any).html;
  const hash = inputVal(all, "rsaHashKey"), mod = inputVal(all, "rsaPublicKeyModulus"), exp = inputVal(all, "rsaPublicKeyExponent");
  const body = new URLSearchParams();
  if (hash && mod && exp) { body.set("encLoginId", username); body.set("encPswd", rsaEncryptHex(password, mod, exp)); }
  else { body.set("loginId", username); body.set("pswd", password); }
  trace?.({ step: "portal-form", rsa: !!(hash && mod && exp) });
  let r = await wf.go(`${PORTAL}/por/sso/CreateRequestAuth.jsp`, { method: "POST", body, referer: `${PORTAL}/por/ln` }, 16);
  // 확인용: 마지막 응답 페이지가 하는 일 (스크립트 속 긴 값·아이디는 가림)
  const scripts = [...r.html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join("\n")
    .split(username).join("[ID]").replace(/(["'])([^"'\n]{25,})\1/g, (_m, q, v) => /^(\/|https?:)/.test(v) && v.length < 120 ? q + v.replace(/[?].*$/, "?…") + q : q + "…" + q)
    .replace(/\s+/g, " ").slice(0, 1500);
  trace?.({ step: "sso-response", url: r.url.replace(/[?].*$/, ""), cookies: wf.cookieLog.slice(-14), forms: [...r.html.matchAll(/<form\b([^>]*)>/gi)].map((m) => m[1].replace(/\s+/g, " ").slice(0, 150)), script: scripts });
  // SSO 응답 페이지는 스크립트로 숨은 폼을 만들어 /por/lgin 에 보내요 (브라우저와 똑같이 재현)
  const act = /var\s+action\s*=\s*["']([^"']+)["']/.exec(r.html)?.[1];
  const prm = /var\s+params\s*=\s*["']([^"']*)["']\s*\.split\(\s*['"]&['"]\s*\)/.exec(r.html)?.[1];
  if (act && prm != null) {
    const target = new URL(act.replace(/^http:/, "https:"), r.url).href;
    const fb = new URLSearchParams();
    for (const pair of prm.split("&")) { const t = pair.split("="); if (t[0]) fb.append(t[0], t[1] ?? ""); }
    trace?.({ step: "por-lgin", to: target.replace(/[?].*$/, ""), fields: [...fb.keys()] });
    r = await wf.go(target, { method: "POST", body: fb, referer: r.url });
    trace?.({ step: "after-lgin", url: r.url.replace(/[?].*$/, ""), title: /<title>([^<]{0,60})/i.exec(r.html)?.[1] });
  }
  // 그 밖의 스크립트 이동 (location.href / replace / meta refresh)
  for (let k = 0; k < 3; k++) {
    const js = jsRedirect(r.html, r.url);
    if (!js || js === r.url) break;
    trace?.({ step: "js-redirect", to: js.replace(/[?].*$/, "") });
    r = await wf.go(js, { referer: r.url });
  }
  const code = /var\s+code\s*=\s*["'](\d{4})["']/.exec(r.html)?.[1];
  if (code) throw new EcampusError(`${SSO_CODES[code] || "로그인에 실패했어요."} (코드: portal-sso-${code})`);
  if (/\/por\/ln$/.test(r.url) || /p-userln0101|loginFormEnc/.test(r.html)) {
    const msg = wf.lastAlert || htmlToText(r.html).slice(0, 80);
    throw new EcampusError(`ON국민 로그인에 실패했어요. 아이디·비밀번호를 확인해 주세요. (코드: portal-invalid${msg ? ": " + msg.slice(0, 40) : ""})`);
  }
  wf.lastPage = { url: r.url, html: r.html };
  return wf;
}

// ── OTP 화면 구조 (전화번호·이메일·숫자·아이디는 가림)
export function maskText(t: string, username = "") {
  let x = username ? t.split(username).join("[ID]") : t;
  return x.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "[이메일]")
    .replace(/01\d[-\s.]?[\d*]{3,4}[-\s.]?[\d*]{4}/g, "[전화번호]")
    .replace(/(?<![A-Za-z_\d])\d{3,}/g, (d) => "#".repeat(Math.min(d.length, 4)));   // P002427 같은 화면 번호는 남김
}
export function otpStructure(html: string, url: string, username: string) {
  const m = (s: string) => maskText(s, username);
  const scripts = [...html.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/gi)].map((x) => x[1]).join("\n");
  return {
    url: url.replace(/[?].*$/, ""),
    title: /<title>([^<]{0,60})/i.exec(html)?.[1],
    forms: [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].map((f) => ({
      attrs: m(f[1].replace(/\s+/g, " ")).slice(0, 160),
      inputs: [...f[2].matchAll(/<(input|select|textarea)\b([^>]*)>/gi)].map((i) => {
        const a = i[2]; const g = (k: string) => new RegExp(`${k}=["']([^"']*)["']`, "i").exec(a)?.[1];
        return `${i[1]} name=${g("name") || g("id") || "?"} type=${g("type") || ""}`;
      }).slice(0, 20),
    })),
    buttons: [...new Set([...html.matchAll(/<(?:button|a)\b[^>]*>([^<]{1,30})<\/(?:button|a)>/gi)].map((b) => m(b[1].trim())).filter(Boolean))].slice(0, 30),
    labels: [...new Set([...html.matchAll(/>([^<>{}]{2,40})</g)].map((b) => m(b[1].trim())).filter((x) => /[가-힣]/.test(x)))].slice(0, 50),
    calls: [...new Set([...scripts.matchAll(/(?:url|comm|action|href|location(?:\.href)?)\s*[(:=]\s*["'`]([^"'`\s]{3,100})["'`]/g)].map((c) => c[1].replace(/[?].*$/, "")))].slice(0, 40),
    script: m(scripts.replace(/(["'])([^"'\n]{60,})\1/g, "$1…$1").replace(/\/\/[^\n]*\n/g, "\n").replace(/\s+/g, " ")).slice(0, 5000),
  };
}

/** OTP 화면이 불러오는 조각 화면(pgmId)들까지 열어서 구조를 모아요 */
export async function otpPieces(wf: WebFlow, html: string, username: string) {
  const ids = [...new Set([...html.matchAll(/pgmId=(P\d{4,8})/g)].map((m) => m[1]))].filter((x) => x !== "P002427" && x !== "P002428").slice(0, 4);
  const out: Record<string, unknown> = {};
  for (const id of ids) {
    const r = await wf.go(`${PORTAL}/por/pg?pgmId=${id}`, { referer: `${PORTAL}/por/otp` }).catch((e) => ({ url: "err", status: 0, html: String(e).slice(0, 80) }));
    out[id] = otpStructure(r.html || "", r.url, username);
  }
  return out;
}

// ── OTP 단계
const OTP_PGM = "P000888";
function fieldsOf(html: string) {
  const f: Record<string, string> = {};
  for (const m of html.matchAll(/<input\b([^>]*)>/gi)) {
    const a = m[1], g = (k: string) => new RegExp(`\\b${k}=["']([^"']*)["']`, "i").exec(a)?.[1];
    const name = g("name") || g("id");
    if (name) f[name] = g("value") ?? "";
  }
  return f;
}
/** 로그인 후 OTP 화면까지. OTP가 이미 발송됐는지 확인하고, 아니면 발송을 요청해요. */
export async function otpBegin(wf: WebFlow, resendDual = false) {
  const piece = await wf.go(`${PORTAL}/por/pg?pgmId=${OTP_PGM}`, { referer: `${PORTAL}/por/otp` });
  const fields = fieldsOf(piece.html);
  const channel = /'0?(\d{2})'\s*==\s*'00'/.test(piece.html) ? "앱·메일" : "";
  let key = fields.postPorOtpKey || "";
  let sent = !!key;
  if (!key || resendDual) {
    const payload: Record<string, string> = { ...fields, postPorOtpVal: "", postPorOtpKey: "", curOtpSendMode: resendDual ? "1" : "0" };
    const r = await wf.ajax(`${PORTAL}/por/sendOtpNumberByPush`, payload, `${PORTAL}/por/otp`);
    const d = r.json;
    key = (d && typeof d === "object" ? (d.porOtpKey || d.data?.porOtpKey) : (typeof d === "string" ? d : "")) || (r.text.length < 200 && !/</.test(r.text) ? r.text.replace(/"/g, "") : "");
    sent = r.status < 300;
  }
  return { fields: { ...fields, postPorOtpKey: key }, sent, channel };
}
/** OTP 번호 확인. 성공하면 true */
export async function otpFinish(wf: WebFlow, fields: Record<string, string>, code: string) {
  const payload = { ...fields, postPorOtpVal: code };
  let r = await wf.ajax(`${PORTAL}/por/otpAuth?pgmId=${OTP_PGM}`, payload, `${PORTAL}/por/otp`);
  if (r.status === 415 || r.status === 400) r = await wf.ajax(`${PORTAL}/por/otpAuth?pgmId=${OTP_PGM}`, payload, `${PORTAL}/por/otp`, true);
  const mn = await wf.go(`${PORTAL}/por/mn`);
  const ok = !/\/por\/(ln|otp)/.test(mn.url);
  const msg = (r.json && (r.json.message || r.json.msg || r.json.error)) || (r.text.length < 300 ? r.text : "");
  return { ok, status: r.status, message: typeof msg === "string" ? maskText(msg) : "", home: mn };
}

/** 로그인 상태에서 성적 메뉴와 성적 데이터 주소를 자동으로 찾아요. 메뉴 이름·주소·JSON 키만 돌려줘요(값은 X). */
export async function findGradePages(wf: WebFlow) {
  const out: any = { endpoints: [], menuCalls: {}, gradeMenus: [], gradePages: {} };
  const getText = async (u: string) => (await wf.go(new URL(u, PORTAL + "/por/").href).catch(() => ({ html: "" } as any))).html || "";
  const shape = (o: any, d = 0): any => Array.isArray(o) ? (o.length ? [shape(o[0], d + 1), `×${o.length}`] : [])
    : o && typeof o === "object" && d < 5 ? Object.fromEntries(Object.entries(o).slice(0, 50).map(([k, v]) => [k, v && typeof v === "object" ? shape(v, d + 1) : typeof v])) : typeof o;
  // 1) 공통 스크립트·메인 화면에서 호출 주소 모으기
  const srcs = [await getText("/por/mn"), await getText("/por/js/common/common.inside.js"), await getText("/por/js/common/common.aop.js")];
  const eps = new Set<string>();
  for (const t of srcs) for (const m of t.matchAll(/["'`]((?:\/por\/|\/)?[A-Za-z0-9_\-\/]+\.(?:json|do))["'`]/g)) eps.add(m[1]);
  out.endpoints = [...eps].slice(0, 60);
  // 2) 메뉴처럼 보이는 주소를 불러 '성적' 들어간 메뉴 찾기
  const menuEps = [...eps].filter((e) => /menu|mnu|Mnu|Menu|pgm|Pgm|MyMn|myMn/i.test(e)).slice(0, 6);
  const found: any[] = [];
  const walk = (o: any) => {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (!o || typeof o !== "object") return;
    const vals = Object.entries(o).filter(([, v]) => typeof v === "string") as [string, string][];
    const hit = vals.find(([, v]) => /성적|학점|평점/.test(v) && v.length < 40);
    if (hit) found.push(Object.fromEntries(vals.filter(([k, v]) => v === hit[1] || /^P\d{4,8}$/.test(v) || /^\/?[a-z]+\/[A-Za-z0-9_\/.?=&-]+$/.test(v) || /pgm|url|path|link/i.test(k)).map(([k, v]) => [k, v.slice(0, 80)])));
    Object.values(o).forEach((v) => v && typeof v === "object" && walk(v));
  };
  for (const e of menuEps) {
    const url = new URL(e, PORTAL + "/por/").href;
    let r = await wf.ajax(url, {}, `${PORTAL}/por/mn`).catch(() => null);
    if (r && !r.json && r.status < 400) r = await wf.ajax(url, {}, `${PORTAL}/por/mn`, true).catch(() => r);
    out.menuCalls[e] = r ? { status: r.status, json: !!r.json, shape: r.json ? shape(r.json) : null } : "err";
    if (r?.json) walk(r.json);
  }
  // 2-1) 포틀릿(메인 위젯) 목록도 확인
  for (const e of ["getUserPortletList.json", "getBasePortletList.json"]) {
    const url = new URL("main/MainPtCtr/" + e, PORTAL + "/por/").href;
    const r = await wf.ajax(url, {}, `${PORTAL}/por/mn`).catch(() => null);
    out.menuCalls[e] = r ? { status: r.status, shape: r.json ? shape(r.json) : `text ${r.text.length}` } : "err";
    if (r?.json) walk(r.json);
  }
  // 2-2) 메뉴를 어떻게 불러오는지: 메인 화면·공통 스크립트에서 menu/pgmId 주변 코드
  const more = [await getText("/por/js/natural_js/natural.config.js"), await getText("/por/js/natural_js/natural.code.js")];
  const snips: string[] = [];
  [...srcs, ...more].forEach((t, i) => {
    for (const m of t.matchAll(/[^\n;{}]{0,90}(?:menu|Menu|MENU|gnb|lnb|pgmId|mnuId|getMn|MnCtr|MenuCtr)[^\n;{}]{0,110}/g)) snips.push(`${i}: ${m[0].replace(/\s+/g, " ").trim()}`);
  });
  out.menuCode = [...new Set(snips)].slice(0, 70).map((x) => maskText(x));
  for (const m of [...srcs, ...more].join("\n").matchAll(/["'`]((?:\/por\/|\/)?[A-Za-z0-9_\-\/]*(?:Mn|Menu|menu|Mnu)[A-Za-z0-9_\-\/]*\.(?:json|do))["'`]/g)) eps.add(m[1]);
  for (const e of [...eps].filter((e) => /Mn|Menu|menu|Mnu/.test(e) && !(e in out.menuCalls)).slice(0, 6)) {
    const r = await wf.ajax(new URL(e, PORTAL + "/por/").href, {}, `${PORTAL}/por/mn`).catch(() => null);
    out.menuCalls[e] = r ? { status: r.status, shape: r.json ? shape(r.json) : `text ${r.text.length}` } : "err";
    if (r?.json) walk(r.json);
  }
  out.mainIds = [...new Set([...srcs[0].matchAll(/(?:id|class)=["']([^"']*(?:menu|gnb|lnb|nav|mn)[^"']*)["']/gi)].map((m) => m[1]))].slice(0, 30);
  out.gradeMenus = found.slice(0, 40);
  // 3) 성적 메뉴 화면을 열어 데이터 호출 주소·입력 이름 확인
  const pgms = [...new Set(found.flatMap((f) => Object.values(f).filter((v: any) => /^P\d{4,8}$/.test(v))))].slice(0, 5) as string[];
  for (const id of pgms) {
    const t = await getText(`/por/pg?pgmId=${id}`);
    const calls = [...new Set([...t.matchAll(/comm\(\s*["'`]([^"'`]{3,120})["'`]/g)].map((m) => m[1]))].slice(0, 12);
    const page: any = { len: t.length, calls, inputs: [...new Set([...t.matchAll(/<(?:input|select)\b[^>]*(?:name|id)=["']([^"']+)["']/gi)].map((m) => m[1]))].slice(0, 30),
      cols: [...new Set([...t.matchAll(/(?:data-(?:key|column|id)|id)=["']([A-Za-z][A-Za-z0-9_]{2,30})["'][^>]*>\s*([가-힣 ()/]{2,15})\s*</g)].map((m) => `${m[1]}=${m[2].trim()}`))].slice(0, 40),
      headers: [...new Set([...t.matchAll(/<th\b[^>]*>\s*([^<]{1,20})\s*</g)].map((m) => m[1].trim()))].slice(0, 40), data: {} };
    // 4) 데이터 주소를 빈 조건으로 한 번씩 불러 JSON 키만
    for (const c of calls.slice(0, 5)) {
      const url = new URL(c, PORTAL + "/por/").href;
      const r = await wf.ajax(url, {}, `${PORTAL}/por/mn`).catch(() => null);
      page.data[c] = r ? { status: r.status, shape: r.json ? shape(r.json) : (r.text.length < 200 ? maskText(r.text) : `html ${r.text.length}`) } : "err";
    }
    out.gradePages[id] = page;
  }
  return out;
}

/** 학사 시스템(kep, 넥사크로)의 성적 화면 구조: 로그인 이동 경로, 불러오는 파일, 데이터 호출 주소 (값은 X) */
export async function exploreKep(wf: WebFlow, menuId = "M102948") {
  const out: any = { hops: [], files: {}, calls: [] };
  const hops: any[] = [];
  const kwf = wf as any;
  const prevTrace = kwf.trace; kwf.trace = (h: any) => hops.push({ ...h, text: h.text ? maskText(String(h.text).slice(0, 80)) : undefined });
  const start = await wf.go(`https://kep.kookmin.ac.kr/nx/portal.html?menuId=${menuId}&locale=ko`, { referer: `${PORTAL}/por/mn` }, 16).catch((e) => ({ url: "err " + e, status: 0, html: "" }));
  kwf.trace = prevTrace;
  out.hops = hops.slice(-10);
  out.final = start.url.replace(/[?].*$/, "");
  const h = start.html || "";
  out.title = /<title>([^<]{0,60})/i.exec(h)?.[1];
  const base = start.url.startsWith("http") ? start.url : "https://kep.kookmin.ac.kr/nx/portal.html";
  const scripts = [...h.matchAll(/<script[^>]*src=["']([^"']+)["']/gi)].map((m) => m[1]);
  out.scripts = scripts.slice(0, 20);
  out.inline = maskText([...h.matchAll(/<script(?![^>]*src)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).join(" ").replace(/\s+/g, " ")).slice(0, 1500);
  // 넥사크로 시작 파일들에서 서비스 주소·화면 경로 찾기
  const want = [...scripts.filter((x) => !/nexacrolib|jquery/i.test(x)), "start.json", "environment.xml.js", "typedefinition.xml.js", "Application_Desktop.xadl.js", "Application.xadl.js"];
  const urls = new Set<string>();
  for (const f of want.slice(0, 10)) {
    const u = new URL(f, base).href;
    const r = await wf.go(u).catch(() => ({ status: 0, html: "" } as any));
    const t = r.html || "";
    out.files[f] = { status: r.status, len: t.length };
    for (const m of t.matchAll(/["']((?:https?:\/\/[^"'\s]+)?\/?[A-Za-z0-9_\-\/.]+\.(?:do|jsp|json|xfdl|xjs)(?:\?[^"'\s]*)?)["']/g)) urls.add(m[1]);
    for (const m of t.matchAll(/(?:services?|prefixid|url|transaction)[^\n]{0,20}["']([^"'\s]{3,100})["']/gi)) urls.add(m[1]);
  }
  out.calls = [...urls].slice(0, 80).map((x) => maskText(x));
  return out;
}

export async function exploreKep2(wf: WebFlow) {
  const base = "https://kep.kookmin.ac.kr/nx/";
  const out: any = { files: {}, services: [], urls: [], tx: [], menu: [] };
  const queue = ["portal.xadl.js"];
  const seen = new Set<string>();
  while (queue.length && seen.size < 9) {
    const f = queue.shift()!;
    if (seen.has(f)) continue;
    seen.add(f);
    const r = await wf.go(new URL(f, base).href).catch(() => ({ status: 0, html: "" } as any));
    const t: string = r.html || "";
    out.files[f] = { status: r.status, len: t.length };
    for (const m of t.matchAll(/_addService\(([^)]{0,200})\)/g)) out.services.push(m[1].replace(/\s+/g, " "));
    for (const m of t.matchAll(/(?:_include|include|_addIncludeScript)\s*\(\s*["']([^"']+)["']/g)) {
      const inc = m[1].replace(/^lib::/, "lib/").replace(/^(\w+)::/, "$1/");
      if (!/nexacro17lib/.test(inc)) queue.push(inc.endsWith(".js") ? inc : inc + ".js");
    }
    for (const m of t.matchAll(/["']([^"'\s]{2,90}\.(?:do|jsp|json))(?:\?[^"']*)?["']/g)) out.urls.push(`${f}: ${m[1]}`);
    for (const m of t.matchAll(/[^\n;]{0,60}transaction\s*\([^\n;]{0,160}/g)) out.tx.push(`${f}: ${m[0].replace(/\s+/g, " ").trim()}`);
    for (const m of t.matchAll(/[^\n;]{0,70}(?:MENU_ID|menuId|MENU_URL|menuUrl|PGM_PATH|formurl|FORM_URL|\.xfdl)[^\n;]{0,110}/gi)) out.menu.push(`${f}: ${m[0].replace(/\s+/g, " ").trim()}`);
  }
  for (const k of ["urls", "tx", "menu", "services"]) out[k] = [...new Set(out[k] as string[])].slice(0, 45).map((x) => maskText(x));
  return out;
}

export async function exploreKep3(wf: WebFlow) {
  const base = "https://kep.kookmin.ac.kr/nx/";
  const out: any = { services: {}, files: {}, tx: [], urls: [], menu: [], grade: [] };
  const td = (await wf.go(base + "environment.xml.js").catch(() => ({ html: "" } as any))).html || "";
  for (const m of td.matchAll(/_addService\(\s*["']([^"']+)["']\s*,\s*["']([^"']*)["']\s*,\s*["']([^"']*)["']/g)) out.services[m[1]] = `${m[2]} ${m[3]}`;
  out.envHints = [...new Set([...td.matchAll(/[^\n;]{0,40}(?:_addService|_addVariable|services|Variable|prefix)[^\n;]{0,120}/g)].map((m) => maskText(m[0].replace(/\s+/g, " ").trim()).slice(0, 200)))].slice(0, 40);
  if (!Object.keys(out.services).length) out.tdSample = maskText(td.replace(/\s+/g, " ").slice(0, 1500));
  const resolve = (ref: string) => {
    const m = /^(\w+)::(.+)$/.exec(ref);
    if (!m) return ref;
    const svc = out.services[m[1]] || "";
    const url = svc.split(" ").find((x: string) => x.includes("/") || x.startsWith(".")) || (m[1] === "COM_FRAME" ? "./contents/com/frame/" : `./${m[1]}/`);
    return url + m[2];
  };
  const queue = ["COM_FRAME::loginFrame.xfdl", "COM_FRAME::topFrame.xfdl", "COM_FRAME::portalTabFrame.xfdl"];
  const seen = new Set<string>();
  while (queue.length && seen.size < 14) {
    const ref = queue.shift()!;
    if (seen.has(ref)) continue;
    seen.add(ref);
    let path = resolve(ref);
    if (!/\.js$/.test(path)) path += ".js";
    const r = await wf.go(new URL(path, base).href).catch(() => ({ status: 0, html: "" } as any));
    const t: string = r.html || "";
    out.files[ref] = { path: path.replace(/^\.\//, ""), status: r.status, len: t.length };
    for (const m of t.matchAll(/(?:executeIncludeScript|_include|include)\s*\(\s*["']([^"']+)["']/g)) queue.push(m[1]);
    for (const m of t.matchAll(/[^\n;]{0,50}(?:transaction|gfn_tran|fn_tran|Transaction|gfnTran)\w*\s*\([^\n;]{0,170}/g)) out.tx.push(`${ref}: ${m[0].replace(/\s+/g, " ").trim()}`);
    for (const m of t.matchAll(/["']([^"'\s]{2,90}\.(?:do|jsp|json))(?:\?[^"']*)?["']/g)) out.urls.push(`${ref}: ${m[1]}`);
    for (const m of t.matchAll(/[^\n;]{0,60}(?:MENU_ID|MENU_URL|PGM_|FORM_URL|menuUrl|menuId|set_formurl|\.xfdl")[^\n;]{0,100}/g)) out.menu.push(`${ref}: ${m[0].replace(/\s+/g, " ").trim()}`);
    for (const m of t.matchAll(/[^\n;]{0,60}(?:성적|SCORE|score|GRADE|grade)[^\n;]{0,80}/g)) out.grade.push(`${ref}: ${m[0].replace(/\s+/g, " ").trim()}`);
  }
  for (const k of ["tx", "urls", "menu", "grade"]) out[k] = [...new Set(out[k] as string[])].slice(0, 50).map((x) => maskText(x).slice(0, 260));
  return out;
}

const KEP = "https://kep.kookmin.ac.kr";
const xesc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export function nxXml(params: Record<string, string>, datasets: Record<string, Record<string, string>[]> = {}) {
  let x = `<?xml version="1.0" encoding="UTF-8"?><Root xmlns="http://www.nexacroplatform.com/platform/dataset"><Parameters>`;
  for (const [k, v] of Object.entries(params)) x += `<Parameter id="${k}">${xesc(v)}</Parameter>`;
  x += `</Parameters>`;
  for (const [id, rows] of Object.entries(datasets)) {
    const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))];
    x += `<Dataset id="${id}"><ColumnInfo>${cols.map((c) => `<Column id="${c}" type="STRING" size="256"/>`).join("")}</ColumnInfo><Rows>`;
    for (const r of rows) x += `<Row>${cols.map((c) => `<Col id="${c}">${xesc(r[c] ?? "")}</Col>`).join("")}</Row>`;
    x += `</Rows></Dataset>`;
  }
  return x + `</Root>`;
}
/** 넥사크로 응답 XML의 '모양'만: 파라미터 이름·에러코드, 데이터셋 이름·열 이름·행 수 (+ 허용한 열은 값) */
export function nxShape(xml: string, keepCols: RegExp = /^$/) {
  const params = Object.fromEntries([...xml.matchAll(/<Parameter id="([^"]+)"[^>]*>([^<]*)</g)].map((m) => [m[1], /ErrorCode|ErrorMsg/i.test(m[1]) ? maskText(m[2]).slice(0, 100) : "…"]));
  const ds = [...xml.matchAll(/<Dataset id="([^"]+)">([\s\S]*?)<\/Dataset>/g)].map((m) => {
    const cols = [...m[2].matchAll(/<Column id="([^"]+)"/g)].map((c) => c[1]);
    const rows = [...m[2].matchAll(/<Row[^>]*>([\s\S]*?)<\/Row>/g)];
    const kept = rows.slice(0, 5).map((r) => Object.fromEntries([...r[1].matchAll(/<Col id="([^"]+)">([^<]*)</g)].filter((c) => keepCols.test(c[1])).map((c) => [c[1], c[2].slice(0, 80)])));
    return { id: m[1], cols: cols.slice(0, 60), rows: rows.length, kept };
  });
  return { params, ds, len: xml.length, head: ds.length || Object.keys(params).length ? undefined : maskText(xml.replace(/\s+/g, " ").slice(0, 200)) };
}
export async function nxPost(wf: WebFlow, path: string, body: string) {
  const url = new URL(path.replace(/^\//, ""), KEP + "/").href;
  const kwf = wf as any;
  const r = await fetch(url, { method: "POST", redirect: "manual", headers: { "user-agent": "Mozilla/5.0", "content-type": "text/xml; charset=UTF-8", accept: "application/xml, text/xml, */*", cookie: kwf.cookie(url), referer: KEP + "/nx/portal.html" }, body });
  kwf.keep(url, r);
  return { status: r.status, location: r.headers.get("location"), text: await r.text() };
}

export async function exploreKep4(wf: WebFlow, menuId = "M102948") {
  const out: any = { snippets: {}, calls: {} };
  const get = async (p: string) => (await wf.go(KEP + "/nx/" + p).catch(() => ({ html: "" } as any))).html || "";
  const login = await get("contents/frame/loginFrame.xfdl.js");
  const comm = await get("lib/libComm.xjs.js");
  const around = (t: string, key: string, before = 250, after = 700) => {
    const out: string[] = []; let i = t.indexOf(key);
    while (i >= 0 && out.length < 2) { out.push(maskText(t.slice(Math.max(0, i - before), i + after).replace(/\s+/g, " "))); i = t.indexOf(key, i + after); }
    return out;
  };
  out.snippets.isLogin = around(login, "isLogin.do", 100, 1600);
  out.snippets.useLoginPage = around(login, "useLoginPage", 300, 600);
  out.snippets.afterLogin = around(login, "this.afterLogin = function", 50, 900);
  out.snippets.secondAuth = around(login, "this.secondAuthProc = function", 50, 900);
  out.snippets.links = [...new Set([...login.matchAll(/[^\n;]{0,80}(?:sso\.kookmin|\.jsp|location\.|window\.open|SAML|RelayState|portal\.kookmin)[^\n;]{0,120}/g)].map((m) => maskText(m[0].replace(/\s+/g, " "))))].slice(0, 25);
  const ph = await get("portal.html");
  out.snippets.portalHtml = [...new Set([...ph.matchAll(/[^\n;]{0,60}(?:sso|SSO|location|token|login)[^\n;]{0,120}/g)].map((m) => maskText(m[0].replace(/\s+/g, " "))))].slice(0, 15);
  out.snippets.sso_login = around(login, "sso_login.do");
  out.snippets.findMenu = around(comm, "findMenu.do", 300, 900);
  out.snippets.transaction = around(comm, "transaction = function", 100, 1800).concat(around(comm, "transaction : function", 100, 1800)).slice(0, 2);
  out.snippets.url = around(comm, "application.url", 100, 200).slice(0, 2);
  // 실제 시도 (주소는 kep.kookmin.ac.kr 기준)
  for (const [name, path, body] of [
    ["isLogin", "com/SsoCtr/isLogin.do", nxXml({})],
    ["sso_login", "com/SsoCtr/sso_login.do", nxXml({})],
    ["isLogin2", "com/SsoCtr/isLogin.do", nxXml({})],
    ["findMenu", "com/cmsv/MenuCtr/findMenu.do", nxXml({ strMenuId: menuId })],
  ] as const) {
    const r = await nxPost(wf, path, body).catch((e) => ({ status: 0, location: null, text: String(e) }));
    out.calls[name] = { status: r.status, location: r.location?.replace(/[?].*$/, ""), ...nxShape(r.text, /^(isLogin|useLoginPage|msg|menuId|menuNm|pgmId|pgmNm|.*[Pp]ath.*|.*[Uu]rl.*|.*[Pp]gm.*|.*[Ff]orm.*|.*[Ss]crn.*)$/) };
    if (name === "findMenu") out._menuXml = r.text;
    if (name === "sso_login") out.calls[name].raw = maskText(r.text.replace(/\s+/g, " ")).replace(/([A-Za-z0-9+\/=_%-]{40,})/g, "[긴값]").slice(0, 400);
  }
  // 메뉴가 가리키는 화면 파일 열기
  const mx: string = out._menuXml || ""; delete out._menuXml;
  const ref = /([A-Z][A-Z0-9_]+::[A-Za-z0-9_]+\.xfdl)/.exec(mx)?.[1] || /([a-z0-9_\/]+\.xfdl)/i.exec(mx)?.[1];
  out.formRef = ref || null;
  if (ref) {
    const env = await get("environment.xml.js");
    const svc: Record<string, string> = {};
    for (const m of env.matchAll(/_addService\(\s*"([^"]+)"\s*,\s*"[^"]*"\s*,\s*"([^"]*)"/g)) svc[m[1]] = m[2];
    const mm = /^(\w+)::(.+)$/.exec(ref);
    const path = (mm ? (svc[mm[1]] || "./contents/") + mm[2] : ref).replace(/^\.\//, "") + ".js";
    const f = await get(path);
    out.form = { path, len: f.length,
      tx: [...f.matchAll(/transaction\(\{[\s\S]{0,600}?\}\s*\)/g)].map((m) => maskText(m[0].replace(/\s+/g, " "))).slice(0, 8),
      datasets: [...f.matchAll(/new Dataset\("([^"]+)"[\s\S]{0,40}?_setContents\("([\s\S]{0,1500}?)"\)/g)].map((m) => `${m[1]}: ${[...m[2].matchAll(/Column id=\\"([^\\]+)\\"/g)].map((c) => c[1]).join(",")}`).slice(0, 15),
      binds: [...new Set([...f.matchAll(/(?:set_text|text)\s*[(:]\s*"([가-힣 ()/·]{2,16})"/g)].map((m) => m[1]))].slice(0, 60),
      args: [...f.matchAll(/[^\n;]{0,80}(?:arg\s*:|setColumn\(0,\s*")[^\n;]{0,120}/g)].map((m) => maskText(m[0].replace(/\s+/g, " "))).slice(0, 20) };
  }
  return out;
}

/** 학사 시스템(kep) SSO 입구 후보를 차례로 시도 → 로그인되면 성적 메뉴까지 */
export async function kepLogin(wf: WebFlow) {
  const tries: any[] = [];
  const isLogin = async () => {
    const r = await nxPost(wf, "com/SsoCtr/isLogin.do", nxXml({})).catch(() => null);
    const t = r?.text || "";
    return { isLogin: /<Col id="isLogin">1</.test(t), msg: /<Col id="msg">([^<]*)</.exec(t)?.[1] || "", second: /<Col id="secondAuthUseYn">([^<]*)</.exec(t)?.[1] || "", already: /<Col id="alreadyLogInYn">([^<]*)</.exec(t)?.[1] || "" };
  };
  const cands = ["https://kep.kookmin.ac.kr/sso/CreateRequestAuth.jsp", "https://kep.kookmin.ac.kr/nx/sso/CreateRequestAuth.jsp", "https://kep.kookmin.ac.kr/sso/Request.jsp",
    "https://kep.kookmin.ac.kr/com/sso/CreateRequestAuth.jsp", "https://kep.kookmin.ac.kr/nx/login.html", "https://kep.kookmin.ac.kr/"];
  for (const c of cands) {
    const hops: any[] = [];
    const kwf = wf as any, prev = kwf.trace;
    kwf.trace = (h: any) => hops.push({ url: h.url, status: h.status, autoForm: h.autoForm ? String(h.autoForm).replace(/\[.*$/, "") : undefined, loc: h.location ? String(h.location).replace(/[?].*$/, "") : undefined });
    const r = await wf.go(c, { referer: `${PORTAL}/por/mn` }, 14).catch((e) => ({ url: "err " + String(e).slice(0, 60), status: 0, html: "" }));
    kwf.trace = prev;
    const st = await isLogin();
    tries.push({ try: c.replace("https://kep.kookmin.ac.kr", ""), final: r.url.replace(/[?].*$/, ""), status: r.status, hops: hops.slice(0, 8), ...st });
    if (st.isLogin) break;
  }
  return tries;
}
