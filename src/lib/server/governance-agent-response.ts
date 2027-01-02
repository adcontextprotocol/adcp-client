/**
 * Governance agents in server responses.
 *
 * AdCP 4.0 carries one `governance_agent` object on an account and on a
 * `sync_governance` row; AdCP 3.x carries a one-item `governance_agents[]`
 * array. A response names the agent by its `url`. The other members a buyer
 * sends with it in `sync_governance` belong to the request.
 */

/** The response members that hold an account, or rows that hold one. */
const ACCOUNT_CARRIERS = [
  'account',
  'accounts',
  'account_requests',
  'request',
  'requested',
  'media_buys',
  'creatives',
  'result',
] as const;

/** The AdCP 4.0 `governance_agent` object as a response carries it: its `url` only. */
export function toResponseGovernanceAgent(agent: unknown): unknown {
  if (agent == null || typeof agent !== 'object') return agent;
  return { url: (agent as { url?: unknown }).url };
}

/** A 3.x `governance_agents[]` item without `authentication`. AdCP 3.0 also declares `categories` there. */
function withoutAuthentication(agent: unknown): unknown {
  if (agent == null || typeof agent !== 'object' || !('authentication' in agent)) return agent;
  const { authentication: _authentication, ...rest } = agent as Record<string, unknown>;
  return rest;
}

/**
 * Give every governance agent in a response, or in one account row, its
 * response form. Walks the members AdCP defines for accounts and nothing else,
 * so `ext`, `context` and seller extensions are untouched. Copies what it
 * changes: a handler may return its own stored account, and that record keeps
 * everything the buyer sent.
 */
export function withResponseGovernanceAgents<T>(value: T): T {
  if (Array.isArray(value)) {
    const rows = value.map(row => withResponseGovernanceAgents(row));
    return rows.some((row, index) => row !== value[index]) ? (rows as T) : value;
  }
  if (value == null || typeof value !== 'object') return value;

  const source = value as Record<string, unknown>;
  const changed: Record<string, unknown> = {};
  if (source.governance_agent != null && typeof source.governance_agent === 'object') {
    changed.governance_agent = toResponseGovernanceAgent(source.governance_agent);
  }
  if (Array.isArray(source.governance_agents)) {
    changed.governance_agents = source.governance_agents.map(withoutAuthentication);
  }
  for (const key of ACCOUNT_CARRIERS) {
    const nested = source[key];
    if (nested == null || typeof nested !== 'object') continue;
    const projected = withResponseGovernanceAgents(nested);
    if (projected !== nested) changed[key] = projected;
  }
  return Object.keys(changed).length > 0 ? ({ ...source, ...changed } as T) : value;
}
