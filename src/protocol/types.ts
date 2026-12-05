// The slice of the OpenAI Responses API that Codex speaks.

export type ResponseTool = {
  type: string;
  name?: string;
  namespace?: string;
  description?: string;
  parameters?: unknown;
  format?: unknown;
  tools?: ResponseTool[];
  [key: string]: unknown;
};

export type ResponseContentPart = {
  type?: string;
  text?: string;
  image_url?: string;
  file_id?: string;
  encrypted_content?: string;
  [key: string]: unknown;
};

export type ResponseInputItem = {
  type?: string;
  id?: string;
  role?: string;
  content?: string | ResponseContentPart[];
  name?: string;
  namespace?: string;
  call_id?: string;
  arguments?: unknown;
  input?: string;
  output?: unknown;
  tools?: unknown[];
  execution?: string;
  status?: string;
  action?: unknown;
  actions?: unknown[];
  author?: string;
  recipient?: string;
  encrypted_content?: string;
};

/** A request that passed `validateRequest`: a backend may rely on every field's type. */
export type ResponsesRequest = {
  model: string;
  instructions?: string;
  input: string | ResponseInputItem[];
  tools?: ResponseTool[];
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  stream?: boolean;
  max_output_tokens?: number;
  reasoning?: { effort?: string };
  text?: { format?: unknown; [key: string]: unknown };
  /** OpenAI's hosted web_search, for a backend that runs its own: offered, or forced by tool_choice. */
  web_search?: 'offered' | 'forced';
};

/** A body as Codex sends it. Fields the router does not understand are forwarded untouched. */
export type ResponsesBody = Partial<ResponsesRequest> & {
  previous_response_id?: string;
  generate?: boolean;
  type?: string;
  [key: string]: unknown;
};

export type ToolCall = { name: string; arguments: string; callId?: string };

/** A web search the backend's provider ran during the turn, reported as a `web_search_call` item. */
export type WebSearch = { query: string; sources: { url: string; title?: string }[] };

type Usage = { inputTokens: number; outputTokens: number; totalTokens: number; cachedTokens?: number; reasoningTokens?: number };

/** What a subscription backend returns for one turn. */
export type ProxyOutput = {
  text: string; toolCalls: ToolCall[]; usage: Usage;
  status?: 'completed' | 'incomplete' | 'failed';
  error?: { code: string; message: string };
  incompleteReason?: string;
  finishReason?: string;
  webSearches?: WebSearch[];
};

/**
 * Where a backend streams the turn it is running into Codex as it is written: assistant text, its
 * thinking (shown as a reasoning summary), and each tool call once complete, which Codex starts running
 * at once. `started` turns true with the first text or call: from then on the turn has reached Codex, so
 * it must not be retried or replayed. Thinking alone does not count. The final output's text must
 * begin with the text streamed, and its calls must include every call streamed (matched by call id).
 */
export type OutputSink = {
  text(delta: string): void;
  reasoning?(delta: string): void;
  call?(call: ToolCall): void;
  readonly started: boolean;
  /** Finalize and snapshot the exact ordered items exposed to the client, for continuation identity. */
  snapshot?(): OutputItem[];
};

export type OutputItem = { type: string; id?: string; [key: string]: unknown };

/** Token accounting in the Responses API wire format. */
type ResponseUsage = {
  input_tokens: number;
  input_tokens_details?: { cached_tokens: number };
  output_tokens: number;
  output_tokens_details?: { reasoning_tokens: number };
  total_tokens: number;
};

export type ResponseObject = {
  id: string;
  status?: string;
  model?: unknown;
  output: OutputItem[];
  usage?: ResponseUsage | null;
  [key: string]: unknown;
};

export type StreamEvent = { type: string; [key: string]: unknown };

export const EMPTY_OUTPUT: ProxyOutput = {
  text: '',
  toolCalls: [],
  usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
};
