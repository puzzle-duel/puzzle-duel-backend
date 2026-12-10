/**
 * Canonical JSON + SHA-256 for core-001.v4.
 * Integrity digest only — never ranked authenticity.
 */
import { createHash } from 'node:crypto';
import { RULES_VERSION, stateToJson, type V4GameState } from './types.mts';

export const V4_JSON_MAX_SAFE_INTEGER = 9007199254740991;

export class V4CanonicalJsonException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'V4CanonicalJsonException';
  }
}

function utf8KeyCompare(a: string, b: string): number {
  const aa = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  const n = Math.min(aa.length, bb.length);
  for (let i = 0; i < n; i++) {
    const d = aa[i]! - bb[i]!;
    if (d !== 0) return d;
  }
  return aa.length - bb.length;
}

function writeCanonicalString(out: string[], value: string): void {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) {
      throw new V4CanonicalJsonException('non-ASCII string content');
    }
  }
  out.push('"');
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0x22) out.push('\\"');
    else if (code === 0x5c) out.push('\\\\');
    else if (code <= 0x1f) {
      out.push('\\u00');
      out.push(code.toString(16).padStart(2, '0'));
    } else {
      out.push(String.fromCharCode(code));
    }
  }
  out.push('"');
}

function writeCanonical(out: string[], value: unknown): void {
  if (value === null) {
    out.push('null');
    return;
  }
  if (typeof value === 'boolean') {
    out.push(value ? 'true' : 'false');
    return;
  }
  if (typeof value === 'number') {
    if (Object.is(value, -0)) {
      throw new V4CanonicalJsonException('negative zero rejected');
    }
    if (!Number.isSafeInteger(value)) {
      throw new V4CanonicalJsonException('integer out of JSON-safe range');
    }
    if (value < -V4_JSON_MAX_SAFE_INTEGER || value > V4_JSON_MAX_SAFE_INTEGER) {
      throw new V4CanonicalJsonException('integer out of JSON-safe range');
    }
    out.push(String(value));
    return;
  }
  if (typeof value === 'string') {
    writeCanonicalString(out, value);
    return;
  }
  if (Array.isArray(value)) {
    out.push('[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) out.push(',');
      writeCanonical(out, value[i]);
    }
    out.push(']');
    return;
  }
  if (typeof value === 'object') {
    const entries: [string, unknown][] = [];
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      entries.push([key, entry]);
    }
    entries.sort((a, b) => utf8KeyCompare(a[0], b[0]));
    out.push('{');
    for (let i = 0; i < entries.length; i++) {
      if (i > 0) out.push(',');
      writeCanonicalString(out, entries[i]![0]);
      out.push(':');
      writeCanonical(out, entries[i]![1]);
    }
    out.push('}');
    return;
  }
  throw new V4CanonicalJsonException('unsupported JSON value type');
}

export function canonicalJsonV4(value: unknown): string {
  const out: string[] = [];
  writeCanonical(out, value);
  return out.join('');
}

export function sha256HexOfUtf8V4(canonical: string): string {
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function stateHashV4(state: V4GameState): string {
  if (state.rulesVersion !== RULES_VERSION) {
    throw new V4CanonicalJsonException('stateHashV4 requires core-001.v4');
  }
  return sha256HexOfUtf8V4(canonicalJsonV4(stateToJson(state)));
}
