export type JsonRpcId = string | number;

export interface JsonRpcMessage {
  jsonrpc?: "2.0";
  id?: JsonRpcId;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
  [key: string]: any;
}

export function isRequest(msg: JsonRpcMessage): boolean {
  return msg.id !== undefined && typeof msg.method === "string";
}

export function isNotification(msg: JsonRpcMessage): boolean {
  return msg.id === undefined && typeof msg.method === "string";
}

export function isResponse(msg: JsonRpcMessage): boolean {
  return msg.id !== undefined && typeof msg.method !== "string";
}

export interface ProxyState {
  instanceId: string;
  pid: number;
  argv: string[];
  cwd: string;
  workspaceCwd?: string;
  connectedAt: number;
  currentThreadId?: string;
  activeTurnId?: string;
  active?: boolean;
  waitingOnApproval?: boolean;
  lastAssistantText?: string;
  currentThreadName?: string;
  currentModel?: string;
  currentEffort?: string;
}

export type DaemonEvent =
  | { type: "hello"; state: ProxyState }
  | { type: "state"; state: Partial<ProxyState> & { instanceId: string } }
  | { type: "codex-notification"; instanceId: string; message: JsonRpcMessage }
  | { type: "codex-response"; instanceId: string; requestId: JsonRpcId; requestMethod?: string; requestParams?: any; message: JsonRpcMessage }
  | { type: "approval-request"; instanceId: string; requestId: JsonRpcId; method: string; params: any }
  | { type: "proxy-result"; instanceId: string; requestId: JsonRpcId; result?: any; error?: any }
  | { type: "proxy-error"; instanceId: string; message: string; details?: any };

export type DaemonCommand =
  | { type: "inject"; instanceId: string; mode: "auto" | "steer" | "start"; text: string }
  | { type: "rpc-request"; instanceId: string; requestId?: JsonRpcId; method: string; params?: any }
  | { type: "approval-decision"; instanceId: string; requestId: JsonRpcId; decision: any }
  | { type: "interrupt"; instanceId: string }
  | { type: "ping" };
