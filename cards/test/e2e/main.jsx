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
import "./cards-harness.css";

const i18n = createInstance();
void i18n.use(initReactI18next).init({
  lng: "zh-CN",
  fallbackLng: "en",
  ns: [AGENTRE_UI_NAMESPACE],
  defaultNS: AGENTRE_UI_NAMESPACE,
  resources: {
    en: { [AGENTRE_UI_NAMESPACE]: agentreUiResources.en },
    "zh-CN": { [AGENTRE_UI_NAMESPACE]: agentreUiResources["zh-CN"] },
  },
  interpolation: { escapeValue: false },
});

const ESTIMATE_CARD = `<card title="存储成本估算" subtitle="拖动滑块实时重算">
<slider name="gb" label="存储容量" unit="GB" min="10" max="100" step="10" default="20" />
<calc name="monthly" value="{gb * 2}" />
<stat label="预估月费" value="{monthly}" unit="元" />
<button primary submit action="confirm">确认方案</button>
</card>`;

function CardsHarness() {
  const params = new URLSearchParams(window.location.search);
  const canSendParam = params.get("canSend") !== "false";
  const reasonParam = params.get("reason") || "";

  const [ready, setReady] = React.useState(false);
  const [sentMessages, setSentMessages] = React.useState([]);
  const [reply, setReply] = React.useState(null);
  const [draft, setDraft] = React.useState(null);
  const [plainText, setPlainText] = React.useState("");
  const [heights, setHeights] = React.useState([]);

  return (
    <main style={{ maxWidth: "600px", margin: "16px auto", padding: "0 12px" }}>
      <div data-testid="host-ready">{ready ? "ready" : "booting"}</div>
      <pre data-testid="host-messages">{JSON.stringify(sentMessages)}</pre>
      <pre data-testid="host-draft">{JSON.stringify(draft)}</pre>
      <pre data-testid="host-text">{plainText}</pre>
      <pre data-testid="host-heights">{JSON.stringify(heights)}</pre>
      <div data-testid="surface-container">
      <SurfaceFrame
        html={cardPluginHtml}
        title="对话卡片"
        actions={["message", "open-link", "expand", "draft", "text"]}
        content={ESTIMATE_CARD}
        complete
        canSend={canSendParam}
        cannotSendReason={canSendParam ? undefined : reasonParam}
        draft={draft}
        reply={reply}
        labels={{ collapse: "收起", sent: "已发送", sendFailed: "发送失败" }}
        onReady={() => setReady(true)}
        onDraft={(next) => setDraft(next)}
        onText={(next) => setPlainText(next)}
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

createRoot(document.getElementById("root")).render(
  <I18nextProvider i18n={i18n}>
    <CardsHarness />
  </I18nextProvider>,
);
