/**
 * Reviewed non-JSON-Schema semantics from the 3.2 beta.8 / rc.2 / rc.3 / rc.4 / rc.6 / rc.7 / 3.2.1 / 3.2.3 /
 * 3.2.4 / 3.2.5 / 3.2.6 / 3.2.7 / 3.2.8 / 3.3.0-beta.0 / 3.3.0-beta.1 / 3.3.0-beta.2 / 3.3.0-beta.3 /
 * 3.3.0-beta.4 / 3.3.0-beta.5 / 3.3.0-beta.6 / 3.3.0-rc.0 / 3.3.0-rc.3 / 3.3.0 / 3.3.7 /
 * 4.0.0-beta.1 bundles.
 * These are semantic contracts, NOT a binding-field allowlist: properties and
 * comparison always come from the selected runtime schema. Additions to these
 * annotations require a deliberate implementation/review instead of AJV silently
 * ignoring a new contract. See docs/guides/PROPOSAL-TERMS-VERIFICATION.md.
 */
// adcp#8537 withdrew definition pins, purchase rights and installment selection
// from 3.3 after beta.1, so beta.2 carries none of their verifier contracts.
// The pin and installment fail-closed checks therefore never fire for it.
// beta.3 carries the same commercial-term contracts as beta.2 (checked against the bundle).
// beta.5 leaves every commercial-term schema of beta.4 byte-identical (checked against the bundle).
const SEMANTICS_3_3_BETA_2: Readonly<Record<string, unknown>> = {
  'core/sla-window.json': {
    verifier_constraints: {
      calendar_reference:
        'A business_calendar_id resolves to exactly one immutable get_adcp_capabilities.business_calendars declaration whose coverage includes receipt and the computed deadline. Invalid or unresolved calendars never fall back to elapsed time.',
      request_snapshot:
        'Pending requests retain the SLA and calendar resolved at receipt. Maxima are independent upper bounds; a completion maximum shorter than the response maximum does not invalidate either commitment.',
    },
  },
  'core/targeting.json/properties/collection_lists': {
    unique_by: ['agent_url', 'list_id'],
    spec: 'docs/governance/collection/index.mdx#combining-several-collection-lists-experimental',
  },
  'core/targeting.json/properties/collection_lists_exclude': {
    unique_by: ['agent_url', 'list_id'],
    spec: 'docs/governance/collection/index.mdx#combining-several-collection-lists-experimental',
  },
  'media-buy/product-purchase.json': {
    verifier_constraints: {
      accepted_snapshot_terms:
        'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
      // Requires the discovery-time price_adjustments table, which the accepted
      // snapshot deliberately does not embed. The snapshot verifier checks
      // schema validity and pricing identity; callers holding the table resolve it.
      price_adjustments_resolution:
        "When the option identified by pricing_option_id declares price_adjustments, pricing.fixed_price MUST equal the resolution of that option's table over this purchase's format_option_refs, placement selection and flight, and pricing.price_breakdown MUST record the declared adjustments followed by each fired row in declared order (a rate row as its rate when below 1, otherwise and for an amount row as its currency amount). The table itself is not embedded in the snapshot: pricing_option_id, covered by terms_digest, identifies exactly one immutable table.",
      pricing_identity: {
        pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
        on_violation: 'reject_before_commitment',
      },
    },
  },
};

// beta.6 returns sla-window to its 3.2 shape: business-time SLAs and their calendar contract
// move to the creative review SLA, outside the commercial-term graph (adcp#8762). Withdrawing
// price_adjustments (adcp#8758) takes product-purchase's price_adjustments_resolution with it.
const GEO_METRO_VALUE_LABELS = {
  map_keys_subset_of_array: {
    map_field: 'value_labels',
    array_field: 'values',
  },
  description:
    'Every value_labels key MUST also appear in values. JSON Schema draft-07 cannot express this sibling-field key membership constraint, so conformance tooling must enforce it.',
};

const SEMANTICS_3_3_BETA_6: Readonly<Record<string, unknown>> = {
  'core/targeting.json/properties/collection_lists':
    SEMANTICS_3_3_BETA_2['core/targeting.json/properties/collection_lists'],
  'core/targeting.json/properties/collection_lists_exclude':
    SEMANTICS_3_3_BETA_2['core/targeting.json/properties/collection_lists_exclude'],
  // adcp#8966 display labels are non-authoritative and excluded from targeting equality and readback.
  'core/targeting.json/properties/geo_value_labels': {
    map_keys_subset_of_arrays: {
      array_fields: ['geo_countries', 'geo_countries_exclude', 'geo_regions', 'geo_regions_exclude'],
    },
    description:
      'Every geo_value_labels key MUST appear in at least one of the listed sibling arrays. JSON Schema draft-07 cannot express this sibling-field key membership constraint, so conformance tooling must enforce it.',
  },
  'core/geo-metro.json': GEO_METRO_VALUE_LABELS,
  'core/targeting.json/properties/geo_metros_exclude/items': GEO_METRO_VALUE_LABELS,
  'media-buy/product-purchase.json': {
    verifier_constraints: {
      accepted_snapshot_terms:
        'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
      pricing_identity: {
        pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
        on_violation: 'reject_before_commitment',
      },
    },
  },
};

export const REVIEWED_COMMERCIAL_TERMS_SEMANTICS: Readonly<Record<string, unknown>> = {
  'media-buy/commercial-terms.json': {
    verifier_constraints: {
      pricing_integrity: {
        pricing_option_ids: 'each_purchase.pricing_option_id_equals_pricing.pricing_option_id',
        purchase_currencies: 'all_purchase.pricing.currency_equal',
        total_budget_currency: 'when_total_budget_present_equals_purchase_pricing_currency',
        monetary_fields: 'purchase_budget_min_spend_and_bidding_use_purchase_pricing_currency',
        on_violation: 'reject_proposal_or_commitment',
      },
    },
  },
  'media-buy/commercial-terms.json/properties/purchases': {
    verifier_constraints: {
      resolved_purchase_terms:
        'Each purchase carries resolved start_time and end_time. Applicable measurement_terms and performance_standards are copied from the published offer or negotiated successor; omission means no such terms apply.',
    },
  },
  'media-buy/product-purchase.json': {
    verifier_constraints: {
      direct_purchase_terms:
        'On buy_products, supplied start_time, end_time, measurement_terms, and performance_standards MUST exactly match the selected published offer; omission inherits that offer.',
      accepted_snapshot_terms:
        'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
      pricing_identity: {
        pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
        on_violation: 'reject_before_commitment',
      },
    },
  },
  'core/targeting.json': {
    disjoint_place_fields: {
      include: 'geo_places',
      exclude: 'geo_places_exclude',
      identity: ['country', 'system', 'place_type', 'value'],
    },
    description:
      'JSON Schema draft-07 cannot compare values across sibling arrays. Conformance tooling MUST reject any place identity present in both geo_places and geo_places_exclude. Catalog version is deliberately not part of place identity: a stable ID cannot be both included and excluded by assigning different versions.',
  },
  'core/targeting.json/properties/geo_regions_exclude': {
    disjoint_with: 'geo_regions',
    spec: 'docs/media-buy/advanced-topics/targeting.mdx#geo_regions_exclude',
  },
  'core/geo-place-area.json': {
    map_keys_subset_of_array: {
      map_field: 'value_labels',
      array_field: 'values',
    },
    description:
      'Every value_labels key MUST also appear in values. JSON Schema draft-07 cannot express this sibling-field key membership constraint, so conformance tooling must enforce it.',
  },
  'core/locale-tag.json': {
    verifier_constraints: {
      well_formed: 'rfc5646',
      semantic_scope: 'language_identity_only',
      canonical_wire_profile: 'adcp_bcp47_casing',
      rfc5646_comparison: 'case_insensitive',
      non_profile: 'reject',
    },
    spec: 'docs/protocol/language-and-localization.mdx#one-language-tag-primitive',
  },
  'core/iana-timezone.json': {
    iana_timezone: 'value_must_resolve_in_the_implementations_supported_IANA_TZDB',
  },
  'media-buy/commercial-terms.json/properties/change_terms': {
    unique_by: 'action',
  },
  'media-buy/change-term.json': {
    verifier_constraints: {
      allowed_statuses:
        'Every value is a non-terminal MediaBuy status. The current buy projection omits the action outside these statuses without extinguishing the negotiated right.',
      constraint_action_compatibility: {
        budget: [
          'increase_budget',
          'decrease_budget',
          'reallocate_budget',
          'update_budget_allocation',
          'update_spend_target',
        ],
        flight: ['extend_flight', 'shorten_flight', 'update_flight_dates'],
        package_count: ['add_packages', 'remove_packages'],
        effective_timing: ['pause', 'resume', 'cancel'],
        on_violation: 'reject_proposal',
      },
      constraint_currency: 'Every monetary constraint currency equals the commercial terms purchase currency.',
      constraint_consistency:
        'Minimum result does not exceed maximum result; earliest timestamp does not exceed latest timestamp.',
    },
  },
};

// 4.0.0-beta.1 restates each `unique_by` as `unique_items: [{ key }]` with the same
// keys, and changes no other commercial-terms annotation from 3.3.7 (checked against
// the signed bundle). `commercial-terms-keywords.ts` enforces both forms.
const SEMANTICS_4_0_BETA_1: Readonly<Record<string, unknown>> = {
  ...SEMANTICS_3_3_BETA_6,
  'core/targeting.json/properties/collection_lists': { unique_items: [{ key: ['agent_url', 'list_id'] }] },
  'core/targeting.json/properties/collection_lists_exclude': { unique_items: [{ key: ['agent_url', 'list_id'] }] },
  'media-buy/commercial-terms.json/properties/change_terms': { unique_items: [{ key: ['action'] }] },
};

/** Contracts absent from a deliberately supported historical schema graph. */
export const ABSENT_COMMERCIAL_CONTRACTS_BY_RELEASE: Readonly<Record<string, readonly string[]>> = {
  '3.2.0-beta.8': [
    'media-buy/commercial-terms.json/properties/change_terms',
    'media-buy/change-term.json',
    'core/iana-timezone.json',
  ],
};

/** rc.3 removes direct buy_products matching from the accepted snapshot contract. */
export const COMMERCIAL_SEMANTIC_OVERRIDES_BY_RELEASE: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  '3.2.0-rc.3': {
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.2.0-rc.4': {
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.2.0-rc.6': {
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.2.0-rc.7': {
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.2.1': {
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.2.3': {
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.2.4': {
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.2.5': {
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.2.6': {
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.2.7': {
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.2.8': {
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.3.0-beta.0': {
    'core/targeting.json/properties/collection_lists': {
      unique_by: ['agent_url', 'list_id'],
      spec: 'docs/governance/collection/index.mdx#combining-several-collection-lists-experimental',
    },
    'core/targeting.json/properties/collection_lists_exclude': {
      unique_by: ['agent_url', 'list_id'],
      spec: 'docs/governance/collection/index.mdx#combining-several-collection-lists-experimental',
    },
    'media-buy/commercial-terms.json/properties/definition_pins': {
      unique_by: ['ref_kind', 'reference'],
      verifier_constraints: {
        pin_coverage: 'for_new_media_buy_and_media_buy_update_every_covered_reference_in_purchases_has_exactly_one_pin',
        pin_authority: 'seller_authored_only',
      },
    },
    'core/definition-pin.json': {
      verifier_constraints: {
        pin_projection:
          "content_digest is computed over the published entry minus its kind's exclusion list, with the kind's named set arrays de-duplicated and sorted by JCS bytes",
        on_violation: 'REFERENCE_DEFINITION_CHANGED',
      },
    },
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.3.0-beta.1': {
    'core/sla-window.json': {
      verifier_constraints: {
        calendar_reference:
          'A business_calendar_id resolves to exactly one immutable get_adcp_capabilities.business_calendars declaration whose coverage includes receipt and the computed deadline. Invalid or unresolved calendars never fall back to elapsed time.',
        request_snapshot:
          'Pending requests retain the SLA and calendar resolved at receipt. Maxima are independent upper bounds; a completion maximum shorter than the response maximum does not invalidate either commitment.',
      },
    },
    'media-buy/product-purchase.json/properties/installments': {
      unique_by: ['collection_ref', 'installment_id'],
      ordered_by: 'jcs_bytes_of_entry',
      verifier_constraints: {
        installment_membership: 'every_entry_is_declared_by_the_allocated_products_installments',
        on_violation: 'reject_before_commitment',
      },
    },
    'core/targeting.json/properties/collection_lists': {
      unique_by: ['agent_url', 'list_id'],
      spec: 'docs/governance/collection/index.mdx#combining-several-collection-lists-experimental',
    },
    'core/targeting.json/properties/collection_lists_exclude': {
      unique_by: ['agent_url', 'list_id'],
      spec: 'docs/governance/collection/index.mdx#combining-several-collection-lists-experimental',
    },
    'media-buy/commercial-terms.json/properties/definition_pins': {
      unique_by: ['ref_kind', 'reference'],
      verifier_constraints: {
        pin_coverage: 'for_new_media_buy_and_media_buy_update_every_covered_reference_in_purchases_has_exactly_one_pin',
        pin_authority: 'seller_authored_only',
      },
    },
    'core/definition-pin.json': {
      verifier_constraints: {
        pin_projection:
          "content_digest is computed over the published entry minus its kind's exclusion list, with the kind's named set arrays de-duplicated and sorted by JCS bytes",
        on_violation: 'REFERENCE_DEFINITION_CHANGED',
      },
    },
    'media-buy/product-purchase.json': {
      verifier_constraints: {
        accepted_snapshot_terms:
          'Inside canonical-proposal.commercial_terms, each purchase MUST carry resolved start_time and end_time and MUST preserve every applicable measurement term and performance standard. Omission of measurement_terms or performance_standards means the accepted offer declared none.',
        // Requires the discovery-time price_adjustments table, which the accepted
        // snapshot deliberately does not embed. The snapshot verifier checks
        // schema validity and pricing identity; callers holding the table resolve it.
        price_adjustments_resolution:
          "When the option identified by pricing_option_id declares price_adjustments, pricing.fixed_price MUST equal the resolution of that option's table over this purchase's format_option_refs, placement selection and flight, and pricing.price_breakdown MUST record the declared adjustments followed by each fired row in declared order (a rate row as its rate when below 1, otherwise and for an amount row as its currency amount). The table itself is not embedded in the snapshot: pricing_option_id, covered by terms_digest, identifies exactly one immutable table.",
        pricing_identity: {
          pricing_option_id: 'equals_pricing.pricing_option_id_when_pricing_present',
          on_violation: 'reject_before_commitment',
        },
      },
    },
  },
  '3.3.0-beta.2': SEMANTICS_3_3_BETA_2,
  '3.3.0-beta.3': SEMANTICS_3_3_BETA_2,
  '3.3.0-beta.4': SEMANTICS_3_3_BETA_2,
  '3.3.0-beta.5': SEMANTICS_3_3_BETA_2,
  '3.3.0-beta.6': SEMANTICS_3_3_BETA_6,
  // rc.0 changes no commercial-terms annotation from beta.6.
  '3.3.0-rc.0': SEMANTICS_3_3_BETA_6,
  // rc.3 changes no commercial-terms annotation from rc.0.
  '3.3.0-rc.3': SEMANTICS_3_3_BETA_6,
  // 3.3.0 GA changes no commercial-terms annotation from rc.3 (checked against the signed bundle).
  '3.3.0': SEMANTICS_3_3_BETA_6,
  // 3.3.7 changes no commercial-terms annotation from 3.3.0 (checked against the signed bundle).
  '3.3.7': SEMANTICS_3_3_BETA_6,
  '4.0.0-beta.1': SEMANTICS_4_0_BETA_1,
};

/** Binding snapshots keep JSON Schema enum membership even for extensible taxonomies. */
export const REVIEWED_COMMERCIAL_ENUM_ANNOTATIONS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  'enums/advertiser-industry.json': {
    'x-extensible': true,
    'x-pattern': '^[a-z][a-z0-9_]+(\\.[a-z][a-z0-9_]+)?$',
  },
};
