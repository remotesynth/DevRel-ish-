import type { Mode } from "./gathering-input";

export const MAX_LUMA_EVENTS = 50;
export const MAX_CALENDAR_BYTES = 1024 * 1024;
export const MOCK_LUMA_FEED_URL = "http://127.0.0.1:4179/ics/get?entity=calendar&id=cal-DevRelishMock";

export interface LumaDraft {
  url: string;
  uid: string | null;
  title: string;
  startsAt: string;
  endsAt: string | null;
  timeZone: string;
  mode: Mode;
  description?: string;
  venue?: string;
  existingId?: string;
  synced?: boolean;
}
