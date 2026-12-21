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
  return wf;
}
