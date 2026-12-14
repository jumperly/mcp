import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** 16 random bytes, base64url without padding. */
export function randomNonce(): string {
  return randomBytes(16).toString('base64url');
}

/** HMAC-SHA256 of `input` keyed by the pairing code, base64url without padding. */
export function proofOf(code: string, input: string): string {
  return createHmac('sha256', code).update(input).digest('base64url');
}

/** Whether `proof` is `proofOf(code, input)`, compared in constant time. */
export function proofMatches(code: string, input: string, proof: string): boolean {
  const expected = Buffer.from(proofOf(code, input));
  const given = Buffer.from(proof);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
