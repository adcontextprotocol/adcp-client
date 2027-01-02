/**
 * AdCP Compliance Assessment
 *
 * comply → "Your agent works"  (deterministic, per-track)
 */

export {
  comply,
  collectObservations,
  buildComplianceBundleResults,
  computeOverallStatus,
  formatComplianceResults,
  formatComplianceResultsJSON,
  rotateStoryboardsForOffset,
} from './comply';
export type {
  ComplyOptions,
  ComplianceBundleAssessmentOptions,
  ComplyRouteStoryboardContext,
  ComplyStoryboardRoute,
  ComplyStoryboardRouting,
  ComplyStoryboardSkip,
} from './comply';

export {
  buildComplianceSummary,
  buildCrashSummary,
  formatComplianceSummaryText,
  formatComplianceSummaryMarkdown,
} from './summary';
export type {
  ComplianceSummaryArtifact,
  ComplianceSummaryFailure,
  ComplianceSummaryFailureKind,
  ComplianceSummaryIncompleteStoryboard,
  BuildSummaryOptions,
  BuildCrashSummaryOptions,
} from './summary';

export {
  complianceFailureKey,
  evaluateExpectedFailures,
  formatExpectedFailuresText,
  parseExpectedFailures,
} from './expected-failures';
export type { ExpectedFailuresEvaluation, ExpectedFailuresOptions } from './expected-failures';

export { SAMPLE_BRIEFS, getBriefById, getBriefsByVertical } from './briefs';

export type {
  ComplianceTrack,
  TrackResult,
  TestedTrackEntry,
  TrackStatus,
  OverallStatus,
  ComplianceFailure,
  ComplianceVerdictExplanation,
  ComplianceBundleResult,
  ComplianceBundleStatus,
  ComplianceResult,
  ComplianceSummary,
  AdvisoryObservation,
  ObservationCategory,
  ObservationSeverity,
  ObservationSource,
  SampleBrief,
} from './types';
