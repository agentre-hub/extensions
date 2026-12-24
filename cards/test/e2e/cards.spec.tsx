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

  // Card without a mermaid diagram must never request the mermaid runtime asset
  await expect(page.getByTestId("host-assets")).toHaveText("[]");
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
  await expect(page.getByTestId("host-assets")).toHaveText("[]");
});

for (const theme of ["light", "dark"] as const) {
  test(`built ui/index.html inside real SurfaceFrame (${theme}): renders mermaid diagram on demand via asset + blob sandbox and opens viewer with expand`, async ({
    page,
  }) => {
    await page.goto(`/?scenario=diagram&theme=${theme}`);
    await expect(page.getByTestId("host-ready")).toHaveText("ready");

    const inner = innerFrame(page);
    await expect(inner.getByText("发布审批流")).toBeVisible();
    await expect(inner.locator("html")).toHaveAttribute("data-theme", theme);

    // Asset requested lazily from host via surface/asset
    await expect(page.getByTestId("host-assets")).toHaveText('["ui/mermaid.min.js"]');

    // Library renders real SVG diagram inside its nested sandboxed iframe
    const svg = inner.locator(".siu-mmd-stage svg");
    await expect(svg).toBeVisible({ timeout: 20_000 });
    await expect(inner.locator(".siu-mmd")).toHaveAttribute("data-state", "ready");
    const svgBox = await svg.boundingBox();
    expect(svgBox).not.toBeNull();
    expect(svgBox!.width).toBeGreaterThan(80);
    expect(svgBox!.height).toBeGreaterThan(80);

    // Other parts of the card keep rendering normally
    await expect(inner.locator(".hc-stat-value")).toHaveText("12");

    // Click rendered diagram -> library opens viewer AND SurfaceFrame expands fullscreen
    const entry = inner.locator(".siu-mmd-entry.is-interactive");
    await expect(entry).toBeVisible();
    await entry.click();

    const hostCollapseBtn = page.getByRole("button", { name: "收起" });
    await expect(hostCollapseBtn).toBeVisible();
    const viewer = inner.locator(".siu-mmd-viewer");
    await expect(viewer).toBeVisible();
    await expect(viewer).toHaveAttribute("data-theme", theme);

    // Expanded iframe fills dialog viewport height rather than collapsing back to inline card height
    const viewport = page.viewportSize();
    const viewerBox = await viewer.boundingBox();
    expect(viewerBox).not.toBeNull();
    expect(viewerBox!.height).toBeGreaterThan((viewport?.height ?? 600) * 0.7);

    // Switch to Code tab inside viewer and verify source is visible
    await viewer.getByRole("tab", { name: /代码|Code/ }).click();
    await expect(viewer.locator(".siu-mmd-viewer-pre")).toContainText("flowchart TD");
    await expect(viewer.locator(".siu-mmd-viewer-pre")).toContainText("发布上线");

    // Close viewer via its own close button -> SurfaceFrame collapses back to inline
    await viewer.locator(".siu-mmd-vbtn-close").click();
    await expect(viewer).toHaveCount(0);
    await expect(hostCollapseBtn).toHaveCount(0);

    // Re-open viewer and close via host collapse button -> viewer closes cleanly too
    await entry.click();
    await expect(viewer).toBeVisible();
    await expect(hostCollapseBtn).toBeVisible();
    await hostCollapseBtn.click();
    await expect(hostCollapseBtn).toHaveCount(0);
    await expect(viewer).toHaveCount(0);
  });
}

test("built ui/index.html inside real SurfaceFrame: an external image is requested only after the click, then really shows", async ({
  page,
  context,
}) => {
  const requested: string[] = [];
  await context.route("https://photos.example.test/**", (route) => {
    requested.push(route.request().url());
    return route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="teal"/></svg>',
    });
  });
  await page.goto("/?scenario=image");
  await expect(page.getByTestId("host-ready")).toHaveText("ready");
  const inner = innerFrame(page);
  const load = inner.getByRole("button", { name: /加载图片/ });
  await expect(load).toBeVisible();
  expect(requested).toEqual([]);

  await load.click();
  await expect
    .poll(() => inner.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
  expect(requested).toHaveLength(1);
});

test("built ui/index.html inside real SurfaceFrame: broken card shows redraw button and sends one ordinary message only on click", async ({
  page,
}) => {
  await page.goto("/?scenario=broken");
  await expect(page.getByTestId("host-ready")).toHaveText("ready");

  const inner = innerFrame(page);
  await expect(inner.getByText("季度预算汇总")).toBeVisible();
  await expect(page.getByTestId("host-messages")).toHaveText("[]");

  const redrawBtn = inner.getByRole("button", { name: "让 agent 重画" });
  await expect(redrawBtn).toBeVisible();
  await redrawBtn.click();

  await expect
    .poll(async () => {
      const msgs = JSON.parse((await page.getByTestId("host-messages").textContent()) ?? "[]");
      return msgs.length;
    })
    .toBe(1);

  const msgs = JSON.parse((await page.getByTestId("host-messages").textContent()) ?? "[]");
  expect(msgs[0].text).toContain("季度预算汇总");
  expect(msgs[0].text).not.toContain("<card");

  // Original content stays and button disappears once reply exists
  await expect(inner.getByText("季度预算汇总")).toBeVisible();
  await expect(redrawBtn).toHaveCount(0);
});
