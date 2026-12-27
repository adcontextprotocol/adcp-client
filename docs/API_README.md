# @adcp/sdk API Reference

Complete TypeScript API documentation for the **@adcp/sdk** library - the official client for the Ad Context Protocol (AdCP).

## Overview

The @adcp/sdk library provides a comprehensive, type-safe interface for interacting with AdCP agents supporting both **MCP** (Model Context Protocol) and **A2A** (Agent-to-Agent) protocols. Whether you're working with a single agent or orchestrating operations across multiple agents, this library provides the tools you need.

## Quick Start

```typescript
import { ADCPMultiAgentClient } from '@adcp/sdk';

// Configure agents
const client = new ADCPMultiAgentClient([
  { id: 'agent1', agent_uri: 'https://agent1.com', protocol: 'mcp' },
  { id: 'agent2', agent_uri: 'https://agent2.com', protocol: 'a2a' }
]);

// Execute operation
const result = await client.agent('agent1').getProducts({
  brief: 'Premium coffee brands for millennial audience'
});

if (result.status === 'completed') {
  console.log('Products:', result.data.products);
}
```

## Core Concepts

### 🎯 Client Classes

The library provides flexible client patterns for different use cases:

- **[`ADCPMultiAgentClient`](./classes/ADCPMultiAgentClient.html)** - Main entry point supporting single and multi-agent operations
- **[`AgentClient`](./classes/AgentClient.html)** - Individual agent operations with full AdCP method support
- **[`AgentCollection`](./classes/AgentCollection.html)** - Parallel operations across multiple agents

### 📦 Request/Response Types

All AdCP operations have strongly-typed request and response interfaces:

**Product Discovery:**
- [`GetProductsRequest`](./interfaces/GetProductsRequest.html) / [`GetProductsResponse`](./interfaces/GetProductsResponse.html)
- [`ListCreativeFormatsRequest`](./interfaces/ListCreativeFormatsRequest.html) / [`ListCreativeFormatsResponse`](./interfaces/ListCreativeFormatsResponse.html)

**Media Buy Lifecycle:**
- [`CreateMediaBuyRequest`](./interfaces/CreateMediaBuyRequest.html) / [`CreateMediaBuyResponse`](./interfaces/CreateMediaBuyResponse.html)
- [`UpdateMediaBuyRequest`](./type-aliases/UpdateMediaBuyRequest.html) / [`UpdateMediaBuyResponse`](./interfaces/UpdateMediaBuyResponse.html)
- [`SyncCreativesRequest`](./interfaces/SyncCreativesRequest.html) / [`SyncCreativesResponse`](./interfaces/SyncCreativesResponse.html)

**Targeting & Signals:**
- [`GetSignalsRequest`](./interfaces/GetSignalsRequest.html) / [`GetSignalsResponse`](./interfaces/GetSignalsResponse.html)
- [`ActivateSignalRequest`](./interfaces/ActivateSignalRequest.html) / [`ActivateSignalResponse`](./interfaces/ActivateSignalResponse.html)

[View all request/response types →](./index.html#interfaces)

### 🔄 Task Results

All operations return a [`TaskResult<T>`](./interfaces/TaskResult.html) with status tracking:

```typescript
interface TaskResult<T> {
  success: boolean;
  status: 'completed' | 'deferred' | 'submitted' | 'input-required' | 'working';
  data?: T;              // Response payload (present on success and structured errors)
  error?: string;        // Human-readable error message
  adcpError?: AdcpErrorInfo;  // Structured error (code, recovery, field, suggestion)
  correlationId?: string;     // Correlation ID from agent context
  deferred?: {...};      // Present when status === 'deferred'
  submitted?: {...};     // Present when status === 'submitted'
  metadata: {
    taskId: string;
    taskName: string;
    agent: { id: string; name: string; protocol: 'mcp' | 'a2a' };
    responseTimeMs: number;
    timestamp: string;
    clarificationRounds: number;
    status: TaskStatus;
    inputRequest?: InputRequest;  // Present when status === 'input-required'
    adcpVersion?: string;         // Seller-served release-precision response adcp_version
  };
}
```

### 🔐 Configuration

Multiple ways to configure agents:

```typescript
// 1. Direct construction
const client = new ADCPMultiAgentClient([...agents]);

// 2. Auto-discover from environment/config
const client = ADCPMultiAgentClient.fromConfig();

// 3. Environment variables only
const client = ADCPMultiAgentClient.fromEnv();

// 4. Specific config file
const client = ADCPMultiAgentClient.fromFile('./agents.json');

// 5. Simple single-agent setup
const client = ADCPMultiAgentClient.simple('https://agent.example.com');
```

See [`ConfigurationManager`](./classes/ConfigurationManager.html) for configuration file formats and environment variable names.

## Usage Patterns

### Single Agent Operations

```typescript
// Get agent and execute
const agent = client.agent('sales_agent');
const products = await agent.getProducts({ brief: 'Coffee brands' });

// Continue conversation if clarification needed
if (products.status === 'input-required') {
  const refined = await agent.continueConversation('Premium brands only');
}
```

### Multi-Agent Parallel Execution

```typescript
// Execute across specific agents
const results = await client.agents(['agent1', 'agent2']).getProducts({
  brief: 'Coffee brands'
});

// Or across all agents
const allResults = await client.allAgents().getProducts({
  brief: 'Coffee brands'
});

// Process results
allResults.forEach((result, i) => {
  if (result.status === 'completed') {
    console.log(`Agent ${i}: ${result.data.products.length} products`);
  }
});
```

### Property Discovery (AdCP v2.2.0+)

Build agent registries by discovering what properties agents can sell:

```typescript
import { PropertyCrawler, getPropertyIndex } from '@adcp/sdk';

// Crawl agents
const crawler = new PropertyCrawler();
await crawler.crawlAgents([
  { agent_url: 'https://agent1.com' },
  { agent_url: 'https://agent2.com' }
]);

// Query index
const index = getPropertyIndex();
const matches = index.findAgentsForProperty('domain', 'cnn.com');
```

See [`PropertyCrawler`](./classes/PropertyCrawler.html) and [`PropertyIndex`](./classes/PropertyIndex.html) for details.

## Error Handling

When a task fails, `TaskResult` provides structured error information:

```typescript
const result = await agent.getProducts(params);

if (!result.success) {
  // Human-readable summary
  console.error(result.error);

  // Structured error (when the agent returns adcp_error)
  if (result.adcpError) {
    const { code, recovery, field, suggestion, retry_after } = result.adcpError;

    if (recovery === 'transient') {
      // Retry after delay
    } else if (recovery === 'correctable' && suggestion) {
      // Fix the request using the suggestion
    }
  }

  // Correlation ID for cross-agent tracing
  console.log('Correlation:', result.correlationId);
}
```

The library also provides exception classes for transport-level failures:

- [`TaskTimeoutError`](./classes/TaskTimeoutError.html) - Operation timeouts
- [`AgentNotFoundError`](./classes/AgentNotFoundError.html) - Invalid agent ID
- [`AuthenticationRequiredError`](./classes/AuthenticationRequiredError.html) - OAuth required
- `ProtocolFeatureUnsupportedError` - Client-side protocol version preflight rejection. For example, a client pinned below AdCP 3.1 that sends 3.1-only discovery controls throws before schema validation or network dispatch. Catch this class when you need the protocol-shaped `error.adcpError` payload; catch `FeatureUnsupportedError` for broader feature-gate compatibility.

`ProtocolFeatureUnsupportedError` uses `error.code === 'UNSUPPORTED_FEATURE'` and carries `error.adcpError` with the same fields buyers see on failed task results (`code`, `recovery`, `field`, `suggestion`, `details`). The older `UnsupportedFeatureError` export from `SingleAgentClient` is a legacy custom-validation helper and is not used for these version preflights.

## Type Safety

All types are automatically generated from the AdCP JSON schemas, ensuring perfect alignment with the protocol specification:

```typescript
import type {
  GetProductsRequest,
  GetProductsResponse,
  BrandManifest,
  Product,
  Format
} from '@adcp/sdk';

// Full IntelliSense support
const request: GetProductsRequest = {
  brand_manifest: { name: 'Acme Corp' },
  brief: 'Coffee products'
};
```

## Validation

Runtime validation using Zod schemas:

```typescript
import {
  GetProductsRequestSchema,
  GetProductsResponseSchema
} from '@adcp/sdk';

// Validate request
const validRequest = GetProductsRequestSchema.parse(requestData);

// Validate response
const validResponse = GetProductsResponseSchema.parse(responseData);
```

See [`schemas.generated`](./index.html#type-aliases) for all available Zod schemas.

## Advanced Features

### Async Handlers & Webhooks

Handle asynchronous operations with automatic webhook management:

```typescript
const client = new ADCPMultiAgentClient(agents, {
  webhookUrlTemplate: 'https://myapp.com/webhook/{task_type}/{agent_id}/{operation_id}',
  handlers: {
    onGetProductsStatusChange: (response, metadata) => {
      console.log(`Status: ${metadata.status}`);
      if (metadata.status === 'completed') {
        saveProducts(response.products);
      }
    }
  }
});
```

See [`AsyncHandler`](./classes/AsyncHandler.html) for webhook configuration.

### Creative Agent Integration

Work with creative format agents:

```typescript
import { CreativeAgentClient, STANDARD_CREATIVE_AGENTS } from '@adcp/sdk';

const creativeClient = new CreativeAgentClient({
  agentUrl: STANDARD_CREATIVE_AGENTS.ADCP_REFERENCE,
  protocol: 'mcp'
});

// Migration-only: inspect a legacy named-format catalog explicitly.
// Canonical buyers discover `format_options[]` through getProducts().
const formats = await creativeClient.listFormatsLegacy();
```

See [`CreativeAgentClient`](./classes/CreativeAgentClient.html) for details.

## Protocol Support

The library seamlessly supports both protocols:

- **MCP (Model Context Protocol)** - SSE-based streaming protocol
- **A2A (Agent-to-Agent)** - REST-based protocol

Protocol is specified per-agent in configuration. All operations work identically regardless of protocol.

## Version Information

Check library and protocol versions:

```typescript
import {
  LIBRARY_VERSION,
  ADCP_VERSION,
  DEFAULT_ADCP_VERSION,
  isCompatibleWith
} from '@adcp/sdk';

console.log(`Library: ${LIBRARY_VERSION}`);
console.log(`AdCP release the types describe: ${ADCP_VERSION}`);
console.log(`AdCP release spoken by default: ${DEFAULT_ADCP_VERSION}`);

if (isCompatibleWith('2.4.0')) {
  console.log('Compatible with AdCP 2.4.0');
}
```

## Additional Resources

- **Main README**: [Getting Started Guide](../README.md)
- **Protocol Spec**: [AdCP Specification](https://github.com/adcontextprotocol/adcp)
- **Full Documentation**: [docs.adcontextprotocol.org](https://docs.adcontextprotocol.org)
- **npm Package**: [@adcp/sdk](https://www.npmjs.com/package/@adcp/sdk)
- **GitHub**: [adcontextprotocol/adcp-client](https://github.com/adcontextprotocol/adcp-client)

## Browse the API

Use the navigation below to explore all classes, interfaces, types, and utilities in the library.

---

**📚 Generated from source code with TypeDoc** • [View on GitHub](https://github.com/adcontextprotocol/adcp-client)
