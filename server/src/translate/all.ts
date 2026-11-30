// Loads every cross-protocol translator (each registers itself on import).
// Kept separate from translate/index.ts: translators import index.ts, so index.ts must not import them.
import "./messagesToResponses.js";
import "./responsesToMessages.js";
