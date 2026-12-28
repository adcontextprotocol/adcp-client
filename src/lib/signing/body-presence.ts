import { getHeaderValue, type RequestLike } from './canonicalize';

/** Methods that may carry a request body, so a missing raw body is suspect. */
export const BODY_BEARING_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * A `Content-Length` that is present and non-zero, or unparseable, or any
 * `Transfer-Encoding`. `00`, `+0`, and `0.0` are all legitimately zero;
 * anything `Number` cannot read is treated as a body so the failure direction
 * stays closed.
 */
export function declaresRequestBody(headers: RequestLike['headers']): boolean {
  const length = getHeaderValue(headers, 'content-length');
  if (length !== undefined) {
    const parsed = Number(length);
    if (!Number.isFinite(parsed)) return true;
    if (parsed !== 0) return true;
  }
  return getHeaderValue(headers, 'transfer-encoding') !== undefined;
}
