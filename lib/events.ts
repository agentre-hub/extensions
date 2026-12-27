// Agentre 推给消息类插件的事件与上下文。内容来自宿主进程，每一项都可能缺失。

export interface PendingRequest {
  requestId?: string;
  type?: string;
  tool?: string;
  summary?: string;
  options?: string[];
}

export interface AgentreEvent {
  id?: string;
  kind?: string;
  at?: number;
  /** 会话由本插件发起 */
  owned?: boolean;
  startedBy?: string;
  conversationId?: string;
  title?: string;
  agent?: { syncId?: string; name?: string };
  device?: { fingerprint?: string; name?: string };
  app?: { id?: string; name?: string };
  pending?: PendingRequest | null;
  error?: string;
  body?: string;
  url?: string;
}

export interface EventsResult {
  accepted: string[];
  skipped: string[];
}
