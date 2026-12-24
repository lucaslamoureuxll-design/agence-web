// Rédaction par l'IA. La clé Anthropic reste ici, dans les secrets Supabase (ANTHROPIC_API_KEY).
import Anthropic from "npm:@anthropic-ai/sdk@1.25.0";
import { createClient } from "npm:@supabase/supabase-js@2.121.0";

const cors = {
  "access-control-allow-origin": "*", // l'accès est contrôlé par la session, pas par l'origine
  "access-control-allow-headers": "authorization, apikey, content-type",
  "access-control-allow-methods": "POST, OPTIONS",
};
const rep = (status: number, corps: unknown) => Response.json(corps, { status, headers: cors });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (req.method !== "POST") return rep(405, { code: "methode" });

  // La base vérifie la session et l'appartenance aux membres.
  const sb = createClient(Deno.env.get("SUPABASE_URL")!, req.headers.get("apikey") ?? "-", {
    global: { headers: { Authorization: req.headers.get("authorization") ?? "" } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: membre, error } = await sb.rpc("mon_acces");
  if (error) return rep(401, { code: "session_expired" });
  if (membre !== true) return rep(403, { code: "not_granted" });

  const cle = Deno.env.get("ANTHROPIC_API_KEY");
  if (!cle) return rep(503, { code: "ia_absente" });

  const { prompt } = await req.json().catch(() => ({}));
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 100_000) return rep(400, { code: "demande" });

  const client = new Anthropic({ apiKey: cle, timeout: 120_000, maxRetries: 1 });
  try {
    const m = await client.beta.messages.create({
      model: "claude-opus-5-6",
      max_tokens: 16000,
      output_config: { effort: "medium" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system: "Réponds uniquement avec l'objet JSON demandé, sans texte autour ni bloc de code.",
      messages: [{ role: "user", content: prompt }],
    }, { signal: req.signal });
    if (m.stop_reason === "refusal") return rep(422, { code: "refused" });
    if (m.stop_reason !== "end_turn") return rep(502, { code: "invalid_json" });
    const texte = m.content.map((b) => (b.type === "text" ? b.text : "")).join("");
    try {
      return rep(200, { resultat: JSON.parse(texte.slice(texte.indexOf("{"), texte.lastIndexOf("}") + 1)) });
    } catch {
      return rep(502, { code: "invalid_json" });
    }
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return rep(503, { code: "ia_absente" });
    if (e instanceof Anthropic.RateLimitError) return rep(429, { code: "rate_limited" });
    if (e instanceof Anthropic.APIError) console.error("Anthropic", e.status, e.message);
    else console.error(e);
    return rep(502, { code: "erreur" });
  }
});
