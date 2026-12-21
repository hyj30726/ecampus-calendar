import { SupabaseDb } from "../_shared/db.ts";
import { makeChecker } from "./handler.ts";

const handler = makeChecker(new SupabaseDb(), {
  baseUrl: Deno.env.get("SUPABASE_URL")!,
  serviceKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  setupToken: Deno.env.get("SETUP_TOKEN") ?? "",   // 배포할 때마다 새로 만들어지는 일회용 설정 토큰
});
Deno.serve(handler);
