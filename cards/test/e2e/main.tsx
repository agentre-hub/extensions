import * as React from "react";
import { createRoot } from "react-dom/client";
import { createInstance } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";

import {
  AGENTRE_UI_NAMESPACE,
  agentreUiResources,
} from "@agentre-hub/agentre-ui/i18n";
import { SurfaceFrame } from "@agentre-surface-frame";
import cardPluginHtml from "../../ui/index.html?raw";
import cardManifest from "../../plugin.json";
import mermaidAssetUrl from "../../ui/mermaid.min.js?url";
import "./cards-harness.css";

const initialParams = new URLSearchParams(window.location.search);
if (initialParams.get("theme") === "dark") {
  document.documentElement.classList.add("dark");
  document.documentElement.dataset.theme = "dark";
} else {
  document.documentElement.classList.remove("dark");
  document.documentElement.dataset.theme = "light";
}

const i18n = createInstance();
void i18n.use(initReactI18next).init({
  lng: initialParams.get("locale") || "zh-CN",
  fallbackLng: "en",
  ns: [AGENTRE_UI_NAMESPACE],
  defaultNS: AGENTRE_UI_NAMESPACE,
  resources: {
    en: { [AGENTRE_UI_NAMESPACE]: agentreUiResources.en },
    "zh-CN": { [AGENTRE_UI_NAMESPACE]: agentreUiResources["zh-CN"] },
  },
  interpolation: { escapeValue: false },
});

interface Sent {
  text: string;
  values: Record<string, unknown>;
}

const ESTIMATE_CARD = `<card title="存储成本估算" subtitle="拖动滑块实时重算">
<slider name="gb" label="存储容量" unit="GB" min="10" max="100" step="10" default="20" />
<calc name="monthly" value="{gb * 2}" />
<stat label="预估月费" value="{monthly}" unit="元" />
<button primary submit action="confirm">确认方案</button>
</card>`;

const DIAGRAM_CARD = `<card title="发布审批流" subtitle="点击流程图可放大查看">
\`\`\`mermaid
flowchart TD
  A[提交变更] --> B{检查通过?}
  B -->|是| C[发布上线]
  B -->|否| D[退回修改]
\`\`\`
<stat label="平均耗时" value="12" unit="分钟" />
</card>`;

const BROKEN_CARD = `<card title="季度预算汇总"><stat label="总额" value="8800"`;

const IMAGE_CARD = `<card title="现场照片">
![码头](https://photos.example.test/pier.svg)
</card>`;

function pickScenarioContent(scenario: string): string {
  if (scenario === "image") return IMAGE_CARD;
  if (scenario === "diagram") return DIAGRAM_CARD;
  if (scenario === "broken") return BROKEN_CARD;
  return ESTIMATE_CARD;
}

function CardsHarness() {
  const params = new URLSearchParams(window.location.search);
  const scenario = params.get("scenario") || "estimate";
  const canSendParam = params.get("canSend") !== "false";
  const reasonParam = params.get("reason") || "";
  const failAsset = params.get("failAsset") === "true";

  const [ready, setReady] = React.useState(false);
  const [sentMessages, setSentMessages] = React.useState<Sent[]>([]);
  const [requestedAssets, setRequestedAssets] = React.useState<string[]>([]);
  const [reply, setReply] = React.useState<{ values: Sent["values"] } | null>(null);
  const [draft, setDraft] = React.useState<Sent["values"] | null>(null);
  const [heights, setHeights] = React.useState<number[]>([]);

  const loadAsset = React.useCallback(
    async (assetPath: string) => {
      setRequestedAssets((prev) => [...prev, assetPath]);
      if (failAsset) {
        throw new Error("asset load failed");
      }
      if (assetPath !== "ui/mermaid.min.js") {
        throw new Error(`unexpected asset: ${assetPath}`);
      }
      const response = await fetch(mermaidAssetUrl);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return await response.arrayBuffer();
    },
    [failAsset],
  );

  return (
    <main style={{ maxWidth: "600px", margin: "16px auto", padding: "0 12px" }}>
      <div data-testid="host-ready">{ready ? "ready" : "booting"}</div>
      <pre data-testid="host-messages">{JSON.stringify(sentMessages)}</pre>
      <pre data-testid="host-assets">{JSON.stringify(requestedAssets)}</pre>
      <pre data-testid="host-draft">{JSON.stringify(draft)}</pre>
      <pre data-testid="host-heights">{JSON.stringify(heights)}</pre>
      <div data-testid="surface-container">
      <SurfaceFrame
        html={cardPluginHtml}
        title="卡片与流程图"
        actions={cardManifest.extensions["com.agentrehub"].ui.actions}
        assets={["ui/mermaid.min.js"]}
        loadAsset={loadAsset}
        claim={{ placement: "tag", name: "card" }}
        content={pickScenarioContent(scenario)}
        complete
        canSend={canSendParam}
        cannotSendReason={canSendParam ? undefined : reasonParam}
        draft={draft}
        reply={reply}
        labels={{ collapse: "收起", sent: "已发送", sendFailed: "发送失败" }}
        onReady={() => setReady(true)}
        onDraft={(next) => setDraft(next)}
        onHeightChange={(h) => setHeights((prev) => [...prev, h])}
        onSend={async (request) => {
          setSentMessages((prev) => [...prev, request]);
          setReply({ values: request.values });
        }}
      />
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <I18nextProvider i18n={i18n}>
    <CardsHarness />
  </I18nextProvider>,
);
