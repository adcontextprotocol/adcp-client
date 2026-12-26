import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { maintainedProtocolVersions } from './maintained-protocol-bundles.mjs';

/**
 * Documents an older AdCP release defines and the pinned one no longer does,
 * but which the SDK still generates types and Zod schemas for because it keeps
 * serving peers on the older release. They are read from the newest maintained
 * side bundle, which is as signed as the pin.
 *
 * AdCP 4.0 removed the 3.x purchase continuation (adcontextprotocol/adcp#9776);
 * the purchase coordinator in src/lib/media-buy still redeems one for a 2.5, 3.0 or
 * 3.1 seller, and its public input type is generated from this schema.
 */
const RETAINED_SCHEMAS = ['media-buy/legacy-purchase-continuation-input.json'] as const;

const SCHEMA_CACHE_DIR = path.join(__dirname, '../../schemas/cache');

/** Absolute path of a retained document in the newest maintained side bundle, when the pin dropped it. */
export function retainedSchemaPath(relativePath: string, pinnedCacheDir: string): string | undefined {
  if (!(RETAINED_SCHEMAS as readonly string[]).includes(relativePath)) return undefined;
  if (existsSync(path.join(pinnedCacheDir, relativePath))) return undefined;
  const pin = readFileSync(path.join(__dirname, '../../ADCP_VERSION'), 'utf8').trim();
  const newest = maintainedProtocolVersions(pin).at(-1);
  const retained = newest === undefined ? undefined : path.join(SCHEMA_CACHE_DIR, newest, relativePath);
  if (retained === undefined || !existsSync(retained)) {
    throw new Error(
      `Retained schema ${relativePath} is in neither the pinned bundle nor ${newest ?? 'a side bundle'}.`
    );
  }
  return retained;
}

/** The retained documents the pinned bundle no longer carries, by relative path. */
export function retainedSchemas(pinnedCacheDir: string): string[] {
  return RETAINED_SCHEMAS.filter(relativePath => retainedSchemaPath(relativePath, pinnedCacheDir) !== undefined);
}
