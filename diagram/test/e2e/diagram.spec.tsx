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

async function openHarness(page: any, query: string) {
  await page.goto(`/?${query}`);
  await expect(page.getByTestId("host-ready")).toHaveText("ready");
  return innerFrame(page);
}

const FAMILIES = [
  ["flowchart", "开始"],
  ["sequence", "用户"],
  ["gantt", "设计"],
  ["class", "Order"],
];

for (const theme of ["light", "dark"]) {
  test(`flowchart, sequence, gantt and class diagrams render in ${theme} mode`, async ({ page }) => {
    const inner = await openHarness(page, `preset=flowchart&theme=${theme}&locale=zh-CN`);
    for (const [preset, marker] of FAMILIES) {
      await page.evaluate(([name]) => {
        window.__diagramHarness.setContent(window.__diagramHarness.presets[name], true);
      }, [preset]);

      const figure = inner.locator(".siu-mmd[data-state='ready']");
      await expect(figure.locator("svg")).toBeVisible();
      await expect(figure.locator(".siu-mmd-stage svg")).toContainText(marker);
      await expect(figure).toHaveAttribute("data-theme", theme);
    }

    await expect(page.getByTestId("host-text")).toContainText("classDiagram");
  });
}

test("streaming draws progressively without error flicker, then settles and reports the source text", async ({
  page,
}) => {
  const inner = await openHarness(page, "preset=flowchart&complete=false&theme=light&locale=zh-CN");

  const partial = "flowchart TD\n  A[开始] --> B[处理]\n";
  await page.evaluate(([content]) => {
    window.__diagramHarness.setContent(content, false);
  }, [partial]);

  const streamingFigure = inner.locator(".siu-mmd[data-streaming='true']");
  await expect(streamingFigure).toBeVisible();
  await expect(inner.locator(".siu-mmd-stage svg")).toContainText("开始");

  await inner.locator("body").evaluate((body) => {
    window.__failedSeen = false;
    const check = () => {
      if (document.querySelector(".siu-mmd-failed, .siu-mmd[data-state='failed']")) {
        window.__failedSeen = true;
      }
    };
    check();
    new MutationObserver(check).observe(body, {
      subtree: true,
      childList: true,
      attributes: true,
    });
  });

  const partialWithUnfinishedLine = `${partial}  B --> C[新节点`;
  await page.evaluate(([content]) => {
    window.__diagramHarness.setContent(content, false);
  }, [partialWithUnfinishedLine]);
  await expect(inner.locator(".siu-mmd-stage svg")).toContainText("开始");
  await expect(inner.locator(".siu-mmd[data-state='failed']")).toHaveCount(0);
  await expect(inner.locator(".siu-mmd-failed")).toHaveCount(0);

  const full = `${partial}  B --> C[完成]\n`;
  await page.evaluate(([content]) => {
    window.__diagramHarness.setContent(content, true);
  }, [full]);
  await expect(inner.locator(".siu-mmd[data-state='ready'] .siu-mmd-stage svg")).toContainText("完成");
  await expect(inner.locator(".siu-mmd-entry.is-interactive")).toBeVisible();

  const failedSeen = await inner.locator("body").evaluate(() => window.__failedSeen);
  expect(failedSeen).toBe(false);

  await expect(page.getByTestId("host-text")).toContainText("flowchart TD");
  await expect(page.getByTestId("host-text")).toContainText("完成");

  await page.waitForTimeout(400);
  const heightsBefore = await page.getByTestId("host-heights").textContent();
  await page.waitForTimeout(400);
  const heightsAfter = await page.getByTestId("host-heights").textContent();
  expect(heightsAfter).toBe(heightsBefore);
  const heights = JSON.parse(heightsAfter ?? "[]");
  expect(heights.length).toBeGreaterThan(0);
  expect(heights.length).toBeLessThan(40);
});

test("invalid finished source shows a short notice with the source text, never a blank area", async ({
  page,
}) => {
  const inner = await openHarness(page, "preset=invalid&complete=true&theme=light&locale=zh-CN");
  const failed = inner.locator(".siu-mmd[data-state='failed']");
  await expect(failed).toBeVisible();
  await expect(failed.locator(".siu-mmd-error")).toContainText("图表语法");
  await expect(failed.locator(".siu-mmd-src")).toContainText("notADiagram");
  const box = await failed.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.height).toBeGreaterThan(40);

  await page.evaluate(async () => {
    await window.__diagramHarness.setLocale("en-US");
  });
  await expect(failed.locator(".siu-mmd-error")).toContainText("Unable to render diagram");
});

test("click or Enter opens the enlarged viewer with zoom and copyable Code tab, and closing returns focus", async ({
  page,
}) => {
  const inner = await openHarness(page, "preset=flowchart&complete=true&theme=light&locale=zh-CN");
  const entry = inner.locator(".siu-mmd-entry.is-interactive");
  await expect(entry).toBeVisible();

  await entry.click();
  const viewer = inner.locator(".siu-mmd-viewer");
  await expect(viewer).toBeVisible();
  await expect
    .poll(async () => Math.round((await page.locator("iframe").boundingBox())?.height ?? 0))
    .toBeGreaterThan(400);

  const zoomPercent = viewer.locator(".siu-mmd-zoom-pct");
  await expect(zoomPercent).toBeVisible();
  const beforeZoom = await zoomPercent.textContent();
  await viewer.getByRole("button", { name: "放大" }).click();
  await expect(zoomPercent).not.toHaveText(beforeZoom ?? "");

  await viewer.getByRole("tab", { name: "代码" }).click();
  const codePanel = viewer.locator(".siu-mmd-viewer-code");
  await expect(codePanel).toBeVisible();
  await expect(codePanel.locator("pre")).toContainText("flowchart TD");

  const copyButton = codePanel.locator(".siu-mmd-copy-btn");
  await copyButton.click();
  await expect(copyButton).toContainText(/已复制|复制/);

  await viewer.getByRole("button", { name: "关闭" }).click();
  await expect(viewer).toHaveCount(0);
  await expect
    .poll(async () => Math.round((await page.locator("iframe").boundingBox())?.height ?? 0))
    .toBeLessThan(500);
  await expect
    .poll(async () => entry.evaluate((el) => document.activeElement === el))
    .toBe(true);

  await entry.focus();
  await page.keyboard.press("Enter");
  await expect(viewer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect
    .poll(async () => entry.evaluate((el) => document.activeElement === el))
    .toBe(true);
});

test("wide diagrams stay within the container width", async ({ page }) => {
  const inner = await openHarness(page, "preset=wide&complete=true&theme=light&locale=zh-CN");
  await expect(inner.locator(".siu-mmd[data-state='ready'] .siu-mmd-stage svg")).toBeVisible();

  const widths = await inner.locator(".agentre-diagram-root").evaluate((root) => {
    const figure = root.querySelector(".siu-mmd");
    const svg = root.querySelector(".siu-mmd-stage svg");
    if (!figure || !svg) return null;
    return {
      rootScrollWidth: root.scrollWidth,
      rootClientWidth: root.clientWidth,
      figureWidth: figure.getBoundingClientRect().width,
      svgWidth: svg.getBoundingClientRect().width,
    };
  });
  expect(widths).not.toBeNull();
  expect(widths!.svgWidth).toBeLessThanOrEqual(widths!.figureWidth + 1);
  expect(widths!.rootScrollWidth).toBeLessThanOrEqual(widths!.rootClientWidth + 1);
});

test("nothing is requested from the network", async ({ page }) => {
  const requests = [];
  page.on("request", (request) => requests.push(request));

  await page.goto("/?preset=flowchart&complete=true&theme=dark&locale=en-US");
  const origin = new URL(page.url()).origin;
  await expect(page.getByTestId("host-ready")).toHaveText("ready");
  const inner = innerFrame(page);
  await expect(inner.locator(".siu-mmd[data-state='ready'] .siu-mmd-stage svg")).toBeVisible();

  const entry = inner.locator(".siu-mmd-entry.is-interactive");
  await entry.click();
  await expect(inner.locator(".siu-mmd-viewer")).toBeVisible();
  await inner.locator(".siu-mmd-viewer").getByRole("button", { name: "Close" }).click();
  await expect(inner.locator(".siu-mmd-viewer")).toHaveCount(0);

  const externalHttp = requests
    .filter((request) => {
      const url = request.url();
      return url.startsWith("http") && !url.startsWith(origin);
    })
    .map((request) => request.url());
  expect(externalHttp).toEqual([]);

  const fromInsideFrames = requests
    .filter((request) => {
      const url = request.url();
      return request.frame() !== page.mainFrame() && url.startsWith("http");
    })
    .map((request) => request.url());
  expect(fromInsideFrames).toEqual([]);

  const runtimeRequests = requests
    .filter((request) => request.url().includes("mermaid.js"))
    .map((request) => ({ url: request.url(), mainFrame: request.frame() === page.mainFrame() }));
  for (const request of runtimeRequests) {
    expect(request.mainFrame).toBe(true);
    expect(request.url).toContain("?raw");
  }
});
