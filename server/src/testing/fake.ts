import type { AddressInfo } from "node:net";
import { createApp } from "../app.js";
import { KeyRing } from "../auth.js";
import { Breaker } from "../breaker.js";
import type { Registry, ModelRoute } from "../registry.js";
import { Readiness } from "../readiness.js";
import { StateCodec } from "../state.js";
import { ProxyError, type AuthStatus, type CallContext, type JsonObject, type Protocol, type Provider, type ProviderCall } from "../types.js";

export const TEST_KEY = "test-key-123";
export const TEST_STATE_KEY = Buffer.alloc(32, 7).toString("base64");

/** Canned Anthropic Messages stream for one text reply. */
export const messagesEvents = (model: string, text = "Hi"): JsonObject[] => [
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
  { type: "message_stop" },
];

/** Canned OpenAI Responses stream for one text reply. */
export const responsesEvents = (model: string, text = "Hi"): JsonObject[] => {
  const item = { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  return [
    { type: "response.created", response: { id: "resp_1", object: "response", model, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", delta: text },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "resp_1", object: "response", model, status: "completed", output: [item], usage: { input_tokens: 5, output_tokens: 2 } } },
  ];
};

export interface FakeScript {
  events?: JsonObject[];
  /** Throw this error from open() (before any byte is sent). */
  openError?: ProxyError;
  /** Throw this after emitting `events` (mid-stream failure). */
  streamError?: ProxyError;
}

/** Scriptable provider recording what it received and how each call finished. */
export class FakeProvider implements Provider {
  readonly received: JsonObject[] = [];
  readonly finished: Array<{ ok: boolean }> = [];
  closed = 0;
  script: FakeScript = {};
  authState: AuthStatus["state"] = "ready";

  constructor(readonly id: string, readonly protocol: Protocol) {}

  async status(): Promise<AuthStatus> { return { state: this.authState }; }

  async open(body: JsonObject, ctx: CallContext): Promise<ProviderCall> {
    this.received.push(body);
    const script = this.script;
    if (script.openError) throw script.openError;
    const events = script.events ?? (this.protocol === "messages" ? messagesEvents(ctx.model) : responsesEvents(ctx.model));
    return {
      events: (async function* () {
        for (const e of events) yield structuredClone(e);
        if (script.streamError) throw script.streamError;
      })(),
      finish: (ok: boolean) => { this.finished.push({ ok }); },
      close: () => { this.closed++; },
    };
  }
}

export function fakeRegistry(routes: ModelRoute[]): Registry {
  const map = new Map(routes.map(r => [r.alias, r]));
  return { routes: map, enabledProviders: new Set(routes.map(r => r.provider)), list: () => [...map.values()] };
}

export async function startTestServer(providers: Provider[], routes: ModelRoute[], options: { timeoutMs?: number } = {}) {
  const breaker = new Breaker();
  const app = createApp({
    registry: fakeRegistry(routes),
    providers: new Map(providers.map(p => [p.id, p])),
    keys: new KeyRing([TEST_KEY]),
    breaker,
    state: new StateCodec(TEST_STATE_KEY, 3600),
    timeoutMs: options.timeoutMs ?? 10_000,
    readiness: new Readiness(0), // no caching: tests flip provider auth state between requests
  });
  await new Promise<void>(resolve => app.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const post = (path: string, body: JsonObject, headers: Record<string, string> = { authorization: `Bearer ${TEST_KEY}` }) =>
    fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { app, base, post, breaker, close: () => new Promise<void>(r => app.close(() => r())) };
}

/** Parse an SSE response body into event objects. */
export async function readSse(res: Response): Promise<JsonObject[]> {
  const text = await res.text();
  return text.split("\n\n").filter(Boolean).map(chunk => {
    const data = chunk.split("\n").find(l => l.startsWith("data: "));
    return JSON.parse(data!.slice(6));
  });
}
