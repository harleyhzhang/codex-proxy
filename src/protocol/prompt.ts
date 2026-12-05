// Codex's tools as descriptors for the native tool-calling backends, request validation, and the
// conversation as one text prompt plus image blocks (how Cursor receives it).
import { isRecord } from '../json';
import type { ResponseInputItem, ResponsesRequest, ResponseTool } from './types';
import { outputFormat } from './output-format';

export const COMPUTER_TOOL_NAME = '__codex_computer_use';
export const TOOL_SEARCH_NAME = '__codex_tool_search';

/** Tool types Codex executes on the client. Anything else is an OpenAI-hosted tool. */
export const CLIENT_TOOL_TYPES: ReadonlySet<string> = new Set([
  'function',
  'custom',
  'namespace',
  'computer',
  'computer_use_preview',
  'tool_search',
]);

/** OpenAI-hosted tool types a request depends on (tools and tool_choice). Only native OpenAI accounts
 * can run these; a local backend would have to drop or refuse them. */
export function hostedToolTypes(value: { tools?: unknown; tool_choice?: unknown }): string[] {
  const types = new Set<string>();
  if (Array.isArray(value.tools)) for (const tool of value.tools) {
    const type = isRecord(tool) ? String(tool.type) : typeof tool;
    if (!CLIENT_TOOL_TYPES.has(type)) types.add(type);
  }
  const choice = value.tool_choice;
  if (isRecord(choice) && !['function', 'custom'].includes(String(choice.type))) types.add(String(choice.type));
  return [...types];
}

/** The OpenAI-hosted tool a request cannot do without: one tool_choice names, or any hosted tool when
 * tool_choice is "required" and no client tool could satisfy it. Merely offered hosted tools are optional. */
export function forcedHostedToolType(value: { tools?: unknown; tool_choice?: unknown }): string | undefined {
  const choice = value.tool_choice;
  if (isRecord(choice)) return ['function', 'custom'].includes(String(choice.type)) ? undefined : String(choice.type);
  if (choice !== 'required' || !Array.isArray(value.tools)) return undefined;
  const types = value.tools.map(tool => isRecord(tool) ? String(tool.type) : typeof tool);
  return types.length && !types.some(type => CLIENT_TOOL_TYPES.has(type)) ? types.join(', ') : undefined;
}

export type ToolDescriptor = {
  /** The name the model must use, e.g. `namespace.tool`. */
  proxyName: string;
  name: string;
  namespace?: string;
  type: 'function' | 'custom' | 'computer' | 'tool_search';
  description?: string;
  contract?: unknown;
};

type ImageBlock = { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

type PreparedPrompt = { prompt: string; images: ImageBlock[] };

const TOOL_SEARCH_CONTRACT = {
  type: 'object',
  properties: {
    query: { type: 'string', description: 'Specific names and capabilities of the deferred tools to load.' },
    limit: { type: 'number', description: 'Maximum tools to load. Defaults to 8.' },
  },
  required: ['query'],
  additionalProperties: false,
};


/** Flattens namespaces and assigns every Codex tool the exact name a model must use. */
export function toolDescriptors(tools: ResponseTool[]): ToolDescriptor[] {
  const descriptors: ToolDescriptor[] = [];
  for (const tool of tools) {
    if (tool.type === 'tool_search') {
      descriptors.push({
        proxyName: TOOL_SEARCH_NAME,
        name: 'tool_search',
        type: 'tool_search',
        description: tool.description ?? 'Search deferred Codex tools and load matching tools for the next model call.',
        contract: TOOL_SEARCH_CONTRACT,
      });
    } else if (tool.type === 'namespace') {
      for (const nested of toolDescriptors(tool.tools ?? [])) {
        descriptors.push({ ...nested, namespace: tool.name, proxyName: `${tool.name}.${nested.proxyName}` });
      }
    } else if (tool.type === 'computer' || tool.type === 'computer_use_preview') {
      descriptors.push({
        proxyName: COMPUTER_TOOL_NAME,
        name: 'computer',
        type: 'computer',
        description: 'Control the Codex Desktop browser using visual computer actions.',
      });
    } else if (tool.name) {
      const custom = tool.type === 'custom';
      descriptors.push({
        proxyName: tool.namespace ? `${tool.namespace}.${tool.name}` : tool.name,
        name: tool.name,
        namespace: tool.namespace,
        type: custom ? 'custom' : 'function',
        description: tool.description,
        contract: custom ? tool.format : tool.parameters,
      });
    }
  }
  // A tool_search can load a tool the request already declares; keep the first copy.
  const seen = new Set<string>();
  return descriptors.filter((tool) => !seen.has(tool.proxyName) && Boolean(seen.add(tool.proxyName)));
}

/**
 * The tools Codex will execute for this request. Newer clients send declarations in developer
 * additional_tools items; deferred discovery uses tool_search_output. Both survive in history
 * rather than the top-level tools array, including previous_response_id continuations.
 */
export function requestTools(request: { tools?: ResponseTool[]; input?: unknown }): ResponseTool[] {
  const declared = request.tools ?? [];
  if (!Array.isArray(request.input)) return declared;
  const loaded = request.input.flatMap((item: unknown) =>
    isRecord(item) && (item.type === 'tool_search_output' || item.type === 'additional_tools' && item.role === 'developer') && Array.isArray(item.tools)
      ? item.tools.filter(
          (tool: unknown): tool is ResponseTool =>
            isRecord(tool) && typeof tool.type === 'string' && CLIENT_TOOL_TYPES.has(tool.type),
        )
      : [],
  );
  return loaded.length ? [...declared, ...loaded] : declared;
}

// Codex marks inter-agent payloads as encrypted; a non-GPT sender leaves them as plaintext.
function encryptedText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.startsWith('gAAAA') ? '[OpenAI-encrypted content from a GPT agent; unreadable here]' : value;
}

function textFromContent(content: ResponseInputItem['content']): string {
  if (typeof content === 'string') return content;
  return (content ?? [])
    .filter((part) => ['input_text', 'output_text', 'text', 'encrypted_content'].includes(part.type ?? ''))
    .map((part) => (part.type === 'encrypted_content' ? encryptedText(part.encrypted_content) : (part.text ?? '')))
    .join('\n');
}

function callArguments(item: ResponseInputItem): string {
  if (typeof item.arguments === 'string') return item.arguments;
  return item.input ?? JSON.stringify(item.arguments ?? {});
}

function serializeItem(item: ResponseInputItem): string {
  const callId = JSON.stringify(item.call_id);
  switch (item.type) {
    case 'agent_message':
      return `<agent_message author=${JSON.stringify(item.author ?? 'unknown')} recipient=${JSON.stringify(item.recipient ?? 'unknown')}>\n${textFromContent(item.content)}\n</agent_message>`;
    case 'tool_search_call':
      return `<assistant_tool_call name=${JSON.stringify(TOOL_SEARCH_NAME)} call_id=${callId}>\n${JSON.stringify(item.arguments ?? {})}\n</assistant_tool_call>`;
    case 'tool_search_output':
      return `<tool_result call_id=${callId}>\n${JSON.stringify(item.tools ?? [])}\n</tool_result>`;
    case 'function_call':
    case 'custom_tool_call': {
      const name = item.namespace ? `${item.namespace}.${item.name}` : item.name;
      return `<assistant_tool_call name=${JSON.stringify(name)} call_id=${callId}>\n${callArguments(item)}\n</assistant_tool_call>`;
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const output = typeof item.output === 'string' ? item.output : redactImages(item.output);
      return `<tool_result call_id=${callId}>\n${output}\n</tool_result>`;
    }
    case 'computer_call':
      return `<assistant_computer_call call_id=${callId}>\n${JSON.stringify(item.actions ?? item.action ?? {})}\n</assistant_computer_call>`;
    case 'computer_call_output':
      return `<computer_result call_id=${callId}>\n${redactImages(item.output, true)}\n</computer_result>`;
    default: {
      const role = item.role ?? (item.type === 'message' ? 'user' : (item.type ?? 'input'));
      return `<${role}>\n${textFromContent(item.content)}\n</${role}>`;
    }
  }
}

/** The conversation as text; the backend receives Codex's tools natively. */
export function requestToPrompt(request: ResponsesRequest): string {
  const input =
    typeof request.input === 'string'
      ? `<user>\n${request.input}\n</user>`
      // Reasoning belongs to the model that wrote it (OpenAI ciphertext, or another model's thinking).
      : request.input.filter(item => item.type !== 'reasoning').map(serializeItem).join('\n\n');
  return [request.instructions ? `<instructions>\n${request.instructions}\n</instructions>` : '', input]
    .filter(Boolean)
    .join('\n\n');
}

const IMAGE_PART_TYPES = new Set(['input_image', 'image', 'image_url', 'computer_screenshot', 'screenshot']);

/** Ordinary tool JSON may name image URLs without containing image content. */
export function isImagePart(value: Record<string, unknown>, legacyComputerOutput = false): boolean {
  return IMAGE_PART_TYPES.has(String(value.type ?? '')) || Boolean(legacyComputerOutput && value.type === undefined &&
    (typeof value.image_url === 'string' || isRecord(value.image_url) || typeof value.file_id === 'string'));
}

export function imageUrl(value: Record<string, unknown>, legacyComputerOutput = false): string | undefined {
  if (!isImagePart(value, legacyComputerOutput)) return undefined;
  if (typeof value.image_url === 'string') return value.image_url;
  if (isRecord(value.image_url) && typeof value.image_url.url === 'string') return value.image_url.url;
  if (value.type === 'image' && typeof value.data === 'string') {
    const mime = value.mimeType ?? value.mime_type ?? 'image/png';
    return `data:${String(mime)};base64,${value.data}`;
  }
  return undefined;
}

const INLINE_IMAGE = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/;

function collectImages(value: unknown, images: ImageBlock[], legacyComputerOutput = false): void {
  if (Array.isArray(value)) {
    for (const item of value) collectImages(item, images, legacyComputerOutput);
    return;
  }
  if (!isRecord(value)) return;
  const url = imageUrl(value, legacyComputerOutput);
  if (url === undefined) {
    if (isImagePart(value, legacyComputerOutput)) throw new Error('Only inline PNG/JPEG/GIF/WebP image data is supported; image file references or missing image data cannot be read');
    for (const [key, item] of Object.entries(value)) collectImages(item, images, value.type === 'computer_call_output' && key === 'output');
    return;
  }
  // Remote URLs are never fetched: that would let a prompt make the proxy issue requests.
  const match = INLINE_IMAGE.exec(url);
  if (!match?.[1] || !match[2]) {
    throw new Error('Only inline PNG/JPEG/GIF/WebP image data is supported; remote image URLs are not fetched');
  }
  images.push({ type: 'image', source: { type: 'base64', media_type: match[1], data: match[2].replace(/\s/g, '') } });
}

function redactImages(value: unknown, legacyComputerOutput = false): string {
  const legacyItems = legacyComputerOutput && Array.isArray(value) ? new Set<unknown>(value) : undefined;
  return (
    JSON.stringify(value, (_key, item: unknown) =>
      isRecord(item) && imageUrl(item, legacyComputerOutput && (item === value || legacyItems?.has(item) === true)) !== undefined
        ? { type: 'image', note: 'Image attached directly to this model message' }
        : item,
    ) ?? ''
  );
}

/** The prompt text plus every inline image in the conversation, in order. */
export function preparePrompt(request: ResponsesRequest): PreparedPrompt {
  const images: ImageBlock[] = [];
  if (typeof request.input !== 'string') collectImages(request.input, images);
  const note = images.length ? `\n\n${images.length} image(s) from the conversation/tool results are attached in order.` : '';
  return { prompt: requestToPrompt(request) + note, images };
}

/** Explicit controls must never quietly become a different request at a provider boundary. */
export function validateControls(value: { tools?: ResponseTool[]; input?: unknown; tool_choice?: unknown; parallel_tool_calls?: unknown; max_output_tokens?: unknown; text?: unknown }): void {
  outputFormat(value);
  if (value.parallel_tool_calls !== undefined && typeof value.parallel_tool_calls !== 'boolean') throw new Error('Unsupported parallel_tool_calls: expected a boolean');
  if (value.max_output_tokens !== undefined && (typeof value.max_output_tokens !== 'number' || !Number.isSafeInteger(value.max_output_tokens) || value.max_output_tokens <= 0)) throw new Error('Unsupported max_output_tokens: expected a positive integer');
  const choice = value.tool_choice;
  if (choice === undefined || choice === 'auto' || choice === 'none') return;
  const tools = toolDescriptors(requestTools(value));
  if (choice === 'required') {
    if (!tools.length) throw new Error('Unsupported tool_choice: required needs at least one available tool');
    return;
  }
  if (!isRecord(choice) || !['function', 'custom'].includes(String(choice.type)) || typeof choice.name !== 'string' || choice.namespace !== undefined && typeof choice.namespace !== 'string') throw new Error('Unsupported tool_choice: use auto, none, required or a named client tool');
  const name = choice.namespace ? `${String(choice.namespace)}.${choice.name}` : choice.name;
  if (!tools.some(tool => tool.proxyName === name)) throw new Error('Unsupported tool_choice: the named tool is unavailable');
}

/** Checks the shape every backend relies on. Throws a plain Error naming the first problem. */
export function validateRequest(value: unknown): ResponsesRequest {
  if (!isRecord(value)) throw new Error('Request body must be a JSON object');
  if (typeof value.model !== 'string' || value.model.length === 0) throw new Error('model is required');
  if (typeof value.input !== 'string' && !Array.isArray(value.input)) throw new Error('input must be a string or array');
  if (value.tools !== undefined && !Array.isArray(value.tools)) throw new Error('tools must be an array');
  for (const tool of (value.tools ?? []) as unknown[]) {
    const type = isRecord(tool) ? String(tool.type) : typeof tool;
    if (!CLIENT_TOOL_TYPES.has(type)) {
      throw new Error(`Unsupported provider-hosted tool: ${type}. Use Codex client/MCP tools instead.`);
    }
  }
  if (value.previous_response_id) throw new Error('previous_response_id is unsupported; replay input instead');
  validateControls(value);
  return value as ResponsesRequest;
}
