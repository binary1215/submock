import { ProxyError, type EventMapper, type JsonObject, type Protocol, type TranslateContext, type Translator } from "../types.js";

/** Protocol-correct failure events for a stream whose headers were already sent. */
export function failureEvents(protocol: Protocol, code: string, message: string): JsonObject[] {
  return protocol === "messages"
    ? [{ type: "error", error: { type: code === "overloaded" ? "overloaded_error" : "api_error", message } }]
    : [{ type: "error", code, message, param: null }];
}

/** Same protocol on both sides: request and events pass through; only the model id is rewritten. */
export function identity(protocol: Protocol): Translator {
  return {
    from: protocol,
    to: protocol,
    request: (body: JsonObject, ctx: TranslateContext) => ({ ...body, model: ctx.model }),
    events: (): EventMapper => ({
      push: event => [event],
      end: () => [],
      fail: (code, message) => failureEvents(protocol, code, message),
    }),
  };
}

const pairs = new Map<string, Translator>();

/** Cross-protocol translators register themselves here (see messagesToResponses.ts / responsesToMessages.ts). */
export function registerTranslator(t: Translator): void {
  pairs.set(`${t.from}->${t.to}`, t);
}

export function translatorFor(from: Protocol, to: Protocol): Translator {
  if (from === to) return identity(from);
  const t = pairs.get(`${from}->${to}`);
  if (!t) throw new ProxyError(501, "translation_unavailable", `No ${from} to ${to} translator is installed.`);
  return t;
}
