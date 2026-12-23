import { expect, test } from "@playwright/test";
import { organizerDid, organizerSession, smokeOrigin } from "./fixtures.mjs";

const path = `/private-groups/${encodeURIComponent(organizerDid)}/b4446619-d7c2-443e-97cd-a0b78c94ee57`;

test("private groups are discoverable as a feature while group URLs require sign-in and authorization", async ({ page, context, request }) => {
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === smokeOrigin ? route.continue() : route.abort(),
  );
  await page.goto("/groups");
  await page.getByRole("link", { name: "Private groups (preview)" }).click();
  await expect(page.getByText("Preview", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in to get started" })).toBeVisible();

  const anonymous = await request.get(path, { maxRedirects: 0 });
  expect(anonymous.status()).toBe(303);
  expect(new URL(anonymous.headers().location, smokeOrigin).pathname).toBe("/auth/login");
  expect(anonymous.headers()["cache-control"]).toBe("private, no-store");
  expect(anonymous.headers()["x-robots-tag"]).toContain("noindex");

  await context.addCookies([{ name: "devrelish_session", value: organizerSession, url: smokeOrigin }]);
  await page.goto(path);
  await expect(page.getByRole("button", { name: "Authorize private group management" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Members" })).toHaveCount(0);
  const post = await context.request.post(path, {
    headers: { Origin: smokeOrigin },
    form: { action: "add-member", account: "guest.example.test" },
  });
  expect(post.status()).toBe(403);
  expect(post.headers()["cache-control"]).toBe("private, no-store");

  const deletion = await context.request.post(`${path}/delete`, {
    headers: { Origin: smokeOrigin },
    form: { confirmation: "DELETE" },
  });
  expect(deletion.status()).toBe(403);
  expect(deletion.headers()["cache-control"]).toBe("private, no-store");
});
