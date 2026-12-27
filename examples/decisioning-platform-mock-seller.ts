/**
 * MockHybridSeller — worked example for the v6.0 DecisioningPlatform
 * runtime under the unified hybrid shape.
 *
 * One method per tool. The same `createMediaBuy` returns either:
 *
 *   - The wire success arm directly (sync fast path) — buyer gets
 *     `media_buy_id` on the immediate response. No polling.
 *   - `ctx.handoffToTask(fn)` (HITL slow path) — buyer gets
 *     `{ status: 'submitted', task_id }`, framework runs `fn` in
 *     background; `fn`'s return value becomes the task's terminal
 *     artifact, `throw AdcpError` becomes the terminal error.
 *
 * Adopter branches per call on whatever signal determines the path
 * (product type, buyer pre-approval, amount thresholds, etc.). Hybrid
 * sellers — programmatic remnant + guaranteed inventory in one tenant —
 * are the canonical case. Pure-sync adopters never call
 * `ctx.handoffToTask`; pure-HITL adopters always call it. Same
 * signature handles all three deployment shapes.
 *
 * Patterns demonstrated:
 *
 *   1. **Sync fast path** — `MockHybridSeller.createMediaBuy` returns
 *      `CreateMediaBuySuccess` directly when `req.buyer_ref` is
 *      pre-approved. No `tasks_get` polling needed.
 *   2. **HITL slow path** — when not pre-approved, returns
 *      `ctx.handoffToTask(...)` and the trafficker-review work runs
 *      in background.
 *   3. **Per-creative review** — `syncCreatives` returns mixed
 *      `approved` + `pending_review` rows in one response. Or hands
 *      off the whole batch to background review when needed.
 *   4. **Multi-error pre-flight rejection** — adopter throws one
 *      `AdcpError` carrying all validation failures in `details.errors`.
 *
 * This file doubles as integration tests in
 * `test/server-decisioning-mock-seller.test.js`.
 *
 * @see `docs/proposals/decisioning-platform-v2-hitl-split.md`
 */

import {
  AdcpError,
  createAdcpServerFromPlatform,
  DEFAULT_REPORTING_CAPABILITIES,
  type DecisioningPlatform,
  type SalesCorePlatform,
  type SalesIngestionPlatform,
  type AccountStore,
  type AdcpStructuredError,
  type GetProductsHandlerResult,
  type SyncCreativesRow,
} from '@adcp/sdk/server';
import type {
  Adcp3DeliveryTotals,
  CanonicalSyncCreativeAsset,
  CreateMediaBuyRequest,
  GetProductsRequest,
  UpdateMediaBuyRequest,
} from '@adcp/sdk';
import type {
  CreateMediaBuySuccess,
  UpdateMediaBuySuccess,
  GetMediaBuyDeliveryRequest,
  GetMediaBuyDeliveryResponse,
  AccountReference,
} from '@adcp/sdk/types';

// ---------------------------------------------------------------------------
// Shared config + state
// ---------------------------------------------------------------------------

export interface MockSellerConfig {
  /** Threshold (CPM) below which media buys are auto-rejected. */
  floorCpm: number;
  /** Simulated trafficker review duration (ms) — only used by HITL variant. */
  approvalDurationMs: number;
}

interface MockSellerMeta {
  network_id: string;
  advertiser_id: string;
  [key: string]: unknown;
}

type MockMediaBuy = CreateMediaBuySuccess;

const DEFAULT_CONFIG: MockSellerConfig = {
  floorCpm: 1.0,
  approvalDurationMs: 100,
};

// Shared cross-variant helpers — preflight, account store, syncCreatives,
// getProducts. Variant classes only differ on createMediaBuy{,Task}.

function makeAccounts(): AccountStore<MockSellerMeta> {
  return {
    // Seller-owned account-id namespace: MockSeller issues the ids and
    // accepts buyer-supplied refs. Adopters fronting an upstream platform
    // that owns the roster (or bound to one account per credential)
    // declare resolution: 'derived' and use createDerivedAccountStore.
    // See SKILL § "Account resolution".
    resolution: 'explicit',
    resolve: async (ref: AccountReference) => {
      const id = 'account_id' in ref ? ref.account_id : 'mock_acc_1';
      return {
        id,
        name: 'Mock Account',
        status: 'active',
        operator: 'mockseller.example.com',
        ctx_metadata: { network_id: 'mock_network', advertiser_id: 'mock_advertiser' },
        authInfo: { kind: 'api_key' },
      };
    },
  };
}

function preflight(req: CreateMediaBuyRequest, config: MockSellerConfig): AdcpStructuredError[] {
  const errors: AdcpStructuredError[] = [];
  const totalBudget =
    typeof req.total_budget === 'number' ? req.total_budget : ((req.total_budget as { amount?: number })?.amount ?? 0);

  if (totalBudget < config.floorCpm * 1000) {
    errors.push({
      code: 'BUDGET_TOO_LOW',
      recovery: 'correctable',
      message: `total_budget below floor (${config.floorCpm} CPM × 1000 imp)`,
      field: 'total_budget',
      suggestion: `Raise total_budget to at least ${config.floorCpm * 1000}`,
    });
  }

  const packages = (req as { packages?: unknown[] }).packages ?? [];
  if (packages.length === 0) {
    errors.push({
      code: 'INVALID_REQUEST',
      recovery: 'correctable',
      message: 'packages must be non-empty',
      field: 'packages',
    });
  }

  return errors;
}

function rejectPreflight(errors: AdcpStructuredError[]): never {
  throw new AdcpError('INVALID_REQUEST', {
    recovery: 'correctable',
    message: errors[0]!.message,
    field: errors[0]!.field,
    details: { errors },
  });
}

const SHARED_GET_PRODUCTS = async (_req: GetProductsRequest): Promise<GetProductsHandlerResult> => ({
  cache_scope: 'account' as const,
  products: [
    {
      product_id: 'prod_premium_video',
      name: 'Premium Video',
      description: 'Pre-roll video on premium inventory',
      delivery_type: 'non_guaranteed',
      format_options: [
        {
          format_option_id: 'video_15s',
          format_kind: 'video_hosted',
          params: { duration_ms_exact: 15_000 },
        },
      ],
      publisher_properties: [{ publisher_domain: 'publisher.example.com', selection_type: 'all' }],
      pricing_options: [
        {
          pricing_option_id: 'cpm_12_50',
          pricing_model: 'cpm',
          fixed_price: 12.5,
          currency: 'USD',
        },
      ],
      reporting_capabilities: {
        ...DEFAULT_REPORTING_CAPABILITIES,
        available_reporting_frequencies: ['hourly', 'daily'],
        expected_delay_minutes: 30,
      },
    },
  ],
});

const SHARED_SYNC_CREATIVES = async (creatives: CanonicalSyncCreativeAsset[]): Promise<SyncCreativesRow[]> => {
  return creatives.map(c => {
    const id = c.creative_id;
    const needsReview = c.format_kind === 'video_hosted' || c.format_kind === 'video_vast';
    return {
      creative_id: id,
      action: 'created',
      status: needsReview ? 'pending_review' : 'approved',
    };
  });
};

const SHARED_GET_MEDIA_BUY_DELIVERY = async (
  filter: GetMediaBuyDeliveryRequest
): Promise<GetMediaBuyDeliveryResponse & Adcp3DeliveryTotals> => ({
  status: 'completed' as const,
  // AdCP 3.0 and 3.1 callers require the response-wide currency.
  currency: 'USD',
  reporting_period: {
    start: filter.start_date ?? '2026-04-01',
    end: filter.end_date ?? '2026-04-30',
  },
  media_buy_deliveries: [],
});

// ---------------------------------------------------------------------------
// MockHybridSeller — unified hybrid shape (sync fast path + HITL slow path)
// ---------------------------------------------------------------------------

/**
 * Whether a request takes the fast (sync) path or the slow (HITL) path
 * is encoded in the request itself — `buyer_ref: 'pre_approved'` skips
 * trafficker review; everything else hands off to background.
 *
 * Real-world signal would be a join against the seller's pre-approved
 * buyer list, an amount threshold, or a product type check. The shape
 * is the same: branch in the method body, return `Success` directly OR
 * return `ctx.handoffToTask(fn)`.
 */
function isPreApprovedBuyer(req: CreateMediaBuyRequest): boolean {
  return (req as { buyer_ref?: string }).buyer_ref === 'pre_approved';
}

export class MockHybridSeller implements DecisioningPlatform<MockSellerConfig, MockSellerMeta> {
  private mediaBuys = new Map<string, MockMediaBuy>();

  capabilities = {
    specialisms: ['sales-non-guaranteed'] as const,
    creative_agents: [{ agent_url: 'https://example.com/creative-agent/mcp' }],
    channels: ['display', 'olv'] as const,
    pricingModels: ['cpm'] as const,
    config: { ...DEFAULT_CONFIG } satisfies MockSellerConfig,
  };

  statusMappers = {};
  accounts = makeAccounts();

  sales: SalesCorePlatform<MockSellerMeta> & SalesIngestionPlatform<MockSellerMeta> = {
    getProducts: SHARED_GET_PRODUCTS,

    /**
     * Unified hybrid shape. Pre-approved buyers get the wire `Success` arm
     * directly (`media_buy_id` + `packages` on the immediate response, no
     * polling). Everything else hands off to a background task — buyer
     * sees `{ status: 'submitted', task_id }`, framework runs the
     * trafficker-review work, and the task's terminal artifact lands on
     * `tasks_get` / webhook delivery.
     *
     * Same method, dynamic decision per call. Buyer pattern-matches on
     * the response shape — predictable per request (deterministic given
     * the buyer_ref / products / amount), dynamic per call.
     */
    createMediaBuy: (req, ctx) => {
      // Pre-flight runs sync regardless of path — bad requests reject
      // before allocating a task id.
      const errors = preflight(req, this.capabilities.config);
      if (errors.length > 0) rejectPreflight(errors);

      // Fast path: pre-approved buyer → return Success directly.
      if (isPreApprovedBuyer(req)) {
        const buyId = `mb_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
        const buy: MockMediaBuy = {
          media_buy_id: buyId,
          media_buy_status: 'pending_creatives',
          confirmed_at: new Date().toISOString(),
          revision: 1,
          packages: [],
        };
        this.mediaBuys.set(buyId, buy);
        return Promise.resolve(buy);
      }

      // Slow path: hand off to background task.
      return Promise.resolve(
        ctx.handoffToTask(async taskCtx => {
          void taskCtx; // taskCtx.id available if you need to persist it
          // Trafficker review window
          await new Promise(r => setTimeout(r, this.capabilities.config.approvalDurationMs));

          const buyId = `mb_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
          const buy: MockMediaBuy = {
            media_buy_id: buyId,
            media_buy_status: 'active',
            confirmed_at: new Date().toISOString(),
            revision: 1,
            packages: [],
          };
          this.mediaBuys.set(buyId, buy);
          return buy;
        })
      );
    },

    updateMediaBuy: async (buyId: string, patch: UpdateMediaBuyRequest): Promise<UpdateMediaBuySuccess> => {
      const existing = this.mediaBuys.get(buyId);
      if (!existing) {
        throw new AdcpError('MEDIA_BUY_NOT_FOUND', {
          recovery: 'terminal',
          message: `media buy ${buyId} not found`,
          field: 'media_buy_id',
        });
      }
      if (patch.paused === true) existing.media_buy_status = 'paused';
      if (patch.paused === false && existing.media_buy_status === 'paused') existing.media_buy_status = 'active';
      existing.revision = (existing.revision ?? 0) + 1;
      return {
        media_buy_id: existing.media_buy_id,
        media_buy_status: existing.media_buy_status,
        revision: existing.revision,
      };
    },

    syncCreatives: SHARED_SYNC_CREATIVES,
    getMediaBuyDelivery: SHARED_GET_MEDIA_BUY_DELIVERY,
    // Required on SalesPlatform — empty-array stub (mock seller doesn't
    // persist buys across runs; getMediaBuys returns nothing).
    getMediaBuys: async () => ({ status: 'completed' as const, media_buys: [] }),
  };
}

// ---------------------------------------------------------------------------
// Merge-seam demonstration: v6 platform + v5 leftover handlers
// ---------------------------------------------------------------------------
//
// Adopters migrating from v5.x's `createAdcpServer({ mediaBuy: { ... } })`
// don't have to rewrite all of it. `createAdcpServerFromPlatform` accepts
// v5-style handler entries on `opts` that fill gaps the v6 specialism
// interfaces don't yet model (e.g., `listCreativeFormats`,
// `providePerformanceFeedback`, content-standards CRUD).
//
// The seam logs collisions so v6.x silently shadowing your override is
// loud, not silent. Set `mergeSeam: 'strict'` in CI for migration safety.

export function buildHybridServerExample(platform: MockHybridSeller) {
  return createAdcpServerFromPlatform(platform, {
    name: 'mock-hybrid',
    version: '0.0.1',
    validation: { requests: 'off', responses: 'off' },
    mergeSeam: 'strict',
    legacyHandlers: {
      mediaBuy: {
        // Explicit v5 raw-handler compatibility seam.
        listCreativeFormats: async () => ({ status: 'completed' as const, formats: [] }),
      },
    },
  });
}
