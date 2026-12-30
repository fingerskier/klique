import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

export async function serve(g) {
  const server = new McpServer({ name: 'klique', version: '0.1.0' })
  function tool(name, description, inputSchema, fn) {
    server.registerTool(
      name,
      { description, inputSchema, annotations: { readOnlyHint: true } },
      async (args) => ({
        content: [{ type: 'text', text: JSON.stringify(await fn(args)) }],
      }),
    )
  }
  tool(
    'search',
    'Rank files by path and vector similarity. Use returned IDs with neighbors.',
    {
      query: z.string().min(1).max(2000),
      limit: z.number().int().min(1).max(100).optional(),
    },
    (a) => g.search(a.query, a.limit),
  )
  tool(
    'neighbors',
    'Incoming and outgoing graph edges (extracted and inferred with evidence) for an exact node ID, including entity:* nodes. Filter with includeInferred or minConfidence.',
    {
      id: z.string().min(1),
      includeInferred: z.boolean().optional(),
      minConfidence: z.number().min(0).max(1).optional(),
    },
    (a) =>
      g.neighbors(a.id, {
        includeInferred: a.includeInferred ?? true,
        minConfidence: a.minConfidence ?? 0,
      }),
  )
  tool(
    'status',
    'Local and replicated roots, entity/inferred counts, file counts and last watcher activity.',
    {},
    () => g.status(),
  )
  await server.connect(new StdioServerTransport())
}
