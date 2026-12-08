import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { getNavigationTools, DOMAINS } from './domains/navigation.js';
import { getDomainHandler } from './domains/index.js';
import { getCredentials } from './utils/client.js';
import { runWithRetryBudget, toolErrorResult } from './utils/rate-limit.js';
import { logger } from './utils/logger.js';
import type { DomainName } from './utils/types.js';
import { registerPromptHandlers } from './prompts.js';

/**
 * The text of a failed tool call. Vendor errors (KaseyaQuoteManagerError and its subclasses,
 * such as NotFoundError and RateLimitError) carry the HTTP status in `statusCode`; it is
 * included so the caller sees the vendor's own status, not just the message.
 */
export function formatToolError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  let status = (error as { statusCode?: unknown } | null)?.statusCode;
  // The client's ServerError always sets statusCode 500 and keeps the vendor's
  // real 5xx status only in its message ("Server error: 503"), so prefer that.
  const vendor = /^Server error: (5\d\d)\b/.exec(message);
  if (status === 500 && vendor) status = Number(vendor[1]);
  return typeof status === 'number' ? `Error (HTTP ${status}): ${message}` : `Error: ${message}`;
}

export function createServer(): Server {
  const server = new Server(
    { name: 'kaseya-quote-manager-mcp', version: '1.0.0' },
    {
      capabilities: {
        tools: {},
        logging: {},
        prompts: {},
      },
    }
  );

  // Register prompt handlers
  registerPromptHandlers(server);

  // Return ALL tools upfront — navigation is a stateless help/discovery tool
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const allTools = [...getNavigationTools()];
    for (const domain of DOMAINS) {
      const handler = await getDomainHandler(domain);
      allTools.push(...handler.getTools());
    }
    return { tools: allTools };
  });

  // Route tool calls
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;

    // Navigation: navigate (stateless discovery aid)
    if (name === 'kqm_navigate') {
      const domain = (args?.domain as string) as DomainName;
      if (!DOMAINS.includes(domain)) {
        return {
          content: [{ type: 'text' as const, text: `Invalid domain: ${domain}. Valid: ${DOMAINS.join(', ')}` }],
          isError: true,
        };
      }

      const handler = await getDomainHandler(domain);
      const tools = handler.getTools().map(t => `${t.name}: ${t.description}`);

      return {
        content: [{
          type: 'text' as const,
          text: `Domain: ${domain}\n\nAvailable tools:\n${tools.join('\n')}`,
        }],
      };
    }

    // Navigation: status
    if (name === 'kqm_status') {
      const creds = getCredentials();
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({
            connected: !!creds,
            domains: DOMAINS,
            status: 'No domain selected. Call conduit__my_access to see which tools you can use under the gateway, or kqm_navigate to browse tools by domain when running standalone.',
          }, null, 2),
        }],
      };
    }

    // Domain tool calls — try every domain handler
    for (const domain of DOMAINS) {
      const handler = await getDomainHandler(domain);
      const toolNames = handler.getTools().map(t => t.name);
      if (toolNames.includes(name)) {
        try {
          // Each vendor request is retried on its own (getClient); the handler is
          // never re-run, so completed reads are not repeated. All requests in this
          // call share one retry budget.
          return await runWithRetryBudget(() =>
            handler.handleCall(name, (args || {}) as Record<string, unknown>, extra));
        } catch (error) {
          logger.error('Tool call failed', { tool: name, error: (error as Error).message });
          // The vendor-status text, plus retry_after_seconds when a 429 gave up.
          return toolErrorResult(error, formatToolError(error));
        }
      }
    }

    return {
      content: [{ type: 'text' as const, text: `Unknown tool: ${name}. Call conduit__my_access to see which tools you can use under the gateway, or kqm_navigate to browse available tools when running standalone.` }],
      isError: true,
    };
  });

  return server;
}
