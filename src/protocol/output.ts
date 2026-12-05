// Renders a backend's output as a Responses API object and as the equivalent SSE stream.
import { randomId } from '../json';
import { assistantText } from './assistant-text';
import { COMPUTER_TOOL_NAME, requestTools, TOOL_SEARCH_NAME, toolDescriptors } from './prompt';
import type { OutputItem, ProxyOutput, ResponseObject, ResponseTool, StreamEvent, ToolCall } from './types';

type RequestShape = { model?: unknown; tools?: ResponseTool[]; tool_choice?: unknown; parallel_tool_calls?: boolean; input?: unknown; text?: unknown };

function parseJson(raw: string, what: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${what} arguments must be valid JSON`);
  }
}

function toolSearchItem(call: ToolCall): OutputItem {
  const args = parseJson(call.arguments, 'Tool search');
  if (!args || typeof args !== 'object' || typeof (args as { query?: unknown }).query !== 'string') {
    throw new Error('Tool search arguments must include a query string');
  }
  return {
    id: randomId('tsc'),
    type: 'tool_search_call',
    status: 'completed',
    call_id: call.callId ?? randomId('call'),
    execution: 'client',
    arguments: args,
  };
}

function computerItem(call: ToolCall): OutputItem {
  const action = parseJson(call.arguments, 'Computer tool');
  const batch =
    action && typeof action === 'object' && Array.isArray((action as { actions?: unknown }).actions)
      ? (action as { actions: unknown[] }).actions
      : undefined;
  return {
    id: randomId('cu'),
    type: 'computer_call',
    status: 'completed',
    call_id: call.callId ?? randomId('call'),
    pending_safety_checks: [],
    ...(batch ? { actions: batch } : { action }),
  };
}

function outputItems(request: RequestShape, output: ProxyOutput): OutputItem[] {
  const items: OutputItem[] = (output.webSearches ?? []).map(search => ({
    id: randomId('ws'),
    type: 'web_search_call',
    status: 'completed',
    action: { type: 'search', query: search.query, sources: search.sources.map(source => ({ type: 'url', ...source })) },
  }));
  for (const part of assistantText(output.text)) {
    items.push({
      id: randomId('msg'),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      ...(part.phase ? { phase: part.phase } : {}),
      content: [{ type: 'output_text', annotations: [], text: part.text }],
    });
  }
  if (!output.toolCalls.length) return items;
  const render = toolCallRenderer(request);
  for (const call of output.toolCalls) items.push(render(call));
  return items;
}

/** Resolve request tools once for all streamed calls in a turn, using the same renderer as
 * buffered output. Building another response envelope for every call would rescan full history. */
export function toolCallRenderer(request: RequestShape): (call: ToolCall) => OutputItem {
  const descriptors = new Map(toolDescriptors(requestTools(request)).map(tool => [tool.proxyName, tool]));
  return call => {
    const descriptor = descriptors.get(call.name);
    if (call.name === TOOL_SEARCH_NAME || descriptor?.type === 'tool_search') {
      return toolSearchItem(call);
    } else if (call.name === COMPUTER_TOOL_NAME || descriptor?.type === 'computer') {
      return computerItem(call);
    } else if (descriptor?.type === 'custom') {
      return {
        id: randomId('ctc'),
        type: 'custom_tool_call',
        status: 'completed',
        call_id: call.callId ?? randomId('call'),
        name: descriptor.name,
        namespace: descriptor.namespace,
        input: call.arguments,
      };
    } else {
      return {
        id: randomId('fc'),
        type: 'function_call',
        status: 'completed',
        call_id: call.callId ?? randomId('call'),
        name: descriptor?.name ?? call.name,
        namespace: descriptor?.namespace,
        arguments: call.arguments,
      };
    }
  };
}

export function responseObject(request: RequestShape, output: ProxyOutput): ResponseObject {
  return {
    id: randomId('resp'),
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: output.status ?? 'completed',
    error: output.error ?? null,
    incomplete_details: output.status === 'incomplete' ? { reason: output.incompleteReason ?? 'max_output_tokens' } : null,
    model: request.model,
    ...(request.text !== undefined ? { text: request.text } : {}),
    ...(output.finishReason ? { finish_reason: output.finishReason, ...(output.finishReason === 'pause_turn' ? { end_turn: false } : {}) } : {}),
    output: outputItems(request, output),
    parallel_tool_calls: request.parallel_tool_calls ?? true,
    tool_choice: request.tool_choice ?? 'auto',
    tools: request.tools ?? [],
    usage: {
      input_tokens: output.usage.inputTokens,
      input_tokens_details: { cached_tokens: output.usage.cachedTokens ?? 0 },
      output_tokens: output.usage.outputTokens,
      output_tokens_details: { reasoning_tokens: output.usage.reasoningTokens ?? 0 },
      total_tokens: output.usage.totalTokens,
    },
  };
}

/** The events that stream one finished output item, without sequence numbers. */
export function* itemEvents(item: OutputItem, output_index: number): Generator<StreamEvent> {
  const added: OutputItem = { ...item, status: 'in_progress' };
  if (item.type === 'message') added.content = [];
  if (item.type === 'function_call') added.arguments = '';
  if (item.type === 'custom_tool_call') added.input = '';
  yield { type: 'response.output_item.added', output_index, item: added };

  const at = { item_id: item.id, output_index };
  if (item.type === 'message') {
    const part = (item.content as Array<{ text: string }>)[0] ?? { text: '' };
    const content = { ...at, content_index: 0 };
    yield { type: 'response.content_part.added', ...content, part: { ...part, text: '' } };
    yield { type: 'response.output_text.delta', ...content, delta: part.text };
    yield { type: 'response.output_text.done', ...content, text: part.text };
    yield { type: 'response.content_part.done', ...content, part };
  } else if (item.type === 'function_call') {
    yield { type: 'response.function_call_arguments.delta', ...at, delta: item.arguments };
    yield { type: 'response.function_call_arguments.done', ...at, arguments: item.arguments };
  } else if (item.type === 'custom_tool_call') {
    yield { type: 'response.custom_tool_call_input.delta', ...at, call_id: item.call_id, delta: item.input };
    yield { type: 'response.custom_tool_call_input.done', ...at, call_id: item.call_id, input: item.input };
  }
  yield { type: 'response.output_item.done', output_index, item };
}

/** Replays a finished response as the event sequence a streaming upstream would have sent. */
function* responseEvents(response: ResponseObject): Generator<StreamEvent> {
  let sequence = 0;
  const numbered = (event: StreamEvent): StreamEvent => ({ ...event, sequence_number: sequence++ });

  yield numbered({ type: 'response.created', response: { ...response, status: 'in_progress', output: [], usage: null } });
  for (const [output_index, item] of response.output.entries()) {
    for (const event of itemEvents(item, output_index)) yield numbered(event);
  }
  yield numbered({ type: response.status === 'failed' ? 'response.failed' : response.status === 'incomplete' ? 'response.incomplete' : 'response.completed', response });
}

/** Encodes the shared Responses event sequence for an HTTP client. */
export function streamResponse(response: ResponseObject): Response {
  const chunks = Array.from(responseEvents(response), event =>
    `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  chunks.push('data: [DONE]\n\n');

  return new Response(chunks.join(''), {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' },
  });
}
