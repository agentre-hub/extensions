import { serve } from "../../lib/mcp-stdio.ts";
import { createGitHubTools } from "./client.ts";

serve({
  name: "github",
  version: "0.1.0",
  instructions: "通过 GitHub REST API 查询与管理仓库、代码、Issue、Pull Request 和通知。",
  tools: createGitHubTools({
    token: process.env.TOKEN || "",
    apiBase: process.env.API_BASE || "https://api.github.com",
  }),
});
