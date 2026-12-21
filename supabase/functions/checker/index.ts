import { SupabaseDb } from "../_shared/db.ts";
import { makeChecker } from "./handler.ts";

const handler = makeChecker(new SupabaseDb(), {
  baseUrl: Deno.env.get("SUPABASE_URL")!,
  serviceKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
});
Deno.serve(handler);
