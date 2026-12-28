/**
 * Objects a digest covers, valid in AdCP 3.2 and 3.3 with the digest computed,
 * and the answers that carry them.
 */

const { createHash } = require('node:crypto');
const { canonicalize } = require('../../dist/lib/utils/jcs.js');

const sha256 = (value, encoding) => createHash('sha256').update(canonicalize(value)).digest(encoding);
const hex = value => `sha256:${sha256(value, 'hex')}`;
const without = (value, ...names) =>
  Object.fromEntries(Object.entries(value).filter(([name]) => !names.includes(name)));

const FROM = '2027-01-01T00:00:00Z';
const UNTIL = '2027-02-01T00:00:00Z';

/** What each digest covers, by the kind of object that carries it. */
const DIGESTS = {
  terms: proposal => proposal.terms_digest === `sha256:${sha256(proposal.commercial_terms, 'base64url')}`,
  rights: grant =>
    grant.content_digest === hex(without(grant, 'content_digest', 'attestation_refs', 'verification_url')),
  profile: profile => profile.content_digest === hex(without(profile, 'content_digest')),
  snapshot: snapshot =>
    snapshot.product_snapshot_digest ===
    hex({
      product_id: snapshot.product_id,
      format: without(snapshot, 'product_id', 'product_snapshot_digest', 'tracker_execution_contract_digest'),
      ...(snapshot.tracker_execution_contract_digest && {
        tracker_execution_contract_digest: snapshot.tracker_execution_contract_digest,
      }),
    }),
  adjustment: adjustment =>
    adjustment.canonical_adjustment_sha256 === sha256(without(adjustment, 'canonical_adjustment_sha256'), 'hex'),
  manifest: manifest =>
    manifest.representation_selection.selected_output_digest === hex(without(manifest, 'representation_selection')),
};

/** One purchase with `targeting`, and any other members of the purchase or the terms. */
function commercialTerms({ targeting, purchase, ...terms } = {}) {
  return {
    brand: { domain: 'advertiser.example' },
    purchases: [
      {
        product_id: 'product-1',
        pricing_option_id: 'price-1',
        pricing: { pricing_option_id: 'price-1', pricing_model: 'cpm', currency: 'USD', fixed_price: 10 },
        start_time: FROM,
        end_time: UNTIL,
        ...(targeting && { targeting_overlay: targeting }),
        ...purchase,
      },
    ],
    start_time: FROM,
    end_time: UNTIL,
    ...terms,
  };
}

function proposal(terms, members = {}) {
  return {
    proposal_id: 'proposal-1',
    proposal_kind: 'new_media_buy',
    proposal_status: 'draft',
    expires_at: UNTIL,
    name: 'Proposal',
    commercial_terms: terms,
    terms_digest: `sha256:${sha256(terms, 'base64url')}`,
    ...members,
  };
}

const accepted = (terms, media_buy_id = 'buy-1') =>
  proposal(terms, {
    proposal_id: `proposal-of-${media_buy_id}`,
    proposal_status: 'accepted',
    media_buy_id,
    accepted_at: FROM,
  });

function mediaBuy(media_buy_id, terms) {
  const acceptedProposal = terms && accepted(terms, media_buy_id);
  return {
    media_buy_id,
    status: 'active',
    currency: 'USD',
    total_budget: 1000,
    confirmed_at: FROM,
    revision: 1,
    packages: [],
    available_actions: [],
    ...(acceptedProposal && {
      accepted_proposal: acceptedProposal,
      accepted_proposal_id: acceptedProposal.proposal_id,
      accepted_proposal_terms_digest: acceptedProposal.terms_digest,
    }),
  };
}

function rightsGrant(members = {}, { attestation = {} } = {}) {
  const grant = {
    rights_id: 'rights-1',
    rights_agent: { url: 'https://rights.example/mcp', id: 'agent' },
    rights_holder: { domain: 'holder.example' },
    valid_from: FROM,
    valid_until: UNTIL,
    uses: ['likeness'],
    grant_status: 'active',
    approval_status: 'approved',
    ...members,
  };
  const content_digest = hex(grant);
  return {
    ...grant,
    content_digest,
    attestation_refs: [
      {
        issuer: { type: 'brand', brand: { domain: 'holder.example' } },
        claim_type: 'https://adcontextprotocol.org/claims/rights/grant',
        subject: {
          type: 'resource',
          resource_type: 'https://adcontextprotocol.org/claims/subjects/rights-grant',
          namespace: 'https://rights.example',
          id: 'rights-1',
          content_digest,
        },
        locator: { type: 'credential_uri', credential_uri: 'https://rights.example/credential' },
        ...attestation,
      },
    ],
  };
}

function policyProfile(rules) {
  const profile = {
    profile_id: 'profile-1',
    version: '1',
    policy_refs: [{ policy_id: 'policy-1', version: '1', content_digest: hex({ policy_id: 'policy-1' }) }],
    coverage: 'partial',
    rules: rules ?? [
      { rule_id: 'rule-1', subject_category: 'alcohol', applies_to: ['creative'], disposition: 'allowed' },
    ],
  };
  return { ...profile, content_digest: hex(profile) };
}

const restrictedAttributes = values => [
  {
    rule_id: 'rule-1',
    subject_category: 'housing',
    applies_to: ['targeting'],
    disposition: 'conditional',
    requirements: [{ kind: 'targeting_restriction', restricted_attributes: values }],
  },
];

function standards(standards_id, profile) {
  return {
    standards_id,
    policies: [
      { policy_id: 'policy-1', enforcement: 'must', policy: 'No misleading claims.', acceptance_profile: profile },
    ],
  };
}

function formatSnapshot(format) {
  const contract = format.tracker_execution_contract;
  const digest = contract && { tracker_execution_contract_digest: hex(contract) };
  return {
    product_id: 'product-1',
    ...format,
    ...digest,
    product_snapshot_digest: hex({ product_id: 'product-1', format, ...digest }),
  };
}

const createdBuy = formats => ({
  status: 'completed',
  media_buy_id: 'buy-1',
  confirmed_at: FROM,
  revision: 1,
  packages: [{ package_id: 'package-1', product_id: 'product-1', ...(formats && { formats_to_provide: formats }) }],
});

function manifest(assets) {
  const members = { format_kind: 'image', assets };
  return {
    ...members,
    representation_selection: {
      creative_id: 'creative-1',
      revision_id: 'revision-1',
      revision_content_digest: hex({ revision: 1 }),
      selected_representation_id: 'representation-1',
      strategy: 'representation_order',
      selected_output_digest: hex(members),
      resolved_by: 'seller',
    },
  };
}

const creativeDelivery = manifests => ({
  status: 'completed',
  reporting_period: { start: FROM, end: UNTIL },
  currency: 'USD',
  creatives: [
    {
      creative_id: 'creative-1',
      variants: manifests.map((entry, index) => ({ variant_id: `variant-${index}`, manifest: entry })),
    },
  ],
});

const listedCreative = (creative_id, rights) => ({
  creative_id,
  name: 'Creative',
  status: 'approved',
  created_date: FROM,
  updated_date: FROM,
  format_kind: 'image',
  rights,
});

const creativeList = creatives => ({
  status: 'completed',
  query_summary: { total_matching: creatives.length, returned: creatives.length },
  pagination: { has_more: false },
  creatives,
});

function reportingAdjustment(reporting_adjustment_id, members = {}) {
  const adjustment = {
    reporting_adjustment_id,
    adjusts_reporting_revision_id: 'revision-1',
    reason_code: 'source_correction',
    accounting_period: { start: FROM, end: UNTIL },
    control_total_deltas: [{ name: 'impressions', value: '5', value_type: 'integer' }],
    correction_observed_at: UNTIL,
    created_at: UNTIL,
    ...members,
  };
  return { ...adjustment, canonical_adjustment_sha256: sha256(adjustment, 'hex') };
}

const reportingStatus = adjustments => ({
  status: 'completed',
  view: 'periods',
  ledger_snapshot_id: 'snapshot-1',
  ledger_as_of: UNTIL,
  account_id: 'account-1',
  scope: {
    all_accessible_media_buys: true,
    period_start: FROM,
    period_end: UNTIL,
    scope_closed: true,
    delivery_config_generations: [],
    feed_purposes: ['billing'],
    finality: ['official'],
    ledger_retained_from: FROM,
    coverage_complete: true,
  },
  freshness: 'fresh',
  issues: [],
  periods: [],
  obligations: [],
  revisions: [],
  materializations: [],
  receipts: [],
  adjustments,
  pagination: { has_more: false, total_count: adjustments.length },
});

const acquiredRights = grant => ({
  status: 'completed',
  rights_id: 'rights-1',
  rights_status: 'acquired',
  brand_id: 'brand-1',
  terms: { pricing_option_id: 'price-1', amount: 1, currency: 'USD', uses: ['likeness'] },
  generation_credentials: [],
  rights_constraint: grant,
});

module.exports = {
  DIGESTS,
  accepted,
  acquiredRights,
  commercialTerms,
  createdBuy,
  creativeDelivery,
  creativeList,
  formatSnapshot,
  hex,
  listedCreative,
  manifest,
  mediaBuy,
  policyProfile,
  proposal,
  reportingAdjustment,
  reportingStatus,
  restrictedAttributes,
  rightsGrant,
  standards,
};
