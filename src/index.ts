#!/usr/bin/env node

import express, { Request, Response, NextFunction } from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { RateLimiter } from './utils/rate-limiter.js';
import { TenantManager, extractTenantId } from './utils/tenant-context.js';
import { loadTenantConfigs, validateTenantConfigs } from './utils/tenant-config.js';
import { getDocumentTools } from './tools/documents.js';
import { getContactTools } from './tools/contacts.js';
import { getProductTools } from './tools/products.js';
import { getTreasuryTools } from './tools/treasuries.js';
import { getExpensesAccountTools } from './tools/expenses-accounts.js';
import { getNumberingSeriesTools } from './tools/numbering-series.js';
import { getSalesChannelTools } from './tools/sales-channels.js';
import { getPaymentTools } from './tools/payments.js';
import { getTaxTools } from './tools/taxes.js';
import { getContactGroupTools } from './tools/contact-groups.js';
import { getRemittanceTools } from './tools/remittances.js';
import { getServiceTools } from './tools/services.js';
import { getWarehouseTools } from './tools/warehouses.js';

// Shared state across requests
const tenantConfigs = loadTenantConfigs();
validateTenantConfigs(tenantConfigs);

const tenantManager = new TenantManager();
for (const config of tenantConfigs) {
  tenantManager.registerTenant(config);
}

const rateLimiter = new RateLimiter({
  maxRequests: 100,
  windowMs: 60000,
  toolLimits: {
    create_document: { maxRequests: 20, windowMs: 60000 },
    delete_document: { maxRequests: 10, windowMs: 60000 },
    create_contact: { maxRequests: 20, windowMs: 60000 },
    delete_contact: { maxRequests: 10, windowMs: 60000 },
    update_contact: { maxRequests: 30, windowMs: 60000 },
    update_document: { maxRequests: 30, windowMs: 60000 },
    list_contacts: { maxRequests: 200, windowMs: 60000 },
    list_documents: { maxRequests: 200, windowMs: 60000 },
    get_contact: { maxRequests: 200, windowMs: 60000 },
    get_document: { maxRequests: 200, windowMs: 60000 },
  },
});

function buildServer(): Server {
  const defaultTenant = tenantManager.getDefaultTenant();
  if (!defaultTenant) {
    console.error('Error: No default tenant available');
    process.exit(1);
  }

  const allTools = {
    ...getDocumentTools(defaultTenant.client),
    ...getContactTools(defaultTenant.client),
    ...getProductTools(defaultTenant.client),
    ...getTreasuryTools(defaultTenant.client),
    ...getExpensesAccountTools(defaultTenant.client),
    ...getNumberingSeriesTools(defaultTenant.client),
    ...getSalesChannelTools(defaultTenant.client),
    ...getPaymentTools(defaultTenant.client),
    ...getTaxTools(defaultTenant.client),
    ...getContactGroupTools(defaultTenant.client),
    ...getRemittanceTools(defaultTenant.client),
    ...getServiceTools(defaultTenant.client),
    ...getWarehouseTools(defaultTenant.client),
  };

  const server = new Server(
    { name: 'mcp-holded', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(allTools).map(([name, tool]) => ({
      name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    const requestedTenantId = extractTenantId(args);
    const tenantContext = requestedTenantId
      ? tenantManager.getTenant(requestedTenantId)
      : tenantManager.getDefaultTenant();

    if (!tenantContext) {
      const errorMsg = requestedTenantId
        ? `Tenant '${requestedTenantId}' not found`
        : 'No default tenant available';
      return {
        content: [{ type: 'text', text: JSON.stringify({ error: errorMsg }) }],
        isError: true,
      };
    }

    if (!tenantContext.config.enabled) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: 'Tenant disabled',
              message: `Tenant '${tenantContext.tenantId}' is currently disabled`,
            }),
          },
        ],
        isError: true,
      };
    }

    const tenantTools = {
      ...getDocumentTools(tenantContext.client),
      ...getContactTools(tenantContext.client),
      ...getProductTools(tenantContext.client),
      ...getTreasuryTools(tenantContext.client),
      ...getExpensesAccountTools(tenantContext.client),
      ...getNumberingSeriesTools(tenantContext.client),
      ...getSalesChannelTools(tenantContext.client),
      ...getPaymentTools(tenantContext.client),
      ...getTaxTools(tenantContext.client),
      ...getContactGroupTools(tenantContext.client),
      ...getRemittanceTools(tenantContext.client),
      ...getServiceTools(tenantContext.client),
      ...getWarehouseTools(tenantContext.client),
    };

    const tool = tenantTools[name as keyof typeof tenantTools];
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }

    const rateLimit = await rateLimiter.checkLimit(name);
    if (!rateLimit.allowed) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: 'Rate limit exceeded',
              message: `Too many requests for tool '${name}'. Please retry after ${rateLimit.retryAfter} seconds.`,
              retryAfter: rateLimit.retryAfter,
              resetTime: rateLimit.resetTime,
            }),
          },
        ],
        isError: true,
      };
    }

    try {
      const result = await tool.handler(args as never);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        content: [{ type: 'text', text: `Error: ${errorMessage}` }],
        isError: true,
      };
    }
  });

  return server;
}

async function startHttp(port: number): Promise<void> {
  const authToken = process.env.MCP_AUTH_TOKEN;

  const app = express();
  app.use(express.json());

  if (authToken) {
    app.use('/mcp', (req: Request, res: Response, next: NextFunction) => {
      const header = req.headers.authorization;
      if (header !== `Bearer ${authToken}`) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      next();
    });
  } else {
    console.error('Warning: MCP_AUTH_TOKEN not set — endpoint is unprotected');
  }

  app.all('/mcp', async (req: Request, res: Response) => {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    await server.connect(transport);
    try {
      await transport.handleRequest(req, res, req.body);
    } finally {
      await server.close();
    }
  });

  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok' });
  });

  app.listen(port, '0.0.0.0', () => {
    console.error(`Holded MCP Server running on HTTP :${port}`);
    console.error(`MCP endpoint: http://0.0.0.0:${port}/mcp`);
  });
}

async function startStdio(): Promise<void> {
  const server = buildServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('Holded MCP Server running on stdio');
}

async function main(): Promise<void> {
  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : undefined;
  if (port) {
    await startHttp(port);
  } else {
    await startStdio();
  }
}

main().catch((error) => {
  console.error('Fatal error:', error);
  process.exit(1);
});
