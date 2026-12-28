/**
 * Checking an answer that has terms its release does not accept.
 *
 * What a commitment records is sent as it was hashed even then
 * (`as-hashed.ts`). A strict check of the answer has to look past exactly
 * those objects, and still cover everything around them.
 */

import { Edits, valueAt, type PayloadPath } from './payload-paths';
import { isRecord } from './renames';

const STAND_IN_TERMS = {
  brand: { domain: 'example.com' },
  purchases: [
    {
      product_id: 'product',
      pricing_option_id: 'price',
      pricing: { pricing_option_id: 'price', pricing_model: 'cpm', currency: 'USD', fixed_price: 1 },
      start_time: '2026-01-01T00:00:00Z',
      end_time: '2026-01-02T00:00:00Z',
    },
  ],
  start_time: '2026-01-01T00:00:00Z',
  end_time: '2026-01-02T00:00:00Z',
  // Required in the terms of a cancellation, and allowed in all others.
  cancellation_terms: { effective_at: '2026-01-01T00:00:00Z' },
};
const STAND_IN_DIGEST = `sha256:${'0'.repeat(64)}`;
const STAND_IN_GRANT = {
  rights_id: 'rights',
  rights_agent: { url: 'https://example.com/', id: 'agent' },
  uses: ['likeness'],
  // The answers to `acquire_rights` and `update_rights` require the rest.
  rights_holder: { domain: 'example.com' },
  valid_from: '2026-01-01T00:00:00Z',
  valid_until: '2026-01-02T00:00:00Z',
  approval_status: 'approved',
  grant_status: 'active',
  content_digest: STAND_IN_DIGEST,
  attestation_refs: [
    {
      issuer: { type: 'brand', brand: { domain: 'example.com' } },
      claim_type: 'https://adcontextprotocol.org/claims/rights/grant',
      subject: {
        type: 'resource',
        resource_type: 'https://adcontextprotocol.org/claims/subjects/rights-grant',
        namespace: 'https://example.com',
        id: 'rights',
        content_digest: STAND_IN_DIGEST,
      },
      locator: { type: 'credential_uri', credential_uri: 'https://example.com/credential' },
    },
  ],
};
const STAND_IN_MANIFEST = { format_kind: 'image', assets: {} };

/**
 * A proposal with stand-in terms, to check the rest of it. `cancellation_terms`
 * are only there when the proposal has them: the terms of a cancellation need
 * them whatever else the release accepts.
 */
export function withStandInTerms(proposal: Record<string, unknown>): Record<string, unknown> {
  const { cancellation_terms, ...terms } = STAND_IN_TERMS;
  const cancels = isRecord(proposal.commercial_terms) && proposal.commercial_terms.cancellation_terms !== undefined;
  return { ...proposal, commercial_terms: { ...terms, ...(cancels && { cancellation_terms }) } };
}

/** An object every release with digests accepts, by the member that holds the part. */
const STAND_INS: Readonly<Record<string, object>> = {
  commercial_terms: STAND_IN_TERMS,
  rights_constraint: STAND_IN_GRANT,
  rights: STAND_IN_GRANT,
  creative_manifest: STAND_IN_MANIFEST,
  creative_manifests: STAND_IN_MANIFEST,
};

/**
 * The answer as a strict check against its release should see it: at each of
 * `paths`, and nowhere else, what was sent although the release does not accept
 * it is replaced by an object the release accepts. The check then still covers
 * every other member, and the shape around those parts.
 */
export function withStandIns(answer: unknown, paths: readonly PayloadPath[]): unknown {
  const edits = new Edits();
  for (const path of paths) {
    const standIn = STAND_INS[String(path.filter(segment => typeof segment === 'string').at(-1))];
    if (standIn && isRecord(valueAt(answer, path))) edits.set(path, standIn);
  }
  return edits.apply(answer);
}
