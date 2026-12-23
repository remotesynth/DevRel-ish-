import { expect, test, type Page } from "@playwright/test";
import { daysFromNow, gathering, organizerSession, smokeOrigin } from "./fixtures.mjs";

test.beforeEach(async ({ context }) => {
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === smokeOrigin ? route.continue() : route.abort(),
  );
});

function listingRsvp(page: Page, title: string) {
  return page.getByRole("article").filter({ has: page.getByRole("heading", { name: title, exact: true }) })
    .getByRole("link", { name: "RSVP" });
}

test("a visitor can discover an event, RSVP by email, and release their spot", async ({ page, request }) => {
  await page.goto("/gatherings");
  await listingRsvp(page, gathering.title).click();
  await expect(page.getByRole("heading", { name: gathering.title, exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: gathering.joinUrl })).toHaveCount(0);
  const calendar = await request.get(`/api/calendar/${gathering.id}`);
  expect(calendar.ok()).toBe(true);
  const calendarBody = await calendar.text();
  expect(calendarBody).toContain(`SUMMARY:${gathering.title}`);
  expect(calendarBody).not.toContain(gathering.joinUrl);

  await page.getByLabel("Your name").fill("Sample Attendee");
  await page.getByLabel("Email address").fill("attendee@example.test");
  await page.getByLabel("Job title").fill("Developer");
  await page.getByLabel("Company").fill("Example Labs");
  // The live form requires three seconds between rendering and submitting.
  const formOpenedAt = Number(await page.locator('input[name="_t"]').getAttribute("value"));
  await expect.poll(() => Date.now() - formOpenedAt).toBeGreaterThanOrEqual(3_000);
  await page.getByRole("button", { name: "Count me in!" }).click();
  await expect(page.getByRole("heading", { name: "You're in!" })).toBeVisible();
  await expect(page.getByRole("link", { name: gathering.joinUrl })).toBeVisible();

  const cancelUrl = (await page.locator("#cancel-url").textContent())?.trim() ?? "";
  expect(cancelUrl).toContain(`/gatherings/${gathering.id}/cancel/`);
  await page.goto(cancelUrl);
  await page.getByRole("button", { name: "Yes, cancel my RSVP" }).click();
  await expect(page.getByRole("heading", { name: "RSVP cancelled" })).toBeVisible();
  await page.goto(`/gatherings/${gathering.id}/rsvp`);
  await expect(page.getByRole("button", { name: "Count me in!" })).toBeVisible();
});

test("signed-out visitors are sent to sign-in from the organizer dashboard", async ({ page }) => {
  await page.goto("/dashboard/gatherings/new");
  await expect(page).toHaveURL("/auth/login");
  await expect(page.getByLabel("AT Protocol handle")).toBeVisible();
});

test("an organizer can create a public gathering and cancel it", async ({ page, context }) => {
  await context.addCookies([{ name: "devrelish_session", value: organizerSession, url: smokeOrigin }]);
  await page.goto("/dashboard/gatherings/new");

  const title = "Organizer Smoke Meetup";
  await page.getByLabel("Gathering title").fill(title);
  await page.getByLabel("Description").fill("A public meetup created through the organizer dashboard.");
  await page.getByLabel("Date *", { exact: true }).fill(daysFromNow(14).slice(0, 10));
  await page.getByLabel("Venue name").fill("Community Center");
  await page.getByRole("button", { name: "Create gathering" }).click();
  await expect(page.getByRole("status")).toContainText("Gathering created successfully");

  await page.goto("/gatherings");
  await listingRsvp(page, title).click();
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  const gatheringUrl = page.url();

  await page.goto("/dashboard/gatherings");
  await page.getByRole("row").filter({ hasText: title }).getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Yes, cancel it" }).click();
  await expect(page.getByRole("row").filter({ hasText: title })).toContainText("Cancelled");
  await page.goto(gatheringUrl);
  await expect(page.getByText("This gathering has been cancelled.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Count me in!" })).toHaveCount(0);
});
