import { Temporal } from "@js-temporal/polyfill";
import { normalizeTimeZone } from "./timezone";

export function isAllDayDate(value: string | null | undefined): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value ?? "");
}

export function lumaEventInstant(value: string, timeZone: string): string {
  return isAllDayDate(value) ? Temporal.PlainDate.from(value).toZonedDateTime(timeZone).toInstant().toString() : value;
}

export function lumaLocalInput(value: string | null, timeZone: string): string {
  if (!value || isAllDayDate(value)) return value ?? "";
  return Temporal.Instant.from(value).toZonedDateTimeISO(timeZone).toPlainDateTime().toString({ smallestUnit: "minute" });
}

export function resolveLumaSchedule(start: string, end: string | null, timeZone: string) {
  const zone = normalizeTimeZone(timeZone);
  if (!zone) throw new Error("Choose a valid timezone.");

  if (isAllDayDate(start)) {
    const firstDay = Temporal.PlainDate.from(start);
    if (end && !isAllDayDate(end)) throw new Error("An all-day event needs an all-day end date.");
    const lastDay = end ? Temporal.PlainDate.from(end) : firstDay.add({ days: 1 });
    if (Temporal.PlainDate.compare(lastDay, firstDay) <= 0) throw new Error("The event must end after it starts.");
    return {
      startsAt: firstDay.toString(),
      endsAt: lastDay.toString(),
      timeZone: zone,
      date: new Date(`${firstDay}T00:00:00Z`),
      time: "00:00",
      endTime: null,
      startMs: firstDay.toZonedDateTime(zone).epochMilliseconds,
      endMs: lastDay.toZonedDateTime(zone).epochMilliseconds,
    };
  }

  const toInstant = (value: string) => {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(value)) {
      return Temporal.PlainDateTime.from(value).toZonedDateTime(zone, { disambiguation: "reject" }).toInstant();
    }
    return Temporal.Instant.from(value);
  };

  const first = toInstant(start);
  const last = end ? toInstant(end) : null;
  if (last && Temporal.Instant.compare(last, first) <= 0) throw new Error("The event must end after it starts.");
  const localStart = first.toZonedDateTimeISO(zone);
  return {
    startsAt: first.toString({ smallestUnit: "millisecond" }),
    endsAt: last?.toString({ smallestUnit: "millisecond" }) ?? null,
    timeZone: zone,
    date: new Date(`${localStart.toPlainDate()}T00:00:00Z`),
    time: localStart.toPlainTime().toString({ smallestUnit: "minute" }),
    endTime: last?.toZonedDateTimeISO(zone).toPlainTime().toString({ smallestUnit: "minute" }) ?? null,
    startMs: first.epochMilliseconds,
    endMs: last?.epochMilliseconds ?? first.epochMilliseconds,
  };
}

export function lumaListingSchedule(schedule: ReturnType<typeof resolveLumaSchedule>) {
  return {
    date: schedule.date,
    time: schedule.time,
    endTime: schedule.endTime,
    lumaStartsAt: schedule.startsAt,
    lumaEndsAt: schedule.endsAt,
    lumaTimeZone: schedule.timeZone,
  };
}
