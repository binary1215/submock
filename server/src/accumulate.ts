import type { JsonObject, Protocol } from "./types.js";

export const isTerminal = (protocol: Protocol, event: JsonObject): boolean =>
  protocol === "messages"
    ? event.type === "message_stop"
    : event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed";

export const isErrorEvent = (event: JsonObject): boolean => event.type === "error";

/** Builds the non-streaming body of a client protocol from its own stream events. */
export interface Accumulator {
  push(event: JsonObject): void;
  result(): JsonObject | undefined;
}

class MessagesAccumulator implements Accumulator {
  private message?: JsonObject;
  private readonly blocks = new Map<number, JsonObject>();
  private readonly partialJson = new Map<number, string>();

  push(e: JsonObject): void {
    if (e.type === "message_start") {
      this.message = { ...e.message, content: [] };
    } else if (e.type === "content_block_start") {
      this.blocks.set(e.index, structuredClone(e.content_block));
    } else if (e.type === "content_block_delta") {
      const b = this.blocks.get(e.index);
      const d = e.delta ?? {};
      if (!b) return;
      if (d.type === "text_delta") b.text = (b.text ?? "") + d.text;
      else if (d.type === "thinking_delta") b.thinking = (b.thinking ?? "") + d.thinking;
      else if (d.type === "signature_delta") b.signature = d.signature;
      else if (d.type === "input_json_delta") this.partialJson.set(e.index, (this.partialJson.get(e.index) ?? "") + d.partial_json);
      else if (d.type === "citations_delta") (b.citations ??= []).push(d.citation);
    } else if (e.type === "content_block_stop") {
      const b = this.blocks.get(e.index);
      const json = this.partialJson.get(e.index);
      if (b && json !== undefined) b.input = json ? JSON.parse(json) : {};
    } else if (e.type === "message_delta" && this.message) {
      Object.assign(this.message, e.delta ?? {});
      if (e.usage) this.message.usage = { ...this.message.usage, ...e.usage };
    }
  }

  result(): JsonObject | undefined {
    if (!this.message) return undefined;
    return { ...this.message, content: [...this.blocks.entries()].sort(([a], [b]) => a - b).map(([, b]) => b) };
  }
}

class ResponsesAccumulator implements Accumulator {
  private final?: JsonObject;
  private readonly items: JsonObject[] = [];

  push(e: JsonObject): void {
    if (e.type === "response.output_item.done" && e.item) this.items[e.output_index ?? this.items.length] = e.item;
    else if (isTerminal("responses", e)) this.final = structuredClone(e.response);
  }

  result(): JsonObject | undefined {
    if (!this.final) return undefined;
    // Some backends elide the terminal output array; recover it from completed items.
    if ((!Array.isArray(this.final.output) || !this.final.output.length) && this.items.length) {
      this.final.output = this.items.filter(Boolean);
    }
    return this.final;
  }
}

export const accumulator = (protocol: Protocol): Accumulator =>
  protocol === "messages" ? new MessagesAccumulator() : new ResponsesAccumulator();
