import type { APIRoute } from "astro";
import { and, db, eq, Groups, LumaCalendarFeeds } from "astro:db";
import { disconnectLumaCalendar, refreshLumaCalendar } from "../../../lib/luma-sync";

export const prerender = false;

export const POST: APIRoute = async ({ locals, request, redirect }) => {
  if (!locals.user) return redirect("/auth/login", 303);
  const groupId = locals.user.groupId;
  if (!groupId) return new Response("A group is required.", { status: 403 });
  const [group] = await db.select({ id: Groups.id }).from(Groups)
    .where(and(eq(Groups.id, groupId), eq(Groups.status, "active")));
  if (!group) return new Response("This group is unavailable.", { status: 403 });

  const page = "/dashboard/gatherings/import-luma";
  const action = (await request.formData()).get("action");
  if (action === "disconnect") {
    await disconnectLumaCalendar(groupId);
    return redirect(page + "?sync=disconnected", 303);
  }
  if (action === "refresh") {
    const [feed] = await db.select({ groupId: LumaCalendarFeeds.groupId }).from(LumaCalendarFeeds)
      .where(eq(LumaCalendarFeeds.groupId, groupId));
    const result = feed ? await refreshLumaCalendar(groupId, true) : "disconnected";
    return redirect(`${page}?sync=${result}`, 303);
  }
  return new Response("Choose a calendar sync action.", { status: 400 });
};
