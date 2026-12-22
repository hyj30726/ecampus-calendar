import { PROGRAM_OVERRIDES } from "./program_overrides.ts";
import { type PushSub, sendWebPush, type Vapid } from "./webpush.ts";
// 이캠 캘린더 공통 로직 (Supabase Edge Functions, Deno)
//  - eCampus(코스모스/Moodle) 모바일 API: 공지, 성적(가중치), 과제, 온라인 강의 진도, 마감
//  - 국민대 홈페이지 게시판: 신청 가능한 프로그램 수집·분류·자격 추출
//  - 요약(선택: Claude API), 자격 판정, 푸시(ntfy), 토큰 암호화

export const KST_OFFSET = 9 * 3600;
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ecampus-notifier";

const env = (k: string, d = "") => (Deno.env.get(k) ?? d).trim();

export class Cfg {
  base = env("ECAMPUS_URL", "https://ecampus.kookmin.ac.kr").replace(/\/$/, "");
  kmu = env("KMU_URL", "https://www.kookmin.ac.kr").replace(/\/$/, "");
  service = env("ECAMPUS_SERVICE", "moodle_mobile_app");
  ntfy = env("NTFY_SERVER", "https://ntfy.sh").replace(/\/$/, "");
  appUrl = env("APP_URL");
  noticeDays = +env("NOTICE_LOOKBACK_DAYS", "120");
  programDays = +env("PROGRAM_LOOKBACK_DAYS", "60");
  boards = env("KMU_BOARDS", "7,4,9,8").split(",").map((x) => x.trim()).filter(Boolean);
  anthropicKey = env("ANTHROPIC_API_KEY");
  llmModel = env("LLM_MODEL", "claude-haiku-5-5");
  maxSummaries = +env("MAX_SUMMARIES_PER_RUN", "4");
  maxDetail = +env("MAX_DETAIL_FETCH_PER_RUN", "12");
}

export const nowTs = () => Math.floor(Date.now() / 1000);

// ───────────── 도우미 ─────────────
const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };
export function unescapeHtml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, g: string) => {
    if (g[0] === "#") {
      const n = g[1] === "x" || g[1] === "X" ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENT[g.toLowerCase()] ?? m;
  });
}
export function htmlToText(s: string): string {
  s = s.replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, " ");
  s = s.replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>|<\/tr>|<\/h\d>/gi, "\n");
  s = s.replace(/<td[^>]*>/gi, " ").replace(/<[^>]+>/g, "");
  s = unescapeHtml(s).replace(/\u00a0/g, " ");
  return s.replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
}
// 공지 본문 HTML을 앱에 보여줄 수 있게 간단히 정리 (스크립트·스타일·속성 제거, 링크·이미지 주소는 절대 경로로)
const KEEP_TAGS = new Set(["p", "br", "div", "span", "b", "strong", "i", "em", "u", "ul", "ol", "li", "table", "thead", "tbody",
  "tr", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6", "img", "a", "blockquote", "hr", "font", "sup", "sub", "caption"]);
export function cleanHtml(html: string, base = ""): string {
  let s = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<(script|style|noscript|iframe|object|form|button|input|select|textarea)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<(script|style|iframe|object|embed|input|meta|link)[^>]*\/?>/gi, "");
  const abs = (u: string) => { try { const x = new URL(unescapeHtml(u), base || undefined); return /^https?:$/.test(x.protocol) ? x.href : ""; } catch { return ""; } };
  s = s.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>/g, (_m, close, tag, attrs) => {
    const t = tag.toLowerCase();
    if (!KEEP_TAGS.has(t)) return "";
    if (close) return `</${t}>`;
    const out: string[] = [];
    for (const [, k, v1, v2, v3] of attrs.matchAll(/([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
      const key = k.toLowerCase(), val = v1 ?? v2 ?? v3 ?? "";
      if ((key === "src" && t === "img") || (key === "href" && t === "a")) { const u = abs(val); if (u) out.push(`${key}="${u.replace(/"/g, "&quot;")}"`); }
      else if ((key === "colspan" || key === "rowspan") && /^\d{1,2}$/.test(val)) out.push(`${key}="${val}"`);
    }
    return `<${t}${out.length ? " " + out.join(" ") : ""}>`;
  });
  return s.replace(/(&nbsp;|\s)+/g, (m) => (m.includes("\n") ? "\n" : " ")).trim();
}
export async function sha(s: string, n = 16): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, n);
}

// KST 기준 날짜 ↔ 타임스탬프
export function kstParts(ts: number) {
  const d = new Date((ts + KST_OFFSET) * 1000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), wd: d.getUTCDay() };
}
export function kstTs(y: number, m: number, d: number, h = 0, mi = 0): number {
  return Math.floor(Date.UTC(y, m - 1, d, h, mi) / 1000) - KST_OFFSET;
}
export function isoKstToTs(s: string | null | undefined): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(s || "");
  return m ? kstTs(+m[1], +m[2], +m[3], +(m[4] ?? 0), +(m[5] ?? 0)) : null;
}
export function tsToIsoKst(ts: number): string {
  const p = kstParts(ts);
  const z = (n: number) => String(n).padStart(2, "0");
  return `${p.y}-${z(p.m)}-${z(p.d)}T${z(p.h)}:${z(p.mi)}`;
}
export const hm = (ts: number) => { const p = kstParts(ts); return `${String(p.h).padStart(2, "0")}:${String(p.mi).padStart(2, "0")}`; };

// "2026.12.21.(월) 10시 ~ 2027.01.04.(월) 23시", "12월 21일 ~ 1월 4일 16:00", "오후 4시" 등
const DATE_RE = /(?:(?<y>20\d{2})\s*[.\-/년]\s*)?(?<m>\d{1,2})\s*[.\-/월]\s*(?<d>\d{1,2})\s*(?:일|\.)?(?:\s*\([월화수목금토일]\))?(?:\s*(?:(?<ampm>오전|오후)\s*)?(?<h>\d{1,2})\s*(?::\s*(?<mi>\d{2})|시)(?:\s*(?<mi2>\d{1,2})\s*분)?)?/g;
export function parseDates(span: string, refTs: number): number[] {
  const out: { ts: number; y: number; m: number }[] = [];
  const ref = kstParts(refTs);
  let year = ref.y;
  for (const m of span.matchAll(DATE_RE)) {
    const g = m.groups!;
    const mo = +g.m, d = +g.d;
    if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) continue;
    let y = g.y ? +g.y : year;
    if (!g.y && out.length && mo < out[out.length - 1].m) y = out[out.length - 1].y + 1;
    else if (!g.y && !out.length && mo < ref.m - 6) y = ref.y + 1;
    let h: number | null = g.h ? +g.h : null;
    const mi = +(g.mi ?? g.mi2 ?? 0);
    if (h !== null && g.ampm === "오후" && h < 12) h += 12;
    if (h !== null && h > 23) h = 23;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCMonth() !== mo - 1) continue; // 2월 30일 같은 날짜
    const ts = h === null ? kstTs(y, mo, d, 23, 59) : kstTs(y, mo, d, h, mi);
    year = y;
    out.push({ ts, y, m: mo });
  }
  return out.map((x) => x.ts);
}

// ───────────── 알림 ─────────────
export class Notifier {
  sent = 0;
  log: string[] = [];
  results: string[] = [];
  constructor(
    private c: Cfg, private topic: string | null,
    private web?: { subs: PushSub[]; vapid: Vapid | null; gone?: (endpoint: string) => Promise<void> },
  ) {}
  async push(title: string, message: string, url = "", tags = "", priority = 3) {
    this.sent++;
    this.log.push(`${title} | ${message}`);
    const click = url || this.c.appUrl;
    const subs = this.web?.vapid ? this.web.subs : [];
    let delivered = 0;
    // 1) 앱 자체 알림 (웹 푸시)
    await Promise.all(subs.map(async (s) => {
      try {
        const st = await sendWebPush(s, { title, body: message, url: click }, this.web!.vapid!);
        this.results.push(`app:${st}`);
        if (st < 300) delivered++;
        else if (st === 404 || st === 410) await this.web!.gone?.(s.endpoint).catch(() => {});
      } catch (e) {
        this.results.push("app:err");
        console.log("webpush 실패:", String(e));
      }
    }));
    // 2) 앱 알림을 켜지 않은 사람만 ntfy로
    if (subs.length || !this.topic) return delivered;
    const body: Record<string, unknown> = { topic: this.topic, title, message, priority };
    if (click) body.click = click;
    if (tags) body.tags = [tags];
    try {
      const r = await fetch(this.c.ntfy, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      this.results.push(`ntfy:${r.status}`);
      if (r.status >= 300) console.log("ntfy", r.status, (await r.text()).slice(0, 150));
      else { delivered++; await r.body?.cancel(); }
    } catch (e) {
      this.results.push("ntfy:err");
      console.log("ntfy 실패:", String(e));
    }
    return delivered;
  }
}

// ───────────── AI 요약 (선택) ─────────────
export class Summarizer {
  budget: number;
  dirty = false;
  constructor(private c: Cfg, public cache: Record<string, any>) {
    this.budget = c.maxSummaries;
  }
  private async ask(prompt: string): Promise<any | null> {
    if (!this.c.anthropicKey || this.budget <= 0) return null;
    this.budget--;
    try {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": this.c.anthropicKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: this.c.llmModel, max_tokens: 1200, messages: [{ role: "user", content: prompt }] }),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const text = (j.content || []).map((b: any) => b.text || "").join("");
      const m = /\{[\s\S]*\}/.exec(text);
      return m ? JSON.parse(m[0]) : null;
    } catch (e) {
      console.log("AI 요약 실패:", String(e));
      return null;
    }
  }
  async cached(key: string, prompt: () => string, fallback: () => any): Promise<any> {
    if (this.cache[key]?._ai) return this.cache[key];
    let res = await this.ask(prompt());
    if (res) res._ai = true;
    else { res = this.cache[key] ?? fallback(); res._ai = false; }
    this.cache[key] = res;
    this.dirty = true;
    return res;
  }
}

const PROGRAM_PROMPT = (today: string, board: string, title: string, body: string) => `다음은 국민대학교 홈페이지 공지사항이야. 학생이 신청할 수 있는 프로그램인지 판단하고 정리해 줘.
오늘 날짜: ${today} (한국시간)
게시판: ${board}
제목: ${title}
본문:
${body}

아래 JSON 형식으로만 답해. 모르면 null.
{
 "applicable": true/false,          // 학생이 신청·지원할 수 있는 모집 공지면 true (결과발표·명단·단순안내는 false)
 "category": "장학"|"교육"|"해외"|"공모·행사"|"봉사"|"기타",
 "summary": "한두 문장 요약",
 "apply_start": "YYYY-MM-DDTHH:MM" 또는 null,
 "apply_end": "YYYY-MM-DDTHH:MM" 또는 null,
 "how_to_apply": ["신청 단계 1", "단계 2"],
 "documents": ["제출서류"],
 "benefit": "혜택/지원금 한 줄" 또는 null,
 "eligibility": {"grades": [1,2,3,4] 또는 null, "min_semesters": 숫자 또는 null, "min_gpa": 숫자 또는 null,
   "income_max": 숫자 또는 null, "enrollment": ["재학","휴학","졸업예정","졸업생"] 중 해당 또는 null,
   "nationality": "내국인"|"외국인"|null, "language": "어학 요건 요약" 또는 null, "majors": ["대상 학과"] 또는 null, "notes": "그 밖의 조건" 또는 null}
}`;

const ASSIGN_PROMPT = (today: string, a: any, due: string, cutoff: string, notices: string) => `다음은 대학 강좌의 과제 정보와 관련 공지야. 학생이 무엇을 언제까지 어떻게 제출하면 되는지 정리해 줘.
오늘 날짜: ${today} (한국시간)
과목: ${a.course}
과제명: ${a.title}
마감: ${due}  / 늦은 제출 허용 마감: ${cutoff}
제출 방식(시스템 설정): ${a.format}
과제 설명:
${a.intro.slice(0, 3500) || "(없음)"}

관련 공지:
${notices || "(없음)"}

아래 JSON 형식으로만 답해.
{"summary": "무엇을 해야 하는지 한두 문장", "steps": ["진행 단계 1", "단계 2"], "format": "제출 형식 한 줄" 또는 null, "cautions": ["감점·주의사항"]}`;

// ───────────── eCampus (Moodle) ─────────────
export class EcampusError extends Error {}
export class TokenInvalid extends EcampusError {}

// 브라우저 흉내: 호스트별 쿠키, 리다이렉트, 자동 제출 폼(onload / goNext() 등)
export class WebFlow {
  // 쿠키: 호스트 전용 + Domain 지정(.kookmin.ac.kr 처럼 하위 사이트 공유) 둘 다 지원
  jar = new Map<string, Map<string, string>>();       // key: "host:<호스트>" 또는 "dom:<도메인>"
  cookieLog: string[] = [];
  lastPage: { url: string; html: string } | null = null;
  lastAlert = "";
  constructor(private trace?: (h: any) => void) {}
  dump() { return JSON.stringify([...this.jar].map(([k, m]) => [k, [...m]])); }
  load(s: string) { this.jar = new Map(JSON.parse(s).map(([k, m]: [string, [string, string][]]) => [k, new Map(m)])); return this; }
  /** 화면 스크립트의 ajax(JSON) 호출 흉내 */
  async ajax(url: string, data: unknown, referer?: string, form = false) {
    const headers: Record<string, string> = { "user-agent": UA, cookie: this.cookie(url), "x-requested-with": "XMLHttpRequest",
      accept: "application/json, text/javascript, */*; q=0.01",
      "content-type": form ? "application/x-www-form-urlencoded; charset=UTF-8" : "application/json; charset=utf-8" };
    if (referer) headers.referer = referer;
    const body = form ? new URLSearchParams(Object.entries(data as Record<string, string>).map(([k, v]) => [k, String(v ?? "")])).toString() : JSON.stringify(data);
    const r = await fetch(url, { method: "POST", headers, body, redirect: "manual" });
    this.keep(url, r);
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch (_) { /* */ }
    return { status: r.status, text, json, location: r.headers.get("location") };
  }
  private cookie(url: string) {
    const host = new URL(url).hostname;
    const out = new Map<string, string>();
    for (const [k, m] of this.jar) {
      const [kind, d] = [k.slice(0, k.indexOf(":")), k.slice(k.indexOf(":") + 1)];
      const ok = kind === "host" ? host === d : host === d || host.endsWith("." + d);
      if (ok) for (const [n, v] of m) out.set(n, v);
    }
    return [...out].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  private keep(url: string, r: Response) {
    const host = new URL(url).hostname;
    for (const sc of r.headers.getSetCookie()) {
      const parts = sc.split(";");
      const kv = parts[0]; const i = kv.indexOf("=");
      if (i <= 0) continue;
      const name = kv.slice(0, i).trim(), val = kv.slice(i + 1).trim();
      const attr = (a: string) => parts.slice(1).map((x) => x.trim()).find((x) => x.toLowerCase().startsWith(a + "="))?.slice(a.length + 1).trim();
      let dom = (attr("domain") || "").replace(/^\./, "").toLowerCase();
      if (dom && !(host === dom || host.endsWith("." + dom))) continue;   // 다른 사이트용 쿠키는 무시
      const key = dom ? `dom:${dom}` : `host:${host}`;
      const m = this.jar.get(key) ?? new Map<string, string>();
      const maxAge = attr("max-age"), exp = attr("expires");
      const gone = (maxAge != null && +maxAge <= 0) || (exp && Date.parse(exp) < Date.now());
      if (gone) m.delete(name); else m.set(name, val);
      this.jar.set(key, m);
      this.cookieLog.push(`${name}@${dom ? "." + dom : host}${gone ? " (삭제)" : ""}`);
    }
  }
  // 자동으로 제출되는 폼 찾기: <body onload="...submit"> 또는 스크립트에서 submit() 호출
  static autoForm(html: string, base: string) {
    const autosubmit = /\.submit\(\)/.test(html) && (/onload\s*=|goNext\s*\(|document\.\w+\.submit|getElementById\([^)]*\)\.submit|\$\(\s*document\s*\)\.ready|window\.onload/i.test(html));
    if (!autosubmit) return null;
    const fm = /<form\b([^>]*)>([\s\S]*?)<\/form>/i.exec(html);
    if (!fm) return null;
    const attr = (src: string, k: string) => (new RegExp(`\\b${k}\\s*=\\s*["']([^"']*)["']`, "i").exec(src) || [])[1];
    const jsAction = /\.action\s*=\s*["']([^"']+)["']/.exec(html)?.[1];
    const action = new URL(unescapeHtml(jsAction || attr(fm[1], "action") || base), base).toString();
    const method = (attr(fm[1], "method") || "post").toUpperCase();
    const fields = new URLSearchParams();
    for (const im of fm[2].matchAll(/<input\b([^>]*)>/gi)) {
      const name = attr(im[1], "name");
      if (name) fields.append(name, unescapeHtml(attr(im[1], "value") ?? ""));
    }
    for (const ta of fm[2].matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi)) {
      const name = attr(ta[1], "name"); if (name) fields.append(name, unescapeHtml(ta[2]));
    }
    return { action, method, fields };
  }
  async go(url: string, init: { method?: string; body?: URLSearchParams; referer?: string } = {}, maxSteps = 14) {
    let cur = url, method = init.method || "GET", body: URLSearchParams | undefined = init.body, referer = init.referer;
    for (let i = 0; i < maxSteps; i++) {
      const headers: Record<string, string> = { "user-agent": UA, cookie: this.cookie(cur) };
      if (body) headers["content-type"] = "application/x-www-form-urlencoded";
      if (referer) headers.referer = referer;
      const res = await fetch(cur, { method, body: method === "GET" ? undefined : body, headers, redirect: "manual" });
      this.keep(cur, res);
      const loc = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && loc) {
        await res.body?.cancel();
        this.trace?.({ i, url: cur.replace(/[?].*$/, ""), status: res.status, location: loc.replace(/token=.*/, "token=…").slice(0, 120) });
        if (!/^https?:/i.test(loc) && /^[a-z][a-z0-9+.-]*:/i.test(loc)) return { url: loc, status: res.status, html: "" };  // moodlemobile://
        referer = cur; cur = new URL(loc, cur).toString(); method = "GET"; body = undefined;
        continue;
      }
      const html = await res.text();
      const al = /alert\(\s*["']([^"']{2,200})["']\s*\)/.exec(html)?.[1];
      if (al) this.lastAlert = al;
      const next = WebFlow.autoForm(html, cur);
      this.trace?.({ i, url: cur.replace(/[?].*$/, ""), status: res.status, autoForm: next ? next.action.replace(/[?].*$/, "") + " [" + [...next.fields.keys()].join(",") + "]" : null, alert: al || null, text: next ? "" : htmlToText(html).slice(0, 160) });
      if (!next) return { url: cur, status: res.status, html };
      referer = cur; cur = next.action; method = next.method; body = next.fields;
    }
    throw new EcampusError("eCampus 로그인 단계가 너무 길어요. (코드: flow-too-long)");
  }
}

const LECTURE_MODS = new Set(["vod", "video", "xncommons", "ubvod", "movie", "econtents", "lcms", "hvp", "h5pactivity",
  "scorm", "ubfile", "vimeo", "youtube", "zoom"]);
const CLOSE_IDS = new Set(["timeclose", "duedate", "viewend", "enddate", "deadline", "timeend", "cutoffdate"]);

export class Ecampus {
  constructor(private c: Cfg, public token = "", public userid = 0) {}

  // 학교 eCampus의 로그인 방식 (1: 앱 직접 로그인, 2·3: 브라우저 SSO 필요)
  static async publicConfig(c: Cfg): Promise<any | null> {
    try {
      const r = await fetch(`${c.base}/lib/ajax/service-nologin.php?info=tool_mobile_get_public_config`, {
        method: "POST", headers: { "user-agent": UA, "content-type": "application/json" },
        body: JSON.stringify([{ index: 0, methodname: "tool_mobile_get_public_config", args: {} }]),
      });
      const j = await r.json();
      return Array.isArray(j) && !j[0]?.error ? j[0].data : null;
    } catch { return null; }
  }

  // 웹사이트와 같은 방식(국민대 magicsso)으로 로그인한 뒤, Moodle 모바일 앱 연결(launch.php)로 토큰을 받아요.
  // 브라우저처럼: 리다이렉트를 따라가고, 자바스크립트로 자동 제출되는 숨은 폼(SSO 중계)도 대신 제출해요.
  static async webLoginToken(c: Cfg, username: string, password: string, trace?: (h: any) => void): Promise<string> {
    const flow = new WebFlow(trace);
    const first = await flow.go(`${c.base}/login/index.php`);
    const html = first.html;
    const lt = /name=["']logintoken["'][^>]*value=["']([^"']*)["']/i.exec(html)?.[1] ?? "";
    const action = /<form[^>]*class=["'][^"']*login[^"']*["'][^>]*action=["']([^"']+)["']/i.exec(html)?.[1] ?? "/magicsso/requestAuth.php";
    const done = await flow.go(new URL(action, c.base).toString(), {
      method: "POST", referer: `${c.base}/login/index.php`,
      body: new URLSearchParams({ anchor: "", logintoken: lt, loginId: username, loginPwd: password }),
    });
    // 국민대 통합로그인(magicsso) 오류 화면: var code = "8885" 등
    const sso = /var\s+code\s*=\s*["'](\d{4})["']/.exec(done.html)?.[1];
    if (sso) {
      const SSO: Record<string, string> = {
        "8885": "아이디 또는 비밀번호가 맞지 않아요. ON국민 포털과 같은 통합아이디·비밀번호인지 확인해 주세요.",
        "8884": "학교 통합로그인에서 사용자 정보를 확인하지 못했어요. 잠시 후 다시 시도해 주세요.",
        "8887": "학교 통합로그인 정보가 잘못됐어요. 잠시 후 다시 시도해 주세요.",
        "8886": "학교 통합로그인 정보가 잘못됐어요.",
        "8888": "학교 통합로그인 시스템 오류예요.",
      };
      throw new EcampusError(`${SSO[sso] || "학교 통합로그인이 일시적으로 실패했어요. 잠시 후 다시 시도해 주세요."} (코드: sso-${sso})`);
    }
    const passport = String(Math.random()).slice(2, 12);
    const launch = await flow.go(`${c.base}/admin/tool/mobile/launch.php?service=${encodeURIComponent(c.service)}&passport=${passport}&urlscheme=moodlemobile`);
    // 안드로이드는 moodlemobile://token=… 으로 바로 이동, 아이폰은 그 주소를 담은 페이지를 줘요
    const m = /token=([A-Za-z0-9+/=%]+)/.exec(launch.url) ||
      /moodlemobile:\/\/token=([A-Za-z0-9+/=%]+)/.exec(launch.html.replace(/\\\//g, "/"));
    if (!m) {
      if (/\/login\/index\.php/.test(launch.url) || /name=["'](loginPwd|password)["'][^>]*type=["']password/i.test(launch.html)) {
        const said = flow.lastAlert || /class=["'][^"']*(?:alert|error|loginerrors)[^"']*["'][^>]*>([\s\S]{0,200}?)<\//i.exec(done.html)?.[1];
        throw new EcampusError(`아이디 또는 비밀번호가 맞지 않아요.${said ? " (학교 안내: " + htmlToText(said).slice(0, 80) + ")" : ""} (코드: web-invalid)`);
      }
      throw new EcampusError(`로그인은 됐지만 앱 연결 토큰을 받지 못했어요. (코드: launch-${launch.status}: ${htmlToText(launch.html).slice(0, 100) || launch.url.slice(0, 60)})`);
    }
    const parts = atob(decodeURIComponent(m[1])).split(":::");
    if (!parts[1]) throw new EcampusError("앱 연결 토큰 형식이 예상과 달라요. (코드: launch-format)");
    return parts[1];
  }

  static async getToken(c: Cfg, username: string, password: string): Promise<string> {
    const services = [c.service, ...["moodle_mobile_app", "local_mobile", "local_coursemos"].filter((s) => s !== c.service)];
    let last: any = null;
    for (const service of services) {
      const r = await fetch(`${c.base}/login/token.php`, {
        method: "POST",
        headers: { "user-agent": UA, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ username, password, service }),
      });
      let data: any;
      try { data = await r.json(); } catch { throw new EcampusError(`eCampus 응답이 올바르지 않아요 (HTTP ${r.status}).`); }
      if (data.token) return data.token;
      last = data;
      // 서비스 이름 문제일 때만 다른 이름으로 다시 시도
      if (!["servicenotavailable", "enablewsdescription", "invalidserviceshortname"].includes(data.errorcode)) break;
    }
    const code = last?.errorcode || "unknown";
    if (code === "invalidlogin") return await Ecampus.webLoginToken(c, username, password);
    if (code === "never") {
      const pc = await Ecampus.publicConfig(c);
      if (pc && pc.typeoflogin && pc.typeoflogin !== 1) {
        throw new EcampusError(`학교 eCampus가 앱 전용 로그인 대신 브라우저(통합로그인) 방식만 허용하고 있어요. (코드: sso${pc.typeoflogin})`);
      }
      throw new EcampusError(`아이디 또는 비밀번호가 맞지 않아요. 학번이 아니라 ON국민 포털 '통합아이디'로 넣어 주세요. (코드: ${code}${pc ? ", 로그인방식 " + pc.typeoflogin : ""})`);
    }
    throw new EcampusError(`eCampus 로그인 실패: ${last?.error || "알 수 없는 오류"} (코드: ${code})`);
  }

  async call(fn: string, params: Record<string, unknown> = {}): Promise<any> {
    const form = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) v.forEach((x, i) => form.append(`${k}[${i}]`, String(x)));
      else form.append(k, String(v));
    }
    const qs = new URLSearchParams({ wstoken: this.token, wsfunction: fn, moodlewsrestformat: "json" });
    const r = await fetch(`${this.c.base}/webservice/rest/server.php?${qs}`, {
      method: "POST", headers: { "user-agent": UA, "content-type": "application/x-www-form-urlencoded" }, body: form,
    });
    const data = await r.json();
    if (data && typeof data === "object" && !Array.isArray(data) && data.exception) {
      if (["invalidtoken", "accessexception"].includes(data.errorcode) && fn === "core_webservice_get_site_info") {
        throw new TokenInvalid("eCampus 연결이 만료됐어요. 앱에서 다시 연결해 주세요.");
      }
      throw new EcampusError(`${fn}: ${data.message || data.errorcode}`);
    }
    return data;
  }
  async tryCall(fn: string, params: Record<string, unknown> = {}) {
    try { return await this.call(fn, params); } catch (e) { console.log(`  ! ${fn} 사용 불가: ${e}`); return null; }
  }

  async siteInfo() {
    const i = await this.call("core_webservice_get_site_info");
    this.userid = +i.userid;
    return { userid: this.userid, fullname: i.fullname || "", username: i.username || "" };
  }

  async courses() {
    const res: any[] = (await this.call("core_enrol_get_users_courses", { userid: this.userid })) || [];
    const cur: any[] = [], hist: any[] = [];
    for (const c of res) {
      const end = +(c.enddate || 0);
      const item = { id: c.id, name: c.fullname || c.shortname, start: +(c.startdate || 0), end };
      hist.push(item);
      if (!(end && end < nowTs() - 60 * 86400)) cur.push(item);
    }
    hist.sort((a, b) => a.start - b.start);
    return { cur, hist };
  }

  async notices(courses: any[]) {
    if (!courses.length) return [];
    const names = new Map(courses.map((c) => [c.id, c.name]));
    const forums: any[] = (await this.tryCall("mod_forum_get_forums_by_courses", { courseids: [...names.keys()] })) || [];
    const since = nowTs() - this.c.noticeDays * 86400;
    const out: any[] = [];
    await Promise.all(forums.filter((f) => f.type === "news").map(async (f) => {
      let d = await this.tryCall("mod_forum_get_forum_discussions", { forumid: f.id, sortorder: 1, page: 0, perpage: 30 });
      if (d === null) d = await this.tryCall("mod_forum_get_forum_discussions_paginated", { forumid: f.id, page: 0, perpage: 30 });
      for (const x of d?.discussions || []) {
        const ts = x.created || x.timemodified || 0;
        if (ts < since) continue;
        const did = x.discussion || x.id;
        out.push({
          id: `n${did}`, courseid: f.course, course: names.get(f.course) || "",
          title: x.name || x.subject || "(제목 없음)", body: htmlToText(x.message || "").slice(0, 4000),
          html: (() => { const h = cleanHtml(x.message || "", this.c.base + "/"); return h.length <= 12000 ? h : ""; })(),
          author: x.userfullname || "", ts: +ts, url: `${this.c.base}/mod/forum/discuss.php?d=${did}`,
        });
      }
    }));
    return out.sort((a, b) => b.ts - a.ts);
  }

  async grades(courses: any[]) {
    const out: any[] = [];
    await Promise.all(courses.map(async (c) => {
      const res = await this.tryCall("gradereport_user_get_grade_items", { courseid: c.id, userid: this.userid });
      for (const ug of res?.usergrades || []) {
        for (const g of ug.gradeitems || []) {
          if (g.itemtype === "category") continue;
          const shown = String(g.gradeformatted || "").trim();
          const graded = !(g.graderaw == null && ["", "-"].includes(shown));
          out.push({
            id: `g${c.id}_${g.id}`, courseid: c.id, course: c.name,
            item: g.itemtype === "course" ? "강좌 총점" : (g.itemname || "(항목)"),
            total: g.itemtype === "course", graded, grade: graded ? shown : "", raw: g.graderaw ?? null,
            max: g.grademax ?? null, min: g.grademin || 0,
            weight: typeof g.weightraw === "number" ? g.weightraw : null,
            range: g.rangeformatted || "", percent: graded ? (g.percentageformatted || "") : "",
            ts: +(g.gradedategraded || g.gradedatesubmitted || 0),
            url: `${this.c.base}/grade/report/user/index.php?id=${c.id}`,
          });
        }
      }
    }));
    return out;
  }

  async assignments(courses: any[]) {
    if (!courses.length) return [];
    const names = new Map(courses.map((c) => [c.id, c.name]));
    const res = (await this.tryCall("mod_assign_get_assignments", { courseids: [...names.keys()] })) || {};
    const now = nowTs();
    const list: any[] = [];
    for (const c of res.courses || []) {
      for (const a of c.assignments || []) {
        const due = +(a.duedate || 0);
        if (due && due < now - 21 * 86400) continue;
        const cfg = new Map((a.configs || []).map((x: any) => [`${x.plugin}.${x.name}`, x.value]));
        const fmt: string[] = [];
        if (cfg.get("file.enabled") === "1") {
          const n = cfg.get("file.maxfilesubmissions"), types = cfg.get("file.filetypeslist");
          const bits = [...(n && n !== "0" ? [`최대 ${n}개`] : []), ...(types ? [types] : [])];
          fmt.push("파일 업로드" + (bits.length ? `(${bits.join(", ")})` : ""));
        }
        if (cfg.get("onlinetext.enabled") === "1") {
          const lim = cfg.get("onlinetext.wordlimit");
          fmt.push("온라인 텍스트 입력" + (lim && lim !== "0" ? `(${lim}단어 이내)` : ""));
        }
        list.push({
          id: `a${a.id}`, aid: a.id, courseid: c.id, course: names.get(c.id) || "", title: a.name || "",
          intro: htmlToText(a.intro || "").slice(0, 5000), due, cutoff: +(a.cutoffdate || 0),
          opens: +(a.allowsubmissionsfromdate || 0), format: fmt.join(" · ") || "확인 필요",
          files: (a.introattachments || []).map((f: any) => ({ name: f.filename, url: f.fileurl })),
          status: "unknown", url: `${this.c.base}/mod/assign/view.php?id=${a.cmid}`, ts: due || now,
        });
      }
    }
    await Promise.all(list.map(async (a) => {
      const st = await this.tryCall("mod_assign_get_submission_status", { assignid: a.aid });
      if (st) {
        const la = st.lastattempt || {};
        a.status = la.submission?.status || la.teamsubmission?.status || "new";
      }
      delete a.aid;
    }));
    return list;
  }

  async lectures(courses: any[]) {
    const out: any[] = [], now = nowTs();
    await Promise.all(courses.map(async (c) => {
      const comp = await this.tryCall("core_completion_get_activities_completion_status", { courseid: c.id, userid: this.userid });
      if (!comp) return;
      const state = new Map((comp.statuses || []).map((s: any) => [s.cmid, s]));
      const contents: any[] = (await this.tryCall("core_course_get_contents", { courseid: c.id })) || [];
      for (const sec of contents) {
        for (const m of sec.modules || []) {
          const mod = String(m.modname || "").toLowerCase(), name = m.name || "";
          const isLec = LECTURE_MODS.has(mod) || (/강의|동영상|영상|VOD|차시/i.test(name) &&
            !["assign", "forum", "quiz", "resource", "url", "folder", "page"].includes(mod));
          const st: any = state.get(m.id);
          if (!isLec || !st || !st.tracking) continue;
          const done = [1, 2].includes(+(st.state || 0));
          let opens = 0, close = 0;
          for (const d of m.dates || []) {
            const did = String(d.dataid || "").toLowerCase(), lab = d.label || "", ts = +(d.timestamp || 0);
            if (CLOSE_IDS.has(did) || /마감|종료|까지|Due|Close/i.test(lab)) close = ts;
            else if (["timeopen", "allowsubmissionsfromdate", "viewstart"].includes(did) || /시작|Open/i.test(lab)) opens = ts;
          }
          if (done && !(close && close > now - 7 * 86400)) continue;
          if (close && close < now - 21 * 86400) continue;
          out.push({
            id: `l${m.id}`, course: c.name, title: name, section: sec.name || "", done, opens, close, modname: mod,
            url: m.url || `${this.c.base}/mod/${mod}/view.php?id=${m.id}`, ts: close || opens || now,
          });
        }
      }
    }));
    return out;
  }

  async deadlines() {
    const now = nowTs();
    const res = await this.tryCall("core_calendar_get_action_events_by_timesort",
      { timesortfrom: now - 14 * 86400, timesortto: now + 120 * 86400, limitnum: 100 });
    return (res?.events || []).map((e: any) => ({
      id: `d${e.id}`, course: e.course?.fullname || "", title: e.name || "", ts: +(e.timesort || e.timestart || 0),
      url: e.url || e.action?.url || "", modname: e.modulename || "", instance: e.instance,
    }));
  }
}

const ASSIGN_KW = /과제|레포트|리포트|보고서|제출|assignment|homework|HW|프로젝트|발표/i;
const splitSents = (t: string) => t.split(/(?<=[.!?다])\s+|\n/).map((s) => s.trim()).filter((s) => s.length > 6);
const fmtKst = (t: number) => t ? tsToIsoKst(t).replace("T", " ") : "없음";

export async function summarizeAssignment(a: any, notices: any[], sm: Summarizer) {
  const rel = notices.filter((n) => n.courseid === a.courseid &&
    ((n.title + n.body).includes(a.title.slice(0, 12)) || ASSIGN_KW.test(n.title))).slice(0, 4);
  a.related = rel.map((n) => ({ title: n.title, url: n.url, ts: n.ts, body: n.body.slice(0, 2500) }));
  const key = "A" + await sha(a.id + a.intro + a.due + rel.map((n) => n.title + n.body).join(""));
  a.guide = await sm.cached(key,
    () => ASSIGN_PROMPT(tsToIsoKst(nowTs()).slice(0, 10), a, fmtKst(a.due), fmtKst(a.cutoff),
      rel.map((n) => `[${n.title}]\n${n.body.slice(0, 1500)}`).join("\n---\n")),
    () => {
      const sents = splitSents(a.intro || rel[0]?.body || "");
      const all = [...sents, ...splitSents(rel.map((n) => n.body).join("\n"))];
      const summ = sents.slice(0, 2);
      const extra = all.filter((s) => !summ.includes(s) && /파일명|파일\s*이름|PDF|pdf|zip|hwp|docx|분량|쪽|페이지|형식|함께\s*제출/.test(s));
      const steps: string[] = [];
      if (a.opens && a.opens > nowTs()) steps.push(`${fmtKst(a.opens)}부터 제출할 수 있어요`);
      steps.push(a.files.length ? "과제 설명과 첨부파일을 확인해요" : "과제 설명을 확인해요");
      for (const x of extra.slice(0, 3)) steps.push(x.replace(/\.$/, ""));
      steps.push(`${a.format} 방식으로 이캠퍼스에 제출해요`);
      if (a.due) steps.push(`${fmtKst(a.due)}까지 제출 버튼을 눌러 최종 제출해요`);
      const cautions = [...new Set(all.filter((s) => /감점|지각|늦은|표절|복사|0점|불인정|주의|반드시/.test(s)))].slice(0, 4);
      if (a.cutoff && a.cutoff > a.due) cautions.push(`늦은 제출은 ${fmtKst(a.cutoff)}까지만 받아요`);
      const fname = extra.filter((x) => /파일명|파일\s*이름/.test(x)).slice(0, 1).map((x) => x.replace(/\.$/, ""));
      return { summary: summ.join(" ").slice(0, 220) || a.title, steps, format: [a.format, ...fname].join(" · "), cautions };
    });
}

// ───────────── 학교 홈페이지 프로그램 ─────────────
const EXCLUDED_CATEGORIES = new Set((Deno.env.get("EXCLUDE_CATEGORIES") ?? "교육").split(",").map((x) => x.trim()).filter(Boolean));
const BOARD_NAMES: Record<string, string> = { "4": "학사공지", "6": "특강공지", "7": "장학공지", "8": "사회봉사", "9": "공모·행사" };
const APPLY_KW = /모집|신청|접수|지원자|참가자|참여자|선발\s*(요강|공고|계획|안내)|추천\s*안내|수강생|참가\s*안내|공모/;
const EXCLUDE_KW = /결과|합격자|선발자\s*(발표|명단|안내)|최종\s*선발|명단|수상자|당첨|발표\s*안내|지급\s*안내|환수|취소\s*안내|선정\s*안내|선정자/;
const OVERSEAS_KW = /해외|국제교류|교환학생|방문학생|어학연수|파견|글로벌|WEST|유학|단기연수|Global|Exchange|해외인턴/;
const EDU_KW = /특강|교육|비교과|캠프|워크숍|세미나|멘토링|튜터링|스터디|아카데미|부트캠프|과정|강좌|역량|프로그램|챌린지|클래스/;
const CONTEST_KW = /공모|대회|경진|해커톤|콘테스트|서포터즈|기자단|홍보대사/;

export function classify(board: string, title: string, body: string): string | null {
  const head = title + " " + body.slice(0, 600);
  if (OVERSEAS_KW.test(title) || (OVERSEAS_KW.test(head) && /파견|교환|연수/.test(head))) return "해외";
  if (board === "7" || title.includes("장학")) return "장학";
  if (board === "8" || title.includes("봉사")) return "봉사";
  if (board === "9" || CONTEST_KW.test(title)) return "공모·행사";
  if (board === "6" || EDU_KW.test(title)) return "교육";
  return null;
}

export function parseProgramRules(title: string, body: string, refTs: number) {
  const text = title + "\n" + body;
  const res: any = { applicable: APPLY_KW.test(title) && !EXCLUDE_KW.test(title) };
  let start: number | null = null, end: number | null = null;
  const period = /(신청|접수|지원|모집|응모|참가\s*신청|제출)\s*(기간|기한|일정|일시|마감)\s*[:：]?/g;
  for (const m of text.matchAll(period)) {
    const line = text.slice(m.index! + m[0].length, m.index! + m[0].length + 140).split("\n")[0];
    const ds = parseDates(line, refTs);
    if (ds.length) { [start, end] = ds.length > 1 ? [ds[0], ds[ds.length - 1]] : [null, ds[0]]; break; }
  }
  if (end === null) {
    const m = /\(\s*~\s*([^)]+)\)|([0-9]{1,2}\s*[./월]\s*[0-9]{1,2}\s*일?\s*(?:\([월화수목금토일]\))?)\s*까지/.exec(title);
    if (m) { const ds = parseDates((m[1] || m[2]).replace(/\//g, "."), refTs); end = ds.length ? ds[ds.length - 1] : null; }
  }
  if (start !== null && end !== null && start > end) start = null;
  if (start !== null) { const p = kstParts(start); if (p.h === 23 && p.mi === 59) start = kstTs(p.y, p.m, p.d); }
  // 결과(합격자) 발표일
  for (const m of text.matchAll(/(최종\s*)?(합격자|결과|선발자|선정자|선발\s*결과)\s*(발표|안내|통보|공고)\s*(일|일정)?\s*[:：]?/g)) {
    const line = text.slice(m.index! + m[0].length, m.index! + m[0].length + 60).split("\n")[0];
    const ds = parseDates(line, refTs);
    if (ds.length) { res.result = tsToIsoKst(ds[ds.length - 1]).slice(0, 10); if (m[1]) break; }
  }
  res.apply_start = start !== null ? tsToIsoKst(start) : null;
  res.apply_end = end !== null ? tsToIsoKst(end) : null;

  const el: any = {};
  const head = text.slice(0, 2500);
  if (/전\s*학년/.test(text)) el.grades = null;
  else {
    let gs = [...new Set([...head.matchAll(/([1-4])\s*학년/g)].map((m) => +m[1]))].sort();
    const rng = /([1-4])\s*[~\-]\s*([1-4])\s*학년/.exec(head), up = /([1-4])\s*학년\s*이상/.exec(head);
    if (rng) gs = Array.from({ length: +rng[2] - +rng[1] + 1 }, (_, i) => +rng[1] + i);
    else if (up) gs = Array.from({ length: 5 - +up[1] }, (_, i) => +up[1] + i);
    el.grades = gs.length ? gs : null;
  }
  let m = /(\d)\s*(?:개\s*)?학기\s*이상\s*(?:이수|수료|등록|재학)/.exec(text);
  el.min_semesters = m ? +m[1] : null;
  m = /평(?:점|균|점평균)[^0-9\n]{0,20}(\d\.\d{1,2})\s*(?:\/\s*4\.5\s*)?이상/.exec(text);
  el.min_gpa = m ? +m[1] : null;
  m = /(?:소득\s*)?(?:구간|분위)?\s*0?\s*[~\-]\s*(\d{1,2})\s*(?:구간|분위)/.exec(text) || /(\d{1,2})\s*(?:구간|분위)\s*이(?:하|내)/.exec(text);
  el.income_max = m ? +m[1] : null;
  el.nationality = /외국인|International Student|유학생/.test(title) ? "외국인" : text.slice(0, 1500).includes("내국인") ? "내국인" : null;
  const enr = Object.entries({ "재학": /재학생/, "휴학": /휴학생(?!.*(불가|제외))/, "졸업예정": /졸업\s*예정/, "졸업생": /졸업생/ })
    .filter(([, p]) => p.test(head)).map(([k]) => k);
  el.enrollment = enr.length ? enr : null;
  m = /(TOEIC|TOEFL|IELTS|TOPIK|JLPT|HSK|OPIc|토익|토플)[^\n]{0,40}/i.exec(text);
  el.language = m ? m[0].trim().slice(0, 60) : null;
  el.majors = null;
  el.notes = null;
  res.eligibility = el;

  const grab = (pat: RegExp, n = 220): string | null => {
    const mm = new RegExp(pat.source + "\\s*[:：]?\\s*").exec(text);
    if (!mm) return null;
    let chunk = text.slice(mm.index + mm[0].length, mm.index + mm[0].length + n);
    chunk = chunk.split(/\n\s*(?:\d{1,2}\s*[.)]|[가-하]\s*[.)]|[①-⑩■▶◦※□○])/)[0];
    return chunk.replace(/\s+/g, " ").trim() || null;
  };
  const how = grab(/(신청|지원|접수|참가)\s*방법/);
  const steps = (how || "").split(/\s*(?:→|->|>|[①-⑩]|\d\)\s)/).map((s) => s.trim()).filter(Boolean).slice(0, 5);
  res.how_to_apply = steps.length ? steps : how ? [how] : [];
  const docs = grab(/(제출\s*서류|구비\s*서류|지원\s*서류)/, 160);
  res.documents = (docs || "").split(/[,·/]|\s-\s/).map((d) => d.trim()).filter((d) => d.length > 1 && d.length < 40).slice(0, 6);
  res.benefit = grab(/(장학\s*금액|지원\s*금액|지원\s*내용|지원\s*내역|혜택|장학금\s*지급|지원금)/, 90);

  const sents = body.split(/\n|(?<=다\.)\s/).map((s) => s.trim())
    .filter((s) => s.length > 8 && s.length < 160 && s !== title && !s.includes(title.slice(0, 15)) && !/^[\d.\s:()월화수목금토일-]+$/.test(s));
  const bits: string[] = [];
  if (el.grades) bits.push(el.grades.join("·") + "학년");
  if (el.min_gpa) bits.push(`평점 ${el.min_gpa} 이상`);
  if (el.income_max !== null) bits.push(`소득 ${el.income_max}구간 이하`);
  if (el.language) bits.push("어학 성적 필요");
  res.summary = ((bits.length ? bits.join(", ") + " 대상. " : "") + (sents[0] || "")).slice(0, 200).trim() || title;
  return res;
}

async function getText(url: string): Promise<string> {
  const r = await fetch(url, { headers: { "user-agent": UA } });
  if (!r.ok) { await r.body?.cancel(); throw new Error(`HTTP ${r.status}`); }
  return await r.text();
}

export async function listBoard(c: Cfg, board: string) {
  const html = await getText(`${c.kmu}/user/kmuNews/notice/${board}/index.do`);
  const pat = new RegExp(`<a[^>]+href="((?:https?://[^"/]+)?/user/kmuNews/notice/${board}/(\\d+)/view\\.do[^"]*)"[^>]*>([\\s\\S]*?)</a>`, "g");
  const out: any[] = [], seen = new Set<string>();
  for (const m of html.matchAll(pat)) {
    const [, href, pid, inner] = m;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const lines = htmlToText(inner.replace(/<(\/?)(p|span|div|em|strong|li)\b/g, "\n<$1$2")).split("\n").map((l) => l.trim()).filter(Boolean);
    let date: number | null = null;
    for (const l of lines) {
      const dm = /(20\d{2})[.\-](\d{2})[.\-](\d{2})/.exec(l);
      if (dm) { date = kstTs(+dm[1], +dm[2], +dm[3], 9); break; }
    }
    const cand = lines.filter((l) => !/^(20\d{2}[.\-]\d{2}[.\-]\d{2}|조회수|\d+$)/.test(l) &&
      !Object.values(BOARD_NAMES).includes(l) && l.length > 4);
    let title = cand.length ? cand.reduce((a, b) => (b.length > a.length ? b : a)) : (lines[0] || "");
    title = title.replace(/\s*조회수.*$/, "").trim();
    out.push({ pid, board, title, date, url: href.startsWith("http") ? href : c.kmu + href.split("?")[0] + "?currentPageNo=1" });
  }
  return out;
}

export async function boardDetail(url: string, title: string): Promise<{ body: string; html: string }> {
  const page = await getText(url);
  const a = page.indexOf('class="view_inner"');
  if (a >= 0) {
    const start = page.indexOf(">", a) + 1;
    let end = page.indexOf('class="view_bottom"', start);
    if (end < 0) end = page.indexOf('class="info_guide_wrap"', start);
    let inner = page.slice(start, end > 0 ? page.lastIndexOf("<div", end) : start + 60000);
    inner = inner.replace(/(<\/div>\s*)+$/i, "");
    // 첨부파일 목록
    const f = page.indexOf('class="board_atc file"');
    const files: string[] = [];
    if (f >= 0 && f < start) {
      const seg = page.slice(f, page.indexOf("</ul>", f) + 5);
      for (const m of seg.matchAll(/<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
        const name = htmlToText(m[2]).trim();
        if (name) files.push(`<li><a href="${/^(javascript|#)/i.test(m[1]) ? url : m[1]}">📎 ${name}</a></li>`);
      }
    }
    let html = cleanHtml(inner, url);
    if (files.length) html += `<h4>첨부파일</h4><ul>${cleanHtml(files.join(""), url)}</ul>`;
    const text = htmlToText(inner);
    return { body: `${title}\n${text}`.slice(0, 7000), html: html.length > 20000 ? "" : html };
  }
  let text = htmlToText(page);
  const i = text.indexOf(title.slice(0, 20));
  if (i >= 0) text = text.slice(i);
  for (const marker of ["이전글", "다음글", "\n목록\n"]) {
    const j = text.indexOf(marker, 50);
    if (j > 0) text = text.slice(0, j);
  }
  return { body: text.slice(0, 7000), html: "" };
}

export async function collectPrograms(c: Cfg, sm: Summarizer, cache: Record<string, any>) {
  const now = nowTs(), since = now - c.programDays * 86400;
  let budget = c.maxDetail;
  const out: any[] = [];
  const lists = await Promise.all(c.boards.map((b) => listBoard(c, b).catch((e) => { console.log(`게시판 ${b} 실패: ${e}`); return []; })));
  for (const posts of lists) {
    for (const p of posts) {
      const b = p.board;
      if (p.date && p.date < since) continue;
      if (b === "4" && !classify(b, p.title, "")) continue;
      if (EXCLUDE_KW.test(p.title) || !APPLY_KW.test(p.title)) continue;
      const bkey = `B${b}_${p.pid}`;
      let body: string | undefined = cache[bkey]?.body;
      let html: string = cache[bkey]?.html ?? "";
      if (body === undefined || cache[bkey]?.v !== 2) {
        if (budget <= 0) { if (body === undefined) continue; }
        else {
          budget--;
          try { ({ body, html } = await boardDetail(p.url, p.title)); cache[bkey] = { body, html, v: 2, t: now }; }
          catch (e) { console.log(`본문 실패 ${p.url}: ${e}`); if (body === undefined) continue; }
        }
      }
      const ref = p.date || now;
      const info = await sm.cached("P" + await sha(p.pid + body),
        () => PROGRAM_PROMPT(tsToIsoKst(now).slice(0, 10), BOARD_NAMES[b] || b, p.title, body!.slice(0, 5000)),
        () => parseProgramRules(p.title, body!, ref));
      if (info.applicable === false) continue;
      const cat = ["장학", "교육", "해외", "공모·행사", "봉사"].includes(info.category) ? info.category : (classify(b, p.title, body) || "기타");
      if (EXCLUDED_CATEGORIES.has(cat)) continue;   // 교육(특강·비교과) 공고는 모으지 않아요
      const item: any = {
        id: `p${b}_${p.pid}`, board: BOARD_NAMES[b] || b, category: cat, title: p.title, url: p.url, ts: p.date || now,
        summary: info.summary || "", apply_start: info.apply_start, apply_end: info.apply_end, result: info.result || null, how: info.how_to_apply || [],
        documents: info.documents || [], benefit: info.benefit, elig: info.eligibility || {}, body: html ? "" : body!.slice(0, 6000), html, ai: !!info._ai,
      };
      // 포스터만 있는 공지는 직접 조사한 조건으로 채워요
      const o = PROGRAM_OVERRIDES[item.id];
      if (o?.exclude) continue;
      if (o) {
        item.elig = { ...item.elig, ...(o.el || {}) };
        if (o.start) item.apply_start = o.start;
        if (o.end) item.apply_end = o.end;
        if (o.benefit) item.benefit = o.benefit;
        if (o.result) item.result = o.result;
        if (o.result_note) item.result_note = o.result_note;
        item.result_est = !!o.result_est;
        Object.assign(item, { reqs: o.reqs || [], note: o.note || "", basis: o.basis || "", src: o.src || "", verified: true });
      }
      out.push(item);
    }
  }
  for (const k of Object.keys(cache)) if (k.startsWith("B") && (cache[k].t || 0) < now - 120 * 86400) delete cache[k];
  return out.sort((a, b) => b.ts - a.ts);
}

// ───────────── 자격 판정 (앱과 같은 규칙) ─────────────
export function judge(p: any, prof: any): "ok" | "check" | "no" {
  const e = p.elig || {}, pr = prof || {};
  let ok = 0, check = 0, no = 0;
  const cmp = (cond: unknown, has: boolean, good: boolean) => { if (!cond) return; if (!has) check++; else if (good) ok++; else no++; };
  cmp(e.grades?.length, pr.grade != null, (e.grades || []).includes(Math.min(pr.grade || 0, 4)));
  cmp(e.min_semesters, pr.sems != null, (pr.sems || 0) >= (e.min_semesters || 0));
  cmp(e.min_gpa, pr.gpa != null, (pr.gpa || 0) >= (e.min_gpa || 0));
  cmp(e.income_max != null, pr.income != null, (pr.income ?? 99) <= (e.income_max ?? 0));
  cmp(e.nationality, !!pr.nat, pr.nat === e.nationality);
  cmp(e.enrollment?.length, !!pr.status, (e.enrollment || []).includes(pr.status));
  cmp(e.next_sems?.length, pr.sems != null, (e.next_sems || []).includes((pr.sems || 0) + 1));
  if (e.open) ok++;
  if ((p.reqs || []).length && !(prof?._match || {})[p.id]) no++;   // 특정 대상 조건 (본인이 '해당돼요' 표시 전까지)
  if (e.language) check++;
  if (no) return "no";
  return ok && !check ? "ok" : "check";
}
export const applyEndTs = (p: any) => isoKstToTs(p.apply_end);

// ───────────── 토큰 암호화 (AES-256-GCM) ─────────────
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function aesKey(keyB64: string) {
  return await crypto.subtle.importKey("raw", unb64(keyB64), "AES-GCM", false, ["encrypt", "decrypt"]);
}
const AAD = new TextEncoder().encode("ecampus-token");
export async function seal(keyB64: string, text: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, await aesKey(keyB64), new TextEncoder().encode(text)));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return b64(out);
}
export async function unseal(keyB64: string, blob: string) {
  const raw = unb64(blob);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: AAD }, await aesKey(keyB64), raw.slice(12));
  return new TextDecoder().decode(pt);
}
export const newKey = () => b64(crypto.getRandomValues(new Uint8Array(32)));

// ───────────── 한 사람 수집 ─────────────
export async function collectUser(c: Cfg, token: string, userid: number, sm: Summarizer) {
  const ec = new Ecampus(c, token, userid);
  await ec.siteInfo();
  const { cur, hist } = await ec.courses();
  const [notices, grades, assignments, lectures, deadlines0] = await Promise.all([
    ec.notices(cur), ec.grades(cur), ec.assignments(cur), ec.lectures(cur), ec.deadlines()]);
  for (const a of assignments) await summarizeAssignment(a, notices, sm);
  const aid = new Set(assignments.map((a: any) => String(a.id).slice(1)));
  const deadlines = deadlines0.filter((d: any) => !(d.modname === "assign" && aid.has(String(d.instance))));
  for (const n of notices) delete n.courseid;
  return { courses: cur.map((c) => c.name), history: hist, notices, grades, assignments, lectures, deadlines };
}
