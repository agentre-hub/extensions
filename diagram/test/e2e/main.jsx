import * as React from "react";
import { createRoot } from "react-dom/client";
import { createInstance } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";

import {
  AGENTRE_UI_NAMESPACE,
  agentreUiResources,
} from "@agentre-hub/agentre-ui/i18n";
import { SurfaceFrame } from "@agentre-surface-frame";
import diagramPluginHtml from "../../ui/index.html?raw";
import mermaidRuntime from "../../ui/mermaid.js?raw";
import "./diagram-harness.css";

const PRESETS = {
  flowchart: "flowchart TD\n  A[开始] --> B{检查}\n  B -->|通过| C[发布]\n  B -->|退回| D[修改]\n",
  sequence:
    "sequenceDiagram\n  participant U as 用户\n  participant S as 系统\n  U->>S: 提交订单\n  S-->>U: 返回结果\n",
  gantt:
    "gantt\n  title 发布计划\n  dateFormat YYYY-MM-DD\n  section 阶段\n  设计 :a1, 2026-01-01, 3d\n  开发 :a2, after a1, 4d\n",
  class:
    "classDiagram\n  class Order {\n    +String id\n    +submit()\n  }\n  class Item {\n    +int qty\n  }\n  Order --> Item : 包含\n",
  wide: "flowchart LR\n  A[需求] --> B[设计] --> C[开发] --> D[测试] --> E[发布] --> F[监控] --> G[复盘]\n",
  invalid: "notADiagram\n  A --> B\n",
};

const initialParams = new URLSearchParams(window.location.search);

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

const runtimeBytes = new TextEncoder().encode(mermaidRuntime);

function applyDocumentTheme(theme) {
  document.documentElement.classList.toggle("dark", theme === "dark");
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

function DiagramHarness() {
  const initialPreset = initialParams.get("preset") || "flowchart";
  const [content, setContent] = React.useState(PRESETS[initialPreset] ?? PRESETS.flowchart);
  const [complete, setComplete] = React.useState(initialParams.get("complete") !== "false");
  const [theme, setTheme] = React.useState(initialParams.get("theme") || "light");
  const [, setLocaleState] = React.useState(initialParams.get("locale") || "zh-CN");
  const [ready, setReady] = React.useState(false);
  const [plainText, setPlainText] = React.useState("");
  const [heights, setHeights] = React.useState([]);

  React.useEffect(() => {
    applyDocumentTheme(theme);
  }, [theme]);

  React.useEffect(() => {
    window.__diagramHarness = {
      presets: PRESETS,
      setContent(next, nextComplete = true) {
        setComplete(nextComplete);
        setContent(next);
      },
      setComplete(next) {
        setComplete(Boolean(next));
      },
      setTheme(next) {
        applyDocumentTheme(next);
        setTheme(next);
      },
      async setLocale(next) {
        setLocaleState(next);
        await i18n.changeLanguage(next);
      },
    };
  });

  return (
    <main style={{ maxWidth: "600px", margin: "16px auto", padding: "0 12px" }}>
      <div data-testid="host-ready">{ready ? "ready" : "booting"}</div>
      <pre data-testid="host-text">{plainText}</pre>
      <pre data-testid="host-heights">{JSON.stringify(heights)}</pre>
      <div data-testid="surface-container">
        <SurfaceFrame
          html={diagramPluginHtml}
          title="流程图"
          actions={["expand", "text"]}
          assets={["ui/mermaid.js"]}
          content={content}
          complete={complete}
          canSend={false}
          labels={{ collapse: "收起", sent: "已发送", sendFailed: "发送失败" }}
          loadAsset={async (assetPath) => {
            if (assetPath !== "ui/mermaid.js") throw new Error("unknown asset");
            return runtimeBytes.slice().buffer;
          }}
          onReady={() => setReady(true)}
          onText={(next) => setPlainText(next)}
          onHeightChange={(next) => setHeights((prev) => [...prev, next])}
        />
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")).render(
  <I18nextProvider i18n={i18n}>
    <DiagramHarness />
  </I18nextProvider>,
);
