import type { APIRoute } from "astro";
import { buildKeyset, productionPublicUrl } from "../../lib/atproto-oauth";
import { groupClientMetadata } from "../../lib/atmosphere-group-oauth";

export const prerender = false;

export const GET: APIRoute = async () => {
  try {
    const metadata = groupClientMetadata(productionPublicUrl());
    const [key] = await buildKeyset();
    const publicKey = key.publicJwk;
    if (publicKey) return Response.json({ ...metadata, jwks: { keys: [publicKey] } });
  } catch {
    // Providers need a valid public client document to start consent.
  }
  return new Response("Group authorization is unavailable", { status: 503 });
};
