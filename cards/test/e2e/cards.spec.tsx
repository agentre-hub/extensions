import { createRequire } from "node:module";
import path from "node:path";

const agentreRoot = process.env.AGENTRE_REPO?.trim();
if (!agentreRoot) {
  throw new Error(
    "AGENTRE_REPO environment variable is required (path to an agentre checkout with e2e dependencies installed).",
  );
}
const require = createRequire(path.join(agentreRoot, "e2e/package.json"));
const { expect, test } = require("@playwright/test");

const innerFrame = (page: any) =>
  page.frameLocator("iframe").frameLocator("#agentre-sandbox-inner");

test("built ui/index.html inside real SurfaceFrame: drag slider recalculates, click button sends exactly one message, frozen after reply", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByTestId("host-ready")).toHaveText("ready");

  const inner = innerFrame(page);
  await expect(inner.getByText("存储成本估算")).toBeVisible();
  await expect(inner.locator(".hc-stat-value")).toHaveText("40");

  // SurfaceFrame Tailwind layout classes applied: iframe fills its container width (not default 300px)
  const containerBox = await page.getByTestId("surface-container").boundingBox();
  const iframe = page.locator("iframe");
  const iframeBox = await iframe.boundingBox();
  expect(containerBox).not.toBeNull();
  expect(iframeBox).not.toBeNull();
  expect(containerBox!.width).toBeGreaterThan(500);
  expect(Math.abs(iframeBox!.width - containerBox!.width)).toBeLessThanOrEqual(2);

  // Real mouse drag across the slider track recalculates the stat live
  const slider = inner.getByRole("slider");
  const box = await slider.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.move(box!.x + box!.width * 0.15, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width * 0.8, box!.y + box!.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => Number((await inner.locator(".hc-stat-value").textContent()) ?? "0"))
    .toBeGreaterThan(100);

  // Fine-tune with keyboard to exact value 80 (step index 7 -> monthly = 160)
  await slider.focus();
  await expect(slider).toBeFocused();
  await page.keyboard.press("Home");
  for (let i = 0; i < 7; i++) {
    await page.keyboard.press("ArrowRight");
  }
  await expect(inner.locator(".hc-stat-value")).toHaveText("160");

  // Height settled without oscillating
  await expect.poll(async () => (await iframe.boundingBox())?.height ?? 0).toBeGreaterThan(180);
  const settledHeights = JSON.parse((await page.getByTestId("host-heights").textContent()) ?? "[]");
  expect(settledHeights.length).toBeLessThan(15);

  // Plain text version reported to host
  await expect(page.getByTestId("host-text")).toContainText("存储成本估算");

  // Click submit button -> exactly one message received by host
  const submitBtn = inner.getByRole("button", { name: "确认方案" });
  await submitBtn.click();

  await expect
    .poll(async () => {
      const msgs = JSON.parse((await page.getByTestId("host-messages").textContent()) ?? "[]");
      return msgs.length;
    })
    .toBe(1);

  const msgs = JSON.parse((await page.getByTestId("host-messages").textContent()) ?? "[]");
  expect(msgs).toHaveLength(1);
  expect(msgs[0].text).toContain("存储成本估算");
  expect(msgs[0].text).toContain("80");
  expect(msgs[0].text).toContain("160");

  // Frozen after host passes reply back
  await expect(submitBtn).toBeDisabled();
  await expect(inner.getByRole("slider")).toHaveCount(0);
});

test("built ui/index.html inside real SurfaceFrame: canSend=false disables button and shows host reason while slider still recalculates", async ({
  page,
}) => {
  await page.goto("/?canSend=false&reason=%E8%AE%BE%E5%A4%87%E5%B7%B2%E7%A6%BB%E7%BA%BF");
  await expect(page.getByTestId("host-ready")).toHaveText("ready");

  const inner = innerFrame(page);
  await expect(inner.getByText("设备已离线")).toBeVisible();
  await expect(inner.getByRole("button", { name: "确认方案" })).toBeDisabled();

  const slider = inner.getByRole("slider");
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  await expect(inner.locator(".hc-stat-value")).toHaveText("60");
});
