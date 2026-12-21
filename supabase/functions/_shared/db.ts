// 데이터베이스 접근 (service role). 테스트에서는 같은 모양의 메모리 구현으로 바꿔 끼워요.
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2";
import { newKey } from "./core.ts";
import { newVapidKeys, type PushSub, type Vapid } from "./webpush.ts";

export interface UserRow {
  user_id: string;
  doc: any;
  topic: string;
  token?: { token_enc: string; moodle_userid: number } | null;
  link?: { username: string; fullname: string; status: string } | null;
  events: any[];
  subs?: PushSub[];
}

export interface Db {
  setting(key: string): Promise<string | null>;
  setSetting(key: string, value: string): Promise<void>;
  shared(key: string): Promise<any | null>;
  putShared(key: string, value: any): Promise<void>;
  users(): Promise<string[]>;
  user(uid: string): Promise<UserRow | null>;
  state(uid: string): Promise<any>;
  putState(uid: string, state: any): Promise<void>;
  data(uid: string): Promise<any>;
  putData(uid: string, data: any): Promise<void>;
  saveLink(uid: string, link: { username: string; fullname: string }, token: { token_enc: string; moodle_userid: number }): Promise<void>;
  updateLink(uid: string, fields: Record<string, unknown>): Promise<void>;
  deleteLink(uid: string): Promise<void>;
  deleteUser(uid: string): Promise<void>;
  addSub(uid: string, sub: PushSub): Promise<void>;
  feedKey(uid: string): Promise<string | null>;
  portal(uid: string): Promise<{ username: string; pw_enc: string; status: string } | null>;
  savePortal(uid: string, username: string, pw_enc: string): Promise<void>;
  updatePortal(uid: string, fields: Record<string, unknown>): Promise<void>;
  deletePortal(uid: string): Promise<void>;
  setFeedKey(uid: string, key: string): Promise<void>;
  delSub(endpoint: string, uid?: string): Promise<void>;
}

const must = <T>(r: { data: T; error: any }): T => { if (r.error) throw new Error(r.error.message); return r.data; };

export class SupabaseDb implements Db {
  sb: SupabaseClient;
  constructor(url = Deno.env.get("SUPABASE_URL")!, key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!) {
    this.sb = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  }
  async setting(key: string) {
    return must(await this.sb.from("app_settings").select("value").eq("key", key).maybeSingle())?.value ?? null;
  }
  async setSetting(key: string, value: string) {
    must(await this.sb.from("app_settings").upsert({ key, value }));
  }
  async shared(key: string) {
    return must(await this.sb.from("shared").select("value").eq("key", key).maybeSingle())?.value ?? null;
  }
  async putShared(key: string, value: any) {
    must(await this.sb.from("shared").upsert({ key, value, updated_at: new Date().toISOString() }));
  }
  async users() {
    return (must(await this.sb.from("profiles").select("user_id")) as any[]).map((r) => r.user_id);
  }
  async user(uid: string): Promise<UserRow | null> {
    const [p, t, l, e, s] = await Promise.all([
      this.sb.from("profiles").select("user_id,doc,topic").eq("user_id", uid).maybeSingle(),
      this.sb.from("ecampus_tokens").select("token_enc,moodle_userid").eq("user_id", uid).maybeSingle(),
      this.sb.from("ecampus_links").select("username,fullname,status").eq("user_id", uid).maybeSingle(),
      this.sb.from("events").select("id,title,start,memo,remind,color,done").eq("user_id", uid),
      this.sb.from("push_subs").select("endpoint,p256dh,auth").eq("user_id", uid),
    ]);
    const prof = must(p) as any;
    if (!prof) return null;
    return { ...prof, token: must(t), link: must(l), events: must(e) as any[], subs: (s.error ? [] : s.data) as PushSub[] };
  }
  async state(uid: string) {
    return must(await this.sb.from("user_state").select("state").eq("user_id", uid).maybeSingle())?.state ?? {};
  }
  async putState(uid: string, state: any) {
    must(await this.sb.from("user_state").upsert({ user_id: uid, state }));
  }
  async data(uid: string) {
    return must(await this.sb.from("user_data").select("data").eq("user_id", uid).maybeSingle())?.data ?? {};
  }
  async putData(uid: string, data: any) {
    must(await this.sb.from("user_data").upsert({ user_id: uid, data, updated_at: new Date().toISOString() }));
  }
  async saveLink(uid: string, link: { username: string; fullname: string }, token: { token_enc: string; moodle_userid: number }) {
    must(await this.sb.from("ecampus_tokens").upsert({ user_id: uid, ...token }));
    must(await this.sb.from("ecampus_links").upsert({ user_id: uid, ...link, status: "ok", linked_at: new Date().toISOString() }));
  }
  async updateLink(uid: string, fields: Record<string, unknown>) {
    must(await this.sb.from("ecampus_links").update(fields).eq("user_id", uid));
  }
  async deleteLink(uid: string) {
    must(await this.sb.from("ecampus_tokens").delete().eq("user_id", uid));
    must(await this.sb.from("ecampus_links").delete().eq("user_id", uid));
  }
  async portal(uid: string) {
    const r = await this.sb.from("portal_links").select("username,pw_enc,status").eq("user_id", uid).maybeSingle();
    return r.error ? null : (r.data as any);
  }
  async savePortal(uid: string, username: string, pw_enc: string) {
    must(await this.sb.from("portal_links").upsert({ user_id: uid, username, pw_enc, status: "ok", message: null, linked_at: new Date().toISOString() }));
  }
  async updatePortal(uid: string, fields: Record<string, unknown>) {
    must(await this.sb.from("portal_links").update(fields).eq("user_id", uid));
  }
  async deletePortal(uid: string) {
    must(await this.sb.from("portal_links").delete().eq("user_id", uid));
  }
  async feedKey(uid: string) {
    return (must(await this.sb.from("profiles").select("feed_key").eq("user_id", uid).maybeSingle()) as any)?.feed_key ?? null;
  }
  async setFeedKey(uid: string, key: string) {
    must(await this.sb.from("profiles").update({ feed_key: key }).eq("user_id", uid));
  }
  async addSub(uid: string, sub: PushSub) {
    must(await this.sb.from("push_subs").upsert({ user_id: uid, endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth }));
    // 한 사람당 기기 10대까지
    const rows = must(await this.sb.from("push_subs").select("endpoint").eq("user_id", uid).order("created_at", { ascending: false })) as any[];
    for (const r of rows.slice(10)) await this.delSub(r.endpoint);
  }
  async delSub(endpoint: string, uid?: string) {
    let q = this.sb.from("push_subs").delete().eq("endpoint", endpoint);
    if (uid) q = q.eq("user_id", uid);
    must(await q);
  }
  async deleteUser(uid: string) {
    const { error } = await this.sb.auth.admin.deleteUser(uid);   // 모든 테이블은 on delete cascade
    if (error) throw new Error(error.message);
  }
}

// 토큰 암호화 키·예약 실행 비밀값이 없으면 처음 한 번 만들어요.
export async function ensureSecrets(db: Db, baseUrl?: string) {
  let key = await db.setting("token_key");
  if (!key) { await db.setSetting("token_key", newKey()); key = await db.setting("token_key"); }
  if (!(await db.setting("cron_secret"))) await db.setSetting("cron_secret", newKey().replace(/[^A-Za-z0-9]/g, ""));
  if (baseUrl && (await db.setting("base_url")) !== baseUrl) await db.setSetting("base_url", baseUrl);
  return key!;
}

// 웹 푸시용 서버 키 (처음 한 번 만들어 저장)
export async function vapid(db: Db, subject: string): Promise<Vapid> {
  let pub = await db.setting("vapid_pub"), priv = await db.setting("vapid_priv");
  if (!pub || !priv) {
    const k = await newVapidKeys();
    await db.setSetting("vapid_priv", JSON.stringify(k.privateJwk));
    await db.setSetting("vapid_pub", k.publicKey);
    pub = await db.setting("vapid_pub"); priv = await db.setting("vapid_priv");
  }
  return { publicKey: pub!, privateJwk: JSON.parse(priv!), subject };
}
