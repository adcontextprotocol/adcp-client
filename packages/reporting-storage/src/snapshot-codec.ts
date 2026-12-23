import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGzip, gunzip } from 'node:zlib';
import { ReportingLedgerSnapshotUnavailableError } from '@adcp/sdk/reporting/ledger';

const GZIP_SNAPSHOT_FORMAT = 'reporting-ledger-gzip-base64-v1';
const JSON_CHUNK_CHARACTERS = 64 * 1024;
const JSON_STREAMED_DEPTH = 3;
const decompress = promisify(gunzip);
const beyondLimits = Symbol('beyondLimits');

export async function encodeGzipDocument(
  content: unknown,
  limits: { documentBytes: number; expandedBytes: number }
): Promise<{ document: string; bytes: number } | undefined> {
  const envelope = JSON.stringify({ storageFormat: GZIP_SNAPSHOT_FORMAT, payload: '' });
  const payloadCharacters = limits.documentBytes - envelope.length;
  const compressed: Buffer[] = [];
  let compressedBytes = 0;
  let expandedBytes = 0;
  try {
    await pipeline(
      Readable.from(jsonChunks(content), { highWaterMark: 1 }),
      async function* (chunks: AsyncIterable<string>) {
        for await (const chunk of chunks) {
          expandedBytes += Buffer.byteLength(chunk, 'utf8');
          if (expandedBytes > limits.expandedBytes) throw beyondLimits;
          yield chunk;
        }
      },
      createGzip(),
      async function (chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          compressedBytes += chunk.byteLength;
          if (Math.ceil(compressedBytes / 3) * 4 > payloadCharacters) throw beyondLimits;
          compressed.push(chunk);
        }
      }
    );
  } catch (error) {
    if (error === beyondLimits) return undefined;
    throw error;
  }
  const document = JSON.stringify({
    storageFormat: GZIP_SNAPSHOT_FORMAT,
    payload: Buffer.concat(compressed).toString('base64'),
  });
  return { document, bytes: document.length };
}

function* jsonChunks(content: unknown): Generator<string> {
  let chunk = '';
  for (const piece of jsonPieces(content, JSON_STREAMED_DEPTH)) {
    chunk += piece;
    if (chunk.length < JSON_CHUNK_CHARACTERS) continue;
    yield chunk;
    chunk = '';
  }
  if (chunk) yield chunk;
}

function* jsonPieces(value: unknown, depth: number): Generator<string> {
  if (!depth || typeof value !== 'object' || value === null) {
    yield JSON.stringify(value);
    return;
  }
  const list = Array.isArray(value);
  let separator = '';
  yield list ? '[' : '{';
  for (const [name, member] of Object.entries(value)) {
    if (member === undefined) continue;
    yield list ? separator : `${separator}${JSON.stringify(name)}:`;
    yield* jsonPieces(member, depth - 1);
    separator = ',';
  }
  yield list ? ']' : '}';
}

export async function decodeStoredDocument(
  stored: unknown,
  limits: { rowBytes: number; expandedBytes: number }
): Promise<{ content: unknown; expandedBytes: number }> {
  if (typeof stored !== 'object' || stored === null || !('storageFormat' in stored)) {
    return plainDocument(stored, limits);
  }
  if (stored.storageFormat !== GZIP_SNAPSHOT_FORMAT) return plainDocument(stored, limits);
  const payload = 'payload' in stored ? stored.payload : undefined;
  if (typeof payload !== 'string' || payload.length > Math.ceil(limits.rowBytes / 3) * 4) {
    throw new ReportingLedgerSnapshotUnavailableError();
  }
  try {
    const expanded = await decompress(Buffer.from(payload, 'base64'), { maxOutputLength: limits.expandedBytes });
    return { content: JSON.parse(expanded.toString('utf8')), expandedBytes: expanded.byteLength };
  } catch {
    throw new ReportingLedgerSnapshotUnavailableError();
  }
}

function plainDocument(
  stored: unknown,
  limits: { rowBytes: number; expandedBytes: number }
): { content: unknown; expandedBytes: number } {
  const bytes = stored === undefined || stored === null ? 0 : Buffer.byteLength(JSON.stringify(stored), 'utf8');
  if (!bytes || bytes > limits.expandedBytes) {
    throw new ReportingLedgerSnapshotUnavailableError();
  }
  return { content: stored, expandedBytes: bytes };
}
