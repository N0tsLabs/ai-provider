export interface SSEDataEvent {
  event?: string;
  data: string;
  raw: string;
}

function findSeparator(buffer: string): { index: number; length: number } | null {
  const candidates: Array<{ index: number; length: number }> = [];
  for (const sep of ['\r\n\r\n', '\n\n', '\r\r']) {
    const index = buffer.indexOf(sep);
    if (index >= 0) candidates.push({ index, length: sep.length });
  }
  if (candidates.length === 0) return null;
  return candidates.sort((a, b) => a.index - b.index || b.length - a.length)[0] ?? null;
}

/** Incremental Server-Sent Events decoder. It keeps the raw frame for native passthrough. */
export class SSEDecoder {
  private buffer = '';

  push(chunk: string): SSEDataEvent[] {
    this.buffer += chunk;
    const events: SSEDataEvent[] = [];
    for (;;) {
      const sep = findSeparator(this.buffer);
      if (!sep) break;
      const raw = this.buffer.slice(0, sep.index + sep.length);
      this.buffer = this.buffer.slice(sep.index + sep.length);
      const parsed = parseFrame(raw);
      if (parsed) events.push(parsed);
    }
    return events;
  }

  flush(): SSEDataEvent[] {
    if (this.buffer.trim() === '') {
      this.buffer = '';
      return [];
    }
    const raw = this.buffer;
    this.buffer = '';
    const parsed = parseFrame(raw);
    return parsed ? [parsed] : [];
  }
}

function parseFrame(rawFrame: string): SSEDataEvent | null {
  const rawWithoutTrailing = rawFrame.replace(/(\r\n\r\n|\n\n|\r\r)$/, '');
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const rawLine of rawWithoutTrailing.split(/\r\n|\n|\r/)) {
    if (rawLine.startsWith(':')) continue;
    const colon = rawLine.indexOf(':');
    const field = colon < 0 ? rawLine : rawLine.slice(0, colon);
    let value = colon < 0 ? '' : rawLine.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0 && event === undefined) {
    // Pure comment/heartbeat still needs to be forwarded by native passthrough.
    return rawWithoutTrailing.trim() === '' ? null : { data: '', raw: rawFrame };
  }
  return {
    ...(event !== undefined ? { event } : {}),
    data: dataLines.join('\n'),
    raw: rawFrame,
  };
}

export function frame(event: string | undefined, data: unknown): string {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  return `${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`;
}

export async function* sseFrames(body: ReadableStream<Uint8Array>, onActivity?: () => void): AsyncGenerator<SSEDataEvent, void, unknown> {
  const decoder = new SSEDecoder();
  const reader = body.getReader();
  const textDecoder = new TextDecoder();
  let finished = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        finished = true;
        break;
      }
      onActivity?.();
      const text = textDecoder.decode(value, { stream: true });
      for (const event of decoder.push(text)) yield event;
    }
    const tail = textDecoder.decode();
    if (tail) for (const event of decoder.push(tail)) yield event;
    for (const event of decoder.flush()) yield event;
  } finally {
    if (!finished) {
      // Breaking out early (upstream error event / client disconnect) must
      // cancel the upstream body instead of leaving the connection running.
      try {
        await reader.cancel();
      } catch {
        // The stream may already be aborted.
      }
    }
    reader.releaseLock();
  }
}

export function parseEventJson(event: SSEDataEvent): unknown | undefined {
  const data = event.data.trim();
  if (data === '' || data === '[DONE]') return undefined;
  try {
    return JSON.parse(data);
  } catch {
    throw new Error(`Upstream sent invalid JSON in an SSE event${event.event ? ` (${event.event})` : ''}`);
  }
}
