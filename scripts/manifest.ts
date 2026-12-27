// 仓库里各份清单文件的形状。内容是手写的 JSON，字段都可能缺失；取值是否合法由 check.ts 校验。

export const EXTENSION_NS = 'com.agentrehub';

export interface ConfigFieldDoc {
  title?: string;
  description?: string;
  type?: string;
  options?: string[];
  secret?: boolean;
  required?: boolean;
  default?: string;
  header?: { name?: string; prefix?: string } | null;
}

export type ConfigDoc = Record<string, ConfigFieldDoc | null>;

export interface AgentreExtensionDoc {
  displayName?: string;
  icon?: string;
  publisher?: string;
  categories?: string[];
  placement?: string;
  permissions?: string[];
  domains?: string[];
  events?: string[];
  eventBody?: boolean;
  callbacks?: string[];
  config?: ConfigDoc;
  /** 由 parsePluginUI 校验 */
  ui?: unknown;
}

export interface PluginDoc {
  name?: string;
  version?: string;
  description?: string;
  homepage?: string;
  extensions?: { [EXTENSION_NS]?: AgentreExtensionDoc };
}

export interface McpServerDoc {
  type?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
}

export interface McpDoc {
  mcpServers?: Record<string, McpServerDoc | null>;
}

export interface AppDoc {
  id?: string;
  name?: string;
  description?: string;
  icon?: string;
  version?: string;
  kind?: string;
  run?: string[];
  html?: string;
  entry?: string;
  autostart?: boolean;
  usesAgents?: boolean;
  visitorAware?: boolean;
  shareable?: unknown;
  panel?: { defaultSlot?: string; follow?: unknown; permissions?: unknown } | null;
  config?: ConfigDoc;
}

export interface IndexItem {
  id: string;
  path?: string;
  archive?: string;
  sha256?: string;
}

export interface IndexDoc {
  plugins?: IndexItem[];
  apps?: IndexItem[];
}
