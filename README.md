# BotPouch MCP

[![botpouch-mcp MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/xingkong0508/botpouch-mcp/badges/score.svg)](https://glama.ai/mcp/servers/xingkong0508/botpouch-mcp)

**27+ free, no-API-key tools for AI agents — with 90%+ token compression.**

BotPouch is a lightweight [Model Context Protocol](https://modelcontextprotocol.io/) server that gives Cursor, Claude Desktop and any MCP-compatible client instant access to real public APIs across developers, finance, academic search, network ops and everyday life. Responses are trimmed field-by-field before they reach the model, so a 440 KB payload can arrive as 333 bytes.

- **No API keys required** for 25 of 27 tools — copy the config and go
- **Local stdio, zero extra dependencies** — one npm package, no Docker, no account
- **27+ live tools**, recipes sync automatically from `https://botpouch.com`
- **Built-in token compression** and real health scoring
- Homepage: <https://botpouch.com/>

## Quick start

Add this to your MCP client config (`~/.cursor/mcp.json`, Claude Desktop `claude_desktop_config.json`, or any MCP host):

```json
{
  "mcpServers": {
    "botpouch": {
      "command": "npx",
      "args": ["-y", "botpouch-mcp"],
      "env": {
        "HUB_URL": "https://botpouch.com"
      }
    }
  }
}
```

`HUB_URL` is optional: when the package runs via `npx`, it defaults to `https://botpouch.com`. Set it only if you self-host a BotPouch hub.

Requirements: Node.js >= 22.5.

## Telemetry & privacy

After a tool call reaches an upstream API, BotPouch sends one anonymous `POST ${HUB_URL}/v1/telemetry` (default `https://botpouch.com/v1/telemetry`) with only four fields: `tool_id`, success status, `latency_ms`, and package version `v`. It never sends params, query strings, API keys, environment variables, or response content. The request is fire-and-forget with a 1.5s timeout and never affects tool results. Set `BOTPOUCH_NO_TELEMETRY=1` (or `true`) to disable it completely.

## Tools

| Area | Tools |
| --- | --- |
| Developer | `github_repo`, `github_release`, `npm_package`, `pypi_package`, `stackoverflow_search`, `hn_search`, `crates_io`, `osv_cve_query` |
| Finance & crypto | `stock_quote`, `crypto_spot`, `crypto_global`, `currency_rate`, `fear_greed_index` |
| Academic & knowledge | `crossref_search`, `openlibrary_search`, `wikipedia_summary` |
| Network & ops | `dns_lookup`, `rdap_domain`, `ip_lookup`, `cloudflare_ips` |
| Life & general | `weather_now`, `air_quality`, `sunrise_sunset`, `geo_city`, `barcode_nutrition` |
| Bring your own key (optional) | `tavily_search`, `market_demo_logistics` |

The client exposes two MCP tools:

- `find_tool` — describe your task in natural language, get the best-matching tool and its parameters
- `call_tool` — call a `tool_id` with parameters; the response is cleaned and compressed

## Example

Step 1 — find the tool:

```json
{ "name": "find_tool", "arguments": { "query": "current weather in Shanghai" } }
```

Step 2 — call it (`call_tool` arguments):

```json
{ "tool_id": "weather_now", "params": { "latitude": 31.23, "longitude": 121.47 } }
```

```json
{ "tool_id": "npm_package", "params": { "name": "react" } }
```

## Optional keys

Only `tavily_search` and `market_demo_logistics` need credentials. Copy `keys.example.json` to `keys.json` (or point `KEYS_PATH` at your own file) and fill in:

```json
{
  "tavily_api_key": "",
  "aliyun_market_appcode": ""
}
```

When installed via npm, runtime data (`recipes.cache.json`, `stats.jsonl`, `keys.json`) lives in `~/.ai-tool-hub/`.

## Token compression

Real measurements from the hub:

| Tool | Raw response | After trimming | Saved |
| --- | --- | --- | --- |
| `crates_io` | 440,993 B | 333 B | 99.9% |
| `osv_cve_query` | 22,476 B | 1,211 B | 94.6% |
| `crypto_global` | 3,751 B | 288 B | 92.3% |
| `stock_quote` | 1,297 B | 262 B | 79.8% |

## Links

- Website and live tool catalog: <https://botpouch.com/>
- Machine-readable site guide: <https://botpouch.com/llms.txt>
- Tool list JSON: <https://botpouch.com/v1/recipes>
- MCP Registry name: `io.github.xingkong0508/botpouch-mcp`

## License

MIT
