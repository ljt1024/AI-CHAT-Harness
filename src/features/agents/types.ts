export type AgentId = string;

export type ToolPermission = 'auto' | 'rule' | 'confirm';

export interface ToolInfo {
  name: string;
  description: string;
  permission: ToolPermission;
  source: string;
}

export interface AgentStopConditions {
  max_turns: number;
  budget: number;
  idle_limit: number;
}

export interface AgentSandboxPolicy {
  image: string;
  timeout: number;
}

/**
 * A stored row, as `/api/agents` returns it: the snake_case fields the runtime
 * reads plus the camelCase twins the list adds for the interface. `owner_id`
 * present and empty means the row is shared read-only (the built-in agent).
 */
export interface AgentDefinition {
  id: AgentId;
  name: string;
  description?: string;
  modelId: string;
  systemPrompt?: string;
  tools?: string[];
  skills?: string[];
  mcp_servers?: string[];
  sandbox_policy?: AgentSandboxPolicy | null;
  permissions?: Record<string, ToolPermission>;
  stop_conditions?: AgentStopConditions;
  model?: { provider: string; model_id: string; params?: Record<string, unknown> };
  owner_id?: string;
}

export interface AgentTask {
  id: string;
  input: string;
  agentId: AgentId;
  status: 'pending' | 'running' | 'completed' | 'failed';
}

export interface AgentRun {
  id: string;
  taskId: string;
  steps: Array<{ agentId: AgentId; output?: string; status: AgentTask['status'] }>;
}

export type AgentExecutor = (agent: AgentDefinition, input: string, signal?: AbortSignal) => Promise<string>;

export type OrchestrationStrategy = 'sequential' | 'parallel';

export interface AgentStep {
  outputTranslation?: { key: string; params?: Record<string, string | number> };
  stage?: 'preparing' | 'executing';
  id: string;
  phase: 'thought' | 'action' | 'observation';
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  agentId?: string;
  toolCallId?: string;
  output: string;
}

export interface AgentResult {
  artifacts?: AgentArtifact[];
  id: string;
  sessionId: string;
  input: string;
  output: string;
  steps: AgentStep[];
  memoryMessages: number;
}

export type ArtifactFormat =
  | 'pdf' | 'xlsx' | 'pptx' | 'docx' | 'html' | 'htm'
  | 'png' | 'jpg' | 'jpeg' | 'gif' | 'webp' | string;

// What the server could read out of the file: a deck is delivered as its slides,
// a spreadsheet as its sheets, a document as its paragraphs. Anything else has to
// be rendered from the bytes themselves, or not at all.
export type ArtifactPreviewKind = 'pdf' | 'image' | 'html' | 'sheets' | 'slides' | 'document' | 'none';

export interface AgentArtifact {
  toolCallId?: string;
  draft?: AgentPreview;
  fileId: string;
  fileName: string;
  format: ArtifactFormat;
  previewFileId?: string;
  previewKind?: ArtifactPreviewKind;
  pageCount?: number;
  mimeType: string;
  size: number;
  downloadPath: string;
  createdAt: string;
}

export type AgentEvent =
  | { type: 'skill_installed'; sessionId: string; skill_id: string; name: string; sha256: string }
  | { type: 'skill_loaded'; sessionId: string; skill_id: string; name: string }
  | { type: 'skill_deleted'; sessionId: string; skill_id: string; name: string }
  | { type: 'await_approval'; call_id: string; tool: string; arguments: Record<string, unknown>; rememberable?: boolean }
  | { type: 'await_input'; call_id: string; tool: string; question: string; arguments: Record<string, unknown>; options?: string[] }
  | { type: 'approval_resolved'; call_id: string; approved: boolean; reason: string }
  // `turnId` is on every event the server emits, but only the rejoin path reads it:
  // a replayed run binds to the bubble that was lost, and `start` is its first frame.
  | { type: 'start'; sessionId: string; memoryMessages: number; turnId?: string }
  | { type: 'memory'; summarizedMessages: number; recentMessages: number }
  | { type: 'context'; contextTokens: number; contextWindow: number }
  | { type: 'artifact'; artifact: AgentArtifact }
  | { type: 'step'; step: AgentStep }
  | { type: 'delta'; text: string }
  | { type: 'reflection'; consecutive: number }
  | { type: 'middleware_rejected'; message: string }
  | { type: 'done'; result: AgentResult }
  | { type: 'error'; message: string; requestId?: string };

export interface AgentPreview {
  id: string;
  toolCallId?: string;
  format: 'html' | 'pdf' | 'xlsx' | 'pptx' | 'png';
  status: 'generating' | 'saving' | 'failed' | 'cancelled';
  title?: string;
  content?: string;
  slides?: Array<{ title: string; body: string[] }>;
  sheets?: Array<{ name?: string; columns?: string[]; rows?: Array<Array<string | number | boolean | null>> }>;
}
