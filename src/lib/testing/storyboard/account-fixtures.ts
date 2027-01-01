import { normalizeFixtureMatchExpression } from './fixture-resolution';
import type { AccountFixtureResolutionDeclaration, FixtureMatchClause, Storyboard } from './types';

/** The requirement that turns on account resolution and the sandbox account guard. */
export const ACCOUNT_RESOLUTION_REQUIREMENT = 'fixture_account_resolution_runner';

/** One `fixtures.accounts` row with its resolution policy. */
export interface AccountFixture {
  handle: string;
  /** Account fields, without the handle. */
  fields: Record<string, unknown>;
  /** Only an active sandbox fixture may be discovered, constructed or named in a request. */
  sandbox: boolean;
  strategies: AccountFixtureResolutionDeclaration['strategies'];
  match: FixtureMatchClause[];
  allowReuse: boolean;
}

const DECLARATION_KEYS = new Set(['handle', 'strategies', 'match', 'allow_reuse']);
const STRATEGIES = ['seed', 'discover', 'construct'];
/** Attributes an authored account reference may carry. Anything else can't be compared, so it doesn't match. */
const REFERENCE_KEYS = new Set(['account_id', 'brand', 'operator', 'operator_unit', 'currency', 'timezone', 'sandbox']);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function requiresAccountResolution(storyboard: Pick<Storyboard, 'requires'>): boolean {
  return storyboard.requires?.includes(ACCOUNT_RESOLUTION_REQUIREMENT) === true;
}

/** Account fixtures nest their fields under `fixture`; a few declare them flat. */
function accountFields(entry: Record<string, unknown>): Record<string, unknown> {
  const { account_id: _handle, ...flat } = entry;
  return isPlainObject(entry.fixture) ? entry.fixture : flat;
}

export function storyboardAccountFixtures(storyboard: Storyboard): AccountFixture[] {
  const declarations = new Map((storyboard.account_resolution ?? []).map(entry => [entry.handle, entry]));
  return (storyboard.fixtures?.accounts ?? []).flatMap(entry => {
    if (typeof entry.account_id !== 'string' || entry.account_id.length === 0) return [];
    const declaration = declarations.get(entry.account_id);
    const fields = accountFields(entry);
    return [
      {
        handle: entry.account_id,
        fields,
        sandbox: fields.sandbox === true,
        strategies: [...(declaration?.strategies ?? (['seed'] as const))],
        match: normalizeFixtureMatchExpression(declaration?.match, `account_resolution.${entry.account_id}.match`),
        allowReuse: declaration?.allow_reuse === true,
      },
    ];
  });
}

/** Reject invalid `account_resolution` declarations when the storyboard loads. */
export function validateAccountResolutionDeclarations(storyboard: Storyboard): void {
  const declarations: unknown = storyboard.account_resolution;
  if (declarations === undefined) return;
  const root = `[${storyboard.id}] account_resolution`;
  if (!Array.isArray(declarations)) throw new Error(`${root}: must be an array`);

  const fixtures = new Map<string, Record<string, unknown>>();
  for (const entry of storyboard.fixtures?.accounts ?? []) {
    if (typeof entry.account_id !== 'string') continue;
    if (fixtures.has(entry.account_id)) {
      throw new Error(`[${storyboard.id}] fixtures.accounts: duplicate fixture handle "${entry.account_id}"`);
    }
    fixtures.set(entry.account_id, accountFields(entry));
  }

  const seen = new Set<string>();
  declarations.forEach((entry: unknown, index) => {
    const at = `${root}[${index}]`;
    if (!isPlainObject(entry)) throw new Error(`${at}: must be an object`);
    const unknown = Object.keys(entry).filter(key => !DECLARATION_KEYS.has(key));
    if (unknown.length > 0) throw new Error(`${at}: unknown key(s): ${unknown.join(', ')}`);
    const { handle, strategies, allow_reuse: allowReuse } = entry;
    if (typeof handle !== 'string' || handle.length === 0) {
      throw new Error(`${at}.handle: must be a non-empty string`);
    }
    if (seen.has(handle)) throw new Error(`${at}.handle: duplicate account handle "${handle}"`);
    seen.add(handle);
    const fields = fixtures.get(handle);
    if (!fields) throw new Error(`${at}.handle: no matching fixtures.accounts handle "${handle}"`);
    if (
      !Array.isArray(strategies) ||
      strategies.length === 0 ||
      strategies.some(strategy => !STRATEGIES.includes(strategy)) ||
      new Set(strategies).size !== strategies.length
    ) {
      throw new Error(`${at}.strategies: must be a non-empty array of distinct ${STRATEGIES.join(', ')}`);
    }
    if (allowReuse !== undefined && typeof allowReuse !== 'boolean') {
      throw new Error(`${at}.allow_reuse: must be boolean`);
    }
    const match = normalizeFixtureMatchExpression(entry.match, `${at}.match`);
    const discover = strategies.includes('discover');
    const construct = strategies.includes('construct');
    if (!discover && !construct) return;

    const own = storyboard.requires?.indexOf(ACCOUNT_RESOLUTION_REQUIREMENT) ?? -1;
    if (own === -1) {
      throw new Error(`${at}: discover and construct need requires: [${ACCOUNT_RESOLUTION_REQUIREMENT}]`);
    }
    const controller = storyboard.requires?.indexOf('controller') ?? -1;
    if (controller !== -1 && controller < own) {
      throw new Error(`[${storyboard.id}] requires: ${ACCOUNT_RESOLUTION_REQUIREMENT} must come before controller`);
    }
    if (fields.sandbox !== true) {
      throw new Error(`${at}: only a fixture with sandbox: true may use discover or construct`);
    }
    if (fields.status !== undefined && fields.status !== 'active') {
      throw new Error(`${at}: only a fixture in active status may use discover or construct`);
    }
    if (discover) {
      if (!match.some(clause => clause.path === '/sandbox' && clause.operator === 'equals' && clause.value === true)) {
        throw new Error(`${at}.match: must require /sandbox equals true`);
      }
      if (match.some(clause => /^\/brand(\/|$)/.test(clause.path))) {
        throw new Error(`${at}.match: must not name /brand; the runner compares the brand itself`);
      }
      if (construct && strategies.indexOf('construct') < strategies.indexOf('discover')) {
        throw new Error(`${at}.strategies: discover must come before construct`);
      }
    }
    if (construct) {
      const brand = fields.brand;
      if (!isPlainObject(brand) || !brand.domain || !fields.operator || !fields.billing) {
        throw new Error(`${at}: construct needs a fixture with brand.domain, operator and billing`);
      }
    }
  });
}

function unitId(value: unknown): unknown {
  return isPlainObject(value) ? value.id : undefined;
}

function sameSet(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every(value => right.has(value));
}

/**
 * Whether an authored account reference names this fixture, under the
 * comparison rules of `core/account-ref.json`.
 */
export function referenceIdentifiesFixture(reference: unknown, fixture: AccountFixture): boolean {
  if (!isPlainObject(reference)) return false;
  if (Object.keys(reference).some(key => !REFERENCE_KEYS.has(key))) return false;
  if (reference.account_id !== undefined) return reference.account_id === fixture.handle;
  const { brand, operator } = reference;
  const fixtureBrand = fixture.fields.brand;
  if (!isPlainObject(brand) || !isPlainObject(fixtureBrand) || typeof brand.domain !== 'string') return false;
  if (typeof operator !== 'string' || operator !== fixture.fields.operator) return false;
  if (brand.domain !== fixtureBrand.domain || brand.brand_id !== fixtureBrand.brand_id) return false;
  if (brand.countries !== undefined && !sameSet(brand.countries, fixtureBrand.countries)) return false;
  if (reference.operator_unit !== undefined && unitId(reference.operator_unit) !== unitId(fixture.fields.operator_unit))
    return false;
  if (reference.currency !== undefined && reference.currency !== fixture.fields.currency) return false;
  if (reference.timezone !== undefined && reference.timezone !== fixture.fields.timezone) return false;
  return (reference.sandbox ?? false) === fixture.sandbox;
}

/** True when the account serves one brand only. An unknown scope is treated as dedicated. */
export function isDedicatedToBrand(account: Record<string, unknown>): boolean {
  return isPlainObject(account.brand) && account.account_scope !== 'operator' && account.account_scope !== 'agent';
}

/** True when the account serves one brand and the fixture names a different one. */
export function accountBelongsToAnotherBrand(account: Record<string, unknown>, fixture: AccountFixture): boolean {
  const theirs = account.brand;
  const ours = fixture.fields.brand;
  if (!isPlainObject(theirs) || !isPlainObject(ours) || !isDedicatedToBrand(account)) return false;
  if (theirs.domain !== ours.domain) return true;
  return theirs.brand_id !== undefined && ours.brand_id !== undefined && theirs.brand_id !== ours.brand_id;
}

export type AccountExclusionReason =
  | 'missing_account_id'
  | 'not_sandbox'
  | 'not_active'
  | 'brand'
  | 'currency'
  | 'timezone'
  | 'operator'
  | 'match'
  | 'already_bound';

/** Why a `list_accounts` record can't satisfy the fixture, before `match` runs. */
export function accountExclusion(
  account: Record<string, unknown>,
  fixture: AccountFixture,
  seller: { requireOperatorAuth: boolean; pricingCurrencies: ReadonlySet<string> }
): AccountExclusionReason | undefined {
  if (typeof account.account_id !== 'string' || account.account_id.length === 0) return 'missing_account_id';
  if (account.sandbox !== true) return 'not_sandbox';
  if (account.status !== 'active') return 'not_active';
  if (accountBelongsToAnotherBrand(account, fixture)) return 'brand';
  const { currency, timezone, operator, operator_unit: unit } = fixture.fields;
  if (account.currency !== undefined) {
    if (currency !== undefined) {
      if (account.currency !== currency) return 'currency';
    } else if (seller.pricingCurrencies.size > 0 && !seller.pricingCurrencies.has(String(account.currency))) {
      return 'currency';
    }
  }
  if (account.timezone !== undefined && timezone !== undefined && account.timezone !== timezone) return 'timezone';
  const theirUnit = unitId(account.operator_unit);
  const ourUnit = unitId(unit);
  if (seller.requireOperatorAuth) {
    if (theirUnit !== undefined && ourUnit !== undefined && theirUnit !== ourUnit) return 'operator';
  } else if (account.operator !== operator || theirUnit !== ourUnit) {
    return 'operator';
  }
  return undefined;
}

/** Every currency the storyboard's pricing-option fixtures use, top level or nested in a product. */
export function pricingFixtureCurrencies(storyboard: Storyboard): Set<string> {
  const currencies = new Set<string>();
  const add = (row: unknown) => {
    const fields = isPlainObject(row) && isPlainObject(row.fixture) ? row.fixture : row;
    if (isPlainObject(fields) && typeof fields.currency === 'string') currencies.add(fields.currency);
  };
  for (const row of storyboard.fixtures?.pricing_options ?? []) add(row);
  for (const product of storyboard.fixtures?.products ?? []) {
    const fields = isPlainObject(product.fixture) ? product.fixture : product;
    if (Array.isArray(fields.pricing_options)) fields.pricing_options.forEach(add);
  }
  return currencies;
}

/**
 * The authored reference the runner uses for its own account-scoped calls:
 * `context.account`, else the first sandbox account fixture that resolved.
 */
export function runnerAccountReference(
  context: { account?: unknown },
  resolved: readonly { fixture: AccountFixture }[]
): Record<string, unknown> | undefined {
  if (isPlainObject(context.account)) return context.account;
  const fixture = resolved.find(binding => binding.fixture.sandbox)?.fixture;
  if (!fixture) return undefined;
  const { brand, operator, operator_unit: unit, currency, timezone } = fixture.fields;
  if (!isPlainObject(brand) || typeof operator !== 'string') return { account_id: fixture.handle };
  return {
    brand,
    operator,
    ...(unit !== undefined && { operator_unit: unit }),
    ...(currency !== undefined && { currency }),
    ...(timezone !== undefined && { timezone }),
    sandbox: true,
  };
}
