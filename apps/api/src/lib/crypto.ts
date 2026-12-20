import crypto from 'node:crypto';

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hashHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const storedBuf = Buffer.from(hashHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function hmacSha256Hex(secret: string, payload: string): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function safeEqualHex(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

// Deterministic local embedding (64-dim unit vector) for zero-dependency RAG & testing.
// Clearly labeled as a deterministic mock embedding model (`fincore-hash-embed-v1`) when no hosted embedding API is configured.
export function computeDeterministicEmbedding(text: string, dim = 64): number[] {
  const vec = new Array<number>(dim).fill(0);
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return vec;

  const uniqueTokens = [...tokens];
  // Add character bigrams for fuzzy match robustness
  for (const t of tokens) {
    if (t.length >= 4) {
      for (let i = 0; i < t.length - 3; i += 2) {
        uniqueTokens.push(t.slice(i, i + 4));
      }
    }
  }

  for (const tok of uniqueTokens) {
    const h = crypto.createHash('sha256').update(tok).digest();
    for (let i = 0; i < 4; i++) {
      const idx = h[i * 2] % dim;
      const sign = h[i * 2 + 1] % 2 === 0 ? 1 : -1;
      vec[idx] += sign;
    }
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
  if (norm === 0) return vec;
  return vec.map((v) => Number((v / norm).toFixed(6)));
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function computeTransferFeeCents(amountCents: number): number {
  // 0.25% with $0.10 min and $25.00 max, banker's rounding (ROUND_HALF_EVEN)
  // Using integer arithmetic: raw = amountCents * 25 / 10000
  const scaled = amountCents * 25;
  const quotient = Math.floor(scaled / 10000);
  const remainder = scaled % 10000;
  let fee = quotient;
  if (remainder > 5000) {
    fee += 1;
  } else if (remainder === 5000 && quotient % 2 !== 0) {
    fee += 1;
  }
  if (fee < 10) fee = 10;
  if (fee > 2500) fee = 2500;
  return fee;
}

export function computePaymentIntentFeeCents(amountCents: number): number {
  // 1.50% + $0.30 fixed fee using integer arithmetic with ROUND_HALF_EVEN
  const scaled = amountCents * 150;
  const quotient = Math.floor(scaled / 10000);
  const remainder = scaled % 10000;
  let pct = quotient;
  if (remainder > 5000) {
    pct += 1;
  } else if (remainder === 5000 && quotient % 2 !== 0) {
    pct += 1;
  }
  return pct + 30;
}

export function stableRequestHash(body: unknown): string {
  const canonical = JSON.stringify(sortKeys(body));
  return sha256Hex(canonical);
}

function sortKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sortKeys);
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[k] = sortKeys((value as Record<string, unknown>)[k]);
  }
  return sorted;
}
