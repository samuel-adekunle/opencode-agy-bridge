export type AgentKind = "agy" | "opencode";

export type MessageKind = "request" | "delta" | "reply" | "notify";

export interface PeerRef {
  agent: AgentKind;
  sessionId: string;
}

export interface PeerSummary {
  peerKey: string;
  agent: AgentKind;
  sessionId: string;
  title: string;
  projectId?: string;
  runState: string;
  archived: boolean;
  updatedAt?: string;
  link: string;
}

export interface PeerReadMessage {
  role: "user" | "assistant";
  ts?: string;
  text: string;
}

export interface SourceStatus {
  ok: boolean;
  error?: string;
}

export interface PeerListResult {
  ok: true;
  peers: PeerSummary[];
  sources: {
    agy: SourceStatus;
    opencode: SourceStatus;
  };
}

export interface PeerReadResult {
  ok: true;
  peer: PeerSummary;
  messages: PeerReadMessage[];
  total: number;
  link: string;
}

export interface MessageLogEntry {
  fromPeerKey: string;
  toPeerKey: string;
  kind: MessageKind;
  sentAt: number;
}

export interface BridgeState {
  version: 1;
  messageLog: MessageLogEntry[];
}

export interface DeliveryResult {
  delivered: boolean;
  transport: string;
  detail?: string;
}

export interface SpawnResult {
  spawned: boolean;
  transport: string;
  detail?: string;
}

export interface PeerSendResult {
  ok: true;
  from: string;
  to: string;
  kind: MessageKind;
  delivered: boolean;
  transport: string;
  detail?: string;
  links: {
    from: string;
    to: string;
  };
}

export interface PeerSpawnResult {
  ok: boolean;
  peer: PeerSummary | null;
  spawned: boolean;
  transport: string;
  detail?: string;
  link?: string;
  note?: string;
}

export interface DaemonEndpoint {
  baseUrl: string;
  token: string;
}

export interface ServiceEndpoint {
  baseUrl: string;
  username: string;
  password: string;
}

export interface AgyConversationInfo {
  id?: unknown;
  metadata?: unknown;
  annotations?: unknown;
  state?: unknown;
}

export interface OpenCodeSessionRecord {
  id?: unknown;
  title?: unknown;
  archived?: unknown;
  parentID?: unknown;
  time?: unknown;
  location?: unknown;
}
