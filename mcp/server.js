#!/usr/bin/env node
// orio-mcp — the Tavily MCP server (github.com/tavily-ai/tavily-mcp), forked and
// adapted to talk to our self-hosted, Tavily-compatible OrioSearch instead of
// api.tavily.com. Two changes from upstream:
//   1. base URL → ORIO_BASE_URL (default http://orio-search:8000), run KEYLESS
//      (orio has auth.enabled:false on the internal `mcp` net), no Tavily key.
//   2. transport → Streamable HTTP (not stdio) so MetaMCP aggregates it as a
//      REMOTE server, exactly like it does the Playwright mcp-hub.
// Tool surface is trimmed to what OrioSearch actually serves: search + extract
// (no crawl/map/research upstream), and enums match orio's pydantic schema
// (search_depth basic|advanced, topic general|news) so we never 422.
import express from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";

const ORIO_BASE = (process.env.ORIO_BASE_URL || "http://orio-search:8000").replace(/\/$/, "");
const PORT = Number(process.env.PORT || 7710);

// --- OrioSearch HTTP client (keyless) -------------------------------------
async function orioPost(path, body) {
  const r = await fetch(ORIO_BASE + path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!r.ok) {
    const detail = (data && (data.detail || data.message)) || text;
    const s = typeof detail === "object" ? JSON.stringify(detail) : String(detail);
    throw new Error(`OrioSearch ${path} ${r.status}: ${s}`);
  }
  return data;
}

// Drop undefined / "" / [] so orio gets a clean payload and enum defaults apply.
function clean(obj) {
  const out = {};
  for (const k in obj) {
    const v = obj[k];
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out;
}

// --- Tool definitions (trimmed Tavily schemas → orio surface) --------------
const TOOLS = [
  {
    name: "tavily_search",
    description:
      "Search the web for current information on any topic. Use for news, facts, or data beyond your knowledge cutoff. Returns snippets and source URLs. Backed by the self-hosted OrioSearch service.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        search_depth: {
          type: "string",
          enum: ["basic", "advanced"],
          description: "'basic' = fast snippets only, 'advanced' = fetch and extract full page content",
          default: "basic",
        },
        topic: {
          type: "string",
          enum: ["general", "news"],
          description: "Search category",
          default: "general",
        },
        max_results: {
          type: "number",
          description: "Maximum number of search results to return (1-20)",
          default: 5,
          minimum: 1,
          maximum: 20,
        },
        time_range: {
          type: "string",
          enum: ["day", "week", "month", "year"],
          description: "Filter results by how far back from today to include",
        },
        include_raw_content: {
          type: "boolean",
          description: "Include the cleaned full page content of each result",
          default: false,
        },
        include_images: {
          type: "boolean",
          description: "Include a list of query-related images in the response",
          default: false,
        },
        include_domains: {
          type: "array",
          items: { type: "string" },
          description: "Only include results from these domains",
          default: [],
        },
        exclude_domains: {
          type: "array",
          items: { type: "string" },
          description: "Exclude results from these domains",
          default: [],
        },
      },
      required: ["query"],
    },
  },
  {
    name: "tavily_extract",
    description:
      "Extract clean content from one or more URLs. Returns the parsed page content in markdown or text. Backed by the self-hosted OrioSearch service.",
    inputSchema: {
      type: "object",
      properties: {
        urls: {
          type: "array",
          items: { type: "string" },
          description: "List of URLs to extract content from (1-20)",
        },
        extract_depth: {
          type: "string",
          enum: ["basic", "advanced"],
          description: "'advanced' fetches more (tables/embedded content) at higher latency",
          default: "basic",
        },
        format: {
          type: "string",
          enum: ["markdown", "text"],
          description: "Output format",
          default: "markdown",
        },
      },
      required: ["urls"],
    },
  },
];

// --- Formatters (Tavily-shaped responses → readable text) ------------------
function formatSearch(response) {
  const out = [];
  if (response.answer) out.push(`Answer: ${response.answer}`);
  out.push("Detailed Results:");
  for (const r of response.results || []) {
    out.push(`\nTitle: ${r.title}`);
    out.push(`URL: ${r.url}`);
    out.push(`Content: ${r.content}`);
    if (r.raw_content) out.push(`Raw Content: ${r.raw_content}`);
  }
  if (response.images && response.images.length) {
    out.push("\nImages:");
    response.images.forEach((img, i) => {
      const url = typeof img === "string" ? img : img.url;
      out.push(`\n[${i + 1}] URL: ${url}`);
      if (img && img.description) out.push(`   Description: ${img.description}`);
    });
  }
  return out.join("\n");
}

function formatExtract(response) {
  const out = ["Extracted Content:"];
  for (const r of response.results || []) {
    out.push(`\nURL: ${r.url}`);
    if (r.raw_content) out.push(`Content: ${r.raw_content}`);
  }
  if (response.failed_results && response.failed_results.length) {
    out.push("\nFailed:");
    for (const f of response.failed_results) out.push(`- ${f.url}: ${f.error}`);
  }
  return out.join("\n");
}

// --- MCP server (one per request — stateless Streamable HTTP) --------------
function buildServer() {
  const server = new Server(
    { name: "orio-search", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = request.params.arguments ?? {};
    try {
      if (request.params.name === "tavily_search") {
        const data = await orioPost("/search", clean({
          query: args.query,
          search_depth: args.search_depth,
          topic: args.topic,
          max_results: args.max_results,
          time_range: args.time_range,
          include_raw_content: args.include_raw_content,
          include_images: args.include_images,
          include_domains: Array.isArray(args.include_domains) ? args.include_domains : [],
          exclude_domains: Array.isArray(args.exclude_domains) ? args.exclude_domains : [],
        }));
        return { content: [{ type: "text", text: formatSearch(data) }] };
      }
      if (request.params.name === "tavily_extract") {
        const data = await orioPost("/extract", clean({
          urls: args.urls,
          extract_depth: args.extract_depth,
          format: args.format,
        }));
        return { content: [{ type: "text", text: formatExtract(data) }] };
      }
      throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${request.params.name}`);
    } catch (error) {
      if (error instanceof McpError) throw error;
      return {
        content: [{ type: "text", text: `OrioSearch error: ${error.message}` }],
        isError: true,
      };
    }
  });

  return server;
}

// --- Streamable HTTP endpoint (stateless: new server+transport per call) ---
const app = express();
app.use(express.json({ limit: "4mb" }));

app.get("/health", (_req, res) =>
  res.json({ status: "ok", service: "orio-mcp", upstream: ORIO_BASE })
);

app.post("/mcp", async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error("[orio-mcp] request error:", err);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

const methodNotAllowed = (_req, res) =>
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed." },
    id: null,
  });
app.get("/mcp", methodNotAllowed);
app.delete("/mcp", methodNotAllowed);

app.listen(PORT, () =>
  console.error(`orio-mcp (Streamable HTTP) on :${PORT} → upstream ${ORIO_BASE}`)
);
