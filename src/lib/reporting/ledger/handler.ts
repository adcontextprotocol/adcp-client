import { withReportingResponseVersion } from './response-version';
import { createHash } from 'node:crypto';

import { DEFAULT_ADCP_VERSION, parseAdcpMajorVersion, toReleasePrecisionVersion } from '../../version';
import { AdcpError } from '../../server/decisioning/async-outcome';
import { getSchemaDocumentByRef } from '../../validation/schema-loader';
import type { GetReportingStatusResponse } from '../../types';
import type { ReportingAdjustmentReceipt, ReportingMaterialization, ReportingReceipt } from '../../types';
import { canonicalJsonV1 } from '../source';
import { isAdcpVersionAtLeast } from '../../utils/adcp-version-config';
import {
  evaluateReportingLedgerCoverageV1,
  isReportingLedgerOwedSetV1,
  relevantReportingLedgerConfigurations,
  reportingLedgerConfigurationMatchesScope,
  reportingLedgerConfigurationMediaBuyIdsV1,
  reportingLedgerCoverageClosedV1,
  reportingLedgerEffectivePeriod,
  reportingLedgerScopeClosed,
  reportingLedgerSubscriptionVisibleV1,
  reportingLedgerSuccessor,
} from './coverage';
import {
  aggregateReportingHealthV1,
  assertReportingConsumerMismatchEscalation,
  reportingEffectiveConsumerMismatchEscalationV1,
  projectReportingConsumerStatusMismatchV1,
  projectReportingObligationHealthV1,
  projectReportingUnreadableRevisionHealthV1,
} from './health';
import { canonicalReportingInstant, compareReportingInstants } from './instant';
import { getRevisionMetadataFromStore, readRevisionRowsFromStore } from './revision-metadata';
import { isReportingRowStoreError } from './row-storage-errors';
import { reportingDeliveryExpectedAt, reportingPeriodSchedule } from './schedule';
import {
  isReportingLedgerCapacityError,
  isReportingLedgerErrorNamed,
  REPORTING_LEDGER_CAPACITY_ERROR_CODE,
} from './types';
import type {
  ReportingConsumerMismatchEscalationV1,
  ReportingHealthV1,
  ReportingLedgerCapacityError,
  ReportingLedgerConfigurationV1,
  ReportingLedgerAdjustmentSnapshotV1,
  ReportingLedgerConsumerStatementV1,
  ReportingLedgerCoverageV1,
  ReportingLedgerIssueV1,
  ReportingLedgerObligationV1,
  ReportingLedgerRevisionSnapshotV1,
  ReportingLedgerSnapshotQueryV1,
  ReportingLedgerStore,
  PrincipalRef,
  ReportingManagedDeliveryBindingV1,
  CreateReportingDeliveryHandlerOptionsV1,
  ReportingDeliveryHandlerV1,
  ReportingStatusHandlerV1,
} from './types';

const REPORTING_STATUS_ISSUE_LIMIT = 100;
const REPORTING_STATUS_ISSUE_SEVERITY_PRIORITY = { action_required: 0, delayed: 1 } as const;

export interface ReportingStatusConsumerScopeOptionsV1<TContext = unknown> {
  resolveConsumerId(context: TContext): string | Promise<string>;
  /**
   * Mirror of the seller's advertised `consumer_mismatch_escalation_seconds` +
   * `operations_contact` capability block. Supply it only when the capability
   * document actually advertises both — the projection uses it to decide when
   * an unattended `CONSUMER_STATUS_MISMATCH` must become `action_required`
   * with a `contact_*` action, and advertising a window the reads don't honor
   * (or honoring one the document doesn't advertise) is worse than silence.
   */
  consumerMismatchEscalation?: ReportingConsumerMismatchEscalationV1;
  /**
   * The authenticated principal whose subscription generations this caller may see
   * (experimental, AdCP 3.3). Without it no subscription generation or obligation is visible.
   * Derive it from authenticated transport only, as the principal runtime does.
   */
  resolveSubscriptionPrincipal?: ReportingSubscriptionPrincipalResolverV1<TContext>;
}

/**
 * Status reader without consumer-attributed readback that still scopes subscription generations
 * to the authenticated principal.
 */
export interface ReportingStatusSubscriptionScopeOptionsV1<TContext = unknown> {
  resolveConsumerId?: undefined;
  consumerMismatchEscalation?: undefined;
  resolveSubscriptionPrincipal: ReportingSubscriptionPrincipalResolverV1<TContext>;
}

/**
 * Resolves the authenticated principal whose subscription generations a read may see.
 *
 * @experimental Reliable Reporting storage surface: breaking changes may ship in minor releases. See https://github.com/adcontextprotocol/adcp-client/blob/main/docs/guides/REPORTING-STABILITY.md
 */
export type ReportingSubscriptionPrincipalResolverV1<TContext = unknown> = (
  context: TContext
) => PrincipalRef | Promise<PrincipalRef>;

/** Resolve and shape-check the caller's subscription principal. */
export async function resolveReportingSubscriptionPrincipalV1<TContext>(
  resolver: ReportingSubscriptionPrincipalResolverV1<TContext> | undefined,
  context: TContext
): Promise<PrincipalRef | undefined> {
  if (!resolver) return undefined;
  const principal = await resolver(context);
  if (
    !principal ||
    typeof principal.tenantId !== 'string' ||
    typeof principal.principalId !== 'string' ||
    principal.tenantId.length === 0 ||
    principal.principalId.length === 0
  ) {
    throw new TypeError('resolveSubscriptionPrincipal must return a tenantId and principalId');
  }
  return { tenantId: principal.tenantId, principalId: principal.principalId };
}

// The no-consumer-scope reader needs only a resolved account; transport state is unused.
export function createReportingStatusHandler(
  store: ReportingLedgerStore
): (
  request: Parameters<ReportingStatusHandlerV1>[0],
  context: Pick<Parameters<ReportingStatusHandlerV1>[1], 'account' | 'signal'>
) => ReturnType<ReportingStatusHandlerV1>;
export function createReportingStatusHandler<TContext = unknown>(
  store: ReportingLedgerStore,
  options?: ReportingStatusConsumerScopeOptionsV1<TContext> | ReportingStatusSubscriptionScopeOptionsV1<TContext>
): ReportingStatusHandlerV1;
export function createReportingStatusHandler<TContext = unknown>(
  store: ReportingLedgerStore,
  options?: ReportingStatusConsumerScopeOptionsV1<TContext> | ReportingStatusSubscriptionScopeOptionsV1<TContext>
): ReportingStatusHandlerV1 {
  // Fail at wiring time, not on the first escalated read. Inherit the store's
  // setting when the handler was not given one, and refuse a disagreement
  // outright: the store applies the `health` filter while building the
  // snapshot and the handler projects severity afterwards, so two different
  // windows would make a filtered periods read contradict the summary.
  const consumerMismatchEscalation = assertReportingConsumerMismatchEscalation(
    reportingEffectiveConsumerMismatchEscalationV1(
      options?.consumerMismatchEscalation,
      store,
      'createReportingStatusHandler'
    )
  );
  const activeReadsByAccount = new Map<string, number>();
  // Fail at wiring time, not on the first read, if the pinned release defines no usable page-size bounds.
  reportingPageBounds();
  const handler = async (
    request: Parameters<ReportingStatusHandlerV1>[0],
    context: Pick<Parameters<ReportingStatusHandlerV1>[1], 'account' | 'signal'>
  ) => {
    const raw = request as unknown as Record<string, unknown>;
    const resolvedAccount = isRecord(context.account) ? context.account : {};
    const resolvedAccountId =
      typeof resolvedAccount.id === 'string'
        ? resolvedAccount.id
        : typeof resolvedAccount.account_id === 'string'
          ? resolvedAccount.account_id
          : undefined;
    if (!resolvedAccountId) throw new Error('get_reporting_status requires a resolved account');
    const accountId = resolvedAccountId;
    const consumerId = options?.resolveConsumerId ? await options.resolveConsumerId(context as TContext) : undefined;
    if (options?.resolveConsumerId && !consumerId) {
      throw new Error('get_reporting_status requires an authenticated consumer');
    }
    const subscriptionPrincipal = await resolveReportingSubscriptionPrincipalV1(
      options?.resolveSubscriptionPrincipal,
      context as TContext
    );
    // `offering_id` on an obligation is a 3.3 field; earlier response shapes are closed.
    const servedAdcpVersion = (context as { servedAdcpVersion?: unknown }).servedAdcpVersion;
    const emitsOfferingId =
      typeof servedAdcpVersion !== 'string' || isAdcpVersionAtLeast(servedAdcpVersion, '3.3.0-beta.1');
    const view = raw.view;
    if (view !== 'summary' && view !== 'periods' && view !== 'revision') {
      throw new Error('Unsupported reporting status view');
    }
    let releaseReadSlot: () => void;
    try {
      releaseReadSlot = acquireAccountReadSlot(activeReadsByAccount, accountId, 16, 256);
    } catch (error) {
      if (error instanceof ReportingReadCapacityError) return operationalUnavailable(view);
      throw error;
    }
    try {
      const query: ReportingLedgerSnapshotQueryV1 = {
        account_id: accountId,
        ...(consumerId ? { consumer_id: consumerId } : {}),
        ...(subscriptionPrincipal ? { subscription_principal: subscriptionPrincipal } : {}),
        view,
        ...copyArray(raw, 'media_buy_ids'),
        ...copyArray(raw, 'delivery_config_ids'),
        ...copyArray(raw, 'feed_purposes'),
        ...copyArray(raw, 'health'),
        ...copyArray(raw, 'finality'),
        ...(typeof raw.reporting_revision_id === 'string' ? { reporting_revision_id: raw.reporting_revision_id } : {}),
        ...(typeof raw.changes_after === 'string' ? { changes_after: raw.changes_after } : {}),
        ...(isRecord(raw.period) ? { period: raw.period as { start?: string; end?: string } } : {}),
      } as ReportingLedgerSnapshotQueryV1;
      const { pageSize: limit, pagination } = reportingPagination(raw.pagination);
      const cursor = typeof pagination.cursor === 'string' ? pagination.cursor : undefined;
      let snapshotId: string | undefined;
      if (cursor) {
        try {
          const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { snapshotId?: unknown };
          if (typeof decoded.snapshotId === 'string') snapshotId = decoded.snapshotId;
        } catch {
          return lookupUnavailable(view);
        }
      }
      let snapshot = null;
      if (!snapshotId) {
        try {
          snapshot = await store.createSnapshot(query, { signal: context.signal });
        } catch (error) {
          if (isReportingLedgerCapacityError(error)) return capacityExceeded(view, error);
          if (isReportingLedgerErrorNamed(error, 'ReportingLedgerSnapshotBusyError')) return snapshotBusy(view);
          if (
            isReportingLedgerErrorNamed(error, 'ReportingLedgerSnapshotUnavailableError') ||
            error instanceof ReportingReadCapacityError
          ) {
            return lookupUnavailable(view);
          }
          if (isContinuityError(error)) return operationalUnavailable(view);
          throw error;
        }
      }
      let page;
      if (view === 'periods' || view === 'revision') {
        try {
          page = await store.readSnapshotPage(snapshotId ?? snapshot!.snapshotId, accountId, cursor, limit, {
            signal: context.signal,
          });
        } catch (error) {
          if (isReportingLedgerCapacityError(error)) return capacityExceeded(view, error);
          if (isReportingLedgerErrorNamed(error, 'ReportingLedgerSnapshotBusyError')) return snapshotBusy(view);
          if (
            isReportingLedgerErrorNamed(error, 'ReportingLedgerSnapshotUnavailableError') ||
            error instanceof ReportingReadCapacityError
          ) {
            return lookupUnavailable(view);
          }
          if (isContinuityError(error)) return operationalUnavailable(view);
          throw error;
        }
      } else {
        if (!snapshot) return lookupUnavailable(view);
        page = {
          snapshot,
          obligations: snapshot.obligations,
          revisions: snapshot.revisions,
          adjustments: snapshot.adjustments,
          totalCount: snapshot.obligations.length + snapshot.revisions.length + snapshot.adjustments.length,
          offset: 0,
          limit: snapshot.obligations.length || 1,
          hasMore: false,
        };
      }
      if (canonicalJsonV1(page.snapshot.query) !== canonicalJsonV1(query)) return lookupUnavailable(view);
      // Defense in depth for caller isolation: a store that returned another principal's
      // subscription generation or obligation has broken `subscription_principal`.
      if (
        page.snapshot.configurations.some(
          value => !reportingLedgerSubscriptionVisibleV1(value, subscriptionPrincipal)
        ) ||
        page.snapshot.obligations.some(value => !reportingLedgerSubscriptionVisibleV1(value, subscriptionPrincipal)) ||
        page.obligations.some(value => !reportingLedgerSubscriptionVisibleV1(value, subscriptionPrincipal))
      ) {
        throw new Error('Reporting ledger snapshot exposed a subscription generation the caller does not own');
      }
      if (
        query.delivery_config_ids &&
        query.delivery_config_ids.some(
          deliveryConfigId =>
            !page.snapshot.configurations.some(configuration => configuration.delivery_config_id === deliveryConfigId)
        )
      ) {
        return lookupUnavailable(view);
      }
      if (
        query.media_buy_ids &&
        query.media_buy_ids.some(
          mediaBuyId =>
            !page.snapshot.configurations.some(configuration =>
              reportingLedgerConfigurationMediaBuyIdsV1(configuration).includes(mediaBuyId)
            )
        )
      ) {
        return lookupUnavailable(view);
      }
      const ledgerCoverage = evaluateReportingLedgerCoverageV1(
        query,
        page.snapshot.configurations,
        page.snapshot.coverageOrdinals,
        page.snapshot.ledgerAsOf
      );
      const revisionsByObligation = recordsByReportingObligation(page.snapshot.revisions);
      const issuesByObligation = recordsByReportingObligation(page.snapshot.issues);
      const adjustmentsByObligation = recordsByReportingObligation(page.snapshot.adjustments);
      const materializationsByObligation = recordsByReportingObligation(
        page.snapshot.materializationProjection ?? page.snapshot.materializations ?? []
      );
      const materializationHistoryByObligation = recordsByReportingObligation(
        page.snapshot.materializationHistoryProjection ?? page.snapshot.materializations ?? []
      );
      const receiptsByObligation = recordsByReportingObligation(
        page.snapshot.receiptProjection ?? page.snapshot.receipts ?? []
      );
      const consumerStatusHistoryByPeriod = recordsByConsumerStatusPeriod(page.snapshot.consumerStatuses ?? []);
      const consumerStatusProjectionByPeriod = recordsByConsumerStatusPeriod(
        page.snapshot.consumerStatusProjection ?? page.snapshot.consumerStatuses ?? []
      );
      const managedBindingsByConfiguration = firstRecordBy(
        page.snapshot.managedBindings ?? [],
        value => value.configurationId
      );
      const adjustmentReceiptProjection =
        page.snapshot.adjustmentReceiptProjection ?? page.snapshot.adjustmentReceipts ?? [];
      const obligationIdsByAdjustment = recordsBy(
        page.snapshot.adjustments,
        value => value.reporting_adjustment_id,
        value => value.reporting_obligation_id
      );
      const adjustmentReceiptsByObligation = new Map<string, ReportingAdjustmentReceipt[]>();
      for (const receipt of adjustmentReceiptProjection) {
        for (const obligationId of obligationIdsByAdjustment.get(receipt.reporting_adjustment_id) ?? []) {
          appendRecord(adjustmentReceiptsByObligation, obligationId, receipt);
        }
      }
      const obligationIdsByRevision = recordsBy(
        page.snapshot.revisions,
        value => value.reporting_revision_id,
        value => value.reporting_obligation_id
      );
      const acceptedTombstonesByObligation = new Map<
        string,
        Array<{ kind: 'revision' | 'adjustment'; subjectId: string; consumerId: string }>
      >();
      for (const tombstone of page.snapshot.tombstonedAcceptedSubjects ?? []) {
        const obligationIds =
          tombstone.kind === 'revision'
            ? obligationIdsByRevision.get(tombstone.subjectId)
            : obligationIdsByAdjustment.get(tombstone.subjectId);
        for (const obligationId of obligationIds ?? []) {
          appendRecord(acceptedTombstonesByObligation, obligationId, tombstone);
        }
      }
      const deliveredTombstonesByObligation = new Map<string, string[]>();
      for (const revisionId of page.snapshot.tombstonedDeliveredRevisionIds ?? []) {
        for (const obligationId of obligationIdsByRevision.get(revisionId) ?? []) {
          appendRecord(deliveredTombstonesByObligation, obligationId, revisionId);
        }
      }
      const projected = page.snapshot.obligations.map(obligation => {
        const obligationId = obligation.reporting_obligation_id;
        const revisions = revisionsByObligation.get(obligationId) ?? [];
        const obligationIssues = issuesByObligation.get(obligationId) ?? [];
        const adjustments = adjustmentsByObligation.get(obligationId) ?? [];
        const projection = projectReportingObligationHealthV1(
          obligation,
          revisions,
          page.snapshot.ledgerAsOf,
          reportingLedgerScopeClosed(query, page.snapshot.ledgerAsOf, reportingLedgerCoverageClosedV1(ledgerCoverage))
        );
        const persistedIssues = obligationIssues.filter(
          issue =>
            !issue.resolvedAt &&
            // A CONSUMER_STATUS_MISMATCH is caller-scoped, but the issue
            // store is keyed by obligation alone and carries no consumer
            // dimension. Republishing a persisted one would hand every
            // other consumer on the same obligation the causing
            // `reporting_status_id`, its `opened_at` (i.e. another
            // tenant's exact ingest timing), and any `external_ref`
            // ticket key — the precise cross-tenant leak the field's own
            // contract forbids. This projection recomputes the mismatch
            // from the caller's current leaf on every read, so the
            // persisted copy is redundant as well as unsafe.
            issue.code !== 'CONSUMER_STATUS_MISMATCH' &&
            (projection.health === 'delayed' ||
              projection.health === 'action_required' ||
              issue.code === 'REVISION_UNREADABLE') &&
            // Retiring an issue removes it from the projection rather
            // than publishing it at a terminal state, which is what lets
            // a reader treat a nonempty `issues[]` as degradation.
            issue.issueState !== 'resolved' &&
            issue.issueState !== 'waived'
        );
        const persistedHealth = projectReportingUnreadableRevisionHealthV1(
          obligation,
          revisions,
          obligationIssues,
          projection.health
        );
        const consumerStatusKey = consumerStatusPeriodKeyForObligation(obligation);
        const consumerStatusHistory = consumerStatusHistoryByPeriod.get(consumerStatusKey) ?? [];
        const consumerStatusProjection = consumerStatusProjectionByPeriod.get(consumerStatusKey) ?? [];
        const currentConsumerStatus = currentStatusLeaf(consumerStatusProjection);
        // Gated on the authenticated consumer like every other consumer-derived
        // output here. The bundled store returns no statuses without a
        // `consumer_id`, but the `ReportingLedgerStore` interface does not
        // require that, and an unscoped custom store would otherwise publish
        // one caller's statement id into the shared `issues[]`.
        const mismatch =
          consumerId === undefined
            ? undefined
            : projectReportingConsumerStatusMismatchV1(
                obligation,
                currentConsumerStatus,
                revisions,
                persistedHealth,
                page.snapshot.ledgerAsOf,
                consumerMismatchEscalation,
                obligationIssues
              );
        // A buyer that owes a status and has not posted one is a counted
        // unknown, never a conflict: it creates no issue, changes no health,
        // and is invisible to every other caller.
        const consumerStatusPending =
          consumerId !== undefined &&
          consumerStatusProjection.length === 0 &&
          // Strictly after: the duty is to post "no later than" the deadline, so
          // a buyer that posts at exactly that instant has met it.
          compareReportingInstants(page.snapshot.ledgerAsOf, obligation.recoveryDeadlineAt) > 0;
        const baseProjection = {
          ...projection,
          health: persistedHealth,
          issues: uniqueIssues([...persistedIssues, ...projection.issues, ...(mismatch ? [mismatch.issue] : [])]),
        };
        const managed = projectManagedDelivery({
          obligation,
          binding: managedBindingsByConfiguration.get(obligation.configurationId),
          revisions,
          adjustments,
          materializations: materializationsByObligation.get(obligationId) ?? [],
          materializationHistory: materializationHistoryByObligation.get(obligationId) ?? [],
          receipts: receiptsByObligation.get(obligationId) ?? [],
          adjustmentReceipts: adjustmentReceiptsByObligation.get(obligationId) ?? [],
          base: baseProjection,
          ledgerAsOf: page.snapshot.ledgerAsOf,
          tombstonedAcceptedSubjects: acceptedTombstonesByObligation.get(obligationId),
          tombstonedDeliveredRevisionIds: deliveredTombstonesByObligation.get(obligationId),
        });
        return {
          obligation,
          revisions,
          adjustments,
          consumerStatusHistory,
          consumerStatusProjection,
          currentConsumerStatus,
          consumerStatusPending,
          projection: {
            ...(managed?.projection ?? baseProjection),
            ...(mismatch
              ? {
                  health: moreSevereReportingHealthV1(
                    managed?.projection.health ?? baseProjection.health,
                    mismatch.health
                  ),
                }
              : {}),
          },
          managed,
        };
      });
      const healthFilter = view === 'periods' && query.health ? new Set(query.health) : undefined;
      const selected = healthFilter ? projected.filter(value => healthFilter.has(value.projection.health)) : projected;
      const base = {
        status: 'completed',
        adcp_version: wireAdcpVersion(),
        adcp_major_version: parseAdcpMajorVersion(DEFAULT_ADCP_VERSION),
        view,
        ledger_snapshot_id: page.snapshot.snapshotId,
        ledger_as_of: page.snapshot.ledgerAsOf,
        account_id: accountId,
      };

      // Adjustments the snapshot considers visible, under exactly the rule
      // the store used when it built the item stream. An adjustment receipt
      // and the adjustment it names are separate pagination items, so a small
      // `max_results` puts them on different pages; filtering the receipt
      // against only the adjustments that landed on its own page dropped it
      // from every page, and the acceptance was unreadable through the API
      // that is supposed to evidence it. The receipt still may not appear
      // without the correction it names, so the named adjustment travels with
      // it as context on that page. Items, not this array, are what the
      // cursor counts, so nothing about paging changes.
      const finality = page.snapshot.query.finality;
      const visibleRevisionIds = new Set(
        page.snapshot.revisions
          .filter(value => !finality || finality.includes(value.finality))
          .map(value => value.reporting_revision_id)
      );
      const visibleAdjustments = finality
        ? page.snapshot.adjustments.filter(value => visibleRevisionIds.has(value.adjusts_reporting_revision_id))
        : page.snapshot.adjustments;
      const pageAdjustmentIds = new Set(page.adjustments.map(value => value.reporting_adjustment_id));

      if (view === 'revision') {
        const id = query.reporting_revision_id;
        const inSnapshot = id ? page.snapshot.revisions.some(value => value.reporting_revision_id === id) : false;
        let revision = null;
        let revisionRows: Record<string, unknown>[] | undefined;
        if (id && inSnapshot) {
          try {
            revision = await getRevisionMetadataFromStore(store, id, accountId);
            // The status view carries rows inline only while they fit one
            // bounded read; larger revisions are paged through the exact
            // delivery read, which is the protocol's row transport.
            const rowCount = revision?.binding.rowCount ?? 0;
            if (revision && rowCount <= REPORTING_STATUS_REVISION_VIEW_MAX_ROWS) {
              const page =
                rowCount === 0
                  ? { rows: [], total: 0 }
                  : await readRevisionRowsFromStore(store, {
                      reporting_revision_id: id,
                      account_id: accountId,
                      offset: 0,
                      limit: rowCount,
                      ...(context.signal ? { signal: context.signal } : {}),
                    });
              if (!page || page.total !== rowCount) revision = null;
              else revisionRows = page.rows;
            }
          } catch (error) {
            if (error instanceof ReportingReadCapacityError || isReportingRowStoreError(error)) {
              return lookupUnavailable(view);
            }
            throw error;
          }
        }
        if (!revision) {
          return lookupUnavailable(view);
        }
        const revisionAdjustmentIds = new Set(
          visibleAdjustments
            .filter(value => value.adjusts_reporting_revision_id === revision.reporting_revision_id)
            .map(value => value.reporting_adjustment_id)
        );
        const revisionAdjustmentReceipts = (page.adjustmentReceipts ?? []).filter(value =>
          revisionAdjustmentIds.has(value.reporting_adjustment_id)
        );
        const receiptAdjustmentIds = new Set(revisionAdjustmentReceipts.map(value => value.reporting_adjustment_id));
        const revisionAdjustments = visibleAdjustments.filter(
          value =>
            value.adjusts_reporting_revision_id === revision.reporting_revision_id &&
            (pageAdjustmentIds.has(value.reporting_adjustment_id) ||
              receiptAdjustmentIds.has(value.reporting_adjustment_id))
        );
        return {
          ...base,
          view: 'revision',
          revision: revision.wireRevision,
          reporting_revision_binding: {
            reporting_revision_id: revision.reporting_revision_id,
            revision_content_sha256: revision.wireRevision.revision_content_sha256,
            row_count: revision.binding.rowCount,
          },
          ...(revisionRows ? { reporting_rows: revisionRows } : {}),
          adjustments: revisionAdjustments.map(value => value.wireAdjustment),
          ...(consumerId ? { consumer_statuses: (page.consumerStatuses ?? []).map(wireConsumerStatus) } : {}),
          materializations: (page.materializations ?? []).filter(
            value => value.reporting_revision_id === revision.reporting_revision_id
          ),
          receipts: (page.receipts ?? []).filter(
            value => value.reporting_revision_id === revision.reporting_revision_id
          ),
          // RC3 `revision_adjustments`: "every adjustment_receipt, when
          // supported, MUST name one of those adjustments. No unrelated status
          // or correction may appear." Emitting the page's whole adjustment
          // receipt set let a read of R1 return a receipt for an adjustment on
          // R2 while `adjustments` was empty.
          adjustment_receipts: revisionAdjustmentReceipts,
          errors: [],
          pagination: {
            has_more: page.hasMore,
            total_count: page.totalCount,
            ...(page.nextCursor ? { cursor: page.nextCursor } : {}),
          },
        } as never;
      }

      if (view === 'periods') {
        const pageIds = new Set(page.obligations.map(value => value.reporting_obligation_id));
        const pageProjected = selected.filter(value => pageIds.has(value.obligation.reporting_obligation_id));
        const selectedPageIds = new Set(selected.map(value => value.obligation.reporting_obligation_id));
        const scopedAdjustments = visibleAdjustments.filter(value =>
          selectedPageIds.has(value.reporting_obligation_id)
        );
        const scopedAdjustmentIds = new Set(scopedAdjustments.map(value => value.reporting_adjustment_id));
        const scopedAdjustmentReceipts = (page.adjustmentReceipts ?? []).filter(value =>
          scopedAdjustmentIds.has(value.reporting_adjustment_id)
        );
        const receiptAdjustmentIds = new Set(scopedAdjustmentReceipts.map(value => value.reporting_adjustment_id));
        const pageAdjustments = scopedAdjustments.filter(
          value =>
            pageAdjustmentIds.has(value.reporting_adjustment_id) ||
            receiptAdjustmentIds.has(value.reporting_adjustment_id)
        );
        return {
          ...base,
          view: 'periods',
          changes_checkpoint: page.snapshot.changesCheckpoint,
          scope: publicScope(query, page.snapshot.configurations, page.snapshot.ledgerAsOf, ledgerCoverage),
          ...(!ledgerCoverage.complete
            ? { issues: [wireIssue(historyUnavailableIssue(query, page.snapshot.ledgerAsOf))] }
            : {}),
          periods: pageProjected.map(value =>
            wireObligation(
              value.obligation,
              value.revisions.length,
              value.adjustments.length,
              value.projection,
              value.currentConsumerStatus,
              consumerId ? value.consumerStatusProjection.length : undefined,
              value.managed,
              emitsOfferingId
            )
          ),
          revisions: page.revisions
            .filter(
              value =>
                selectedPageIds.has(value.reporting_obligation_id) &&
                (!query.finality || query.finality.includes(value.finality))
            )
            .map(value => value.wireRevision),
          adjustments: pageAdjustments.map(value => value.wireAdjustment),
          ...(consumerId ? { consumer_statuses: (page.consumerStatuses ?? []).map(wireConsumerStatus) } : {}),
          // Same scoping rule as the revision view: a receipt may only appear
          // beside the correction or revision it names.
          adjustment_receipts: scopedAdjustmentReceipts,
          // Managed evidence names a revision, so the finality filter that
          // scopes `revisions` scopes these too — otherwise the response
          // carries public references to a revision it does not contain.
          materializations: (page.materializations ?? []).filter(
            value =>
              selectedPageIds.has(value.reporting_obligation_id) && visibleRevisionIds.has(value.reporting_revision_id)
          ),
          receipts: (page.receipts ?? []).filter(
            value =>
              selectedPageIds.has(value.reporting_obligation_id) && visibleRevisionIds.has(value.reporting_revision_id)
          ),
          pagination: {
            has_more: page.hasMore,
            total_count: page.totalCount,
            ...(page.nextCursor ? { cursor: page.nextCursor } : {}),
          },
        } as never;
      }

      const healthValues = selected.map(value => value.projection.health);
      const issues = selected.flatMap(value => value.projection.issues);
      if (!ledgerCoverage.complete) issues.push(historyUnavailableIssue(query, page.snapshot.ledgerAsOf));
      const summaryHealth = aggregateReportingHealthV1(healthValues, {
        closed: reportingLedgerScopeClosed(
          query,
          page.snapshot.ledgerAsOf,
          reportingLedgerCoverageClosedV1(ledgerCoverage)
        ),
        coverageComplete: ledgerCoverage.complete,
      });
      return {
        ...base,
        view: 'summary',
        scope: publicScope(query, page.snapshot.configurations, page.snapshot.ledgerAsOf, ledgerCoverage),
        health: summaryHealth,
        coverage: aggregateReportingCoverageV1(
          selected.map(value => value.obligation.coverage),
          page.snapshot.ledgerAsOf
        ),
        data_through: aggregateDataThrough(selected),
        ...nextExpectedAt(summaryHealth, selected, query, page.snapshot.configurations, page.snapshot.ledgerAsOf),
        obligation_counts: counts(
          healthValues,
          // Required whenever the seller advertises consumer_status_task, which
          // in this handler is exactly when a consumer principal is resolved.
          // It overlaps the health counts rather than partitioning them.
          consumerId !== undefined ? selected.filter(value => value.consumerStatusPending).length : undefined
        ),
        issues: wireSummaryIssues(issues),
      } as never;
    } catch (error) {
      if (isReportingLedgerErrorNamed(error, 'ReportingLedgerIssueIntegrityError')) return operationalUnavailable(view);
      throw error;
    } finally {
      releaseReadSlot();
    }
  };
  return withReportingResponseVersion('get_reporting_status', handler);
}

/**
 * Largest revision whose rows the `get_reporting_status` `revision` view
 * returns inline. Larger revisions omit `reporting_rows` there; callers page
 * them through the exact `get_media_buy_delivery` read.
 */
export const REPORTING_STATUS_REVISION_VIEW_MAX_ROWS = 10_000;

interface ReportingPageBounds {
  readonly minimum: number;
  readonly maximum: number;
  readonly default: number;
}

let pageBounds: ReportingPageBounds | undefined;

/**
 * The page-size bounds AdCP defines for `pagination.max_results`, read from the pinned release's
 * `core/pagination-request.json` rather than written here, so a schema change carries through.
 */
function reportingPageBounds(): ReportingPageBounds {
  if (pageBounds) return pageBounds;
  const document = getSchemaDocumentByRef('core/pagination-request.json');
  const field = (document?.schema.properties as Record<string, Record<string, unknown>> | undefined)?.max_results;
  const { minimum, maximum, default: initial } = field ?? {};
  if (
    !Number.isSafeInteger(minimum) ||
    !Number.isSafeInteger(maximum) ||
    !Number.isSafeInteger(initial) ||
    (minimum as number) < 1 ||
    (maximum as number) < (minimum as number) ||
    (initial as number) < (minimum as number) ||
    (initial as number) > (maximum as number)
  ) {
    throw new Error('The AdCP pagination-request schema does not define bounds for max_results');
  }
  pageBounds = Object.freeze({
    minimum: minimum as number,
    maximum: maximum as number,
    default: initial as number,
  });
  return pageBounds;
}

/**
 * `pagination` as AdCP defines it: an object whose `max_results` is an integer within the schema's bounds
 * (the schema's default when absent) and whose `cursor` is a string. Anything else is an `INVALID_REQUEST`, the
 * code the framework's request validation gives any other schema-invalid field (#3674), so the same request behaves
 * the same on every seller whether or not that validation runs. (`pagination.limit` is not an AdCP field.)
 */
function reportingPagination(value: unknown): { pageSize: number; pagination: Record<string, unknown> } {
  const bounds = reportingPageBounds();
  if (value !== undefined && !isRecord(value)) {
    throw new AdcpError('INVALID_REQUEST', { message: 'pagination must be an object', field: 'pagination' });
  }
  const pagination = value ?? {};
  if (pagination.cursor !== undefined && typeof pagination.cursor !== 'string') {
    throw new AdcpError('INVALID_REQUEST', {
      message: 'pagination.cursor must be a string',
      field: 'pagination.cursor',
    });
  }
  const size = pagination.max_results;
  if (size === undefined) return { pageSize: bounds.default, pagination };
  if (typeof size !== 'number' || !Number.isInteger(size) || size < bounds.minimum || size > bounds.maximum) {
    throw new AdcpError('INVALID_REQUEST', {
      message: `pagination.max_results must be an integer from ${bounds.minimum} to ${bounds.maximum}`,
      field: 'pagination.max_results',
      suggestion: `Send an integer from ${bounds.minimum} to ${bounds.maximum}, or omit it for the default of ${bounds.default}.`,
    });
  }
  return { pageSize: size, pagination };
}

/**
 * Nondisclosing not-found for exact revision reads. Unknown, unauthorized,
 * expired and compacted revisions, and an unusable pagination cursor, all
 * return this identical error so a response never reveals whether a revision
 * exists for another account. It is correctable/terminal, never transient: the
 * reference will not start resolving by retrying.
 */
function reportingRevisionNotFound(): AdcpError {
  return new AdcpError('REFERENCE_NOT_FOUND', {
    message: 'Reporting revision is unavailable',
    field: 'reporting_revision_id',
  });
}

/** The SDK ledger holds no revision of this id for the resolved account. */
const SDK_REVISION_NOT_OWNED = Symbol('sdk-revision-not-owned');

/**
 * Exact revision reader for createAdcpServer's getMediaBuyDelivery slot.
 *
 * With `legacyRevisionReader`, a revision the SDK ledger does not hold for the
 * resolved account is offered to that reader (see
 * {@link ReportingLegacyRevisionReaderV1}). The SDK always answers first, and
 * only that one not-found case falls through.
 */
export function createReportingDeliveryHandler(
  store: ReportingLedgerStore,
  options: CreateReportingDeliveryHandlerOptionsV1 = {}
): ReportingDeliveryHandlerV1 {
  const legacyRevisionReader = options.legacyRevisionReader;
  if (legacyRevisionReader !== undefined && typeof legacyRevisionReader !== 'function') {
    throw new TypeError('legacyRevisionReader must be a function');
  }
  // Fail at wiring time, not on the first read, if the pinned release defines no usable page-size bounds.
  reportingPageBounds();
  const activeReadsByAccount = new Map<string, number>();
  const readFromSdkLedger = async (
    request: Parameters<ReportingDeliveryHandlerV1>[0],
    context: Parameters<ReportingDeliveryHandlerV1>[1]
  ): Promise<Awaited<ReturnType<ReportingDeliveryHandlerV1>> | typeof SDK_REVISION_NOT_OWNED> => {
    const accountId = resolvedAccountId(context.account);
    let releaseReadSlot: () => void;
    try {
      releaseReadSlot = acquireAccountReadSlot(activeReadsByAccount, accountId, 16, 256);
    } catch (error) {
      if (error instanceof ReportingReadCapacityError) {
        throw new AdcpError('SERVICE_UNAVAILABLE', {
          message: 'Reporting delivery read capacity is temporarily exhausted',
        });
      }
      throw error;
    }
    try {
      const raw = request as unknown as Record<string, unknown>;
      if (typeof raw.reporting_revision_id !== 'string' || !raw.reporting_revision_id) {
        throw new AdcpError('VALIDATION_ERROR', {
          message: 'Ledger delivery reads require reporting_revision_id',
          field: 'reporting_revision_id',
        });
      }
      // Refuse schema-invalid pagination before reading anything, whichever ledger would have answered.
      const { pageSize: maxResults, pagination } = reportingPagination(raw.pagination);
      const revision = await getRevisionMetadataFromStore(store, raw.reporting_revision_id, accountId);
      if (!revision) return SDK_REVISION_NOT_OWNED;
      const obligation = await store.getObligation(revision.reporting_obligation_id);
      if (!obligation || obligation.account.account_id !== accountId) return SDK_REVISION_NOT_OWNED;
      // Another principal's subscription revision reads exactly like an unknown one, and is never
      // offered to the legacy reader: the SDK owns this id.
      if (
        obligation.subscription &&
        !reportingLedgerSubscriptionVisibleV1(
          obligation,
          await resolveReportingSubscriptionPrincipalV1(options.resolveSubscriptionPrincipal, context)
        )
      ) {
        throw reportingRevisionNotFound();
      }
      const totalCount = revision.binding.rowCount;
      let offset = 0;
      if (typeof pagination.cursor === 'string') {
        try {
          const cursor = JSON.parse(Buffer.from(pagination.cursor, 'base64url').toString('utf8')) as {
            revisionId?: unknown;
            offset?: unknown;
          };
          if (
            cursor.revisionId !== revision.reporting_revision_id ||
            typeof cursor.offset !== 'number' ||
            !Number.isSafeInteger(cursor.offset) ||
            cursor.offset < 0 ||
            cursor.offset >= totalCount
          ) {
            throw new Error('invalid');
          }
          offset = cursor.offset;
        } catch {
          throw reportingRevisionNotFound();
        }
      }
      let reportingRows: Record<string, unknown>[] = [];
      if (totalCount > 0) {
        let page;
        try {
          page = await readRevisionRowsFromStore(store, {
            reporting_revision_id: revision.reporting_revision_id,
            account_id: accountId,
            offset,
            limit: maxResults,
            ...(context.signal ? { signal: context.signal } : {}),
          });
        } catch (error) {
          // Expired rows read exactly like an unknown revision. Missing or
          // corrupt rows inside the retention window are never reported as
          // absent and never released unverified.
          if (isReportingRowStoreError(error)) {
            if (error.code === 'ROWS_EXPIRED') throw reportingRevisionNotFound();
            throw new AdcpError('SERVICE_UNAVAILABLE', {
              message: 'Reporting revision rows are temporarily unavailable',
            });
          }
          throw error;
        }
        // The revision vanished between the metadata read and the row read:
        // it is gone, which reads like any other unknown revision.
        if (!page) throw reportingRevisionNotFound();
        // A retained revision whose stored rows disagree with its committed
        // binding is an integrity failure, never not-found and never released.
        if (page.total !== totalCount) {
          throw new AdcpError('SERVICE_UNAVAILABLE', {
            message: 'Reporting revision rows are temporarily unavailable',
          });
        }
        reportingRows = page.rows;
      }
      const nextOffset = offset + reportingRows.length;
      const hasMore = nextOffset < totalCount;
      return {
        reporting_period: { start: obligation.period.start, end: obligation.period.end },
        media_buy_deliveries: [],
        reporting_rows: reportingRows,
        notification_type:
          revision.finality === 'official' ? 'final' : revision.revisionNumber > 1 ? 'adjusted' : 'scheduled',
        partial_data: false,
        unavailable_count: 0,
        sequence_number: revision.revisionNumber,
        reporting_revision_binding: {
          reporting_revision_id: revision.reporting_revision_id,
          content_sha256: revision.wireRevision.revision_content_sha256,
          row_count: revision.binding.rowCount,
          control_totals: revision.wireRevision.control_totals,
        },
        reporting_revision: revision.wireRevision,
        currency: obligation.sourceSettings.currency,
        errors: [],
        pagination: {
          has_more: hasMore,
          total_count: totalCount,
          ...(hasMore
            ? {
                cursor: Buffer.from(
                  JSON.stringify({ revisionId: revision.reporting_revision_id, offset: nextOffset }),
                  'utf8'
                ).toString('base64url'),
              }
            : {}),
        },
      } as never;
    } finally {
      releaseReadSlot();
    }
  };
  return async (request, context) => {
    const result = await readFromSdkLedger(request, context);
    if (result !== SDK_REVISION_NOT_OWNED) return result;
    // The SDK read slot is released: a slow legacy reader must not starve SDK
    // reads for the account. The adopter bounds its own reader's concurrency.
    if (!legacyRevisionReader) throw reportingRevisionNotFound();
    const legacy = await legacyRevisionReader(request, context);
    if (legacy === null || legacy === undefined) throw reportingRevisionNotFound();
    return legacy;
  };
}

function resolvedAccountId(account: unknown): string {
  const resolved = isRecord(account) ? account : {};
  const accountId =
    typeof resolved.id === 'string'
      ? resolved.id
      : typeof resolved.account_id === 'string'
        ? resolved.account_id
        : undefined;
  if (!accountId) throw new Error('Reporting reads require a resolved account');
  return accountId;
}

function wireObligation(
  obligation: ReportingLedgerObligationV1,
  revisionCount: number,
  adjustmentCount: number,
  projection: ReturnType<typeof projectReportingObligationHealthV1>,
  currentConsumerStatus?: ReportingLedgerConsumerStatementV1,
  consumerStatusCount?: number,
  managed?: ReturnType<typeof projectManagedDelivery>,
  emitsOfferingId = false
) {
  return {
    reporting_obligation_id: obligation.reporting_obligation_id,
    delivery_config_id: obligation.delivery_config_id,
    delivery_config_version: obligation.delivery_config_version,
    report_definition_id: obligation.report_definition_id,
    // AdCP 3.3: a subscription obligation names the offering it resolved to, which is
    // authoritative for its timing. Account obligations keep their pre-3.3 shape.
    ...(emitsOfferingId && obligation.subscription ? { offering_id: obligation.offeringId } : {}),
    // adcp#8617: a billing cutover stub period says so.
    ...(emitsOfferingId && obligation.stub === true ? { stub: true } : {}),
    feed_purpose: obligation.feedPurpose,
    reporting_profile: obligation.contract.reportingProfile,
    account_id: obligation.account.account_id,
    media_buy_ids: obligation.mediaBuyIds,
    scope_resolved_at: obligation.scopeResolvedAt,
    coverage: wireCoverage(obligation.coverage),
    period: {
      start: obligation.period.start,
      end: obligation.period.end,
      source_timezone: obligation.period.sourceTimezone,
    },
    expected_at: obligation.expectedAt,
    schedule: wireSchedule(obligation),
    required_finality: obligation.requiredFinality,
    reconciliation_mode: managed?.binding.reconciliation_mode ?? 'delivery_only',
    reconciliation_status: managed?.reconciliationStatus ?? 'not_required',
    health: projection.health,
    production_status: projection.productionStatus,
    revision_count: revisionCount,
    adjustment_count: adjustmentCount,
    ...(managed
      ? {
          destination_ref: managed.binding.destination_ref,
          materialization_count: managed.materializationCount,
          successful_materialization_count: managed.successfulMaterializationCount,
          ...(managed.resourceRetainedUntil ? { resource_retained_until: managed.resourceRetainedUntil } : {}),
          ...(managed.binding.reconciliation_mode === 'consumer_receipt'
            ? {
                receipt_count: managed.receiptCount,
                accepted_receipt_count: managed.acceptedReceiptCount,
                adjustment_receipt_count: managed.adjustmentReceiptCount,
                accepted_adjustment_receipt_count: managed.acceptedAdjustmentReceiptCount,
                pending_adjustment_count: managed.pendingAdjustmentReceiptCount,
              }
            : {}),
        }
      : {}),
    ...(consumerStatusCount !== undefined
      ? {
          consumer_status_count: consumerStatusCount,
          ...(currentConsumerStatus ? { current_consumer_status_id: currentConsumerStatus.reporting_status_id } : {}),
        }
      : {}),
    issues: projection.issues.map(wireIssue),
  };
}

export interface ProjectManagedDeliveryInputV1 {
  obligation: ReportingLedgerObligationV1;
  binding?: ReportingManagedDeliveryBindingV1;
  revisions: ReportingLedgerRevisionSnapshotV1[];
  adjustments: ReportingLedgerAdjustmentSnapshotV1[];
  materializations: ReportingMaterialization[];
  materializationHistory: ReportingMaterialization[];
  receipts: ReportingReceipt[];
  adjustmentReceipts: ReportingAdjustmentReceipt[];
  base: ReturnType<typeof projectReportingObligationHealthV1>;
  ledgerAsOf: string;
  /**
   * Subjects whose accepted receipt body has aged out of retention.
   *
   * An accepted leaf is terminal, so the acceptance keeps counting after the
   * body is gone — otherwise letting evidence expire silently reopens a
   * settled subject and the obligation degrades on its own.
   */
  tombstonedAcceptedSubjects?: ReadonlyArray<{
    kind: 'revision' | 'adjustment';
    subjectId: string;
    consumerId?: string;
  }>;
  /**
   * Revisions whose successful materialization row has been pruned.
   *
   * `deliveredEver` is read from history, and pruning removes that history,
   * so without this a delivered revision reads as never delivered and an
   * accepted subject is dragged back to `pending`.
   */
  tombstonedDeliveredRevisionIds?: readonly string[];
}

/** Project Managed Delivery state without positional array arguments that can be accidentally transposed. */
export function projectManagedDelivery(input: ProjectManagedDeliveryInputV1) {
  const {
    obligation,
    binding,
    revisions,
    adjustments,
    materializations,
    materializationHistory,
    receipts,
    adjustmentReceipts,
    base,
    ledgerAsOf,
    tombstonedAcceptedSubjects = [],
    tombstonedDeliveredRevisionIds = [],
  } = input;
  if (!binding) return undefined;
  const supersededRevisionIds = new Set(
    revisions.map(value => value.supersedes_reporting_revision_id).filter((value): value is string => Boolean(value))
  );
  const requiredRevision = revisions
    .filter(value => !supersededRevisionIds.has(value.reporting_revision_id))
    .filter(value => obligation.requiredFinality !== 'official' || value.finality === 'official')
    .sort((left, right) => left.revisionNumber - right.revisionNumber)
    .at(-1);
  const successful = materializations.filter(
    value =>
      value.reporting_revision_id === requiredRevision?.reporting_revision_id &&
      (value.status === 'available' || value.status === 'delivered') &&
      value.resource !== undefined &&
      value.verification !== undefined
  );
  const readable = successful.filter(
    value => value.resource && compareReportingInstants(value.resource.expires_at, ledgerAsOf) > 0
  );
  const failed = materializations.filter(value => value.status === 'failed');
  let projection = base;
  if (requiredRevision && !readable.length) {
    const afterExpected = compareReportingInstants(ledgerAsOf, obligation.expectedAt) >= 0;
    // At the deadline, not after it. Core escalates on `now >= recoveryDeadline`,
    // so a strict comparison here left the managed issue `delayed` and
    // `wait_for_retry` at the exact instant the Core projection called the
    // same obligation `action_required`.
    const afterRecovery = compareReportingInstants(ledgerAsOf, obligation.recoveryDeadlineAt) >= 0;
    const issue: ReportingLedgerIssueV1 = {
      issueId: `reporting-issue.managed-delivery.${obligation.reporting_obligation_id}`,
      reporting_obligation_id: obligation.reporting_obligation_id,
      code: failed.length ? 'DELIVERY_FAILED' : successful.length ? 'RESOURCE_EXPIRED' : 'REPORT_OVERDUE',
      severity: afterRecovery ? 'action_required' : 'delayed',
      responsibleParty: 'seller',
      recommendedAction: afterRecovery ? 'contact_seller' : 'wait_for_retry',
      openedAt: successful[0]?.resource?.expires_at ?? failed[0]?.failed_at ?? obligation.expectedAt,
      observedAt: ledgerAsOf,
    };
    projection = {
      ...base,
      // Managed delivery is an independent degradation source, exactly like the
      // consumer-status mismatch composed at the call sites. Overwriting
      // `base.health` let an installed managed table suppress Core degradation:
      // an obligation with incomplete coverage (`action_required`) read before
      // its `expectedAt` came back `waiting` while still carrying the
      // action_required issue, which both contradicts itself and makes the
      // period unreachable under every `health` filter.
      health: moreSevereReportingHealthV1(
        base.health,
        afterExpected ? (afterRecovery ? 'action_required' : 'delayed') : 'waiting'
      ),
      satisfied: false,
      issues: afterExpected ? uniqueIssues([...base.issues, issue]) : base.issues,
    };
  }

  const relevantReceipts = requiredRevision
    ? receipts.filter(value => value.reporting_revision_id === requiredRevision.reporting_revision_id)
    : [];
  // What the response actually emits for this obligation: every revision's
  // receipts, not only the currently required one.
  const obligationReceipts = receipts.filter(
    value => value.reporting_obligation_id === obligation.reporting_obligation_id
  );
  const obligationAdjustmentReceipts = adjustmentReceipts.filter(value =>
    adjustments.some(adjustment => adjustment.reporting_adjustment_id === value.reporting_adjustment_id)
  );
  const revisionLeaf = currentReceiptLeaf(relevantReceipts);
  const adjustmentLeaves = adjustments.map(adjustment =>
    currentAdjustmentReceiptLeaf(
      adjustmentReceipts.filter(value => value.reporting_adjustment_id === adjustment.reporting_adjustment_id)
    )
  );
  // Hoisted: the reconciliation verdict and the counters below must agree
  // about which conclusions survived their evidence.
  const revisionAcceptedByTombstone =
    requiredRevision !== undefined &&
    tombstonedAcceptedSubjects.some(
      value => value.kind === 'revision' && value.subjectId === requiredRevision.reporting_revision_id
    );
  const tombstonedAdjustmentIds = new Set(
    adjustments
      .map(adjustment => adjustment.reporting_adjustment_id)
      .filter(id => tombstonedAcceptedSubjects.some(value => value.kind === 'adjustment' && value.subjectId === id))
  );
  let reconciliationStatus: 'not_required' | 'pending' | 'accepted' | 'rejected' = 'not_required';
  if (binding.reconciliation_mode === 'consumer_receipt' && requiredRevision) {
    // A tombstoned acceptance is the later, terminal word on its subject. A
    // rejection it superseded can become the live leaf again once the
    // acceptance body is pruned — nothing live supersedes it any more — and
    // reading that as the verdict reopened a settled subject, which the write
    // path then refused to repair because the tombstone says terminal. The
    // conclusion outranks the predecessor it replaced.
    const rejectedAdjustment = adjustments.some(
      (adjustment, index) =>
        adjustmentLeaves[index]?.status === 'rejected' &&
        !tombstonedAdjustmentIds.has(adjustment.reporting_adjustment_id)
    );
    // A receipt is durable consumer evidence about a materialization that was
    // once verified, so the delivery that made it possible must be read from
    // the full history rather than the authorization-filtered projection.
    // Destination revocation rewrites live `available`/`delivered` rows to
    // `failed`, which used to erase the receipt state: an already rejected
    // revision reverted to `pending` while keeping only its `RECEIPT_REJECTED`
    // issue, and an accepted one reverted to `pending` next to
    // `accepted_receipt_count: 1`. RC3 requires a `pending` obligation to carry
    // a `RECEIPT_REQUIRED`/`ADJUSTMENT_RECEIPT_REQUIRED` issue, so the first
    // shape was schema-invalid on the wire. Settle the receipt verdict first,
    // and only then fall back to "no delivery has been verified yet".
    const deliveredEver =
      tombstonedDeliveredRevisionIds.includes(requiredRevision.reporting_revision_id) ||
      materializationHistory.some(
        value =>
          value.reporting_revision_id === requiredRevision.reporting_revision_id &&
          (value.status === 'available' || value.status === 'delivered') &&
          value.resource !== undefined &&
          value.verification !== undefined
      );
    const missingAdjustmentAfterTombstones = adjustments.some(
      (adjustment, index) =>
        adjustmentLeaves[index] === undefined && !tombstonedAdjustmentIds.has(adjustment.reporting_adjustment_id)
    );
    const revisionAccepted = revisionLeaf?.status === 'accepted' || revisionAcceptedByTombstone;
    const revisionRejectedNow = revisionLeaf?.status === 'rejected' && !revisionAcceptedByTombstone;
    if (revisionRejectedNow || rejectedAdjustment) reconciliationStatus = 'rejected';
    else if (!deliveredEver) reconciliationStatus = 'pending';
    else if (!revisionAccepted || missingAdjustmentAfterTombstones) reconciliationStatus = 'pending';
    else reconciliationStatus = 'accepted';
    if (reconciliationStatus !== 'accepted') {
      const code = revisionRejectedNow
        ? 'RECEIPT_REJECTED'
        : rejectedAdjustment
          ? 'ADJUSTMENT_RECEIPT_REJECTED'
          : !revisionAccepted
            ? 'RECEIPT_REQUIRED'
            : 'ADJUSTMENT_RECEIPT_REQUIRED';
      const sellerAction = code === 'RECEIPT_REJECTED' || code === 'ADJUSTMENT_RECEIPT_REJECTED';
      const issue: ReportingLedgerIssueV1 = {
        issueId: `reporting-issue.${code.toLowerCase().replaceAll('_', '-')}.${obligation.reporting_obligation_id}`,
        reporting_obligation_id: obligation.reporting_obligation_id,
        code,
        severity: 'action_required',
        responsibleParty: sellerAction ? 'seller' : 'buyer',
        recommendedAction: sellerAction ? 'contact_seller' : 'contact_buyer',
        openedAt:
          revisionLeaf?.received_at ??
          adjustmentLeaves.find(value => value?.status === 'rejected')?.received_at ??
          successful[0]?.ready_at ??
          obligation.expectedAt,
        observedAt: ledgerAsOf,
      };
      projection = {
        ...projection,
        health: 'action_required',
        satisfied: false,
        issues: uniqueIssues([...projection.issues, issue]),
      };
    }
  }

  return {
    binding,
    projection,
    reconciliationStatus,
    materializationCount: materializationHistory.length,
    successfulMaterializationCount: materializationHistory.filter(
      value => value.status === 'available' || value.status === 'delivered'
    ).length,
    resourceRetainedUntil: readable
      .map(value => value.resource!.expires_at)
      .sort(compareReportingInstants)
      .at(-1),
    // Tombstones move the counters as well as the verdict. RC3 requires a
    // `consumer_receipt` obligation that reads healthy or complete to report
    // at least one receipt, at least one accepted receipt, and zero pending
    // adjustments — so counting only live rows emitted a schema-invalid
    // `complete` with `receipt_count: 0` the moment an acceptance was pruned,
    // and left a tombstoned adjustment counted as still pending.
    // Counters describe exactly the records this response emits, nothing
    // more and nothing less. Counting only the required revision's receipts
    // undercounted a superseded revision's receipts, which the periods view
    // does emit; adding tombstones overcounted records that no longer exist.
    // Either way a buyer recomputing the association reports
    // ASSOCIATED_HISTORY_INCOMPLETE. Tombstones keep their real job — they
    // stop a settled subject reopening on the write path — and retention now
    // refuses to prune a receipt whose resource is still readable, so a
    // period can never read complete with nothing to show for it.
    receiptCount: obligationReceipts.length,
    acceptedReceiptCount: obligationReceipts.filter(value => value.status === 'accepted').length,
    adjustmentReceiptCount: obligationAdjustmentReceipts.length,
    acceptedAdjustmentReceiptCount: obligationAdjustmentReceipts.filter(value => value.status === 'accepted').length,
    pendingAdjustmentReceiptCount: adjustments.filter(
      (adjustment, index) =>
        adjustmentLeaves[index]?.status !== 'accepted' &&
        !tombstonedAdjustmentIds.has(adjustment.reporting_adjustment_id)
    ).length,
  };
}

function currentReceiptLeaf(receipts: ReportingReceipt[]): ReportingReceipt | undefined {
  const superseded = new Set(
    receipts.map(value => value.supersedes_reporting_receipt_id).filter((value): value is string => Boolean(value))
  );
  return receipts.find(value => !superseded.has(value.reporting_receipt_id));
}

function currentAdjustmentReceiptLeaf(receipts: ReportingAdjustmentReceipt[]): ReportingAdjustmentReceipt | undefined {
  const superseded = new Set(
    receipts.map(value => value.supersedes_reporting_receipt_id).filter((value): value is string => Boolean(value))
  );
  return receipts.find(value => !superseded.has(value.reporting_receipt_id));
}

/** Combines independent seller/consumer degradation without allowing one to hide the other. */
export function moreSevereReportingHealthV1(left: ReportingHealthV1, right: ReportingHealthV1): ReportingHealthV1 {
  const severity: Record<ReportingHealthV1, number> = {
    complete: 0,
    healthy: 0,
    waiting: 1,
    delayed: 2,
    action_required: 3,
  };
  return severity[left] >= severity[right] ? left : right;
}

function appendRecord<T>(records: Map<string, T[]>, key: string, value: T): void {
  const values = records.get(key);
  if (values) values.push(value);
  else records.set(key, [value]);
}

function recordsBy<T, V>(
  records: readonly T[],
  keyFor: (record: T) => string,
  valueFor: (record: T) => V
): Map<string, V[]> {
  const indexed = new Map<string, V[]>();
  for (const record of records) appendRecord(indexed, keyFor(record), valueFor(record));
  return indexed;
}

function recordsByReportingObligation<T extends { reporting_obligation_id: string }>(
  records: readonly T[]
): Map<string, T[]> {
  return recordsBy(
    records,
    value => value.reporting_obligation_id,
    value => value
  );
}

function firstRecordBy<T>(records: readonly T[], keyFor: (record: T) => string): Map<string, T> {
  const indexed = new Map<string, T>();
  for (const record of records) {
    const key = keyFor(record);
    if (!indexed.has(key)) indexed.set(key, record);
  }
  return indexed;
}

function consumerStatusPeriodKey(
  deliveryConfigId: string,
  deliveryConfigVersion: number,
  reportDefinitionId: string,
  periodStart: string,
  periodEnd: string,
  sourceTimezone: string
): string {
  return canonicalJsonV1([
    deliveryConfigId,
    deliveryConfigVersion,
    reportDefinitionId,
    canonicalReportingInstant(periodStart),
    canonicalReportingInstant(periodEnd),
    sourceTimezone,
  ]);
}

function consumerStatusPeriodKeyForObligation(obligation: ReportingLedgerObligationV1): string {
  return consumerStatusPeriodKey(
    obligation.delivery_config_id,
    obligation.delivery_config_version,
    obligation.report_definition_id,
    obligation.period.start,
    obligation.period.end,
    obligation.period.sourceTimezone
  );
}

function recordsByConsumerStatusPeriod(
  records: readonly ReportingLedgerConsumerStatementV1[]
): Map<string, ReportingLedgerConsumerStatementV1[]> {
  return recordsBy(
    records,
    value =>
      consumerStatusPeriodKey(
        value.delivery_config_id,
        value.delivery_config_version,
        value.report_definition_id,
        value.period.start,
        value.period.end,
        value.period.source_timezone
      ),
    value => value
  );
}

function currentStatusLeaf(
  statuses: ReportingLedgerConsumerStatementV1[]
): ReportingLedgerConsumerStatementV1 | undefined {
  const superseded = new Set(
    statuses.map(value => value.supersedes_reporting_status_id).filter((value): value is string => Boolean(value))
  );
  return statuses.find(value => !superseded.has(value.reporting_status_id));
}

function wireConsumerStatus(status: ReportingLedgerConsumerStatementV1) {
  const { consumerId: _consumerId, account_id: _accountId, ...wire } = status;
  return wire;
}

export class ReportingReadCapacityError extends Error {}

export function acquireAccountReadSlot(
  active: Map<string, number>,
  accountId: string,
  perAccountLimit = 16,
  globalLimit = 256
): () => void {
  const current = active.get(accountId) ?? 0;
  const global = [...active.values()].reduce((sum, value) => sum + value, 0);
  if (current >= perAccountLimit || global >= globalLimit) throw new ReportingReadCapacityError();
  active.set(accountId, current + 1);
  return () => {
    const remaining = (active.get(accountId) ?? 1) - 1;
    if (remaining > 0) active.set(accountId, remaining);
    else active.delete(accountId);
  };
}

function wireCoverage(coverage: ReportingLedgerCoverageV1) {
  return {
    status: coverage.status,
    evaluated_at: coverage.evaluatedAt,
    media_buy_ids: coverage.mediaBuyIds,
    fully_covered_media_buy_ids: coverage.fullyCoveredMediaBuyIds,
    partially_covered_media_buy_ids: coverage.partiallyCoveredMediaBuyIds,
    unsupported_media_buy_ids: coverage.unsupportedMediaBuyIds,
    unknown_media_buy_ids: coverage.unknownMediaBuyIds,
    package_ids: coverage.packageIds ?? [],
    covered_package_ids: coverage.coveredPackageIds ?? [],
    unsupported_package_ids: coverage.unsupportedPackageIds ?? [],
    unknown_package_ids: coverage.unknownPackageIds ?? [],
    limitations: [],
  };
}

function wireIssue(issue: ReportingLedgerIssueV1) {
  return {
    issue_id: issue.issueId,
    code: issue.code,
    severity: issue.severity,
    responsible_party: issue.responsibleParty,
    recommended_action: issue.recommendedAction,
    opened_at: issue.openedAt,
    // Omission means `open`, so only emit a state a store actually set. A
    // retired issue is removed from the projection rather than published at
    // `resolved` / `waived`, which keeps "nonempty issues[] means degraded"
    // true for readers.
    ...(issue.issueState === 'open' || issue.issueState === 'acknowledged' ? { issue_state: issue.issueState } : {}),
    ...(issue.externalRef ? { external_ref: issue.externalRef } : {}),
    ...(issue.reporting_status_id ? { reporting_status_id: issue.reporting_status_id } : {}),
    ...(issue.reporting_revision_id ? { reporting_revision_id: issue.reporting_revision_id } : {}),
    ...(issue.reporting_obligation_id === 'scope' ? {} : { reporting_obligation_id: issue.reporting_obligation_id }),
  };
}

function wireSummaryIssues(issues: ReportingLedgerIssueV1[]) {
  return [...issues]
    .sort(
      (left, right) =>
        REPORTING_STATUS_ISSUE_SEVERITY_PRIORITY[left.severity] -
          REPORTING_STATUS_ISSUE_SEVERITY_PRIORITY[right.severity] ||
        compareReportingInstants(right.openedAt, left.openedAt) ||
        left.issueId.localeCompare(right.issueId)
    )
    .slice(0, REPORTING_STATUS_ISSUE_LIMIT)
    .map(wireIssue);
}

export function aggregateReportingCoverageV1(values: ReportingLedgerCoverageV1[], asOf: string) {
  if (values.length === 0) {
    return wireCoverage({
      status: 'full',
      evaluatedAt: asOf,
      mediaBuyIds: [],
      fullyCoveredMediaBuyIds: [],
      partiallyCoveredMediaBuyIds: [],
      unsupportedMediaBuyIds: [],
      unknownMediaBuyIds: [],
    });
  }
  const ids = [...new Set(values.flatMap(value => value.mediaBuyIds))].sort();
  const fullCandidates = new Set(values.flatMap(value => value.fullyCoveredMediaBuyIds));
  const partialCandidates = new Set(values.flatMap(value => value.partiallyCoveredMediaBuyIds));
  const unsupportedCandidates = new Set(values.flatMap(value => value.unsupportedMediaBuyIds));
  const unknownCandidates = new Set(values.flatMap(value => value.unknownMediaBuyIds));
  const isCovered = (id: string) => fullCandidates.has(id) || partialCandidates.has(id);
  const isUncovered = (id: string) =>
    partialCandidates.has(id) || unsupportedCandidates.has(id) || unknownCandidates.has(id);
  const partial = ids.filter(id => isCovered(id) && isUncovered(id));
  const full = ids.filter(id => isCovered(id) && !isUncovered(id));
  const unknown = ids.filter(id => !isCovered(id) && unknownCandidates.has(id));
  const unsupported = ids.filter(id => !isCovered(id) && !unknownCandidates.has(id) && unsupportedCandidates.has(id));
  const packageIds = [...new Set(values.flatMap(value => value.packageIds ?? []))].sort();
  const coveredPackageCandidates = new Set(values.flatMap(value => value.coveredPackageIds ?? []));
  const unsupportedPackageCandidates = new Set(values.flatMap(value => value.unsupportedPackageIds ?? []));
  const unknownPackageCandidates = new Set(values.flatMap(value => value.unknownPackageIds ?? []));
  const coveredPackageIds = packageIds.filter(
    id => coveredPackageCandidates.has(id) && !unsupportedPackageCandidates.has(id) && !unknownPackageCandidates.has(id)
  );
  const unsupportedPackageIds = packageIds.filter(
    id => !coveredPackageCandidates.has(id) && unsupportedPackageCandidates.has(id) && !unknownPackageCandidates.has(id)
  );
  const coveredPackageSet = new Set(coveredPackageIds);
  const unsupportedPackageSet = new Set(unsupportedPackageIds);
  // Wire coverage has no partially-covered package list. Conflicting periods remain unknown.
  const unknownPackageIds = packageIds.filter(id => !coveredPackageSet.has(id) && !unsupportedPackageSet.has(id));
  const status = values.every(value => value.status === 'full')
    ? 'full'
    : full.length || partial.length
      ? 'partial'
      : unknown.length
        ? 'unknown'
        : 'none';
  return wireCoverage({
    status,
    evaluatedAt: asOf,
    mediaBuyIds: ids,
    fullyCoveredMediaBuyIds: full,
    partiallyCoveredMediaBuyIds: partial,
    unsupportedMediaBuyIds: unsupported,
    unknownMediaBuyIds: unknown,
    packageIds,
    coveredPackageIds,
    unsupportedPackageIds,
    unknownPackageIds,
  });
}

function aggregateDataThrough(
  selected: Array<{
    revisions: Array<{ dataThrough: string | null }>;
    projection: { satisfied: boolean };
  }>
): string | null {
  const satisfied = selected.filter(value => value.projection.satisfied);
  if (!satisfied.length) return null;
  const watermarks = satisfied.map(value =>
    value.revisions
      .map(revision => revision.dataThrough)
      .filter((item): item is string => item !== null)
      .sort((left, right) => Date.parse(left) - Date.parse(right))
      .at(-1)
  );
  return watermarks.some(value => !value)
    ? null
    : watermarks.sort((left, right) => Date.parse(left!) - Date.parse(right!))[0]!;
}

function nextExpectedAt(
  health: ReportingHealthV1,
  selected: Array<{ obligation: ReportingLedgerObligationV1; projection: { satisfied: boolean } }>,
  query: ReportingLedgerSnapshotQueryV1,
  configurations: ReportingLedgerConfigurationV1[],
  ledgerAsOf: string
) {
  const scoped = scopedConfigurations(query, configurations, ledgerAsOf);
  const value =
    health === 'complete'
      ? earliestInstant(
          scoped.flatMap(configuration => nextActivePeriodStart(configuration, configurations, ledgerAsOf))
        )
      : earliestInstant([
          ...selected.filter(value => !value.projection.satisfied).map(value => value.obligation.expectedAt),
          ...scoped.flatMap(configuration => nextObligationDue(configuration, configurations, query, ledgerAsOf)),
        ]);
  return value ? { next_expected_at: value } : {};
}

function nextActivePeriodStart(
  configuration: ReportingLedgerConfigurationV1,
  configurations: ReportingLedgerConfigurationV1[],
  ledgerAsOf: string
): string[] {
  // An owed set has no schedule grid to project: which future periods are owed depends on
  // buys the ledger does not see. Only its written obligations count.
  if (isReportingLedgerOwedSetV1(configuration)) return [];
  const asOf = Date.parse(ledgerAsOf);
  const installed = Date.parse(configuration.historyStart ?? configuration.installedAt);
  const ownershipEnd = reportingLedgerConfigurationOwnershipEnd(configuration, configurations);
  if (installed > asOf || ownershipEnd <= asOf) return [];
  const schedule = reportingPeriodSchedule(configuration);
  const ordinal = Math.max(
    configuration.historyStartOrdinal ?? Math.max(0, schedule.ceil(installed)),
    schedule.floor(asOf) + 1
  );
  const start = schedule.boundary(ordinal);
  if (start >= ownershipEnd) return [];
  schedule.period(ordinal);
  return [new Date(start).toISOString()];
}

function nextObligationDue(
  configuration: ReportingLedgerConfigurationV1,
  configurations: ReportingLedgerConfigurationV1[],
  query: ReportingLedgerSnapshotQueryV1,
  ledgerAsOf: string
): string[] {
  if (isReportingLedgerOwedSetV1(configuration)) return [];
  const schedule = reportingPeriodSchedule(configuration);
  const installed = Date.parse(configuration.historyStart ?? configuration.installedAt);
  const ownershipEnd = reportingLedgerConfigurationOwnershipEnd(configuration, configurations);
  const period = reportingLedgerEffectivePeriod(query, ledgerAsOf);
  const periodStart = Date.parse(period.start);
  const periodEnd = Date.parse(period.end);
  // The protocol due time is always period.end + delivery_sla. A private
  // official/finalization cutoff may control source readiness, but rc.4
  // explicitly forbids using it as obligation expected_at.
  const expectedOffset = configuration.schedule.deliverySlaMilliseconds;
  const firstOwned = configuration.historyStartOrdinal ?? Math.max(0, schedule.ceil(installed));
  const lastOwned = schedule.ceil(ownershipEnd) - 1;
  if (lastOwned < firstOwned) return [];
  const end = Number.isFinite(lastOwned) ? schedule.boundary(lastOwned + 1) : Number.POSITIVE_INFINITY;
  const start = schedule.boundary(firstOwned);
  if (periodStart >= end || periodEnd <= start) return [];
  const first = Math.max(
    firstOwned,
    schedule.floor(Math.max(periodStart, start)),
    schedule.floor(Math.max(start, Math.min(Date.parse(ledgerAsOf) - expectedOffset, end)))
  );
  const last = Math.min(lastOwned, schedule.ceil(Math.min(periodEnd, end)) - 1);
  if (first > last) return [];
  const periodStartAt = schedule.boundary(first);
  if (periodStartAt >= ownershipEnd) return [];
  return [
    new Date(
      reportingDeliveryExpectedAt(configuration.schedule, configuration.sourceTimezone, schedule.period(first).end)
    ).toISOString(),
  ];
}

function reportingLedgerConfigurationOwnershipEnd(
  configuration: ReportingLedgerConfigurationV1,
  configurations: ReportingLedgerConfigurationV1[]
): number {
  const successor = reportingLedgerSuccessor(configuration, configurations);
  return Math.min(
    successor ? Date.parse(successor.installedAt) : Number.POSITIVE_INFINITY,
    configuration.supersededAt ? Date.parse(configuration.supersededAt) : Number.POSITIVE_INFINITY
  );
}

function earliestInstant(values: string[]): string | undefined {
  return values.sort((left, right) => Date.parse(left) - Date.parse(right))[0];
}

function counts(values: ReportingHealthV1[], consumerStatusPending?: number) {
  return {
    total: values.length,
    waiting: values.filter(value => value === 'waiting').length,
    healthy: values.filter(value => value === 'healthy').length,
    delayed: values.filter(value => value === 'delayed').length,
    action_required: values.filter(value => value === 'action_required').length,
    complete: values.filter(value => value === 'complete').length,
    // Visibility count over the caller's own silence. Never a health input: it
    // must not change health, any other count, or advertised reliability
    // statistics, so it is computed independently of `values`.
    ...(consumerStatusPending !== undefined ? { consumer_status_pending: consumerStatusPending } : {}),
  };
}

function publicScope(
  query: ReportingLedgerSnapshotQueryV1,
  configurations: ReportingLedgerConfigurationV1[],
  ledgerAsOf: string,
  coverage: { complete: boolean; retainedFrom: string; owedSetOpen?: true }
) {
  const { start: periodStart, end: periodEnd } = reportingLedgerEffectivePeriod(query, ledgerAsOf);
  configurations = scopedConfigurations(query, configurations, ledgerAsOf);
  const generations = [
    ...new Map(
      configurations.map(value => [
        `${value.delivery_config_id}\0${value.delivery_config_version}`,
        {
          delivery_config_id: value.delivery_config_id,
          delivery_config_version: value.delivery_config_version,
          feed_purpose: value.feedPurpose,
        },
      ])
    ).values(),
  ];
  return {
    period_start: periodStart,
    period_end: periodEnd,
    scope_closed: Date.parse(periodEnd) <= Date.parse(ledgerAsOf) && reportingLedgerCoverageClosedV1(coverage),
    ...(query.media_buy_ids ? { media_buy_ids: [...query.media_buy_ids].sort() } : {}),
    all_accessible_media_buys: query.media_buy_ids === undefined,
    delivery_config_generations: generations,
    feed_purposes: query.feed_purposes ?? [...new Set(configurations.map(value => value.feedPurpose))].sort(),
    finality: query.finality ?? [...new Set(configurations.map(value => value.requiredFinality))].sort(),
    ledger_retained_from: coverage.retainedFrom,
    coverage_complete: coverage.complete,
  };
}

function scopedConfigurations(
  query: ReportingLedgerSnapshotQueryV1,
  configurations: ReportingLedgerConfigurationV1[],
  ledgerAsOf: string
): ReportingLedgerConfigurationV1[] {
  const { start: periodStart, end: periodEnd } = reportingLedgerEffectivePeriod(query, ledgerAsOf);
  return relevantReportingLedgerConfigurations(configurations, periodStart, periodEnd).filter(configuration =>
    reportingLedgerConfigurationMatchesScope(query, configuration)
  );
}

function wireAdcpVersion(): string {
  return toReleasePrecisionVersion(DEFAULT_ADCP_VERSION);
}

function uniqueIssues(issues: ReportingLedgerIssueV1[]): ReportingLedgerIssueV1[] {
  return [...new Map(issues.map(value => [value.issueId, value])).values()];
}

function lookupUnavailable(view: ReportingLedgerSnapshotQueryV1['view']): GetReportingStatusResponse {
  return {
    status: 'failed',
    view,
    failure_kind: 'lookup_unavailable',
    errors: [{ code: 'NOT_FOUND', message: 'Reporting status resource is unavailable.' }],
  } as GetReportingStatusResponse;
}

function operationalUnavailable(view: ReportingLedgerSnapshotQueryV1['view']): GetReportingStatusResponse {
  return {
    status: 'failed',
    view,
    failure_kind: 'operational',
    errors: [{ code: 'HISTORY_UNAVAILABLE', message: 'Reporting history is temporarily unavailable.' }],
  } as GetReportingStatusResponse;
}

function snapshotBusy(view: ReportingLedgerSnapshotQueryV1['view']): GetReportingStatusResponse {
  return {
    status: 'failed',
    view,
    failure_kind: 'operational',
    errors: [
      {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Reporting status is busy. Retry shortly.',
        recovery: 'transient',
        retry_after: 5,
      },
    ],
  } as GetReportingStatusResponse;
}

function capacityExceeded(
  view: ReportingLedgerSnapshotQueryV1['view'],
  error: ReportingLedgerCapacityError
): GetReportingStatusResponse {
  return {
    status: 'failed',
    view,
    failure_kind: 'operational',
    errors: [
      {
        code: REPORTING_LEDGER_CAPACITY_ERROR_CODE,
        message: error.snapshotTooLarge
          ? 'Reporting status is too large to read at once. Request a shorter period or a narrower scope.'
          : 'Reporting status exceeds the supported read capacity.',
        recovery: 'correctable',
      },
    ],
  } as GetReportingStatusResponse;
}

function isContinuityError(error: unknown): boolean {
  return error instanceof Error && error.name === 'ReportingLedgerContinuityError';
}

function historyUnavailableIssue(query: ReportingLedgerSnapshotQueryV1, observedAt: string): ReportingLedgerIssueV1 {
  const period = reportingLedgerEffectivePeriod(query, observedAt);
  const issueId = createHash('sha256')
    .update(canonicalJsonV1(['history-unavailable-v1', query.account_id, period]))
    .digest('base64url')
    .slice(0, 32);
  return {
    issueId: `rpti_${issueId}`,
    reporting_obligation_id: 'scope',
    code: 'HISTORY_UNAVAILABLE',
    severity: 'action_required',
    responsibleParty: 'seller',
    recommendedAction: 'contact_seller',
    // Anchored to the period, not the read. `issueId` is already stable across
    // polls for one account+period, and rc.3 emits `opened_at` on the wire, so
    // using `observedAt` here would advance a supposedly-fixed instant on every
    // poll of the same issue.
    openedAt: period.start,
    observedAt,
  };
}

function copyArray(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = raw[key];
  return Array.isArray(value) ? { [key]: [...value].sort() } : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Project an obligation's schedule under the alignment it actually describes.
 *
 * `core/reporting-schedule.json` forbids `period_anchor` for every alignment
 * except `billing_cycle`, and forbids `period_timezone` for `utc`. Reporting a
 * spec-origin schedule as `billing_cycle` therefore both contradicts what the
 * offering advertised at discovery and carries a field the wire rejects for the
 * alignment the buyer was promised.
 */
function wireSchedule(obligation: ReportingLedgerObligationV1) {
  // Echo the identity the configuration was installed with. A generation that
  // predates the stored identity keeps the projection it has always emitted:
  // deriving one from the boundaries cannot recover the installed alignment,
  // and would silently rewrite a P1D billing_cycle schedule anchored at UTC
  // midnight into `utc`, dropping the period_anchor and period_timezone that
  // its immutable installed-schedule match depends on.
  const alignment = obligation.schedule.alignment ?? 'billing_cycle';
  const periodTimezone = obligation.schedule.periodTimezone ?? obligation.period.sourceTimezone;
  return {
    period_duration: obligation.schedule.periodDuration ?? `PT${obligation.schedule.periodMilliseconds / 1_000}S`,
    alignment,
    // reporting-schedule.json: billing_cycle requires both fields,
    // source_timezone requires period_timezone and forbids period_anchor, and
    // utc/account_timezone forbid both. Emitting period_timezone for
    // account_timezone fails the whole strict get_reporting_status response.
    ...(alignment === 'billing_cycle' ? { period_anchor: obligation.schedule.anchor } : {}),
    ...(alignment === 'billing_cycle' || alignment === 'source_timezone' ? { period_timezone: periodTimezone } : {}),
    // Echo the installed lexical duration. Recomputing it from expected_at
    // would answer PT3600S where the offering advertised PT1H — the same
    // instant, but not the same value installed_schedule_match compares.
    delivery_sla:
      obligation.schedule.deliverySlaDuration ??
      `PT${(Date.parse(obligation.expectedAt) - Date.parse(obligation.period.end)) / 1_000}S`,
  };
}
