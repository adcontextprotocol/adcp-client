/**
 * What AdCP 3.x peers receive from a build of the SDK, for comparison with the
 * published release named in `test/fixtures/peer-wire/baseline.json`.
 *
 * `scripts/generate-peer-wire-fixtures.mjs` runs these cases against that
 * release and stores the results; `test/lib/peer-wire.test.js` runs them
 * against this checkout.
 */

const path = require('node:path');

const RELEASES = ['3.0', '3.1', '3.2', '3.3'];
/** The newest release both builds describe: application data is written in its form. */
const WRITTEN_IN = '3.3';
const MAX_DEPTH = 14;

/** Load what the cases use from a package root (a checkout or an unpacked tarball). */
function loadSdk(root) {
  const lib = file => require(path.join(root, 'dist/lib', file));
  return {
    ...lib('adapters/version/index.js'),
    ...lib('validation/schema-loader.js'),
    ...lib('server/error-release-projection.js'),
    ...lib('server/create-adcp-server.js'),
    AgentClient: lib('index.js').AgentClient,
  };
}

// ---------------------------------------------------------------- payloads

/** Every tool the 3.3 bundle defines, with the directions it has a schema for. */
function toolDirections(sdk) {
  const directions = new Map();
  for (const key of sdk.listValidatorKeys(WRITTEN_IN)) {
    const [tool, direction] = key.split('::');
    if (direction === 'request' || direction === 'sync') {
      directions.set(tool, [...(directions.get(tool) ?? []), direction]);
    }
  }
  return new Map([...directions].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Members the framework writes itself, or that make a success read as an error or a pending task. */
const ENVELOPE = ['adcp_version', 'adcp_major_version', 'adcp_error', 'status', 'task_id', 'message', 'replayed'];

/**
 * Payloads for one tool and direction, by name: one for each arm of the root
 * schema's union, in two variants.
 */
function payloads(sdk, tool, direction, version = WRITTEN_IN) {
  const document = sdk.getToolSchemaDocument(tool, direction, version);
  if (!document) return new Map();
  const { oneOf, anyOf, ...root } = document.schema;
  const arms = oneOf ?? anyOf ?? [{}];
  const built = new Map();
  for (const [index, arm] of arms.entries()) {
    for (const variant of ['first', 'last']) {
      const payload = fullPayload(sdk, { ...root, allOf: [...(root.allOf ?? []), arm] }, version, variant);
      const text = JSON.stringify(payload);
      if (![...built.values()].some(other => JSON.stringify(other) === text))
        built.set(`arm ${index} ${variant}`, payload);
    }
  }
  return built;
}

/**
 * A payload with every property the schema declares, one item per list. The
 * `last` variant takes the last arm of nested unions and the last enum value,
 * which are where newer releases add theirs. It is meant to show every field to
 * the conversion, not to be valid.
 */
function fullPayload(sdk, root, version, variant) {
  const pick = list => (variant === 'last' ? list[list.length - 1] : list[0]);
  const documents = new Map();
  const load = (url, owner) => {
    if (url === '') return owner;
    const file = url.replace(/^.*\/schemas\/[^/]+\//, '');
    if (!documents.has(file)) documents.set(file, sdk.getSchemaDocumentByRef(file, version)?.schema);
    return documents.get(file);
  };
  const resolve = (schema, owner) => {
    let current = { schema, owner };
    for (let hop = 0; hop < 16 && typeof current.schema?.$ref === 'string'; hop++) {
      const [url, fragment = ''] = current.schema.$ref.split('#');
      const target = load(url, current.owner);
      let node = target;
      for (const part of fragment.split('/').filter(Boolean)) {
        node = node?.[decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~')];
      }
      current = { schema: node, owner: target };
    }
    return current;
  };
  /** The schemas that together describe one value, with one arm of each union. */
  const parts = (schema, owner, depth) => {
    const node = resolve(schema, owner);
    if (node.schema === null || typeof node.schema !== 'object' || depth > MAX_DEPTH) return [];
    const out = [node];
    for (const member of node.schema.allOf ?? []) {
      if (member.if === undefined && member.not === undefined) out.push(...parts(member, node.owner, depth + 1));
    }
    for (const keyword of ['oneOf', 'anyOf']) {
      const arms = (node.schema[keyword] ?? []).filter(arm => arm.type !== 'null');
      if (arms.length > 0) out.push(...parts(pick(arms), node.owner, depth + 1));
    }
    return out;
  };
  const seen = [];
  const build = (schema, owner, depth, name) => {
    const nodes = parts(schema, owner, depth);
    const all = nodes.map(node => node.schema);
    const withConst = all.findLast(node => Object.hasOwn(node, 'const'));
    if (withConst) return withConst.const;
    const withEnum = all.findLast(node => Array.isArray(node.enum));
    if (withEnum) return pick(withEnum.enum.filter(value => value !== null));
    const properties = nodes.filter(node => node.schema.properties || node.schema.patternProperties);
    const types = all.flatMap(node => node.type ?? []);
    if (properties.length > 0 || types[0] === 'object') {
      // A schema that contains itself is built once.
      if (depth > MAX_DEPTH || properties.some(node => seen.includes(node.schema))) return {};
      seen.push(...properties.map(node => node.schema));
      const value = {};
      for (const { schema: node, owner: from } of properties) {
        for (const [key, child] of Object.entries(node.properties ?? {})) {
          if (key === 'ext' || key === 'context' || child === false) continue;
          const built = build(child, from, depth + 1, key);
          if (built !== undefined) value[key] = built;
        }
        const pattern = Object.values(node.patternProperties ?? {})[0];
        if (pattern && Object.keys(value).length === 0) value.slot = build(pattern, from, depth + 1, 'slot');
      }
      seen.length -= properties.length;
      return value;
    }
    const items = nodes.findLast(node => node.schema.items && !Array.isArray(node.schema.items));
    if (items) {
      const item = resolve(items.schema.items, items.owner).schema;
      // A list of enum values holds them all, so each is seen.
      if (Array.isArray(item?.enum)) return [...item.enum];
      const built = build(items.schema.items, items.owner, depth + 1, name);
      return built === undefined ? [] : [built];
    }
    if (types.includes('array')) return [];
    if (types.includes('integer') || types.includes('number')) return 1;
    if (types.includes('boolean')) return true;
    if (types.length === 0 && all.every(node => !node.format && !node.pattern)) return undefined;
    const format = all.map(node => node.format).find(Boolean);
    if (format === 'date-time') return '2027-01-01T00:00:00Z';
    if (format === 'date') return '2027-01-01';
    if (format === 'uri') return 'https://peer.example/x';
    return `${name}-1`;
  };
  const payload = build(root, root, 0, 'root');
  for (const name of ENVELOPE) delete payload[name];
  return payload;
}

// ---------------------------------------------------------------- cases

/**
 * The conversion alone, for every tool: what a peer of `release` receives when
 * a handler answers `answer` on a server that names no release.
 */
function answerFor(sdk, tool, answer, release, serverRelease) {
  const range = { fromVersion: serverRelease, toVersion: release };
  const { data } = sdk.downgradeResponse(tool, structuredClone(answer), range);
  return sdk.projectErrorsForRelease(data, { toolName: tool, ...range }).data;
}

/** The conversion alone: what a seller of `release` is sent for `request`, or which fields refuse the call. */
function requestFor(sdk, tool, request, release, clientRelease) {
  const { params, refusedFields, identityFields } = sdk.convertRequest(tool, structuredClone(request), {
    fromVersion: clientRelease,
    toVersion: release,
  });
  const refused = [...refusedFields, ...identityFields].map(field => field.path);
  return refused.length > 0 ? { refused } : params;
}

/**
 * Handler names by `createAdcpServer` config key. Left out, and covered by the
 * conversion alone: `refineProposals`, `reportPlanAdjustment`, `validateInput`,
 * `syncReportingStatus` and the principal tools, which need more than a handler.
 */
const HANDLERS = {
  mediaBuy:
    'getProducts listProducts listCollections listProposals requestProposals declineProposals buyProducts acceptProposal controlMediaBuy createMediaBuy updateMediaBuy getMediaBuys getMediaBuyDelivery reportMediaBuyIssue getMediaBuyIssue getReportingStatus syncReportingReceipts providePerformanceFeedback listCreativeFormats syncCreatives listCreatives',
  eventTracking: 'syncEventSources logEvent syncAudiences syncCatalogs',
  signals: 'getSignals activateSignal',
  creative: 'listTransformers buildCreative previewCreative getCreativeDelivery',
  governance:
    'createPropertyList updatePropertyList getPropertyList listPropertyLists deletePropertyList createCollectionList updateCollectionList getCollectionList listCollectionLists deleteCollectionList listContentStandards getContentStandards createContentStandards updateContentStandards calibrateContent validateContentDelivery getMediaBuyArtifacts getCreativeFeatures syncPlans checkGovernance reportPlanOutcome getPlanAuditLogs',
  accounts:
    'listAccountChanges listAccounts syncAccounts syncGovernance getAccountFinancials reportUsage requestAccount',
  sponsoredIntelligence: 'getOffering initiateSession sendMessage terminateSession',
  brandRights: 'getBrandIdentity getRights acquireRights updateRights',
};
const snake = name => name.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
const toolOf = (domain, handler) => (domain === 'sponsoredIntelligence' ? `si_${snake(handler)}` : snake(handler));
const SERVED_TOOLS = Object.entries(HANDLERS).flatMap(([domain, names]) =>
  names.split(' ').map(name => toolOf(domain, name))
);

/**
 * The whole path: `createAdcpServer` with no release named, a handler that
 * returns `answers.get(tool)`, and a caller on `release`.
 */
function serve(sdk, answers) {
  const server = sdk.createAdcpServer({
    name: 'peer-wire',
    version: '1.0.0',
    idempotency: 'disabled',
    validation: { requests: 'off', responses: 'off' },
    capabilities: { supported_versions: RELEASES, account: { supportedBilling: ['operator'] } },
    resolveAccount: async () => ({ id: 'account-1' }),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    ...Object.fromEntries(
      Object.entries(HANDLERS).map(([domain, names]) => [
        domain,
        Object.fromEntries(
          names.split(' ').map(name => [name, async () => structuredClone(answers.get(toolOf(domain, name)))])
        ),
      ])
    ),
  });
  return async (tool, release) => {
    const params = {
      name: tool,
      arguments: {
        adcp_major_version: 3,
        ...(release !== '3.0' && { adcp_version: release }),
        account: { account_id: 'account-1' },
        idempotency_key: 'peer-wire-key-0001',
      },
    };
    const { structuredContent } = await server.dispatchTestRequest(
      { method: 'tools/call', params },
      { authInfo: { token: 't', clientId: 'buyer-1', scopes: [] } }
    );
    return structuredContent;
  };
}

/** The whole path: a client that names no release calls a seller that lists only `release`. */
async function connectBuyer(sdk, tools, release) {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
  const { z } = require('zod');
  const seller = new McpServer({ name: 'seller', version: '1.0.0' });
  const open = { inputSchema: z.object({}).passthrough() };
  let sent;
  seller.registerTool('get_adcp_capabilities', open, async () => ({
    content: [],
    structuredContent: {
      status: 'completed',
      ...(release !== '3.0' && { adcp_version: release }),
      adcp: {
        major_versions: [3],
        ...(release !== '3.0' && { supported_versions: [release] }),
        idempotency: { supported: true, replay_ttl_seconds: 86400 },
      },
      supported_protocols: ['media_buy', 'signals', 'creative', 'governance', 'brand'],
      account: { supported_billing: ['operator'] },
      media_buy: { buying_modes: ['brief', 'wholesale', 'refine'] },
    },
  }));
  for (const tool of tools) {
    seller.registerTool(tool, open, async args => {
      sent = args;
      return { content: [], structuredContent: { status: 'completed' } };
    });
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: 'buyer', version: '1.0.0' });
  await seller.connect(b);
  await mcp.connect(a);
  const client = sdk.AgentClient.fromMCPClient(mcp, {
    validation: { requests: 'off', responses: 'off' },
    validateFeatures: false,
  });
  return {
    async call(tool, request) {
      sent = undefined;
      let outcome;
      try {
        // The client would make up a key of its own.
        const written = { idempotency_key: 'peer-wire-key-0001', ...structuredClone(request) };
        outcome = await client.executeTask(tool, written);
      } catch (error) {
        outcome = error;
      }
      if (sent !== undefined) return sent;
      const error = outcome.adcpError ?? outcome;
      return { refused: error.details?.fields ?? [error.code ?? error.name ?? String(outcome.error)] };
    },
    async close() {
      await mcp.close();
      await seller.close();
    },
  };
}

// ---------------------------------------------------------------- comparison

/** How `output` differs from `input`: `[path, value]`, or `[path]` for what was removed. */
function changes(input, output, at = '') {
  if (Object.is(input, output)) return [];
  const isObject = value => value !== null && typeof value === 'object';
  if (!isObject(input) || !isObject(output) || Array.isArray(input) !== Array.isArray(output)) return [[at, output]];
  const out = [];
  for (const key of new Set([...Object.keys(input), ...Object.keys(output)])) {
    const child = `${at}/${key}`;
    if (!Object.hasOwn(output, key)) out.push([child]);
    else if (!Object.hasOwn(input, key)) out.push([child, output[key]]);
    else out.push(...changes(input[key], output[key], child));
  }
  return out;
}

/**
 * Answers in the forms AdCP 4.0 leaves a handler, where 3.3 also has an older
 * one. The full payloads above mostly show the older form.
 */
const WRITTEN_FOR_4_0 = {
  list_creatives: {
    creatives: [
      {
        creative_id: 'c1',
        assets: { hero: [{ asset_type: 'image', url: 'https://peer.example/x', width: 1, height: 1 }] },
      },
    ],
  },
  get_creative_delivery: { creatives: [], pagination: { limit: 1, offset: 0, has_more: false, total_count: 7 } },
  get_signals: { signals: [{ name: 's', onboarder: { match_keys: ['email', 'full_name'] } }] },
  sync_plans: {
    errors: [{ code: 'RATE_LIMITED', message: 'm', details: { scope: 'all', limit: 1 } }],
    plans: [
      { plan_id: 'kept', status: 'active', version: 3 },
      { plan_id: 'new', status: 'error', errors: [{ code: 'INVALID_REQUEST', message: 'm' }] },
    ],
  },
};

/**
 * Answers with the two fields 3.3 gained after 3.3.0, the release the baseline
 * was generated from. The full payloads are built from its schemas, so they
 * don't have them.
 */
const COVERAGE_WITH_EXEMPTIONS = {
  status: 'partial',
  evaluated_at: '2027-01-01T00:00:00Z',
  media_buy_ids: ['b1', 'b2'],
  fully_covered_media_buy_ids: ['b1'],
  partially_covered_media_buy_ids: [],
  unsupported_media_buy_ids: [],
  unknown_media_buy_ids: [],
  not_owed_media_buy_ids: ['b2'],
  package_ids: ['p1', 'p2'],
  covered_package_ids: ['p1'],
  unsupported_package_ids: [],
  unknown_package_ids: [],
  not_owed_package_ids: ['p2'],
  limitations: [],
};
const NEW_IN_3_3_7 = {
  get_reporting_status: { coverage: COVERAGE_WITH_EXEMPTIONS, revisions: [{ coverage: COVERAGE_WITH_EXEMPTIONS }] },
  get_media_buy_delivery: { media_buy_deliveries: [], reporting_revision: { coverage: COVERAGE_WITH_EXEMPTIONS } },
};

/**
 * Requests that are converted only when a field is there without the others of
 * its object, which a payload with every field never shows.
 */
const PACKAGE = { product_id: 'p1', pricing_option_id: 'o1', budget: 1000 };
const MEDIA_BUY = {
  account: { account_id: 'account-1' },
  brand: { domain: 'peer.example' },
  start_time: '2099-01-01T00:00:00Z',
  end_time: '2099-02-01T00:00:00Z',
};
const VALUE_DEPENDENT = {
  create_media_buy: {
    'a bid_amount on the package': { ...MEDIA_BUY, packages: [{ ...PACKAGE, bidding: { bid_amount: 5.25 } }] },
    'a bid_amount inherited from the media buy': {
      ...MEDIA_BUY,
      bidding: { bid_amount: 5.25 },
      packages: [PACKAGE, { ...PACKAGE, product_id: 'p2' }],
    },
    'a bid_amount inherited by one package of two': {
      ...MEDIA_BUY,
      bidding: { bid_amount: 5.25 },
      packages: [PACKAGE, { ...PACKAGE, product_id: 'p2', bidding: { bid_amount: 7.5 } }],
    },
    'a max_bid on the package': { ...MEDIA_BUY, packages: [{ ...PACKAGE, bidding: { max_bid: 5.25 } }] },
  },
  update_media_buy: {
    'a bid_amount on the package': {
      account: MEDIA_BUY.account,
      media_buy_id: 'b1',
      packages: [{ package_id: 'p1', bidding: { bid_amount: 5.25 } }],
    },
    'a bid_amount on the media buy': {
      account: MEDIA_BUY.account,
      media_buy_id: 'b1',
      bidding: { bid_amount: 5.25 },
      packages: [{ package_id: 'p1', budget: 1000 }],
    },
  },
  sync_creatives: {
    'assignment operations that only assign': {
      account: MEDIA_BUY.account,
      assignment_operations: [{ operation: 'assign', creative_id: 'c1', package_id: 'p1' }],
    },
  },
};

/**
 * Payloads in the names AdCP 4.0 gave the 3.3 fields and values in
 * `release-renames-4-0.ts`, each with the 3.3 form of the same payload. The
 * baseline doesn't know the 4.0 names, so it is given the 3.3 form, and this
 * checkout the 4.0 form: the peer has to receive the same.
 */
const AT = '2027-01-01T00:00:00Z';
const productConnecting = connection_type => ({
  cache_scope: 'public',
  products: [{ product_id: 'p1', execution_requirements: [{ connection: { connection_type } }] }],
});
const formatConnecting = connection_type => ({
  representation_destination: {
    product_id: 'p1',
    format_option: { format_kind: 'image', params: { required_connections: [{ connection_type }] } },
  },
});
const RENAMED_IN_4_0 = {
  answer: {
    control_media_buy: [{ effective_at: AT }, { implementation_date: AT }],
    update_media_buy: [{ effective_at: AT }, { implementation_date: AT }],
    update_rights: [{ effective_at: AT }, { implementation_date: AT }],
    list_creatives: [
      {
        creatives: [{ created_at: AT, updated_at: AT, assignments: { assigned_packages: [{ assigned_at: AT }] } }],
        query_summary: { sort_applied: { field: 'updated_at' } },
      },
      {
        creatives: [
          { created_date: AT, updated_date: AT, assignments: { assigned_packages: [{ assigned_date: AT }] } },
        ],
        query_summary: { sort_applied: { field: 'updated_date' } },
      },
    ],
    get_media_buy_delivery: [
      { media_buy_deliveries: [{ totals: { ooh_metrics: { postings: [{ occurred_date: '2027-01-01' }] } } }] },
      { media_buy_deliveries: [{ totals: { ooh_metrics: { postings: [{ occurred_at: '2027-01-01' }] } } }] },
    ],
    get_creative_delivery: [
      { creatives: [{ totals: { ooh_metrics: { postings: [{ occurred_date: '2027-01-01' }] } } }] },
      { creatives: [{ totals: { ooh_metrics: { postings: [{ occurred_at: '2027-01-01' }] } } }] },
    ],
    get_products: [productConnecting('advertiser_identity'), productConnecting('publisher_identity')],
  },
  request: {
    build_creative: [formatConnecting('advertiser_identity'), formatConnecting('publisher_identity')],
    list_creatives: [
      { fields: ['creative_id', 'created_at', 'updated_at'], sort: { field: 'updated_at', direction: 'desc' } },
      { fields: ['creative_id', 'created_date', 'updated_date'], sort: { field: 'updated_date', direction: 'desc' } },
    ],
  },
};

// ---------------------------------------------------------------- recording

/**
 * The four kinds of case: a handler's answer and an application's request,
 * through the conversion alone (every tool) and through the whole SDK (every
 * tool a server can register, every tool a client can call).
 */
const KINDS = ['answer', 'request', 'answer end to end', 'request end to end'];

/**
 * Every case with its input, in a stable order. `samples` are more requests, by
 * tool. `recordedFrom` is what the baseline is given in place of the input.
 */
function inputs(sdk, samples) {
  const cases = [];
  const both = (kind, tool, name, input, more) => {
    cases.push({ kind, tool, name, input, ...more });
    cases.push({ kind: `${kind} end to end`, tool, name, input, ...more });
  };
  for (const [tool, directions] of toolDirections(sdk)) {
    for (const [name, input] of directions.includes('sync') ? payloads(sdk, tool, 'sync') : []) {
      cases.push({ kind: 'answer', tool, name, input });
      if (SERVED_TOOLS.includes(tool)) cases.push({ kind: 'answer end to end', tool, name, input });
    }
    if (WRITTEN_FOR_4_0[tool]) both('answer', tool, 'written for 4.0', WRITTEN_FOR_4_0[tool]);
    if (NEW_IN_3_3_7[tool]) both('answer', tool, 'new in 3.3.7', NEW_IN_3_3_7[tool]);
    for (const kind of ['answer', 'request']) {
      const [input, recordedFrom] = RENAMED_IN_4_0[kind][tool] ?? [];
      if (input) both(kind, tool, 'in 4.0 names', input, { recordedFrom });
    }
    if (!directions.includes('request') || tool === 'get_adcp_capabilities') continue;
    for (const [index, input] of (samples.get(tool) ?? []).entries()) {
      cases.push({ kind: 'request end to end', tool, name: `sample ${index}`, input });
    }
    // A request with 3.3 fields is mostly refused for an older seller, so each
    // release's own requests are sent as well.
    for (const written of RELEASES) {
      for (const [name, input] of payloads(sdk, tool, 'request', written)) {
        both('request', tool, `${written} ${name}`, input);
      }
    }
    for (const [name, input] of Object.entries(VALUE_DEPENDENT[tool] ?? {})) both('request', tool, name, input);
  }
  return cases;
}

/** Run `cases` through `sdk`: each peer's payload, in the order given. */
async function* receive(sdk, cases, { applicationRelease }) {
  const buyers = new Map();
  const tools = [...new Set(cases.map(entry => entry.tool))].filter(tool => tool !== 'get_adcp_capabilities');
  let answers = new Map();
  const call = serve(sdk, { get: tool => answers.get(tool) });
  try {
    for (const { kind, tool, input } of cases) {
      const received = {};
      for (const release of RELEASES) {
        if (kind === 'answer') received[release] = answerFor(sdk, tool, input, release, applicationRelease);
        else if (kind === 'request') received[release] = requestFor(sdk, tool, input, release, applicationRelease);
        else if (kind === 'answer end to end') {
          answers = new Map([[tool, withoutSecrets(input)]]);
          received[release] = await call(tool, release);
          // The framework dates a confirmation the handler left undated.
          if (received[release]?.confirmed_at && !input.confirmed_at) received[release].confirmed_at = 'now';
        } else {
          if (!buyers.has(release)) buyers.set(release, await connectBuyer(sdk, tools, release));
          received[release] = await buyers.get(release).call(tool, input);
        }
      }
      yield received;
    }
  } finally {
    for (const buyer of buyers.values()) await buyer.close();
  }
}

/** The server refuses to pass on a delivery configuration it cannot check for credentials. */
function withoutSecrets(value) {
  if (Array.isArray(value)) return value.map(withoutSecrets);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== 'reporting_delivery_configs')
      .map(([key, entry]) => [key, withoutSecrets(entry)])
  );
}

/** Every case with what each peer received, as changes to the input. */
async function record(sdk, options) {
  const cases = inputs(sdk, options.samples ?? new Map());
  const results = receive(
    sdk,
    cases.map(({ recordedFrom, ...entry }) => (recordedFrom ? { ...entry, input: recordedFrom } : entry)),
    options
  );
  for (const entry of cases) {
    delete entry.recordedFrom;
    const { value } = await results.next();
    entry.received = Object.fromEntries(
      Object.entries(value).map(([release, payload]) => [release, changes(entry.input, plain(payload))])
    );
  }
  await results.return();
  return cases;
}

/** As it goes on the wire: no undefined members. */
const plain = value => (value === undefined ? null : JSON.parse(JSON.stringify(value)));

module.exports = {
  KINDS,
  RELEASES,
  SERVED_TOOLS,
  WRITTEN_IN,
  changes,
  loadSdk,
  plain,
  receive,
  record,
};
