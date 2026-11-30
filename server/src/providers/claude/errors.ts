import { isBlockSignal } from "../../breaker.js";
import { ResponsesError } from "../../translate/responsesToMessagesTypes.js";
import { ProxyError } from "../../types.js";
import { CliBackendError } from "./cliProtocol.js";
import type { CliUpstreamTurn } from "./cliUpstream.js";

type Failure = NonNullable<CliUpstreamTurn["failure"]>;

/** Wait (bounded) until every forwarded upstream request of a turn has finished recording. */
export async function settled(turn: CliUpstreamTurn, ms = 2000): Promise<void> {
  const pending = (turn.requests ?? []).map(request => request.done);
  if (!pending.length) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([Promise.all(pending), new Promise<void>(resolve => { timer = setTimeout(resolve, ms); timer.unref(); })]);
  clearTimeout(timer);
}

/**
 * Map a worker/upstream failure to a ProxyError. The upstream status is kept; the upstream body is
 * only inspected locally (block signal, error type) and never logged or returned to the client.
 */
export function toProxyError(error: unknown, failure?: Failure): ProxyError {
  if (failure) {
    const text = failure.body.subarray(0, 65536).toString("utf8");
    let type: unknown;
    try { type = JSON.parse(text)?.error?.type; } catch { /* non-JSON error body */ }
    const code = failure.code ?? (typeof type === "string" && /^[a-z_]{1,64}$/.test(type) ? type : "upstream_error");
    const status = Number.isSafeInteger(failure.status) && failure.status >= 400 && failure.status <= 599 ? failure.status : 502;
    const message = failure.code === "upstream_not_configured" ? "Claude credential is missing or expired."
      : failure.code === "credential_changed" ? "The Claude credential changed during this conversation; retry the request."
      : `Claude upstream returned HTTP ${status}.`;
    return new ProxyError(status, code, message, isBlockSignal(text));
  }
  if (error instanceof ProxyError) return error;
  if (error instanceof CliBackendError || error instanceof ResponsesError) return new ProxyError(error.status, error.code, error.message);
  return new ProxyError(502, "cli_inference_failed", "The CLI inference request failed.");
}
