import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { IncomingHttpHeaders } from "node:http";

import { listenLocal, startMcp } from "../../lib/test/support.ts";
import { createGitHubTools } from "../src/client.ts";

const PLUGIN_DIR = path.resolve(import.meta.dirname, "..");
const KEY_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** 假 GitHub 收到的一次请求；body 只列各测试读取的字段。 */
interface Received {
  method?: string;
  pathname: string;
  searchParams: Record<string, string>;
  headers: IncomingHttpHeaders;
  body: {
    title?: string;
    body?: string;
    state?: string;
    labels?: string[];
    assignees?: string[];
    draft?: boolean;
    merge_method?: string;
  };
}

interface FakeReply {
  status?: number;
  headers?: Record<string, string>;
  body?: object | string;
}

async function startFakeGitHub(handler: (req: Received) => FakeReply) {
  const requests: Received[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const url = new URL(req.url ?? "", "http://127.0.0.1");
    const entry: Received = {
      method: req.method,
      pathname: url.pathname,
      searchParams: Object.fromEntries(url.searchParams.entries()),
      headers: req.headers,
      body: rawBody ? JSON.parse(rawBody) : null,
    };
    requests.push(entry);
    const out = handler(entry);
    res.writeHead(out.status ?? 200, {
      "content-type": "application/json; charset=utf-8",
      ...(out.headers ?? {}),
    });
    res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body ?? {}));
  });
  return {
    baseUrl: await listenLocal(server),
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** 按名称直接调用工具。 */
function toolCaller(options: { token: string; apiBase: string }) {
  const tools = new Map(createGitHubTools(options).map((t) => [t.name, t.handler]));
  const call = (name: string, args: object) => {
    const handler = tools.get(name);
    assert.ok(handler, `缺少工具 ${name}`);
    return handler({ ...args });
  };
  const callJson = async <T>(name: string, args: object) => JSON.parse((await call(name, args)).content[0].text) as T;
  return { call, callJson };
}

test("github plugin.json、mcp.json、icon.svg 与 README 符合契约", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "plugin.json"), "utf8")) as {
    $schema: string;
    name: string;
    version: string;
    author: object;
    license: string;
    extensions: {
      "com.agentrehub": {
        displayName: string;
        icon: string;
        publisher: string;
        placement: string;
        permissions: string[];
        domains: string[];
        config: {
          TOKEN: { secret: boolean; required: boolean };
          API_BASE: { secret: boolean; default: string };
        };
      };
    };
  };
  assert.equal(manifest.$schema, "https://agentplugins.org/schema/1.0/plugin.json");
  assert.equal(manifest.name, "github");
  assert.match(manifest.name, KEY_RE);
  assert.equal(manifest.version, "0.1.1");
  assert.deepEqual(manifest.author, { name: "Agentre" });
  assert.equal(manifest.license, "Apache-2.0");

  const ext = manifest.extensions["com.agentrehub"];
  assert.equal(ext.displayName, "GitHub");
  assert.equal(ext.icon, "./icon.svg");
  assert.equal(ext.publisher, "Agentre");
  assert.equal(ext.placement, "session");
  assert.deepEqual(ext.permissions, ["network"]);
  assert.ok(ext.domains.includes("api.github.com"));
  assert.equal(ext.config.TOKEN.secret, true);
  assert.equal(ext.config.TOKEN.required, true);
  assert.equal(ext.config.API_BASE.secret, false);
  assert.equal(ext.config.API_BASE.default, "https://api.github.com");

  const mcp = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "mcp.json"), "utf8")) as {
    $schema: string;
    mcpServers: { github: object };
  };
  assert.equal(mcp.$schema, "https://agentplugins.org/schema/1.0/mcp.json");
  assert.deepEqual(mcp.mcpServers.github, {
    type: "stdio",
    command: "node",
    args: ["${PLUGIN_ROOT}/dist/server.mjs"],
  });

  const svg = fs.readFileSync(path.join(PLUGIN_DIR, "icon.svg"), "utf8");
  assert.match(svg, /<svg\b[^>]*viewBox="/);
  // 图标自带满幅底色，深色与浅色界面下都看得清。
  assert.match(svg, /<rect\b[^>]*width="24"[^>]*height="24"[^>]*fill="#[0-9A-Fa-f]{6}"/);
  const readme = fs.readFileSync(path.join(PLUGIN_DIR, "README.md"), "utf8");
  assert.match(readme, /TOKEN/);
});

test("github 工具注解区分只读与写操作，覆盖全部 14 个工具", async () => {
  const tools = createGitHubTools({ token: "ghp_test", apiBase: "http://127.0.0.1:1" });
  const byName = new Map(tools.map((t) => [t.name, t]));

  const readOnly = [
    "search_repositories",
    "get_file",
    "search_code",
    "list_issues",
    "get_issue",
    "list_pull_requests",
    "get_pull_request",
    "list_notifications",
  ];
  const writable = [
    "create_issue",
    "comment_issue",
    "update_issue",
    "create_pull_request",
    "review_pull_request",
    "merge_pull_request",
  ];

  assert.equal(tools.length, readOnly.length + writable.length);
  for (const name of readOnly) {
    assert.equal(byName.get(name)?.annotations?.readOnlyHint, true, `${name} 应标注 readOnlyHint=true`);
  }
  for (const name of writable) {
    assert.equal(byName.get(name)?.annotations?.readOnlyHint, false, `${name} 应标注 readOnlyHint=false`);
  }
});

test("github 只读工具返回精简结果、支持分页并正确解码文件内容", async () => {
  const fake = await startFakeGitHub((req) => {
    if (req.pathname === "/search/repositories") {
      return {
        headers: {
          link: '<https://api.github.com/search/repositories?q=agentre&page=2>; rel="next"',
        },
        body: {
          total_count: 42,
          items: [
            {
              full_name: "agentre-hub/agentre",
              description: "多代理协作桌面端",
              html_url: "https://github.com/agentre-hub/agentre",
              language: "Go",
              stargazers_count: 120,
              forks_count: 15,
              open_issues_count: 3,
              default_branch: "main",
              private: false,
              updated_at: "2026-12-14T00:00:00Z",
              owner: { login: "agentre-hub", events_url: "https://noisy.example/events" },
            },
          ],
        },
      };
    }
    if (req.pathname === "/repos/agentre-hub/agentre/contents/README.md") {
      return {
        body: {
          type: "file",
          name: "README.md",
          path: "README.md",
          sha: "abc123",
          size: 15,
          encoding: "base64",
          content: Buffer.from("你好 Agentre\n", "utf8").toString("base64"),
          html_url: "https://github.com/agentre-hub/agentre/blob/main/README.md",
        },
      };
    }
    if (req.pathname === "/repos/agentre-hub/agentre/contents/docs") {
      return {
        body: [
          { name: "guide.md", path: "docs/guide.md", type: "file", size: 100, sha: "d1", download_url: "noisy" },
          { name: "specs", path: "docs/specs", type: "dir", size: 0, sha: "d2" },
        ],
      };
    }
    if (req.pathname === "/search/code") {
      return {
        body: {
          total_count: 1,
          items: [
            {
              name: "server.mjs",
              path: "github/server.mjs",
              sha: "s1",
              html_url: "https://github.com/agentre-hub/agentre-plugins/blob/main/github/server.mjs",
              repository: { full_name: "agentre-hub/agentre-plugins", owner: { noisy: true } },
            },
          ],
        },
      };
    }
    if (req.pathname === "/repos/agentre-hub/agentre/issues") {
      return {
        body: [
          {
            number: 10,
            title: "插件宿主支持",
            state: "open",
            user: { login: "alice" },
            labels: [{ name: "enhancement", color: "fff" }],
            assignees: [{ login: "bob" }],
            comments: 2,
            created_at: "2026-12-10T00:00:00Z",
            updated_at: "2026-12-14T00:00:00Z",
            html_url: "https://github.com/agentre-hub/agentre/issues/10",
          },
          {
            number: 11,
            title: "这是一个 PR",
            state: "open",
            user: { login: "bob" },
            pull_request: { url: "https://api.github.com/repos/agentre-hub/agentre/pulls/11" },
          },
        ],
      };
    }
    if (req.pathname === "/repos/agentre-hub/agentre/issues/10") {
      return {
        body: {
          number: 10,
          title: "插件宿主支持",
          state: "open",
          body: "需要支持官方插件",
          user: { login: "alice" },
          labels: [{ name: "enhancement" }],
          assignees: [{ login: "bob" }],
          comments: 1,
          created_at: "2026-12-10T00:00:00Z",
          updated_at: "2026-12-14T00:00:00Z",
          html_url: "https://github.com/agentre-hub/agentre/issues/10",
        },
      };
    }
    if (req.pathname === "/repos/agentre-hub/agentre/issues/10/comments") {
      return {
        body: [
          {
            id: 901,
            user: { login: "bob" },
            body: "正在实现中",
            created_at: "2026-12-11T00:00:00Z",
            updated_at: "2026-12-11T00:00:00Z",
          },
        ],
      };
    }
    if (req.pathname === "/repos/agentre-hub/agentre/pulls") {
      return {
        body: [
          {
            number: 11,
            title: "实现插件宿主",
            state: "open",
            draft: false,
            user: { login: "bob" },
            head: { ref: "feat/plugins", sha: "deadbeef" },
            base: { ref: "main" },
            created_at: "2026-12-12T00:00:00Z",
            updated_at: "2026-12-14T00:00:00Z",
            html_url: "https://github.com/agentre-hub/agentre/pull/11",
          },
        ],
      };
    }
    if (req.pathname === "/repos/agentre-hub/agentre/pulls/11") {
      return {
        body: {
          number: 11,
          title: "实现插件宿主",
          state: "open",
          draft: false,
          merged: false,
          mergeable_state: "clean",
          body: "完整实现",
          user: { login: "bob" },
          head: { ref: "feat/plugins", sha: "deadbeef" },
          base: { ref: "main" },
          additions: 120,
          deletions: 10,
          changed_files: 1,
          commits: 2,
          html_url: "https://github.com/agentre-hub/agentre/pull/11",
        },
      };
    }
    if (req.pathname === "/repos/agentre-hub/agentre/pulls/11/files") {
      return {
        body: [
          {
            filename: "github/server.mjs",
            status: "added",
            additions: 120,
            deletions: 0,
            changes: 120,
            patch: "@@ -0,0 +1,2 @@\n+export {};",
          },
        ],
      };
    }
    if (req.pathname === "/repos/agentre-hub/agentre/commits/deadbeef/check-runs") {
      return {
        body: {
          total_count: 1,
          check_runs: [
            {
              name: "ci / test",
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/agentre-hub/agentre/runs/1",
            },
          ],
        },
      };
    }
    if (req.pathname === "/notifications") {
      return {
        body: [
          {
            id: "n1",
            unread: true,
            reason: "mention",
            updated_at: "2026-12-14T01:00:00Z",
            repository: { full_name: "agentre-hub/agentre" },
            subject: { title: "插件宿主支持", type: "Issue", url: "https://api.github.com/..." },
          },
        ],
      };
    }
    return { status: 404, body: { message: "Not Found" } };
  });

  try {
      const { call, callJson } = toolCaller({ token: "ghp_secret_123", apiBase: fake.baseUrl });

    const searchRes = await call("search_repositories", { query: "agentre", page: 1, per_page: 10 });
    assert.equal(searchRes.isError, undefined);
    const searchData = JSON.parse(searchRes.content[0].text) as {
      total_count: number;
      has_next: boolean;
      next_page: number;
      items: { full_name: string; owner?: object }[];
    };
    assert.equal(searchData.total_count, 42);
    assert.equal(searchData.has_next, true);
    assert.equal(searchData.next_page, 2);
    assert.equal(searchData.items[0].full_name, "agentre-hub/agentre");
    assert.equal(searchData.items[0].owner, undefined);

    const fileRes = await callJson<{ content: string }>("get_file", { owner: "agentre-hub", repo: "agentre", path: "README.md" });
    assert.equal(fileRes.content, "你好 Agentre\n");

    const dirRes = await callJson<{ type: string; entries: object[] }>("get_file", { owner: "agentre-hub", repo: "agentre", path: "docs" });
    assert.equal(dirRes.type, "dir");
    assert.equal(dirRes.entries.length, 2);

    const codeRes = await callJson<{ items: { repository: string }[] }>("search_code", { query: "serve" });
    assert.equal(codeRes.items[0].repository, "agentre-hub/agentre-plugins");

    const issuesRes = await callJson<{ items: { number: number }[] }>("list_issues", { owner: "agentre-hub", repo: "agentre" });
    assert.equal(issuesRes.items.length, 1);
    assert.equal(issuesRes.items[0].number, 10);

    const issueRes = await callJson<{ comments: { body: string }[] }>("get_issue", { owner: "agentre-hub", repo: "agentre", issue_number: 10 });
    assert.equal(issueRes.comments.length, 1);
    assert.equal(issueRes.comments[0].body, "正在实现中");

    const prsRes = await callJson<{ items: { head: string }[] }>("list_pull_requests", { owner: "agentre-hub", repo: "agentre" });
    assert.equal(prsRes.items[0].head, "feat/plugins");

    const prRes = await callJson<{ files: { filename: string }[]; checks: { conclusion: string }[] }>("get_pull_request", { owner: "agentre-hub", repo: "agentre", pull_number: 11 });
    assert.equal(prRes.files.length, 1);
    assert.equal(prRes.files[0].filename, "github/server.mjs");
    assert.equal(prRes.checks.length, 1);
    assert.equal(prRes.checks[0].conclusion, "success");

    const notifRes = await callJson<{ items: { repository: string }[] }>("list_notifications", {});
    assert.equal(notifRes.items[0].repository, "agentre-hub/agentre");
  } finally {
    await fake.close();
  }
});

test("github 写操作正确发送方法、载荷并返回精简结果", async () => {
  const fake = await startFakeGitHub((req) => {
    if (req.method === "POST" && req.pathname === "/repos/o/r/issues") {
      return { status: 201, body: { number: 20, title: req.body.title, state: "open", html_url: "https://github.com/o/r/issues/20" } };
    }
    if (req.method === "POST" && req.pathname === "/repos/o/r/issues/20/comments") {
      return { status: 201, body: { id: 501, body: req.body.body, html_url: "https://github.com/o/r/issues/20#issuecomment-501" } };
    }
    if (req.method === "PATCH" && req.pathname === "/repos/o/r/issues/20") {
      return {
        body: {
          number: 20,
          title: "已更新",
          state: req.body.state,
          labels: (req.body.labels ?? []).map((name) => ({ name })),
          assignees: (req.body.assignees ?? []).map((login) => ({ login })),
          html_url: "https://github.com/o/r/issues/20",
        },
      };
    }
    if (req.method === "POST" && req.pathname === "/repos/o/r/pulls") {
      return { status: 201, body: { number: 21, title: req.body.title, state: "open", draft: Boolean(req.body.draft), html_url: "https://github.com/o/r/pull/21" } };
    }
    if (req.method === "POST" && req.pathname === "/repos/o/r/pulls/21/reviews") {
      return { status: 200, body: { id: 701, state: "APPROVED", body: req.body.body, html_url: "https://github.com/o/r/pull/21#pullrequestreview-701" } };
    }
    if (req.method === "PUT" && req.pathname === "/repos/o/r/pulls/21/merge") {
      return { status: 200, body: { merged: true, sha: "cafebabe", message: "Pull Request successfully merged" } };
    }
    return { status: 404, body: { message: "Not Found" } };
  });

  try {
      const { callJson } = toolCaller({ token: "ghp_write_secret", apiBase: fake.baseUrl });

    const created = await callJson<{ number: number }>("create_issue", { owner: "o", repo: "r", title: "新问题", body: "详情", labels: ["bug"] });
    assert.equal(created.number, 20);

    const commented = await callJson<{ id: number }>("comment_issue", { owner: "o", repo: "r", issue_number: 20, body: "收到" });
    assert.equal(commented.id, 501);

    const updated = await callJson<{ state: string; labels: string[]; assignees: string[] }>("update_issue", { owner: "o", repo: "r", issue_number: 20, state: "closed", labels: ["fixed"], assignees: ["alice"] });
    assert.equal(updated.state, "closed");
    assert.deepEqual(updated.labels, ["fixed"]);
    assert.deepEqual(updated.assignees, ["alice"]);

    const pr = await callJson<{ number: number; draft: boolean }>("create_pull_request", { owner: "o", repo: "r", title: "修复", head: "fix", base: "main", draft: true });
    assert.equal(pr.number, 21);
    assert.equal(pr.draft, true);

    const rev = await callJson<{ state: string }>("review_pull_request", { owner: "o", repo: "r", pull_number: 21, event: "APPROVE", body: "LGTM" });
    assert.equal(rev.state, "APPROVED");

    const merged = await callJson<{ merged: boolean }>("merge_pull_request", { owner: "o", repo: "r", pull_number: 21, merge_method: "squash" });
    assert.equal(merged.merged, true);
    assert.equal(fake.requests.at(-1)?.body.merge_method, "squash");
  } finally {
    await fake.close();
  }
});

test("github 错误处理：缺少令牌、401、403 权限不足、403 限流、404 与脱敏", async () => {
  const secretToken = "ghp_SUPER_SECRET_TOKEN_XYZ";
  const fake = await startFakeGitHub((req) => {
    if (req.pathname === "/repos/err/unauth/issues") {
      return { status: 401, body: { message: `Bad credentials for ${secretToken}` } };
    }
    if (req.pathname === "/repos/err/ratelimit/issues") {
      return {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 120),
        },
        body: { message: "API rate limit exceeded" },
      };
    }
    if (req.pathname === "/repos/err/forbidden/issues") {
      return { status: 403, body: { message: "Resource not accessible by personal access token" } };
    }
    return { status: 404, body: { message: "Not Found" } };
  });

  try {
      const noToken = toolCaller({ token: "", apiBase: fake.baseUrl });
    const missingRes = await noToken.call("list_issues", { owner: "o", repo: "r" });
    assert.equal(missingRes.isError, true);
    assert.match(missingRes.content[0].text, /TOKEN|令牌/);

    const { call } = toolCaller({ token: secretToken, apiBase: fake.baseUrl });

    const r401 = await call("list_issues", { owner: "err", repo: "unauth" });
    assert.equal(r401.isError, true);
    assert.match(r401.content[0].text, /401|令牌无效|已过期/);
    assert.equal(r401.content[0].text.includes(secretToken), false, "错误消息不得包含令牌");

    const rLimit = await call("list_issues", { owner: "err", repo: "ratelimit" });
    assert.equal(rLimit.isError, true);
    assert.match(rLimit.content[0].text, /频率限制|限流|稍后/);

    const r403 = await call("list_issues", { owner: "err", repo: "forbidden" });
    assert.equal(r403.isError, true);
    assert.match(r403.content[0].text, /403|权限不足/);

    const r404 = await call("list_issues", { owner: "err", repo: "missing" });
    assert.equal(r404.isError, true);
    assert.match(r404.content[0].text, /404|不存在|无权/);
  } finally {
    await fake.close();
  }
});

test("github MCP stdio 端到端握手、列工具、调用工具且不向 stderr 泄露令牌", async () => {
  const secretToken = "ghp_STDIO_SECRET_999";
  const fake = await startFakeGitHub((req) => {
    assert.equal(req.headers.authorization, `Bearer ${secretToken}`);
    return {
      body: {
        total_count: 1,
        items: [{ full_name: "agentre-hub/agentre", description: "ok", html_url: "https://github.com/agentre-hub/agentre" }],
      },
    };
  });

  const client = startMcp(path.join(PLUGIN_DIR, "dist/server.mjs"), { TOKEN: secretToken, API_BASE: fake.baseUrl });
  try {
    const init = await client.initialize();
    assert.equal(init.result.protocolVersion, "2025-11-25");
    assert.equal(init.result.serverInfo.name, "github");
    client.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }) + "\n");

    const pong = await client.request("ping", {});
    assert.deepEqual(pong.result, {});

    const list = await client.listTools();
    assert.equal(list.result.tools.length, 14);

    const call = await client.callTool("search_repositories", { query: "agentre" });
    assert.equal(call.result.isError, undefined);
    const parsed = JSON.parse(call.result.content[0].text) as { items: { full_name: string }[] };
    assert.equal(parsed.items[0].full_name, "agentre-hub/agentre");
    assert.equal(client.stderr.includes(secretToken), false);
  } finally {
    await client.stop();
    await fake.close();
  }
});

test("github 422 的原因是一串文字时也告诉用户", async () => {
  const fake = await startFakeGitHub(() => ({
    status: 422,
    body: { message: "Unprocessable Entity", errors: ["Can not approve your own pull request"] },
  }));
  try {
    const { call } = toolCaller({ token: "ghp_secret_422", apiBase: fake.baseUrl });
    const res = await call("review_pull_request", { owner: "o", repo: "r", pull_number: 1, event: "APPROVE" });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Can not approve your own pull request/);
  } finally {
    await fake.close();
  }
});
