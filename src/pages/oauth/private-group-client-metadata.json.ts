import type { APIRoute } from "astro";
import { buildKeyset, productionPublicUrl } from "../../lib/atproto-oauth";
import { privateGroupClientMetadata } from "../../lib/private-group-oauth";

export const GET: APIRoute = async () => {
  try {
    const origin = productionPublicUrl();
    const [key] = await buildKeyset();
    return Response.json({ ...privateGroupClientMetadata(origin), jwks: { keys: [key.publicJwk] } });
  } catch {
    return new Response("Private Groups OAuth is unavailable", { status: 503 });
  }
};
