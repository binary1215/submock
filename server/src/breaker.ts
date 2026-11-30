import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Upstream texts that mean the subscription account was suspended or blocked. */
const BLOCK_SIGNALS = [
  /TOS_VIOLATION/i,
  /organization has been disabled/i,
  /account (has been )?(disabled|suspended|deactivated)/i,
  /violation of (the )?terms of service/i,
];

export const isBlockSignal = (text: string): boolean => BLOCK_SIGNALS.some(re => re.test(text));

/**
 * Per-provider kill switch. Once a ban signal is seen the provider stops sending requests until
 * an operator removes the state file entry, so retries never hammer a suspended account.
 */
export class Breaker {
  private tripped: Record<string, { at: string; reason: string }> = {};

  constructor(private readonly file?: string) {
    if (file && existsSync(file)) {
      try { this.tripped = JSON.parse(readFileSync(file, "utf8")); } catch { this.tripped = {}; }
    }
  }

  isOpen(provider: string): boolean {
    return Boolean(this.tripped[provider]);
  }

  info(provider: string) {
    return this.tripped[provider];
  }

  trip(provider: string, reason: string): void {
    if (this.tripped[provider]) return;
    this.tripped[provider] = { at: new Date().toISOString(), reason: reason.slice(0, 64) };
    console.error(JSON.stringify({ level: "error", event: "provider_blocked", provider, reason: reason.slice(0, 64) }));
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, JSON.stringify(this.tripped, null, 2), { mode: 0o600 });
    }
  }
}
