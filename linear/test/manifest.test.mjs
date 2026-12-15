import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

test("linear plugin.json 符合 Agent Plugins 1.0 与 Agentre 契约", () => {
  const raw = fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8");
  const manifest = JSON.parse(raw);

  assert.equal(manifest.$schema, "https://agentplugins.org/schema/1.0/plugin.json");
  assert.equal(manifest.name, "linear");
  assert.match(manifest.name, KEY_RE);
  assert.equal(manifest.version, "0.1.0");
  assert.equal(typeof manifest.description, "string");
  assert.ok(manifest.description.length > 0);
  assert.deepEqual(manifest.author, { name: "Agentre" });
  assert.equal(manifest.license, "Apache-2.0");
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.length > 0);

  const ext = manifest.extensions?.["com.agentrehub"];
  assert.ok(ext && typeof ext === "object", "缺少 extensions['com.agentrehub']");
  assert.equal(ext.displayName, "Linear");
  assert.equal(ext.icon, "./icon.svg");
  assert.equal(ext.publisher, "Agentre");
  assert.ok(Array.isArray(ext.categories) && ext.categories.length > 0);
  assert.equal(ext.placement, "session");
  assert.deepEqual(ext.permissions, ["network"]);
  assert.ok(Array.isArray(ext.domains) && ext.domains.includes("mcp.linear.app"));
  // OAuth 由 Agentre 处理，不声明手工令牌配置项
  assert.equal(ext.config, undefined);
});

test("linear mcp.json 指向远程 Streamable HTTP 服务且无本地代码", () => {
  const raw = fs.readFileSync(path.join(PLUGIN_DIR, "mcp.json"), "utf8");
  const mcp = JSON.parse(raw);

  assert.equal(mcp.$schema, "https://agentplugins.org/schema/1.0/mcp.json");
  assert.deepEqual(mcp.mcpServers, {
    linear: {
      type: "http",
      url: "https://mcp.linear.app/mcp",
    },
  });
  assert.equal(fs.existsSync(path.join(PLUGIN_DIR, "server.mjs")), false);
});

test("linear 提供带底色的 SVG 图标与中文说明文档", () => {
  const svg = fs.readFileSync(path.join(PLUGIN_DIR, "icon.svg"), "utf8");
  assert.match(svg, /<svg\b[^>]*viewBox="/);
  // 图标自带满幅底色，深色与浅色界面下都看得清。
  assert.match(svg, /<rect\b[^>]*width="24"[^>]*height="24"[^>]*fill="#[0-9A-Fa-f]{6}"/);
  assert.doesNotMatch(svg, /<image\b|href=/i);

  const readme = fs.readFileSync(path.join(PLUGIN_DIR, "README.md"), "utf8");
  assert.match(readme, /Linear/);
  assert.match(readme, /OAuth|登录/);
});
