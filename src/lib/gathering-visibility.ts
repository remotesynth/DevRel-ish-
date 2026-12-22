import { and, eq, isNotNull, Meetups, ne, or } from "astro:db";
import { isCommunityEventHidden, isListedCommunityEvent } from "./community-event-moderation";

export const publicGathering = and(
  ne(Meetups.status, "unavailable"),
  or(eq(Meetups.adopted, false), isNotNull(Meetups.atSourceCheckedAt)),
  isListedCommunityEvent(Meetups.atEventUri),
);

export async function canViewGathering(meetup: Pick<typeof Meetups.$inferSelect, "status" | "adopted" | "atSourceCheckedAt" | "atEventUri">) {
  return meetup.status !== "unavailable" && (!meetup.adopted || !!meetup.atSourceCheckedAt) &&
    (!meetup.atEventUri || !await isCommunityEventHidden(meetup.atEventUri));
}
