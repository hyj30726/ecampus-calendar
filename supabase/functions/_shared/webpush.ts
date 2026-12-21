// 웹 푸시 (홈 화면에 추가한 앱으로 바로 알림). 외부 라이브러리 없이 WebCrypto로 구현했어요.
//  - 암호화: RFC 8291 (aes128gcm)   - 서버 인증: RFC 8292 (VAPID, ES256)

export interface PushSub { endpoint: string; p256dh: string; auth: string }
export interface Vapid { publicKey: string; privateJwk: JsonWebKey; subject: string }

const enc = new TextEncoder();
export const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64u = (s: string): Bytes => {
  const t = s.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(t + "=".repeat((4 - t.length % 4) % 4)), (c) => c.charCodeAt(0));
};
type Bytes = Uint8Array<ArrayBuffer>;
const cat = (...xs: Uint8Array[]): Bytes => {
  const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
  let i = 0;
  for (const x of xs) { out.set(x, i); i += x.length; }
  return out;
};

export async function newVapidKeys(): Promise<{ publicKey: string; privateJwk: JsonWebKey }> {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  return { publicKey: b64u(raw), privateJwk: await crypto.subtle.exportKey("jwk", kp.privateKey) };
}

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, len: number) {
  const k = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, k, len * 8));
}

export async function encryptPayload(sub: PushSub, payload: Uint8Array, salt: Bytes = crypto.getRandomValues(new Uint8Array(16))) {
  const uaPub = unb64u(sub.p256dh), authSecret = unb64u(sub.auth);
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
  const asPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, cat(enc.encode("WebPush: info\0") as Bytes, uaPub, asPub), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0") as Bytes, 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0") as Bytes, 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, cat(payload, new Uint8Array([2]))));
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = asPub.length;
  return cat(header, asPub, ct);
}

export async function vapidAuth(endpoint: string, v: Vapid) {
  const aud = new URL(endpoint).origin;
  const h = b64u(enc.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const p = b64u(enc.encode(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: v.subject })));
  const key = await crypto.subtle.importKey("jwk", v.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(`${h}.${p}`) as Bytes));
  return `vapid t=${h}.${p}.${b64u(sig)}, k=${v.publicKey}`;
}

/** 보낸 결과: HTTP 상태 (201이면 성공, 404·410이면 구독이 사라진 것) */
export async function sendWebPush(sub: PushSub, data: unknown, v: Vapid, ttl = 86400): Promise<number> {
  const body = await encryptPayload(sub, enc.encode(JSON.stringify(data)));
  const r = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      authorization: await vapidAuth(sub.endpoint, v), "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream", ttl: String(ttl), urgency: "high",
    },
    body,
  });
  if (r.status >= 300) console.log("webpush", r.status, (await r.text()).slice(0, 200));
  else await r.body?.cancel();
  return r.status;
}
