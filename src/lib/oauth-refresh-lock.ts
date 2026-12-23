import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { RuntimeLock } from "@atproto/oauth-client-node";
import { and, db, eq, lt, OAuthState } from "astro:db";

// A refresh token rotates on use. Serialize refresh across function instances
// with a lease in the same database as the encrypted grant.
export function oauthRefreshLock(prefix: string): RuntimeLock {
  return async (name, run) => {
    const key = prefix + name;
    const owner = randomUUID();
    for (let attempt = 0; attempt < 8; attempt++) {
      const now = new Date();
      const lease = { key, value: owner, expiresAt: new Date(now.getTime() + 90_000) };
      const [locked] = await db.insert(OAuthState).values(lease).onConflictDoUpdate({
        target: OAuthState.key,
        set: lease,
        setWhere: lt(OAuthState.expiresAt, now),
      }).returning({ key: OAuthState.key });
      if (locked) {
        try {
          return await run();
        } finally {
          await db.delete(OAuthState).where(and(eq(OAuthState.key, key), eq(OAuthState.value, owner)));
        }
      }
      await delay(250);
    }
    throw new Error("Another request is refreshing this authorization");
  };
}
