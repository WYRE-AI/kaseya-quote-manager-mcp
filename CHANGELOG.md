# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- **Docker image now runs on Node.js 26 (`node:26-alpine`); Node.js 22 is the minimum.** Node.js 20 reached end of life on 2026-04-30. This releases the Node 26 base image bump merged in #57.
- Release images are now signed with cosign keyless signing (Sigstore, GitHub OIDC), by digest. The release workflow pin moves to `WYRE-AI/reusable-workflows@4c8ca03`, and the caller grants `actions: read` where it was missing. See "Verifying the image" in the README.

### Added

- Initial release of the Kaseya Quote Manager (Datto Commerce) MCP server.
- Read-only access to all 20 Quote Manager resources via 39 entity tools, grouped into
  5 navigable domains: `sales`, `procurement`, `catalog`, `crm`, and `org`.
- `kqm_navigate` and `kqm_status` discovery tools.
- Pre-baked prompts: `quote-pipeline-review`, `quote-detail`, `purchasing-summary`.
- stdio and HTTP Streamable transports; gateway mode with `x-kaseya-quote-manager-api-key`
  header injection.
- Built on `@wyre-technology/node-kaseya-quote-manager`.
- **`kqm_quote_full` reads one quote with all its sections and line items in a single
  call**, by quote number (as shown to people, e.g. `Q-1001`) or numeric id.
  `kqm_quote_get` needs the numeric id, and line items are otherwise listed one section at
  a time. Requests run sequentially in pages of 100 (at most 20 pages per list, with a
  `note` when a list reaches that limit and more records may exist), a quote found by
  number is then read in full by id, section titles are returned as plain text (named and
  numeric HTML entities decoded), and sections and lines come back in `lineNumber` order.
  The `quote-detail` prompt now uses it. Read-only.
- A failed tool call now includes the vendor's HTTP status code in its error text when the
  error carries one (for example `Error (HTTP 404): Resource not found`).

### Security


- Bump vite to 8.4.3 (via lockfile refresh) to fix CVE-2026-140097 / GHSA-p4f5-76q4-ffq7 in the dev server (WYREAI-2194).
- HTTP MCP fails closed when `CONDUIT_S2S_SECRET` is empty or a known placeholder
  (CWE-306). `/mcp` requires `X-Gateway-S2S` (`t=<unix seconds>,v1=<hmac-sha256 hex>`).
  `AUTH_MODE=gateway` requires `X-Kaseya-Quote-Manager-Api-Key` on each request and does
  not fall back to `KASEYA_QUOTE_MANAGER_API_KEY`. `MCP_ALLOW_INSECURE_DEV=1` is local
  development only, skips S2S checks, and binds `127.0.0.1`. Docker and Compose publish
  the port on loopback and require the S2S secret; the gateway service has no static API key.

### Fixed

- **The HTTP transport no longer exits on a malformed request (WYREAI-741).** The request
  target was parsed against the client-supplied `Host` header, and a value that does not parse
  (or a target such as `//`) threw inside the request listener before authentication. The
  target is now parsed against a fixed base, so `Host` is no longer consulted, and a target
  that still cannot be parsed gets a `400` JSON response while the server keeps running.

- **Rate-limited tool calls no longer hang for minutes.** The client library retried a 429
  up to 3 times, waiting the full `Retry-After` each time (60 s when the header is missing).
  The client is now built with `maxRetries: 0` and the server retries instead, with a bound:
  a 429, a 5xx or a network failure is retried at most twice; a 429 waits for its
  `Retry-After`, and one longer than 10 s is not waited for; 5xx and network failures wait
  1 s, then 2 s, with up to 25% jitter; each wait is at most 10 s and all waits in one tool
  call at most 20 s. Each vendor request is retried on its own, so a tool that makes several
  requests (such as `kqm_quote_full`) repeats only the one that failed, never the reads that
  already completed. The server keeps one client per API key for the life of the process, so
  that client's 60 requests/minute limiter counts every request made with the key, across tool
  calls and retries, instead of starting each call with an empty limiter.
  When it gives up on a 429, the tool error says
  `Kaseya Quote Manager rate-limited the request (HTTP 429). Try again in N s.`
  and also returns `structuredContent: { error_type: "rate_limited", retry_after_seconds: N }`,
  with the same N in both, at least 1 (a `Retry-After: 0` reports 1 s).
  This differs from the Datto RMM server, which never retries a 429 because Datto blocks the
  caller's IP after continued requests. Here a bounded retry (at most 2 retries and 20 s of
  waiting in total) is safe because every KQM tool is read-only, so repeating a request after a
  429, a 5xx or a network failure cannot duplicate a write. A future write tool must not
  inherit this retry.

- **`kqm_status` and the unknown-tool error advised calling `kqm_navigate` to
  discover tools without qualification (and `kqm_status` claimed "all tools
  available").** Conduit suppresses `*_navigate` / `*_back` at the gateway
  (tier filtering lives in the grant resolver, which the container cannot
  see) and replaces them with `conduit__my_access`, so that advice pointed
  callers behind the gateway at a tool that returns method-not-found. Both
  strings now point to `conduit__my_access` for gateway callers and keep
  `kqm_navigate` as the standalone-mode discovery path. The tool itself is
  unchanged. (WYRE-AI/conduit#1236)

### Tests

- Handler-level unit tests for all 5 domain modules (`sales`, `procurement`, `catalog`,
  `crm`, `org`), covering all 39 entity tools. Each test mocks the underlying
  `KaseyaQuoteManagerClient` and invokes the exported `handleCall` directly, asserting
  both the outbound request shape (method + mapped params/id) and the response
  transformation, plus the unknown-tool and rejected-API-call paths. Domain handler
  files (`src/domains/{sales,procurement,catalog,crm,org}.ts`) go from ~5-10% to 100%
  statement coverage.
