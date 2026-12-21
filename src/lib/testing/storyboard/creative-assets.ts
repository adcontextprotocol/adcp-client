import { isDeepStrictEqual } from 'node:util';
import { SaxesParser } from 'saxes';
import { canonicalizeAgentUrl } from '../../discovery/resolve-agent-properties';
import { getSchemaDocumentByRef, getSchemaValidatorByRef } from '../../validation/schema-loader';
import type { StoryboardContext } from './types';

export const BUILD_ASSETS_FROM_FORMAT_DIRECTIVE = '$build_assets_from_format';

type JsonObject = Record<string, unknown>;

interface Dimensions {
  width?: number;
  height?: number;
}

interface RequiredSlot extends Dimensions {
  id: string;
  assetType: string;
  requirements: JsonObject;
}

type AssetsBuildFailure =
  | {
      reason: 'format_not_found' | 'malformed_directive';
      constraint: string;
    }
  | {
      reason: 'fixture_unavailable';
      slotId: string;
      assetType: string;
      constraint: string;
    };

export type CreativeAssetExpansionFailure = AssetsBuildFailure & { path: string };

export type CreativeAssetExpansionResult =
  | { ok: true; value: unknown }
  | { ok: false; value: unknown; failure: CreativeAssetExpansionFailure };

type AssetBuildResult = { ok: true; asset: JsonObject } | { ok: false; constraint: string };

type AssetsBuildResult = { ok: true; assets: JsonObject } | { ok: false; failure: AssetsBuildFailure };

type RequiredSlotsResult = { ok: true; slots: RequiredSlot[] } | { ok: false; constraint: string };

type FormatResolution = { ok: true; format: JsonObject } | { ok: false; failure: AssetsBuildFailure };

function resolveTestKitFormat(value: JsonObject, testKit: unknown): FormatResolution {
  const malformed = (constraint: string): FormatResolution => ({
    ok: false,
    failure: { reason: 'malformed_directive', constraint },
  });
  const unavailable = (constraint: string): FormatResolution => ({
    ok: false,
    failure: { reason: 'fixture_unavailable', slotId: 'format declaration', assetType: 'format', constraint },
  });
  if (value.catalog !== 'test_kit' || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'format_id')) {
    return malformed('offline catalog directive must contain only format_id and catalog: test_kit');
  }
  const normalizeReference = (reference: unknown): JsonObject | undefined => {
    const validate = getSchemaValidatorByRef('core/format-id.json');
    if (!validate) throw new Error('Missing bundled core/format-id.json schema');
    if (!validate(reference) || !isObject(reference) || typeof reference.agent_url !== 'string') return undefined;
    const agentUrl = canonicalizeAgentUrl(reference.agent_url);
    return agentUrl ? { ...reference, agent_url: agentUrl } : undefined;
  };
  const requested = normalizeReference(value.format_id);
  if (!requested) return malformed('offline catalog directive requires a complete valid FormatId');
  const catalog = isObject(testKit) ? testKit.creative_formats : undefined;
  if (catalog === undefined) return unavailable('test_kit.creative_formats was not supplied');
  if (!Array.isArray(catalog)) return malformed('test_kit.creative_formats must be an array of Format declarations');
  let match: JsonObject | undefined;
  const validateFormat = getSchemaValidatorByRef('core/format.json');
  if (!validateFormat) throw new Error('Missing bundled core/format.json schema');
  for (const [index, candidate] of catalog.entries()) {
    if (!validateFormat(candidate) || !isObject(candidate) || !Array.isArray(candidate.assets)) {
      return malformed(`test_kit.creative_formats[${index}] must be a valid Format with an explicit assets array`);
    }
    const reference = normalizeReference(candidate.format_id);
    if (!reference) return malformed(`test_kit.creative_formats[${index}].format_id is invalid`);
    const slotIds = new Set<string>();
    for (const slot of candidate.assets) {
      if (!isObject(slot)) return malformed(`test_kit.creative_formats[${index}].assets contains an invalid slot`);
      const slotId = slot.item_type === 'repeatable_group' ? slot.asset_group_id : slot.asset_id;
      if (typeof slotId !== 'string' || slotIds.has(slotId)) {
        return malformed(`test_kit.creative_formats[${index}].assets must have unique string slot identifiers`);
      }
      slotIds.add(slotId);
      if (slot.item_type === 'repeatable_group' && Array.isArray(slot.assets)) {
        const childIds = slot.assets.map(child => (isObject(child) ? child.asset_id : undefined));
        if (new Set(childIds).size !== childIds.length) {
          return malformed(`test_kit.creative_formats[${index}].assets contains duplicate group asset identifiers`);
        }
      }
    }
    if (!isDeepStrictEqual(reference, requested)) continue;
    if (match) return malformed('test_kit.creative_formats contains duplicate exact FormatId matches');
    match = candidate;
  }
  if (!match) return unavailable('test_kit.creative_formats has no exact match for the captured FormatId');
  if (isObject(match.accessibility) && match.accessibility.requires_accessible_assets === true) {
    return unavailable('cannot synthesize the declared accessible asset metadata');
  }
  if (isObject(match.delivery) && Object.keys(match.delivery).length > 0) {
    return unavailable('cannot verify the declared delivery constraints');
  }
  for (const slot of match.assets as JsonObject[]) {
    if (slot.required !== true || !isObject(slot.requirements)) continue;
    const requirements = slot.requirements;
    if (requirements.parameters_from_format_id === true && requested.width === undefined) {
      return unavailable('required slot needs logical dimensions from a parameterized FormatId');
    }
    if (
      requirements.parameters_from_format_id === true &&
      [requirements, requirements.dimensions].filter(isObject).some(dimensions =>
        ['width', 'height'].some(axis => {
          const logical = asNumber(requested[axis]);
          return (
            dimensions[axis] !== undefined &&
            logical !== undefined &&
            dimensions[axis] !== logical * (asNumber(requested.pixel_ratio) ?? 1)
          );
        })
      )
    ) {
      return unavailable('required slot dimensions contradict the parameterized FormatId');
    }
    if (
      isObject(requirements.dimensions) &&
      Object.keys(requirements.dimensions).some(key => !['width', 'height'].includes(key))
    ) {
      return unavailable('cannot verify nested slot dimension constraints');
    }
  }
  const unsupported = Object.keys(requested).find(
    key => !['agent_url', 'id', 'width', 'height', 'pixel_ratio'].includes(key)
  );
  if (unsupported || (requested.pixel_ratio !== undefined && requested.pixel_ratio !== 1)) {
    return unavailable(`cannot synthesize format parameter "${unsupported ?? 'pixel_ratio'}"`);
  }
  const renders = Array.isArray(match.renders) ? match.renders : [];
  if (renders.length > 1) return unavailable('cannot synthesize multiple format renders');
  for (const render of renders) {
    if (!isObject(render)) return malformed('format render must be an object');
    const dimensions = isObject(render.dimensions) ? render.dimensions : {};
    if (
      Object.keys(dimensions).some(key => !['width', 'height', 'unit'].includes(key)) ||
      (dimensions.unit !== undefined && dimensions.unit !== 'px') ||
      (render.parameters_from_format_id === true && requested.width === undefined) ||
      ['width', 'height'].some(
        key => requested[key] !== undefined && dimensions[key] !== undefined && requested[key] !== dimensions[key]
      )
    ) {
      return unavailable('cannot synthesize the declared render constraints');
    }
  }
  // Only the legacy schema's asset contract and render fields govern this
  // path. Canonical/helper extension fields cannot replace assets or size.
  const assets = (match.assets as JsonObject[]).map(slot => {
    const legacySlot = { ...slot };
    delete legacySlot.width;
    delete legacySlot.height;
    return legacySlot;
  });
  return {
    ok: true,
    format: { format_id: match.format_id, assets, ...(match.renders ? { renders: match.renders } : {}) },
  };
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeAgentUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.replace(/\/$/, '');
}

function formatIdMatches(candidate: unknown, requested: JsonObject): boolean {
  if (!isObject(candidate)) return false;
  if (candidate.id !== requested.id) return false;
  const requestedAgent = normalizeAgentUrl(requested.agent_url);
  const candidateAgent = normalizeAgentUrl(candidate.agent_url);
  return requestedAgent === undefined || candidateAgent === requestedAgent;
}

function resolveFormat(
  value: unknown,
  context: StoryboardContext
):
  | { ok: true; format: JsonObject }
  | { ok: false; reason: 'format_not_found' | 'malformed_directive'; constraint: string } {
  if (!isObject(value)) {
    return {
      ok: false,
      reason: 'malformed_directive',
      constraint: 'directive value must be a format object or FormatId',
    };
  }
  if (Array.isArray(value.slots) || Array.isArray(value.assets) || Array.isArray(value.assets_required)) {
    return { ok: true, format: value };
  }

  if (typeof value.id !== 'string') {
    return { ok: false, reason: 'malformed_directive', constraint: 'format reference must contain a string id' };
  }
  const formats = Array.isArray(context.formats) ? context.formats : [];
  const format = formats.find(
    (candidate): candidate is JsonObject => isObject(candidate) && formatIdMatches(candidate.format_id, value)
  );
  if (!format) {
    const agent = typeof value.agent_url === 'string' ? ` from ${value.agent_url}` : '';
    return {
      ok: false,
      reason: 'format_not_found',
      constraint: `format "${value.id}"${agent} is absent from storyboard context.formats`,
    };
  }
  const catalogFormatId = isObject(format.format_id) ? format.format_id : {};
  return {
    ok: true,
    format: {
      ...format,
      ...(asNumber(value.width) !== undefined ? { width: value.width } : {}),
      ...(asNumber(value.height) !== undefined ? { height: value.height } : {}),
      format_id: { ...catalogFormatId, ...value },
    },
  };
}

function dimensionsFromId(format: JsonObject): Dimensions {
  const formatId = isObject(format.format_id) ? format.format_id.id : undefined;
  const match = typeof formatId === 'string' ? formatId.match(/(?:^|_)(\d{2,4})x(\d{2,4})(?:_|$)/i) : null;
  return match ? { width: Number(match[1]), height: Number(match[2]) } : {};
}

function formatDimensions(format: JsonObject, inferFromId = true): Dimensions {
  const nestedFormatId = isObject(format.format_id) ? format.format_id : {};
  const direct = {
    width: asNumber(format.width) ?? asNumber(nestedFormatId.width),
    height: asNumber(format.height) ?? asNumber(nestedFormatId.height),
  };
  if (direct.width !== undefined || direct.height !== undefined) return direct;

  const renders = Array.isArray(format.renders) ? format.renders : [];
  for (const render of renders) {
    if (!isObject(render)) continue;
    const dimensions = isObject(render.dimensions) ? render.dimensions : render;
    const width = asNumber(dimensions.width);
    const height = asNumber(dimensions.height);
    if (width !== undefined || height !== undefined) return { width, height };
  }

  return inferFromId ? dimensionsFromId(format) : {};
}

function slotDimensions(slot: JsonObject, fallback: Dimensions): Dimensions {
  const requirements = isObject(slot.requirements) ? slot.requirements : {};
  const nested = isObject(requirements.dimensions) ? requirements.dimensions : requirements;
  return {
    width: asNumber(slot.width) ?? asNumber(nested.width) ?? fallback.width,
    height: asNumber(slot.height) ?? asNumber(nested.height) ?? fallback.height,
  };
}

function requiredSlots(format: JsonObject, inferFromId = true): RequiredSlotsResult {
  const canonicalSlots = Array.isArray(format.slots) ? format.slots : undefined;
  const legacySlots = Array.isArray(format.assets)
    ? format.assets
    : Array.isArray(format.assets_required)
      ? format.assets_required
      : undefined;
  const usesAssetsRequired = canonicalSlots === undefined && !Array.isArray(format.assets) && legacySlots !== undefined;
  const slots = canonicalSlots ?? legacySlots ?? [];
  const fallback = formatDimensions(format, inferFromId);
  const container = canonicalSlots !== undefined ? 'slots' : usesAssetsRequired ? 'assets_required' : 'assets';

  const required: RequiredSlot[] = [];
  for (let index = 0; index < slots.length; index += 1) {
    const slotValue = slots[index];
    if (!isObject(slotValue) || (!usesAssetsRequired && slotValue.required !== true)) continue;
    const isRepeatableGroup = slotValue.item_type === 'repeatable_group';
    const id = canonicalSlots !== undefined || isRepeatableGroup ? slotValue.asset_group_id : slotValue.asset_id;
    const assetType =
      typeof slotValue.asset_type === 'string'
        ? slotValue.asset_type
        : isRepeatableGroup
          ? 'repeatable_group'
          : undefined;
    const idField = canonicalSlots !== undefined || isRepeatableGroup ? 'asset_group_id' : 'asset_id';
    if (typeof id !== 'string') {
      return { ok: false, constraint: `required ${container}[${index}].${idField} must be a string` };
    }
    if (assetType === undefined) {
      return { ok: false, constraint: `required ${container}[${index}].asset_type must be a string` };
    }
    if (assetType === 'vast' && slotValue.requirements !== undefined && !isObject(slotValue.requirements)) {
      return { ok: false, constraint: `required ${container}[${index}].requirements must be an object` };
    }
    const requirements = isObject(slotValue.requirements) ? slotValue.requirements : {};
    const dimensions = slotDimensions(slotValue, fallback);
    required.push({ id, assetType, requirements, ...dimensions });
  }
  return { ok: true, slots: required };
}

function imageConstraint(slot: RequiredSlot): string {
  if (slot.width !== undefined && slot.height !== undefined) {
    return `requires an exact ${slot.width}x${slot.height} image fixture`;
  }
  if (slot.width !== undefined) return `requires an image fixture with exact width ${slot.width}`;
  if (slot.height !== undefined) return `requires an image fixture with exact height ${slot.height}`;
  return 'requires an image fixture with a URL';
}

function imageFixtureMismatch(candidate: JsonObject, slot: RequiredSlot): string | undefined {
  const requirements = slot.requirements;
  const supported = new Set([
    'width',
    'height',
    'dimensions',
    'min_width',
    'max_width',
    'min_height',
    'max_height',
    'aspect_ratio',
    'formats',
    'pixel_ratios',
    'parameters_from_format_id',
    'unit',
  ]);
  const unsupported = Object.keys(requirements).find(key => !supported.has(key));
  if (unsupported) return `cannot verify image requirement "${unsupported}" from fixture metadata`;

  const unit = typeof requirements.unit === 'string' ? requirements.unit : 'px';
  if (unit !== 'px' && unit !== 'pixel' && unit !== 'pixels') {
    return `requires image dimensions in unsupported unit "${unit}"`;
  }

  const width = asNumber(candidate.width);
  const height = asNumber(candidate.height);
  const minWidth = asNumber(requirements.min_width);
  const maxWidth = asNumber(requirements.max_width);
  const minHeight = asNumber(requirements.min_height);
  const maxHeight = asNumber(requirements.max_height);
  if (minWidth !== undefined && (width === undefined || width < minWidth)) return `requires minimum width ${minWidth}`;
  if (maxWidth !== undefined && (width === undefined || width > maxWidth)) return `requires maximum width ${maxWidth}`;
  if (minHeight !== undefined && (height === undefined || height < minHeight)) {
    return `requires minimum height ${minHeight}`;
  }
  if (maxHeight !== undefined && (height === undefined || height > maxHeight)) {
    return `requires maximum height ${maxHeight}`;
  }

  if (typeof requirements.aspect_ratio === 'string') {
    const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(requirements.aspect_ratio);
    if (!match || width === undefined || height === undefined) {
      return `cannot verify aspect ratio "${requirements.aspect_ratio}"`;
    }
    const expected = Number(match[1]) / Number(match[2]);
    if (Math.abs(width / height - expected) > 0.001) return `requires aspect ratio ${requirements.aspect_ratio}`;
  }

  if (Array.isArray(requirements.formats)) {
    const mimeType = typeof candidate.mime_type === 'string' ? candidate.mime_type.toLowerCase() : '';
    const extension = mimeType.split('/')[1]?.replace('jpeg', 'jpg');
    const allowed = requirements.formats
      .filter((item): item is string => typeof item === 'string')
      .map(item => item.toLowerCase().replace('jpeg', 'jpg'));
    if (!extension || !allowed.includes(extension)) return `requires image format in [${allowed.join(', ')}]`;
  }

  if (Array.isArray(requirements.pixel_ratios)) {
    const ratio = asNumber(candidate.pixel_ratio) ?? 1;
    const allowed = requirements.pixel_ratios.filter((item): item is number => asNumber(item) !== undefined);
    if (!allowed.includes(ratio)) return `requires pixel ratio in [${allowed.join(', ')}]`;
  }
  return undefined;
}

function buildImage(slot: RequiredSlot, assets: JsonObject): AssetBuildResult {
  const images = Array.isArray(assets.images) ? assets.images.filter(isObject) : [];
  let mismatch: string | undefined;
  const image = images.find(candidate => {
    const widthMatches = slot.width === undefined || candidate.width === slot.width;
    const heightMatches = slot.height === undefined || candidate.height === slot.height;
    if (!widthMatches || !heightMatches) return false;
    const candidateMismatch = imageFixtureMismatch(candidate, slot);
    if (candidateMismatch) {
      mismatch ??= candidateMismatch;
      return false;
    }
    return true;
  });
  if (!image) {
    return { ok: false, constraint: mismatch ? `${imageConstraint(slot)}; ${mismatch}` : imageConstraint(slot) };
  }
  if (typeof image.url !== 'string') {
    return { ok: false, constraint: `${imageConstraint(slot)}, but the matching fixture has no URL` };
  }
  return {
    ok: true,
    asset: {
      asset_type: 'image',
      url: image.url,
      ...(asNumber(image.width) !== undefined ? { width: image.width } : {}),
      ...(asNumber(image.height) !== undefined ? { height: image.height } : {}),
      ...(typeof image.mime_type === 'string' ? { mime_type: image.mime_type } : {}),
    },
  };
}

function textFixtureMismatch(content: string, requirements: JsonObject): string | undefined {
  const supported = new Set([
    'min_length',
    'max_length',
    'min_lines',
    'max_lines',
    'prohibited_terms',
    'allowed_values',
  ]);
  const unsupported = Object.keys(requirements).find(key => !supported.has(key));
  if (unsupported) return `cannot verify text requirement "${unsupported}"`;

  const minLength = asNumber(requirements.min_length);
  const maxLength = asNumber(requirements.max_length);
  if (minLength !== undefined && content.length < minLength) return `requires minimum length ${minLength}`;
  if (maxLength !== undefined && content.length > maxLength) return `requires maximum length ${maxLength}`;

  const lines = content.split(/\r?\n/).length;
  const minLines = asNumber(requirements.min_lines);
  const maxLines = asNumber(requirements.max_lines);
  if (minLines !== undefined && lines < minLines) return `requires minimum line count ${minLines}`;
  if (maxLines !== undefined && lines > maxLines) return `requires maximum line count ${maxLines}`;

  if (Array.isArray(requirements.prohibited_terms)) {
    const prohibited = requirements.prohibited_terms.find(
      (term): term is string => typeof term === 'string' && content.toLowerCase().includes(term.toLowerCase())
    );
    if (prohibited) return `prohibits term "${prohibited}"`;
  }
  if (
    Array.isArray(requirements.allowed_values) &&
    !requirements.allowed_values.some(value => typeof value === 'string' && value === content)
  ) {
    return 'requires one of the declared allowed_values';
  }
  return undefined;
}

function buildText(slot: RequiredSlot, assets: JsonObject): AssetBuildResult {
  const text = isObject(assets.text) ? assets.text : {};
  const id = slot.id.toLowerCase();
  const fixtureCategory = {
    headline: 'headlines',
    title: 'headlines',
    description: 'descriptions',
    body: 'descriptions',
    body_text: 'descriptions',
    primary_text: 'descriptions',
    cta: 'cta',
    cta_text: 'cta',
    call_to_action: 'cta',
  }[id];
  if (fixtureCategory === undefined) {
    return {
      ok: false,
      constraint: 'slot id has no exact runner mapping to a headlines, descriptions, or CTA fixture category',
    };
  }
  const candidates = Array.isArray(text[fixtureCategory])
    ? text[fixtureCategory].filter((item): item is string => typeof item === 'string')
    : [];
  let mismatch: string | undefined;
  const content = candidates.find(candidate => {
    const candidateMismatch = textFixtureMismatch(candidate, slot.requirements);
    if (candidateMismatch) {
      mismatch ??= candidateMismatch;
      return false;
    }
    return true;
  });
  return content === undefined
    ? {
        ok: false,
        constraint: mismatch ?? `requires a ${fixtureCategory} text fixture`,
      }
    : { ok: true, asset: { asset_type: 'text', content } };
}

function containsUrlMacro(value: string): boolean {
  let inMacro = false;
  let hasContent = false;
  for (let index = 0; index < value.length; index += 1) {
    if (!inMacro) {
      if (value[index] === '$' && value[index + 1] === '{') {
        inMacro = true;
        hasContent = false;
        index += 1;
      }
      continue;
    }
    if (value[index] === '}') {
      if (hasContent) return true;
      inMacro = false;
      continue;
    }
    hasContent = true;
  }
  return false;
}

function buildUrl(slot: RequiredSlot, assets: JsonObject): AssetBuildResult {
  if (typeof assets.click_url !== 'string') return { ok: false, constraint: 'requires a click_url fixture' };
  const url = assets.click_url;
  const supported = new Set(['role', 'protocols', 'allowed_domains', 'max_length', 'macro_support']);
  const unsupported = Object.keys(slot.requirements).find(key => !supported.has(key));
  if (unsupported) return { ok: false, constraint: `cannot verify URL requirement "${unsupported}"` };
  const maxLength = asNumber(slot.requirements.max_length);
  if (maxLength !== undefined && url.length > maxLength) {
    return { ok: false, constraint: `requires URL maximum length ${maxLength}` };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, constraint: 'click_url fixture is not an absolute URL' };
  }
  if (
    Array.isArray(slot.requirements.protocols) &&
    !slot.requirements.protocols.some(protocol => protocol === parsed.protocol.replace(/:$/, ''))
  ) {
    return { ok: false, constraint: 'click_url fixture uses a disallowed protocol' };
  }
  if (
    Array.isArray(slot.requirements.allowed_domains) &&
    !slot.requirements.allowed_domains.some(domain => domain === parsed.hostname)
  ) {
    return { ok: false, constraint: 'click_url fixture uses a disallowed domain' };
  }
  if (slot.requirements.macro_support === true && !containsUrlMacro(url)) {
    return { ok: false, constraint: 'requires a URL fixture with macro support' };
  }
  return { ok: true, asset: { asset_type: 'url', url } };
}

// Only dispatch self-contained linear fixtures. A missing or malformed test
// document is a runner coverage gap, not a seller rejection.
function hasInlineMedia(content: string, version: string): boolean {
  const parser = new SaxesParser({ xmlns: true });
  const path: string[] = [];
  let matchingRoot = false;
  let media = false;
  let inVideoFile = false;
  parser.on('doctype', () => {
    throw new Error('VAST fixtures cannot include a document type');
  });
  parser.on('opentag', tag => {
    if (path.length === 0) matchingRoot = tag.local === 'VAST' && tag.attributes.version?.value === version;
    path.push(tag.local);
    if (path.length === 8 && path.join('/') === 'VAST/Ad/InLine/Creatives/Creative/Linear/MediaFiles/MediaFile') {
      inVideoFile = tag.attributes.type?.value.toLowerCase().startsWith('video/') === true;
    }
  });
  parser.on('closetag', () => {
    if (path.length === 8) inVideoFile = false;
    path.pop();
  });
  const inspect = (text: string) => {
    if (inVideoFile && path.length === 8 && text.trim()) media = true;
  };
  parser.on('text', inspect);
  parser.on('cdata', inspect);
  try {
    parser.write(content).close();
    return matchingRoot && media;
  } catch {
    return false;
  }
}

function buildVast(slot: RequiredSlot, assets: JsonObject, format: JsonObject, kind?: unknown): AssetBuildResult {
  if ([kind, format.format_kind].some(value => value !== undefined && value !== 'video_vast')) {
    return { ok: false, constraint: 'inline video fixtures require video_vast' };
  }
  const versions = ['vast_version', 'vast_versions'];
  const formatFields = ['slots', 'assets', 'assets_required', 'format_id', 'name', 'format_kind', ...versions];
  const unsupported =
    Object.keys(slot.requirements).find(key => !versions.includes(key)) ??
    Object.keys(format).find(key => !formatFields.includes(key));
  if (unsupported) return { ok: false, constraint: `cannot verify VAST requirement "${unsupported}"` };

  const validRequirements = getSchemaValidatorByRef('core/requirements/vast-asset-requirements.json');
  const validVersion = getSchemaValidatorByRef('enums/vast-version.json');
  if (!validRequirements || !validVersion) throw new Error('Missing bundled VAST schemas');
  const constraints = [slot.requirements, format];
  if (!constraints.every(value => validRequirements(value))) {
    return { ok: false, constraint: 'requires valid VAST version constraints' };
  }

  for (const candidate of Array.isArray(assets.vast) ? assets.vast : []) {
    if (!isObject(candidate)) continue;
    const { vast_version, content } = candidate;
    if (typeof vast_version !== 'string' || !validVersion(vast_version) || typeof content !== 'string') continue;
    if (candidate.asset_type !== undefined && candidate.asset_type !== 'vast') continue;
    if (candidate.delivery_type !== undefined && candidate.delivery_type !== 'inline') continue;
    const accepted = constraints.every(
      value =>
        (value.vast_version === undefined || value.vast_version === vast_version) &&
        (!Array.isArray(value.vast_versions) || value.vast_versions.includes(vast_version))
    );
    if (accepted && hasInlineMedia(content, vast_version)) {
      return { ok: true, asset: { asset_type: 'vast', delivery_type: 'inline', vast_version, content } };
    }
  }
  return { ok: false, constraint: 'requires a compatible inline linear VAST document in assets.vast' };
}

function buildAsset(slot: RequiredSlot, testKit: unknown, format: JsonObject, kind?: unknown): AssetBuildResult {
  if (!isObject(testKit) || !isObject(testKit.assets)) {
    return { ok: false, constraint: 'selected test kit does not declare asset fixtures' };
  }
  const assets = testKit.assets;
  if (slot.assetType === 'vast') return buildVast(slot, assets, format, kind);
  if (slot.assetType === 'image') return buildImage(slot, assets);
  if (slot.assetType === 'url') return buildUrl(slot, assets);
  if (slot.assetType === 'text') return buildText(slot, assets);
  return { ok: false, constraint: `asset type "${slot.assetType}" is not supported by the selected test kit` };
}

function buildAssets(
  value: unknown,
  context: StoryboardContext,
  testKit: unknown,
  formatKind?: unknown
): AssetsBuildResult {
  const offlineCatalog = isObject(value) && Object.hasOwn(value, 'catalog');
  if (offlineCatalog && isObject(value)) {
    const resolved = resolveTestKitFormat(value, testKit);
    if (!resolved.ok) return resolved;
    value = resolved.format;
    if (isObject(testKit) && isObject(testKit.assets) && Array.isArray(testKit.assets.images)) {
      testKit = {
        ...testKit,
        assets: {
          ...testKit.assets,
          images: testKit.assets.images.filter(
            image => isObject(image) && (image.pixel_ratio === undefined || image.pixel_ratio === 1)
          ),
        },
      };
    }
  }
  // Canonical params can omit slots. Never reinterpret a legacy FormatId,
  // an explicit (even empty) declaration or a different kind as video.
  if (
    formatKind === 'video_vast' &&
    isObject(value) &&
    !Object.keys(value).some(key => ['slots', 'assets', 'assets_required', 'id', 'format_id'].includes(key))
  ) {
    const properties = getSchemaDocumentByRef('formats/canonical/video_vast.json')?.schema.properties;
    if (isObject(properties) && isObject(properties.slots) && Array.isArray(properties.slots.default)) {
      value = { ...value, slots: properties.slots.default };
    }
  }
  const resolved = resolveFormat(value, context);
  if (!resolved.ok) {
    return { ok: false, failure: { reason: resolved.reason, constraint: resolved.constraint } };
  }
  const required = requiredSlots(resolved.format, !offlineCatalog);
  if (!required.ok) {
    return { ok: false, failure: { reason: 'malformed_directive', constraint: required.constraint } };
  }

  const built: JsonObject = {};
  for (const slot of required.slots) {
    const result = buildAsset(slot, testKit, resolved.format, formatKind);
    if (!result.ok) {
      return {
        ok: false,
        failure: {
          reason: 'fixture_unavailable',
          slotId: slot.id,
          assetType: slot.assetType,
          constraint: result.constraint,
        },
      };
    }
    Object.defineProperty(built, slot.id, {
      value: result.asset,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return { ok: true, assets: built };
}

function expandWithDiagnostics(
  value: unknown,
  context: StoryboardContext,
  testKit: unknown,
  path: string,
  formatKind?: unknown
): CreativeAssetExpansionResult {
  if (Array.isArray(value)) {
    const expanded = Array.from(value as unknown[]);
    for (let index = 0; index < value.length; index += 1) {
      const result = expandWithDiagnostics(value[index], context, testKit, `${path}[${index}]`);
      expanded[index] = result.value;
      if (!result.ok) return { ...result, value: expanded };
    }
    return { ok: true, value: expanded };
  }
  if (!isObject(value)) return { ok: true, value };

  if (Object.prototype.hasOwnProperty.call(value, BUILD_ASSETS_FROM_FORMAT_DIRECTIVE)) {
    const built = buildAssets(value[BUILD_ASSETS_FROM_FORMAT_DIRECTIVE], context, testKit, formatKind);
    if (!built.ok) {
      return {
        ok: false,
        value,
        failure: {
          ...built.failure,
          path: `${path}.${BUILD_ASSETS_FROM_FORMAT_DIRECTIVE}`,
        },
      };
    }
    const siblings: JsonObject = Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== BUILD_ASSETS_FROM_FORMAT_DIRECTIVE)
    );
    for (const [key, item] of Object.entries(value)) {
      if (key === BUILD_ASSETS_FROM_FORMAT_DIRECTIVE) continue;
      const result = expandWithDiagnostics(
        item,
        context,
        testKit,
        `${path}.${key}`,
        key === 'assets' ? value.format_kind : undefined
      );
      siblings[key] = result.value;
      if (!result.ok) return { ...result, value: { ...siblings, ...built.assets } };
    }
    return { ok: true, value: { ...siblings, ...built.assets } };
  }

  const expanded: JsonObject = { ...value };
  for (const [key, item] of Object.entries(value)) {
    const result = expandWithDiagnostics(
      item,
      context,
      testKit,
      `${path}.${key}`,
      key === 'assets' ? value.format_kind : undefined
    );
    expanded[key] = result.value;
    if (!result.ok) return { ...result, value: expanded };
  }
  return { ok: true, value: expanded };
}

/** Expand reserved storyboard creative-asset directives and preserve the first failure diagnostic. */
export function expandCreativeAssetDirectivesWithDiagnostics(
  value: unknown,
  context: StoryboardContext,
  testKit: unknown
): CreativeAssetExpansionResult {
  return expandWithDiagnostics(value, context, testKit, '$');
}

/** Expand reserved storyboard creative-asset directives without mutating the fixture. */
export function expandCreativeAssetDirectives(value: unknown, context: StoryboardContext, testKit: unknown): unknown {
  return expandCreativeAssetDirectivesWithDiagnostics(value, context, testKit).value;
}

export function findUnresolvedCreativeAssetDirectives(value: unknown): string[] {
  const paths: string[] = [];
  const walk = (item: unknown, path: string) => {
    if (Array.isArray(item)) {
      item.forEach((entry, index) => walk(entry, `${path}[${index}]`));
      return;
    }
    if (!isObject(item)) return;
    if (Object.prototype.hasOwnProperty.call(item, BUILD_ASSETS_FROM_FORMAT_DIRECTIVE)) {
      paths.push(`${path}.${BUILD_ASSETS_FROM_FORMAT_DIRECTIVE}`);
    }
    Object.entries(item).forEach(([key, entry]) => walk(entry, path ? `${path}.${key}` : key));
  };
  walk(value, '$');
  return paths;
}
