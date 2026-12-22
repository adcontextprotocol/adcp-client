/**
 * Coarse class of a transport failure, for retry and reporting decisions.
 *
 * The request was not delivered:
 * - `dns`: the agent host name did not resolve (`ENOTFOUND`, `EAI_AGAIN`).
 * - `tls`: the TLS handshake or certificate check failed (`CERT_HAS_EXPIRED`,
 *   `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `ERR_TLS_CERT_ALTNAME_INVALID`, ...).
 * - `connect_timeout`: the TCP connection was not established in time
 *   (`UND_ERR_CONNECT_TIMEOUT`, `ETIMEDOUT`, `ERR_SOCKET_CONNECTION_TIMEOUT`).
 * - `connection_refused`: the host refused the connection (`ECONNREFUSED`).
 * - `network`: the host or network was unreachable (`EHOSTUNREACH`,
 *   `ENETUNREACH`, ...).
 *
 * The request may have been delivered, and the agent may have acted on it.
 * Retry a mutation only with the same idempotency key:
 * - `connection_reset`: the connection was closed or reset mid-request
 *   (`ECONNRESET`, `EPIPE`, `UND_ERR_SOCKET`).
 * - `timeout`: the response did not arrive in time (`UND_ERR_HEADERS_TIMEOUT`,
 *   `UND_ERR_BODY_TIMEOUT`).
 */
export type TransportFailureClass =
  | 'dns'
  | 'tls'
  | 'connect_timeout'
  | 'connection_refused'
  | 'connection_reset'
  | 'timeout'
  | 'network';

/**
 * Structured cause of a transport failure, read from the thrown error's
 * `cause` chain. Node's `fetch` reports every transport failure as
 * `TypeError: fetch failed`; the actual reason sits in `error.cause`.
 *
 * Carries only allowlisted identifiers (`code`, `name`), never the cause's
 * message, so no URL, address, header or credential can reach it.
 */
export interface TransportErrorCause {
  /** Coarse failure class. */
  classification: TransportFailureClass;
  /** System or undici error code, e.g. `ENOTFOUND`, `UND_ERR_CONNECT_TIMEOUT`, `CERT_HAS_EXPIRED`. */
  code: string;
  /** Constructor name of the error that carried `code`, e.g. `ConnectTimeoutError`. */
  name?: string;
}

/** Wrappers (SDK, MCP client, undici) nest the system error a few levels deep. */
const MAX_CAUSE_DEPTH = 8;
const SAFE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const CODE_CLASSES: ReadonlyMap<string, TransportFailureClass> = new Map([
  ['ENOTFOUND', 'dns'],
  ['EAI_AGAIN', 'dns'],
  ['EAI_FAIL', 'dns'],
  ['EAI_NODATA', 'dns'],
  ['EAI_NONAME', 'dns'],
  ['UND_ERR_CONNECT_TIMEOUT', 'connect_timeout'],
  // Under fetch, ETIMEDOUT comes from the connect phase (happy-eyeballs
  // reports AggregateError [ETIMEDOUT]); response timeouts are UND_ERR_*.
  ['ETIMEDOUT', 'connect_timeout'],
  ['ERR_SOCKET_CONNECTION_TIMEOUT', 'connect_timeout'],
  ['ECONNREFUSED', 'connection_refused'],
  ['ECONNRESET', 'connection_reset'],
  ['ECONNABORTED', 'connection_reset'],
  ['EPIPE', 'connection_reset'],
  ['UND_ERR_SOCKET', 'connection_reset'],
  ['UND_ERR_HEADERS_TIMEOUT', 'timeout'],
  ['UND_ERR_BODY_TIMEOUT', 'timeout'],
  ['EHOSTUNREACH', 'network'],
  ['EHOSTDOWN', 'network'],
  ['ENETUNREACH', 'network'],
  ['ENETDOWN', 'network'],
  ['EADDRNOTAVAIL', 'network'],
  // OpenSSL reports protocol mismatches (e.g. TLS to a plain HTTP port) as EPROTO.
  ['EPROTO', 'tls'],
  ['DEPTH_ZERO_SELF_SIGNED_CERT', 'tls'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'tls'],
  ['INVALID_CA', 'tls'],
  ['INVALID_PURPOSE', 'tls'],
  ['PATH_LENGTH_EXCEEDED', 'tls'],
  ['HOSTNAME_MISMATCH', 'tls'],
]);

/** Node's certificate verification codes and TLS/SSL error families. */
const TLS_CODE_PATTERN = /^(?:CERT_|UNABLE_TO_|ERR_TLS_|ERR_SSL_)[A-Z0-9_]{1,60}$/;

function classifyCode(code: unknown): TransportFailureClass | undefined {
  if (typeof code !== 'string') return undefined;
  return CODE_CLASSES.get(code) ?? (TLS_CODE_PATTERN.test(code) ? 'tls' : undefined);
}

function describeNode(node: object): TransportErrorCause | undefined {
  const { code, name } = node as { code?: unknown; name?: unknown };
  const classification = classifyCode(code);
  if (!classification) return undefined;
  return {
    classification,
    code: code as string,
    ...(typeof name === 'string' && SAFE_NAME_PATTERN.test(name) && { name }),
  };
}

/**
 * Describe the transport failure behind `error`, walking its `cause` chain.
 * The innermost recognised code wins: it is the most specific one.
 *
 * Returns `undefined` when no error in the chain carries a known transport
 * code (an HTTP error, a protocol error, a validation error, ...).
 *
 * @example
 * ```ts
 * try {
 *   await fetch(agentUrl);
 * } catch (error) {
 *   const cause = describeTransportErrorCause(error);
 *   if (cause?.classification === 'dns') console.warn('agent host does not resolve');
 * }
 * ```
 */
export function describeTransportErrorCause(error: unknown): TransportErrorCause | undefined {
  const seen = new Set<object>();
  let described: TransportErrorCause | undefined;
  let node: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && node && typeof node === 'object' && !seen.has(node); depth++) {
    seen.add(node);
    described = describeNode(node) ?? described;
    node = (node as { cause?: unknown }).cause;
  }
  return described;
}
