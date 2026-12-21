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
  const r = await wf.go(`${PORTAL}/por/sso/CreateRequestAuth.jsp`, { method: "POST", body, referer: `${PORTAL}/por/ln` }, 16);
  const code = /var\s+code\s*=\s*["'](\d{4})["']/.exec(r.html)?.[1];
  if (code) throw new EcampusError(`${SSO_CODES[code] || "로그인에 실패했어요."} (코드: portal-sso-${code})`);
  if (/\/por\/ln/.test(r.url) || /p-userln0101|loginForm/.test(r.html)) {
    const msg = wf.lastAlert || htmlToText(r.html).slice(0, 80);
    throw new EcampusError(`ON국민 로그인에 실패했어요. 아이디·비밀번호를 확인해 주세요. (코드: portal-invalid${msg ? ": " + msg.slice(0, 40) : ""})`);
  }
  return wf;
}
