import type { JsonObject } from "./types.js";

/** Encode one event in the shape both Anthropic and OpenAI streams use. */
export const encodeEvent = (event: JsonObject): string =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** One upstream SSE event (e.g. a response.completed carrying a base64 image). Override: SSE_MAX_EVENT_BYTES. */
const MAX_EVENT_BYTES = (() => {
  const v = Number(process.env.SSE_MAX_EVENT_BYTES ?? 32 * 1024 * 1024);
  return Number.isSafeInteger(v) && v >= 1024 * 1024 ? v : 32 * 1024 * 1024;
})();

/**
 * Incremental SSE decoder for upstream byte streams. Handles CRLF/CR/LF, multi-line data,
 * comments and byte-split UTF-8. Yields parsed JSON objects; `[DONE]` sentinels are dropped.
 */
export class SseDecoder {
  private text = "";
  private data: string[] = [];
  private eventName = "";
  private readonly utf8 = new TextDecoder("utf-8", { fatal: true });

  write(chunk: Uint8Array): JsonObject[] {
    this.text += this.utf8.decode(chunk, { stream: true });
    if (this.text.length > MAX_EVENT_BYTES) throw new Error("SSE event exceeds the supported size");
    return this.drain(false);
  }

  end(): JsonObject[] {
    this.text += this.utf8.decode();
    return this.drain(true);
  }

  private drain(final: boolean): JsonObject[] {
    const out: JsonObject[] = [];
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.text);
      if (!match) break;
      // A lone trailing CR may be the first half of CRLF: wait for more bytes.
      if (match[0] === "\r" && match.index === this.text.length - 1 && !final) break;
      const line = this.text.slice(0, match.index);
      this.text = this.text.slice(match.index + match[0].length);
      this.line(line, out);
    }
    if (final) {
      if (this.text) this.line(this.text, out);
      this.text = "";
      this.line("", out);
    }
    return out;
  }

  private line(line: string, out: JsonObject[]): void {
    if (line === "") {
      if (this.data.length) {
        const payload = this.data.join("\n");
        this.data = [];
        if (payload !== "[DONE]") {
          const parsed = JSON.parse(payload);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            if (typeof parsed.type !== "string" && this.eventName) parsed.type = this.eventName;
            out.push(parsed);
          }
        }
      }
      this.eventName = "";
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.data.push(value);
    else if (field === "event") this.eventName = value;
  }
}

/** Read a fetch() body as decoded SSE events. */
export async function* sseEvents(body: ReadableStream<Uint8Array> | null): AsyncGenerator<JsonObject> {
  if (!body) throw new Error("Upstream returned no body");
  const decoder = new SseDecoder();
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    for (const event of decoder.write(chunk)) yield event;
  }
  for (const event of decoder.end()) yield event;
}
