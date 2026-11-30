/** Bounded PNG image generation through the Codex Images API, ported from GPTMock `services/images.py`. */
import { crc32 } from "node:zlib";
import { ProxyError, type JsonObject } from "../../types.js";

export const IMAGE_MODEL_ALIAS = "gptmock-image";
export const NATIVE_IMAGE_MODEL = "gpt-image-2";
export const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_B64 = Math.floor((MAX_IMAGE_BYTES + 2) / 3) * 4;
export const MAX_RESPONSE_BYTES = MAX_B64 + 65536;
const ALLOWED_FIELDS = new Set(["model", "prompt", "n", "stream", "response_format", "quality", "size", "background", "output_format"]);
/** Model names accepted on /v1/images/generations; the backend picks the subscription default. */
const ACCEPTED_MODELS = new Set([IMAGE_MODEL_ALIAS, NATIVE_IMAGE_MODEL, "chatgpt-image"]);

const invalid = (message: string) => new ProxyError(400, "invalid_request", message);

/** Validate a client body and build the native Codex request. */
export function nativeImagePayload(body: JsonObject): JsonObject {
  const unknown = Object.keys(body).filter(k => !ALLOWED_FIELDS.has(k)).sort();
  if (unknown.length) throw invalid(`Unsupported image generation parameter: ${unknown[0].slice(0, 64)}`);
  if (body.model !== undefined && !ACCEPTED_MODELS.has(body.model)) throw invalid(`Image generation requires model '${IMAGE_MODEL_ALIAS}'`);
  const prompt = body.prompt;
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 32000) throw invalid("Image prompt must be nonblank and at most 32000 characters");
  const n = body.n ?? 1;
  if (n !== 1) throw invalid("Only n=1 is supported");
  if ((body.stream ?? false) !== false) throw invalid("Image generation streaming is not supported");
  if ((body.response_format ?? "b64_json") !== "b64_json") throw invalid("Only response_format='b64_json' is supported");
  if (body.output_format !== undefined && body.output_format !== null && body.output_format !== "png") throw invalid("Only PNG output is supported");

  const native: JsonObject = { model: NATIVE_IMAGE_MODEL, prompt, n: 1 };
  for (const [field, supported] of [["quality", ["auto", "low", "medium", "high"]], ["background", ["auto", "opaque"]]] as const) {
    const value = body[field];
    if (value !== undefined && value !== null) {
      if (!(supported as readonly string[]).includes(value)) throw invalid(`Unsupported image ${field}`);
      native[field] = value;
    }
  }
  const size = body.size;
  if (size !== undefined && size !== null) {
    if (typeof size !== "string" || (size !== "auto" && !/^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$/.test(size))) throw invalid("Image size must be 'auto' or WIDTHxHEIGHT");
    native.size = size;
  }
  // Codex omits output_format for native PNG generation; API-only options are never sent.
  return native;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const IHDR = Buffer.from([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const IEND = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/** Check the upstream body holds exactly one well-formed PNG; report its real size. */
export function checkedImageResponse(data: unknown): JsonObject {
  const malformed = () => new ProxyError(502, "invalid_image_response", "Upstream returned an invalid PNG image response");
  if (!data || typeof data !== "object" || Array.isArray(data)) throw malformed();
  const d = data as JsonObject;
  if (!Number.isInteger(d.created)) throw malformed();
  if (!Array.isArray(d.data) || d.data.length !== 1 || !d.data[0] || typeof d.data[0] !== "object") throw malformed();
  const encoded = d.data[0].b64_json;
  if (typeof encoded !== "string" || encoded.length > MAX_B64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) throw malformed();
  const raw = Buffer.from(encoded, "base64");
  if (raw.length < 45 || raw.length > MAX_IMAGE_BYTES || !raw.subarray(0, 8).equals(PNG_SIG) || !raw.subarray(8, 16).equals(IHDR)
    || !raw.subarray(raw.length - 12).equals(IEND)) throw malformed();
  if (crc32(raw.subarray(12, 29)) >>> 0 !== raw.readUInt32BE(29)) throw malformed();
  const width = raw.readUInt32BE(16), height = raw.readUInt32BE(20);
  if (!width || !height) throw malformed();
  // Preserve native metadata (usage, generation ids) without inventing an image-model identity.
  return { ...d, size: `${width}x${height}` };
}
