export const smokeOrigin = "http://127.0.0.1:4327";
export const organizerSession = "devrelish-smoke-organizer";
export const organizerDid = "did:plc:abcdefghijklmnopqrstuvwx";

export const gathering = {
  id: "smoke-workshop",
  title: "Community Workshop",
  joinUrl: "https://meet.example.test/workshop",
};

export function daysFromNow(days) {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}
