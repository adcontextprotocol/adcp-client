// Server-middleware integration tests for schema-driven validation (issue #688).
// Exercises createAdcpServer's opt-in request/response validator against real handlers.

const { test, describe } = require('node:test');
const assert = require('node:assert');

const { InMemoryStateStore } = require('../../dist/lib/index.js');
const { createAdcpServer } = require('../../dist/lib/server/legacy/v5/index.js');
const { createIdempotencyStore, memoryBackend } = require('../../dist/lib/server/index.js');

async function callTool(server, toolName, params, clientId) {
  const raw = await server.dispatchTestRequest(
    {
      method: 'tools/call',
      params: { name: toolName, arguments: params ?? {} },
    },
    clientId ? { authInfo: { token: 'redacted', clientId, scopes: [] } } : undefined
  );
  return raw;
}

const VALID_GET_PRODUCTS = {
  brief: 'test campaign',
  promoted_offering: 'shoes',
  buying_mode: 'brief',
};

// refine_proposals is defined from AdCP 3.2.
const PROPOSAL_NEGOTIATION_ADCP_VERSION = '3.2.7';
const IDEMPOTENCY_TTL_SECONDS = 3600;
const REFINING_BUYER = 'buyer-a';
// `refinements` must hold at least one entry, so the refinement validator rejects it.
const EMPTY_REFINE_PROPOSALS = {
  adcp_version: '3.2',
  adcp_major_version: 3,
  idempotency_key: 'empty-refinements-key-0001',
  refinements: [],
};

describe('createAdcpServer validation middleware', () => {
  describe('requests: "strict"', () => {
    test('rejects malformed requests with INVALID_REQUEST before dispatch', async () => {
      let handlerCalled = false;
      const server = createAdcpServer({
        name: 'test',
        version: '0.0.1',
        stateStore: new InMemoryStateStore(),
        validation: { requests: 'strict' },
        mediaBuy: {
          getProducts: async () => {
            handlerCalled = true;
            return { products: [] };
          },
        },
      });

      const res = await callTool(server, 'get_products', {}); // missing required fields
      assert.strictEqual(handlerCalled, false, 'handler must not run when request fails schema');
      assert.strictEqual(res.isError, true);
      assert.strictEqual(res.structuredContent.adcp_error.code, 'INVALID_REQUEST');
      assert.ok(res.structuredContent.adcp_error.field, 'expected field pointer on error');
      assert.strictEqual(res.structuredContent.adcp_error.details.side, 'request');
    });

    test('accepts valid requests unchanged', async () => {
      const server = createAdcpServer({
        name: 'test',
        version: '0.0.1',
        stateStore: new InMemoryStateStore(),
        validation: { requests: 'strict' },
        mediaBuy: {
          // 3.1.0-beta.2 made envelope `status` required on every response.
          // 3.1.0-beta.3's get_products response also requires `cache_scope`
          // (declares the two-layer cache model per response — see schema).
          getProducts: async () => ({ status: 'completed', cache_scope: 'public', products: [] }),
        },
      });

      const res = await callTool(server, 'get_products', VALID_GET_PRODUCTS);
      assert.notStrictEqual(res.isError, true);
      assert.ok(Array.isArray(res.structuredContent.products));
    });

    // The spec's code for a request that fails its schema is INVALID_REQUEST;
    // VALIDATION_ERROR is reserved for failures beyond schema validation (#3674).
    describe('every framework request-schema path answers INVALID_REQUEST', () => {
      const strictServer = handlers =>
        createAdcpServer({
          name: 'test',
          version: '0.0.1',
          stateStore: new InMemoryStateStore(),
          validation: { requests: 'strict' },
          ...handlers,
        });
      const assertRequestSchemaRejection = (res, field) => {
        assert.strictEqual(res.isError, true, JSON.stringify(res.structuredContent));
        const error = res.structuredContent.adcp_error;
        assert.strictEqual(error.code, 'INVALID_REQUEST');
        assert.strictEqual(error.recovery, 'correctable');
        assert.strictEqual(error.field, field);
        assert.strictEqual(error.details.side, 'request');
        assert.ok(error.issues.length > 0, 'issues stay on the envelope');
        assert.deepStrictEqual(error.details.issues, error.issues);
      };

      test('a mutating tool without idempotency_key', async () => {
        let handlerCalled = false;
        const server = strictServer({
          mediaBuy: {
            createMediaBuy: async () => {
              handlerCalled = true;
              return {};
            },
          },
        });
        const context = { correlation_id: 'missing-idempotency-key' };
        const res = await callTool(server, 'create_media_buy', {
          account: { account_id: 'acct-1' },
          brand: { domain: 'example.com' },
          start_time: 'asap',
          end_time: '2027-01-01T00:00:00Z',
          packages: [{ product_id: 'product-1', budget: 5000, pricing_option_id: 'pricing-1' }],
          context,
        });
        assert.strictEqual(handlerCalled, false);
        assertRequestSchemaRejection(res, 'idempotency_key');
        assert.deepStrictEqual(res.structuredContent.context, context);
      });

      test('get_adcp_capabilities', async () => {
        const res = await callTool(strictServer({}), 'get_adcp_capabilities', { protocols: ['not_a_protocol'] });
        assertRequestSchemaRejection(res, 'protocols[0]');
      });

      // frameworkRequestRejectionCode carves refine_proposals out: its
      // validator mixes shape checks with business rules, so it keeps
      // VALIDATION_ERROR while a sibling spec tool on the same server flips.
      test('refine_proposals keeps VALIDATION_ERROR while get_products answers INVALID_REQUEST', async () => {
        const handlerCalls = [];
        const server = strictServer({
          adcpVersion: PROPOSAL_NEGOTIATION_ADCP_VERSION,
          idempotency: createIdempotencyStore({
            backend: memoryBackend({ sweepIntervalMs: 0 }),
            ttlSeconds: IDEMPOTENCY_TTL_SECONDS,
          }),
          resolveIdempotencyPrincipal: ctx => ctx.proposalRefinementScope?.principal_id,
          mediaBuy: {
            getProducts: async () => {
              handlerCalls.push('get_products');
              return { products: [] };
            },
          },
          proposalNegotiation: {
            capabilities: { supported_dimensions: [] },
            resolveScope: ctx => ({ tenant_id: 'seller-tenant', principal_id: ctx.authInfo.clientId }),
            refineProposals: async () => {
              handlerCalls.push('refine_proposals');
              return { status: 'completed', results: [], products: [] };
            },
          },
        });

        const refine = await callTool(server, 'refine_proposals', EMPTY_REFINE_PROPOSALS, REFINING_BUYER);
        assert.strictEqual(refine.isError, true, JSON.stringify(refine.structuredContent));
        const refineError = refine.structuredContent.adcp_error;
        assert.strictEqual(refineError.code, 'VALIDATION_ERROR');
        assert.strictEqual(refineError.field, 'refinements');
        assert.strictEqual(refineError.details.side, 'request');

        const products = await callTool(server, 'get_products', {}, REFINING_BUYER);
        assertRequestSchemaRejection(products, 'buying_mode');
        assert.deepStrictEqual(handlerCalls, []);
      });
    });
  });

  describe('requests: "warn"', () => {
    test('logs warning but still dispatches', async () => {
      const warnings = [];
      const logger = {
        info: () => {},
        warn: (msg, meta) => warnings.push({ msg, meta }),
        error: () => {},
        debug: () => {},
      };
      let handlerCalled = false;
      const server = createAdcpServer({
        name: 'test',
        version: '0.0.1',
        stateStore: new InMemoryStateStore(),
        logger,
        validation: { requests: 'warn' },
        mediaBuy: {
          getProducts: async () => {
            handlerCalled = true;
            return { products: [] };
          },
        },
      });

      await callTool(server, 'get_products', {});
      assert.strictEqual(handlerCalled, true, 'warn mode must not block dispatch');
      const validationWarnings = warnings.filter(w => w.msg.includes('Schema validation warning (request)'));
      assert.ok(validationWarnings.length > 0, 'expected at least one validation warning in logger');
    });
  });

  describe('requests: "off"', () => {
    test('does not validate when explicitly disabled', async () => {
      let handlerCalled = false;
      const server = createAdcpServer({
        name: 'test',
        version: '0.0.1',
        stateStore: new InMemoryStateStore(),
        validation: { requests: 'off' },
        mediaBuy: {
          getProducts: async () => {
            handlerCalled = true;
            return { products: [] };
          },
        },
      });

      await callTool(server, 'get_products', {});
      assert.strictEqual(handlerCalled, true, 'off mode must not block dispatch');
    });
  });

  describe('responses', () => {
    test('strict: drift in handler response surfaces VALIDATION_ERROR', async () => {
      const server = createAdcpServer({
        name: 'test',
        version: '0.0.1',
        stateStore: new InMemoryStateStore(),
        validation: { responses: 'strict' },
        mediaBuy: {
          // Drift: products should be an array, not a string.
          getProducts: async () => ({ products: 'oops' }),
        },
      });

      const res = await callTool(server, 'get_products', VALID_GET_PRODUCTS);
      assert.strictEqual(res.isError, true);
      assert.strictEqual(res.structuredContent.adcp_error.code, 'VALIDATION_ERROR');
      assert.strictEqual(res.structuredContent.adcp_error.details.side, 'response');
    });

    test('warn: drift in response logs but returns response unchanged', async () => {
      const warnings = [];
      const logger = {
        info: () => {},
        warn: (msg, meta) => warnings.push({ msg, meta }),
        error: () => {},
        debug: () => {},
      };
      const server = createAdcpServer({
        name: 'test',
        version: '0.0.1',
        stateStore: new InMemoryStateStore(),
        logger,
        validation: { responses: 'warn' },
        mediaBuy: {
          getProducts: async () => ({ products: 'oops' }),
        },
      });

      const res = await callTool(server, 'get_products', VALID_GET_PRODUCTS);
      assert.notStrictEqual(res.isError, true, 'warn mode should not turn the response into an error');
      assert.strictEqual(res.structuredContent.products, 'oops', 'original response passes through');
      const validationWarnings = warnings.filter(w => w.msg.includes('Schema validation warning (response)'));
      assert.ok(validationWarnings.length > 0);
    });

    test('valid handler responses pass strict mode', async () => {
      const server = createAdcpServer({
        name: 'test',
        version: '0.0.1',
        stateStore: new InMemoryStateStore(),
        validation: { responses: 'strict' },
        mediaBuy: {
          // 3.1.0-beta.2 made envelope `status` required on every response.
          // 3.1.0-beta.3's get_products response also requires `cache_scope`
          // (declares the two-layer cache model per response — see schema).
          getProducts: async () => ({ status: 'completed', cache_scope: 'public', products: [] }),
        },
      });

      const res = await callTool(server, 'get_products', VALID_GET_PRODUCTS);
      assert.notStrictEqual(res.isError, true);
    });

    test('strict: media-buy payload status is split from envelope status before validation', async () => {
      const server = createAdcpServer({
        name: 'test',
        version: '0.0.1',
        stateStore: new InMemoryStateStore(),
        validation: { requests: 'off', responses: 'strict' },
        mediaBuy: {
          createMediaBuy: async () => ({
            media_buy_id: 'mb_1',
            status: 'pending_creatives',
            packages: [],
          }),
        },
      });

      const res = await callTool(server, 'create_media_buy', {});
      assert.notStrictEqual(res.isError, true);
      assert.strictEqual(res.structuredContent.status, 'completed');
      assert.strictEqual(res.structuredContent.media_buy_status, 'pending_creatives');
    });
  });

  // Default selector: no `validation` config at all — the dispatcher
  // reads `process.env.NODE_ENV` once at server construction and picks
  // 'strict' in dev/test, 'off' in prod. Tests here capture the current
  // env, mutate it around each construction, and restore after. Without
  // this canary a future refactor that inlines the wrong default (e.g.
  // 'warn' everywhere) has nothing to trip it.
  describe('responses: unset (default selector on NODE_ENV)', () => {
    const originalEnv = process.env.NODE_ENV;

    test('dev default (NODE_ENV unset) fails drifted responses with VALIDATION_ERROR', async () => {
      delete process.env.NODE_ENV;
      try {
        const server = createAdcpServer({
          name: 'test',
          version: '0.0.1',
          stateStore: new InMemoryStateStore(),
          mediaBuy: { getProducts: async () => ({ products: 'oops' }) },
        });
        const res = await callTool(server, 'get_products', VALID_GET_PRODUCTS);
        assert.strictEqual(res.isError, true);
        assert.strictEqual(res.structuredContent.adcp_error.code, 'VALIDATION_ERROR');
        assert.strictEqual(res.structuredContent.adcp_error.details.side, 'response');
      } finally {
        if (originalEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalEnv;
      }
    });

    test('production default (NODE_ENV=production) lets drifted responses through', async () => {
      process.env.NODE_ENV = 'production';
      try {
        const server = createAdcpServer({
          name: 'test',
          version: '0.0.1',
          stateStore: new InMemoryStateStore(),
          mediaBuy: { getProducts: async () => ({ products: 'oops' }) },
        });
        const res = await callTool(server, 'get_products', VALID_GET_PRODUCTS);
        assert.notStrictEqual(res.isError, true, 'prod default must not validate responses');
        assert.strictEqual(res.structuredContent.products, 'oops');
      } finally {
        if (originalEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalEnv;
      }
    });

    test('schemaPath is gated behind exposeErrorDetails', async () => {
      process.env.NODE_ENV = 'production';
      try {
        const server = createAdcpServer({
          name: 'test',
          version: '0.0.1',
          stateStore: new InMemoryStateStore(),
          validation: { responses: 'strict' },
          // exposeErrorDetails defaults to false when NODE_ENV=production
          mediaBuy: { getProducts: async () => ({ products: 'oops' }) },
        });
        const res = await callTool(server, 'get_products', VALID_GET_PRODUCTS);
        assert.strictEqual(res.structuredContent.adcp_error.code, 'VALIDATION_ERROR');
        const issues = res.structuredContent.adcp_error.issues;
        assert.ok(Array.isArray(issues) && issues.length > 0, 'issues must live at top level of adcp_error');
        // Spec convention: issues also mirrored inside details for buyers that
        // index details.issues today. See src/lib/validation/schema-errors.ts.
        assert.deepStrictEqual(
          res.structuredContent.adcp_error.details.issues,
          issues,
          'details.issues must mirror top-level issues'
        );
        for (const issue of issues) {
          assert.strictEqual(issue.schemaPath, undefined, 'schemaPath must not leak when exposeErrorDetails is off');
          assert.ok(issue.pointer, 'pointer still present');
          assert.ok(issue.keyword, 'keyword still present');
        }
      } finally {
        if (originalEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalEnv;
      }
    });

    test('schemaPath is present when exposeErrorDetails is on', async () => {
      delete process.env.NODE_ENV;
      try {
        const server = createAdcpServer({
          name: 'test',
          version: '0.0.1',
          stateStore: new InMemoryStateStore(),
          validation: { responses: 'strict' },
          mediaBuy: { getProducts: async () => ({ products: 'oops' }) },
        });
        const res = await callTool(server, 'get_products', VALID_GET_PRODUCTS);
        const issues = res.structuredContent.adcp_error.issues;
        assert.ok(issues.some(i => typeof i.schemaPath === 'string' && i.schemaPath.length > 0));
      } finally {
        if (originalEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalEnv;
      }
    });
  });
});
