import { createClient } from "npm:@supabase/supabase-js@2";
import { SupabaseDb } from "../_shared/db.ts";
import { makeApi } from "./handler.ts";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const db = new SupabaseDb(URL_, SERVICE);

Deno.serve(makeApi(db, {
  baseUrl: URL_,
  getUser: async (jwt) => {
    const { data, error } = await db.sb.auth.getUser(jwt);
    return error || !data.user ? null : { id: data.user.id, email: data.user.email };
  },
  kick: async (uid) => {
    const secret = await db.setting("cron_secret");
    const r = await fetch(`${URL_}/functions/v1/checker`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cron-secret": secret || "", "x-region": "ap-northeast-2" },
      body: JSON.stringify({ mode: "user", user: uid }),
    });
    return await r.text();
  },
}));
