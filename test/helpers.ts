import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

export interface MockWorld {
  server: http.Server;
  baseUrl: string;
  port: number;
  calls: CapturedRequest[];
  close: () => Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function writeJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function startSse(res: http.ServerResponse, status = 200): void {
  res.writeHead(status, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
}

function writeData(res: http.ServerResponse, data: unknown): void {
  res.write(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

function writeEvent(res: http.ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function writeFrame(res: http.ServerResponse, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...(data as object) })}\n\n`);
}

export function makeCatalog(base: string): Record<string, unknown> {
  return {
    openai: {
      id: 'openai', name: 'OpenAI Mock', env: ['OPENAI_API_KEY'], npm: '@ai-sdk/openai-compatible', api: `${base}/v1`, doc: 'https://example.test/openai',
      models: {
        'gpt-mock': { id: 'gpt-mock', name: 'GPT Mock', type: 'chat', reasoning: true, tool_call: true, attachment: true, release_date: '2026-01-15', limit: { context: 128000, output: 16384 }, cost: { input: 2, output: 8, cache_read: 0.5 } },
        'gpt-alt': { id: 'gpt-alt', name: 'GPT Alt', type: 'chat', reasoning: true, tool_call: true, limit: { context: 128000, output: 16384 }, cost: { input: 1, output: 4 } },
        'gpt-error-400': { id: 'gpt-error-400', name: 'GPT Error 400', type: 'chat', tool_call: true, cost: { input: 1, output: 2 } },
        'gpt-error-429': { id: 'gpt-error-429', name: 'GPT Error 429', type: 'chat', tool_call: true, cost: { input: 1, output: 2 } },
        'embed-mock': { id: 'embed-mock', name: 'Embedding Mock', type: 'embedding', cost: { input: 0.1, output: 0 } },
      },
    },
    anthropic: {
      id: 'anthropic', name: 'Anthropic Mock', env: ['ANTHROPIC_API_KEY'], npm: '@ai-sdk/anthropic', doc: 'https://example.test/anthropic',
      models: {
        'claude-mock': { id: 'claude-mock', name: 'Claude Mock', reasoning: true, tool_call: true, attachment: true, release_date: '2026-02-01', limit: { context: 200000, output: 8192 }, cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } },
        'claude-overloaded': { id: 'claude-overloaded', name: 'Claude Overloaded', reasoning: false, tool_call: true, cost: { input: 1, output: 5 } },
      },
    },
  };
}

function authFail(res: http.ServerResponse): boolean {
  return false;
}

async function handleOpenAI(req: CapturedRequest, res: http.ServerResponse, mode: 'normal' | 'flaky' = 'normal'): Promise<void> {
  const body = req.body ?? {};
  const auth = req.headers.authorization;
  if (mode === 'flaky') {
    writeJson(res, 503, { error: { message: 'Simulated primary outage', type: 'server_error', code: 'overloaded' } });
    return;
  }
  if (!['Bearer up-openai-secret', 'Bearer local-key', 'Bearer backup-good'].includes(auth ?? '')) {
    writeJson(res, 401, { error: { message: 'Mock OpenAI upstream rejected credential', type: 'authentication_error', code: 'invalid_api_key' } });
    return;
  }
  if (body.model === 'gpt-error-400') {
    writeJson(res, 400, { error: { message: 'Mock bad request: invalid parameter sample', type: 'invalid_request_error', code: 'invalid_parameter' } });
    return;
  }
  if (body.model === 'gpt-error-429') {
    writeJson(res, 429, { error: { message: 'Mock rate limit exceeded', type: 'rate_limit_error', code: 'rate_limit_exceeded' } }, { 'retry-after': '1' });
    return;
  }
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const toolName = hasTools ? body.tools[0].function?.name ?? body.tools[0].name ?? 'get_weather' : '';
  const wantsReasoning = body.reasoning_effort !== undefined || (body.reasoning && body.reasoning.effort !== undefined);
  const usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens_details: { reasoning_tokens: wantsReasoning ? 7 : 0 } };
  if (body.stream === true) {
    startSse(res);
    const id = 'chatcmpl-mock';
    const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) => writeData(res, {
      id, object: 'chat.completion.chunk', created: 1780000000, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra,
    });
    chunk({ role: 'assistant', content: '' });
    await sleep(6);
    if (wantsReasoning) chunk({ reasoning_content: 'Mock ' });
    if (wantsReasoning) chunk({ reasoning_content: 'reasoning.' });
    if (hasTools) {
      chunk({ tool_calls: [{ index: 0, id: 'call_mock_openai', type: 'function', function: { name: toolName, arguments: '' } }] });
      await sleep(5);
      chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] });
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"Shanghai"}' } }] });
      chunk({}, 'tool_calls');
    } else {
      chunk({ content: 'Hello from ' });
      await sleep(5);
      chunk({ content: 'mock OpenAI.' });
      chunk({}, 'stop');
    }
    if (body.stream_options?.include_usage === true) {
      writeData(res, { id, object: 'chat.completion.chunk', created: 1780000000, model: body.model, choices: [], usage });
    }
    writeData(res, '[DONE]');
    res.end();
    return;
  }
  if (hasTools) {
    writeJson(res, 200, {
      id: 'chatcmpl-mock', object: 'chat.completion', created: 1780000000, model: body.model,
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, ...(wantsReasoning ? { reasoning_content: 'Mock reasoning.' } : {}), tool_calls: [{ id: 'call_mock_openai', type: 'function', function: { name: toolName, arguments: '{"city":"Shanghai"}' } }] } }],
      usage,
    });
    return;
  }
  writeJson(res, 200, {
    id: 'chatcmpl-mock', object: 'chat.completion', created: 1780000000, model: body.model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Hello from mock OpenAI.', ...(wantsReasoning ? { reasoning_content: 'Mock reasoning.' } : {}) } }],
    usage,
  });
}

async function handleAnthropic(req: CapturedRequest, res: http.ServerResponse): Promise<void> {
  const body = req.body ?? {};
  if (req.headers['x-api-key'] !== 'up-anthropic-secret') {
    writeJson(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'Mock Anthropic upstream rejected credential' } });
    return;
  }
  if (body.model === 'claude-overloaded') {
    writeJson(res, 529, { type: 'error', error: { type: 'overloaded_error', message: 'Mock Anthropic upstream overloaded' } });
    return;
  }
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const toolName = hasTools ? body.tools[0].name ?? 'get_weather' : '';
  const thinking = body.thinking?.type === 'enabled';
  const usageBase = { input_tokens: 80, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 };
  if (body.stream === true) {
    startSse(res);
    writeEvent(res, 'message_start', { type: 'message_start', message: { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...usageBase, output_tokens: 0 } } });
    let index = 0;
    await sleep(5);
    if (thinking) {
      writeEvent(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      writeEvent(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: 'Mock Anthropic ' } });
      writeEvent(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: 'thinking.' } });
      writeEvent(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig_mock' } });
      writeEvent(res, 'content_block_stop', { type: 'content_block_stop', index });
      index++;
    }
    if (hasTools) {
      writeEvent(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: 'toolu_mock', name: toolName, input: {} } });
      await sleep(5);
      writeEvent(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '{"city":' } });
      writeEvent(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: '"Shanghai"}' } });
      writeEvent(res, 'content_block_stop', { type: 'content_block_stop', index });
      writeEvent(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 30 } });
    } else {
      writeEvent(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      await sleep(5);
      writeEvent(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: 'Hello from ' } });
      writeEvent(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: 'mock Anthropic.' } });
      writeEvent(res, 'content_block_stop', { type: 'content_block_stop', index });
      writeEvent(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 30 } });
    }
    writeEvent(res, 'message_stop', { type: 'message_stop' });
    res.end();
    return;
  }
  const content: Array<Record<string, unknown>> = [];
  if (thinking) content.push({ type: 'thinking', thinking: 'Mock Anthropic thinking.', signature: 'sig_mock' });
  if (hasTools) {
    content.push({ type: 'tool_use', id: 'toolu_mock', name: toolName, input: { city: 'Shanghai' } });
  } else {
    content.push({ type: 'text', text: 'Hello from mock Anthropic.' });
  }
  writeJson(res, 200, {
    id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content,
    stop_reason: hasTools ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { ...usageBase, output_tokens: 30 },
  });
}

function responsesUsage(): Record<string, unknown> {
  return {
    input_tokens: 60, input_tokens_details: { cached_tokens: 5 }, output_tokens: 20,
    output_tokens_details: { reasoning_tokens: 4 }, total_tokens: 80,
  };
}
async function handleResponses(req: CapturedRequest, res: http.ServerResponse): Promise<void> {
  const body = req.body ?? {};
  if (req.headers.authorization !== 'Bearer local-key') {
    writeJson(res, 401, { error: { message: 'Mock Responses upstream rejected credential', type: 'authentication_error', code: 'invalid_api_key' } });
    return;
  }
  if (body.model === 'resp-error-400') {
    writeJson(res, 400, { error: { message: 'Mock Responses bad request', type: 'invalid_request_error', code: 'invalid_parameter' } });
    return;
  }
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const toolName = hasTools ? body.tools[0].name ?? 'get_weather' : '';
  const wantsReasoning = !!body.reasoning;
  const text = 'Hello from mock Responses.';
  const reasoningText = 'Mock Responses reasoning.';
  if (body.stream === true) {
    startSse(res);
    const responseStub = { id: 'resp_mock', object: 'response', created_at: 1780000000, status: 'in_progress', error: null, incomplete_details: null, model: body.model, output: [], usage: null };
    writeFrame(res, 'response.created', { sequence_number: 0, response: responseStub });
    writeFrame(res, 'response.in_progress', { sequence_number: 1, response: responseStub });
    let seq = 2;
    let outputIndex = 0;
    const finalOutput: Array<Record<string, unknown>> = [];
    await sleep(5);
    if (wantsReasoning) {
      writeFrame(res, 'response.output_item.added', { sequence_number: seq++, output_index: outputIndex, item: { id: 'rs_mock', type: 'reasoning', status: 'in_progress', summary: [] } });
      writeFrame(res, 'response.reasoning_summary_part.added', { sequence_number: seq++, item_id: 'rs_mock', output_index: outputIndex, summary_index: 0, part: { type: 'summary_text', text: '' } });
      await sleep(4);
      writeFrame(res, 'response.reasoning_summary_text.delta', { sequence_number: seq++, item_id: 'rs_mock', output_index: outputIndex, summary_index: 0, delta: reasoningText });
      writeFrame(res, 'response.reasoning_summary_text.done', { sequence_number: seq++, item_id: 'rs_mock', output_index: outputIndex, summary_index: 0, text: reasoningText });
      writeFrame(res, 'response.reasoning_summary_part.done', { sequence_number: seq++, item_id: 'rs_mock', output_index: outputIndex, summary_index: 0, part: { type: 'summary_text', text: reasoningText } });
      const item = { id: 'rs_mock', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: reasoningText }] };
      finalOutput.push(item);
      writeFrame(res, 'response.output_item.done', { sequence_number: seq++, output_index: outputIndex, item });
      outputIndex++;
    }
    if (hasTools) {
      writeFrame(res, 'response.output_item.added', { sequence_number: seq++, output_index: outputIndex, item: { id: 'fc_mock', type: 'function_call', status: 'in_progress', call_id: 'call_mock_responses', name: toolName, arguments: '' } });
      await sleep(5);
      writeFrame(res, 'response.function_call_arguments.delta', { sequence_number: seq++, item_id: 'fc_mock', output_index: outputIndex, delta: '{"city":' });
      writeFrame(res, 'response.function_call_arguments.delta', { sequence_number: seq++, item_id: 'fc_mock', output_index: outputIndex, delta: '"Shanghai"}' });
      writeFrame(res, 'response.function_call_arguments.done', { sequence_number: seq++, item_id: 'fc_mock', output_index: outputIndex, arguments: '{"city":"Shanghai"}' });
      const item = { id: 'fc_mock', type: 'function_call', status: 'completed', call_id: 'call_mock_responses', name: toolName, arguments: '{"city":"Shanghai"}' };
      finalOutput.push(item);
      writeFrame(res, 'response.output_item.done', { sequence_number: seq++, output_index: outputIndex, item });
      outputIndex++;
    } else {
      writeFrame(res, 'response.output_item.added', { sequence_number: seq++, output_index: outputIndex, item: { id: 'msg_mock', type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
      writeFrame(res, 'response.content_part.added', { sequence_number: seq++, item_id: 'msg_mock', output_index: outputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      await sleep(4);
      writeFrame(res, 'response.output_text.delta', { sequence_number: seq++, item_id: 'msg_mock', output_index: outputIndex, content_index: 0, delta: 'Hello from ' });
      writeFrame(res, 'response.output_text.delta', { sequence_number: seq++, item_id: 'msg_mock', output_index: outputIndex, content_index: 0, delta: 'mock Responses.' });
      writeFrame(res, 'response.output_text.done', { sequence_number: seq++, item_id: 'msg_mock', output_index: outputIndex, content_index: 0, text });
      const part = { type: 'output_text', text, annotations: [] };
      writeFrame(res, 'response.content_part.done', { sequence_number: seq++, item_id: 'msg_mock', output_index: outputIndex, content_index: 0, part });
      writeFrame(res, 'response.output_item.done', { sequence_number: seq++, output_index: outputIndex, item: { id: 'msg_mock', type: 'message', status: 'completed', role: 'assistant', content: [part] } });
      finalOutput.push({ id: 'msg_mock', type: 'message', status: 'completed', role: 'assistant', content: [part] });
      outputIndex++;
    }
    writeFrame(res, 'response.completed', { sequence_number: seq++, response: { ...responseStub, status: 'completed', output: finalOutput, usage: responsesUsage() } });
    res.end();
    return;
  }
  const output: Array<Record<string, unknown>> = [];
  if (wantsReasoning) output.push({ id: 'rs_mock', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: reasoningText }] });
  if (hasTools) {
    output.push({ id: 'fc_mock', type: 'function_call', status: 'completed', call_id: 'call_mock_responses', name: toolName, arguments: '{"city":"Shanghai"}' });
  } else {
    output.push({ id: 'msg_mock', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] });
  }
  writeJson(res, 200, { id: 'resp_mock', object: 'response', created_at: 1780000000, status: 'completed', error: null, incomplete_details: null, model: body.model, output, usage: responsesUsage() });
}

export async function startMockWorld(): Promise<MockWorld> {
  const calls: CapturedRequest[] = [];
  let baseUrl = '';
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = undefined;
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = raw; }
      }
      const captured: CapturedRequest = { method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers, body };
      calls.push(captured);
      const pathOnly = captured.url.split('?')[0] ?? '/';
      void (async () => {
        try {
          if (captured.method === 'GET' && pathOnly === '/api.json') {
            writeJson(res, 200, makeCatalog(baseUrl));
          } else if (captured.method === 'GET' && pathOnly === '/v1/models') {
            // Only the explicit admin "test connection" probe calls this. The
            // gateway's own public /v1/models must never proxy it.
            if (!['Bearer up-openai-secret', 'Bearer local-key', 'Bearer backup-good'].includes(captured.headers.authorization ?? '')) {
              writeJson(res, 401, { error: { message: 'Mock upstream /models rejected credential', type: 'authentication_error' } });
            } else {
              writeJson(res, 200, { object: 'list', data: [
                { id: 'gpt-mock', object: 'model' }, { id: 'gpt-alt', object: 'model' }, { id: 'gpt-error-400', object: 'model' },
                { id: 'gpt-error-429', object: 'model' }, { id: 'local-live-model', object: 'model' },
              ] });
            }
          } else if (captured.method === 'GET' && pathOnly === '/anthropic/v1/models') {
            if (captured.headers['x-api-key'] !== 'up-anthropic-secret') writeJson(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'Mock Anthropic /models rejected credential' } });
            else writeJson(res, 200, { data: [{ type: 'model', id: 'claude-mock', display_name: 'Claude Mock' }, { type: 'model', id: 'claude-overloaded', display_name: 'Claude Overloaded' }], has_more: false });
          } else if (captured.method === 'POST' && (pathOnly === '/v1/chat/completions' || pathOnly === '/openai/v1/chat/completions' || pathOnly === '/backup/v1/chat/completions' || pathOnly === '/openai-backup/v1/chat/completions')) {
            await handleOpenAI(captured, res);
          } else if (captured.method === 'POST' && (pathOnly === '/flaky/v1/chat/completions' || pathOnly === '/primary/v1/chat/completions')) {
            await handleOpenAI(captured, res, 'flaky');
          } else if (captured.method === 'POST' && pathOnly === '/anthropic/v1/messages') {
            await handleAnthropic(captured, res);
          } else if (captured.method === 'POST' && pathOnly === '/responses/v1/responses') {
            await handleResponses(captured, res);
          } else {
            writeJson(res, 404, { error: { message: `Mock route not found: ${captured.method} ${pathOnly}`, type: 'not_found_error' } });
          }
        } catch (error) {
          if (!res.headersSent) writeJson(res, 500, { error: { message: `Mock server error: ${error instanceof Error ? error.message : String(error)}`, type: 'server_error' } });
          else res.end();
        }
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
  return {
    server, baseUrl, port, calls,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

export async function makeTempDir(prefix = 'ai-gateway-test-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export function makeTestConfig(base: string, opts: { adminKey?: string | null; clientKeys?: string[]; anthropicAccessToken?: string } = {}): string {
  const adminKey = opts.adminKey === undefined ? 'admin-test-key' : opts.adminKey;
  const clientKeys = opts.clientKeys ?? ['gw-test-key', 'gw-second-key'];
  return [
    'gateway:',
    '  host: 127.0.0.1',
    '  port: 8787',
    '  data_dir: ./data',
    `  client_keys: ${JSON.stringify(clientKeys)}`,
    ...(adminKey === null ? [] : [`  admin_key: ${JSON.stringify(adminKey)}`]),
    '  request_timeout_ms: 5000',
    '  stream_idle_timeout_ms: 5000',
    '  quota_ttl_seconds: 120',
    '  catalog:',
    '    ttl_hours: 24',
    'providers:',
    '  - id: openai',
    '    credentials:',
    '      api_key: "up-openai-secret"',
    '    enabled_models: "all"',
    '    priority: 100',
    '    overrides:',
    '      protocol: openai',
    `      base_url: "${base}/v1"`,
    '  - id: anthropic',
    '    credentials:',
    opts.anthropicAccessToken
      ? `      access_token: "${opts.anthropicAccessToken}"`
      : '      api_key: "up-anthropic-secret"',
    '    enabled_models:',
    '      - claude-mock',
    '      - claude-overloaded',
    '    priority: 90',
    '    overrides:',
    `      base_url: "${base}/anthropic/v1"`,
    ...(opts.anthropicAccessToken ? ['      auth: bearer'] : []),
    '  - id: my-local-vllm',
    '    custom: true',
    `    base_url: "${base}/v1"`,
    '    protocol: openai',
    '    api_key: "local-key"',
    '    priority: 50',
    '    models:',
    '      - name: "qwen-local"',
    '        cost:',
    '          input: 0.2',
    '          output: 0.6',
    '      - name: "free-local"',
    '        cost:',
    '          input: 0',
    '          output: 0',
    '  - id: primary-flaky',
    '    custom: true',
    `    base_url: "${base}/flaky/v1"`,
    '    protocol: openai',
    '    api_key: "primary-bad"',
    '    priority: 100',
    '    models:',
    '      - name: resilient-model',
    '        cost: { input: 1, output: 2 }',
    '  - id: backup-solid',
    '    custom: true',
    `    base_url: "${base}/backup/v1"`,
    '    protocol: openai',
    '    api_key: "backup-good"',
    '    priority: 40',
    '    models:',
    '      - name: resilient-model',
    '        cost: { input: 1, output: 2 }',
    '  - id: resp-up',
    '    custom: true',
    `    base_url: "${base}/responses/v1"`,
    '    protocol: openai-responses',
    '    api_key: "local-key"',
    '    models:',
    '      - name: resp-mock',
    '        reasoning: true',
    '        cost: { input: 1, output: 4, cache_read: 0.1 }',
    '      - name: resp-error-400',
    '        cost: { input: 1, output: 4 }',
    'model_aliases:',
    '  fast-local: "my-local-vllm/qwen-local"',
    '  team-model: "claude-mock"',
    '  pinned-gpt: "openai/gpt-alt"',
    '',
  ].join('\n');
}
