<!-- cspell:ignore CHEQ cheq Paradome duid pvid referer siteverify healthcheck smarttv -->
<div align="center">
  <img src="https://raw.githubusercontent.com/cheq-ai/rti-cdn-integrations/main/assets/cheq-logo.svg">
</div>

# CHEQ RTI — CloudFront Lambda@Edge Integration

![Integration Version](https://img.shields.io/github/v/release/cheq-ai/rti-cdn-integrations?label=Integration%20Version)
![Lambda Edge Runtime](https://img.shields.io/badge/Lambda%40Edge_Runtime-Node.js_20-44cc11)
![AWS SAM CLI](https://img.shields.io/badge/AWS_SAM_CLI-v1.95.0-44cc11)

---

## Table of Contents

- [Overview](#overview)
- [Architecture](#architecture)
- [Project Structure](#project-structure)
- [Prerequisites](#prerequisites)
- [Quick Start](#quick-start)
- [Configuration Reference](#configuration-reference)
- [Request Processing Flow](#request-processing-flow)
- [Action Decision Logic](#action-decision-logic)
- [SAM Template Resources](#sam-template-resources)
- [Origin Request Policies](#origin-request-policies)
- [Interstitial](#interstitial)
- [Turnstile CAPTCHA Integration](#turnstile-captcha-integration)
- [Build, Test & Deploy](#build-test--deploy)
- [Monitoring & Debugging](#monitoring--debugging)
- [Troubleshooting](#troubleshooting)
- [Core Library Reference](#core-library-reference)
- [Additional Resources](#additional-resources)

---

## Overview

This integration deploys [CHEQ RTI (Real-Time Interception)](https://cheq.ai) as an AWS Lambda@Edge function attached to your CloudFront distribution. Every incoming request is evaluated by the RTI API to detect bots, fraud, and invalid traffic. Based on the verdict, the Lambda can:

- **Allow** — pass the request to your origin unchanged (with an `x-cheq-rti-result` header injected for origin-side visibility)
- **Block** — return HTTP 403 or 404 immediately at the edge
- **Challenge** — present a CAPTCHA/challenge page (e.g. Cloudflare Turnstile)
- **Redirect** — return HTTP 302 to a configured URL

Two deployment models are provided. Choose based on your caching strategy and security requirements:

| Solution | Lambda Trigger | Timeout | Runs on | Headers available | Recommended |
|----------|---------------|---------|---------|-------------------|-------------|
| **Viewer-Request** | Before cache | 5 s hard limit | Every request | All viewer headers automatically | **Yes** — sees every request and all headers, best fit for malicious traffic detection |
| **Origin-Request** | After cache check | 30 s | Cache misses only | Whitelisted via origin request policy (max 10) | Not recommended — misses cached requests and receives a limited header set, reducing detection accuracy |

> **Recommendation:** Use the **Viewer-Request** model. It runs on every request before the cache and has access to all viewer headers (IP, user-agent, accept-language, ...), making it the right trigger point for detecting malicious activity. The Origin-Request model can technically work but is not well-suited — it skips cached traffic entirely and only receives the headers you explicitly whitelist. (CloudFront's TLS / JA3 / JA4 fingerprint headers are the exception: they are only available to the origin-request trigger.)
>
> For a detailed comparison see [docs/LAMBDA-EDGE-COMPARISON.md](docs/LAMBDA-EDGE-COMPARISON.md).

---

## Architecture

### Origin-Request Flow vs Viewer-Request Flow

**Key difference:** Viewer-Request runs *before* the cache on every request and receives all viewer headers automatically. Origin-Request runs *after* the cache check — only on cache misses — and only receives headers you explicitly whitelist in the origin request policy. By default this means cached requests are never inspected by RTI.

You can work around the cache issue by attaching the built-in `CachingDisabled` managed cache policy, which forces every request to be a cache miss. However, this still leaves three significant drawbacks compared to Viewer-Request:

- **Headers** — you're still limited to what the origin request policy whitelists (max ~10 headers). Viewer-Request gets all of them automatically.
- **Latency** — disabling caching defeats CloudFront's main purpose and adds an extra hop (CloudFront → Lambda → Origin) on every request.
- **Cost** — origin-request invocations are billed differently and you lose all caching benefits.

### Origin-Request Flow

```
User Request
     │
     ▼
CloudFront Edge
     │
     ▼
Cache Lookup (you can configure build in caching policy "CachingDisabled" and it will be cache miss every request)
     ├─── Cache HIT ──────────────────────────────────────► Return to User
     │                                                       (RTI never runs)
     │
     └─── Cache MISS
               │
               ▼
     ┌───────────────────────────────────────────────────┐
     │  Lambda@Edge (Origin-Request, 30s timeout)        │
     │                                                   │
     │  1. shouldIgnore? ──► YES ──► pass through        │
     │  2. Call RTI API (also with a challenge session)  │
     │  3. verdict/code/reasons ──► Action               │
     │     CAPTCHA + valid session ──► treated as ALLOW  │
     │     CAPTCHA, not a page load ──► ALLOW by default │
     │         │                                         │
     │  ALLOW  │  Block (403/404)  Challenge  Redirect   │
     │         │      │                │         │       │
     └─────────┼──────┼────────────────┼─────────┼───────┘
               │      │                │         │
               │      └── Response ◄───┘         └── 302
               │          to User
               ▼
     Inject x-cheq-rti-result header
               │
               ▼
          Origin Server
```

### Viewer-Request Flow

```
User Request
     │
     ▼
CloudFront Edge
     │
     ▼
┌─────────────────────────────────────────────────────────┐
│  Lambda@Edge (Viewer-Request, 5s hard limit)             │
│  (same RTI logic as above)                               │
└─────────────────────────────────────────────────────────┘
     │
     ▼
Cache Lookup → Cache HIT / MISS → Origin
```

---

## Project Structure

```
integrations/cloudfront/
│
├── src/
│   ├── config.ts                      # All runtime configuration — edit this before deploying
│   ├── origin-request.ts              # Lambda@Edge entry point for origin-request trigger
│   ├── viewer-request.ts              # Lambda@Edge entry point for viewer-request trigger
│   ├── request-helper.ts              # Shared RTI processing logic (both lambdas call this)
│   ├── signing.ts                     # HMAC and client binding for the interstitial's mark cookie
│   ├── pause.ts                       # The wait before the interstitial's second RTI call
│   ├── response-headers.ts            # Headers of the answers the Lambda sends itself (no-store, HTML)
│   ├── turnstile-challenge-example.ts # Reference CAPTCHA challenge implementation (Cloudflare Turnstile)
│   ├── request-helper.spec.ts         # Unit tests for the handler (+ the shared behavioral suite)
│   ├── request-helper.integration.spec.ts # Shared integration suite + challenge replies, with the real decision logic
│   ├── request-helper.startup.spec.ts # What request-helper logs at load ([config], [challenge], [interstitial])
│   ├── request-helper.interstitial.spec.ts # The interstitial: page, mark, reload, log lines, both triggers
│   ├── signing.spec.ts                # Unit tests for signing.ts and the plain-header helper
│   ├── pause.spec.ts                  # Unit tests for pause.ts
│   ├── turnstile-challenge-example.spec.ts # Challenge page, reply detection, siteverify, session signing and validation
│   ├── config.spec.ts                 # The shipped config.ts: defaults and Turnstile wiring
│   └── validate-config.spec.ts        # Sanity-check that config.ts passes validation
│
├── events/
│   ├── origin-request-event.json      # Test event for sam local invoke / direct testing
│   └── viewer-request-event.json      # Test event for viewer-request testing
│
├── docs/
│   └── LAMBDA-EDGE-COMPARISON.md      # Deep-dive: origin-request vs viewer-request
│
├── test-sam-local-origin-request.ts   # Run origin-request handler directly (npx tsx)
├── test-sam-local-viewer-request.ts   # Run viewer-request handler directly (npx tsx)
├── template.yaml                      # AWS SAM template (Lambda functions + IAM + policies)
├── samconfig.toml                     # SAM deployment defaults (stack name, region, etc.)
├── tsconfig.json                      # TypeScript config (type-check only, esbuild bundles)
├── vitest.config.ts                   # Test config (per-file coverage thresholds)
└── package.json                       # npm scripts and dependencies

integrations/core/                     # Shared library (bundled by esbuild at build time)
├── helpers/
│   ├── block-page-helpers.ts          # Generates default HTML block pages (403/404)
│   ├── block-page-helpers.spec.ts     # Unit tests for block page generation
│   └── interstitial-page-helpers.ts   # The interstitial page and its script
├── models/
│   ├── config.interface.ts            # Base Config interface (all options)
│   ├── action.model.ts                # Action enum: ALLOW, CHALLENGE, BLOCK, REDIRECT
│   ├── action-strategy.model.ts       # ActionStrategy enum: ACCESS_DENIED, NOT_FOUND, REDIRECT, CAPTCHA, INTERSTITIAL
│   ├── interstitial.model.ts          # config.interstitial and the types of the interstitial's decision
│   ├── mode.model.ts                  # Mode enum: MONITORING, BLOCKING
│   ├── event-type.model.ts            # EventType enum: PAGE_LOAD, PURCHASE, SEARCH, etc.
│   ├── headers-map.model.ts           # Type for the flattened header name→value map
│   ├── route-to-event-type.model.ts   # RouteToEventType model (path + method → EventType mapping)
│   ├── rti-logger.interface.ts        # IRTILogger interface
│   ├── rti-params.model.ts            # RTI params model
│   ├── rti-request.model.ts           # RTI API request payload interface
│   ├── rti-response.model.ts          # RTI API response interface (decision, classification, etc.)
│   └── rti-service.interface.ts       # IRTIService interface
├── services/
│   ├── https-client.ts                # node:http/https keep-alive POST client with retry (used by the https services)
│   ├── https-client.spec.ts           # Unit tests for the https client
│   ├── rti-service.base.ts            # Shared request flow for the RTI callers (config, status check, JSON parse, errors)
│   ├── rti-service.base.spec.ts       # Unit tests for the shared RTI flow
│   ├── rti-https.service.ts           # node:http/https RTI caller (used by CloudFront)
│   ├── rti-https.service.spec.ts      # Unit tests for the https RTI caller
│   ├── rti.service.ts                 # fetch-based RTI caller (used by other CDNs)
│   ├── rti.service.spec.ts            # Unit tests for RTI service
│   ├── rti-helper.service.ts          # Action/strategy decision logic, challenge-reply strategy check, safe error messages
│   ├── rti-helper.service.spec.ts     # Unit tests for helper service
│   ├── interstitial.service.ts        # The interstitial: settings, decision, page and mark (shared with Cloudflare)
│   ├── rti-logger.service.base.ts     # Shared payload and error handling for the RTI loggers
│   ├── rti-logger.service.base.spec.ts # Unit tests for the shared logger logic
│   ├── rti-https-logger.service.ts    # node:http/https logger with a timeout (used by CloudFront)
│   ├── rti-https-logger.service.spec.ts # Unit tests for the https logger
│   ├── rti-logger.service.ts          # fetch-based logger (used by other CDNs)
│   └── rti-logger.service.spec.ts     # Unit tests for logger service
├── testing/                           # Shared test suites and adapters, run by every CDN integration
│   ├── shared-unit-tests.ts           # Behavioral suite (mocked decisions)
│   ├── shared-integration-tests.ts    # Integration suite (real RTIHelperService)
│   ├── test-adapter.interface.ts      # Adapter contract for the behavioral suite
│   ├── integration-test-adapter.interface.ts # Adapter contract for the integration suite
│   └── rti-response.fixture.ts        # buildRTIResponse() test factory
├── tsconfig.json                      # TypeScript config for core library
└── package.json                       # Core library package (private, devDeps only)
```

---

## Prerequisites

| Requirement | Version | Notes |
|------------|---------|-------|
| [AWS SAM CLI](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/install-sam-cli.html) | v1.95+ | Used to build and deploy |
| Node.js | 20.x | Matches Lambda runtime |
| AWS account | — | Deployed to **us-east-1** (Lambda@Edge requirement) |
| CloudFront distribution | — | Existing or create new during setup |
| CHEQ Paradome API key | — | From **Defend → Settings → Integration -> API Integration** in the Paradome platform |
| CHEQ Paradome Tag hash | — | From **Account Settings → Tags** in the Paradome platform |

---

## Quick Start

### 1. Install dependencies

```bash
cd integrations/core
npm install
cd ../cloudfront
npm install
```

Install `integrations/core` first: the tests of `integrations/cloudfront` use packages that only `npm install` in
`integrations/core` installs. Without them, `npm test` fails with `Cannot find module 'vitest'`.

### 2. Configure

Open [`src/config.ts`](src/config.ts) and set your credentials:

```typescript
export const config: CloudfrontConfig = {
     apiKey: 'YOUR_API_KEY',       // From Paradome → Defend → Settings → Integration → API Integration
     tagHash: 'YOUR_TAG_HASH',     // From Paradome → Account Settings → Tags
     mode: Mode.MONITORING,         // Start with MONITORING to observe, switch to BLOCKING to enforce
     // redirectLocation: 'https://example.com/blocked', // set it when a setting can redirect, npm test checks it (see Action Routing); default https://www.cheq.ai/
     ignorePaths: undefined, // Set the paths that should be skip the RTI logic, for example: ['/images', '/api/test', '\\.css$', '\\.js$']
     telemetry: false, // Relevant when need/want to monitor telemetry
     timeout: 2000, // RTI call timeout in ms (2000 is also the default). Lower values make cold starts time out, see Memory, CPU and Cold Starts
     debug: false, // Set to true to enable debug logging, false for production
     keepHeadersNames: [], // Optional: specify headers to keep in the request sent to the RTI, otherwise all headers will be kept
     // ... rest of config
};
```

### 3. Verify config

```bash
npm test   # runs TypeScript type-check + Vitest unit tests
```

### 4. Build

Perform build after any change you want to deploy 

```bash
sam build
```

### 5. Test locally (optional)

```bash
# Direct TypeScript execution (fastest, no Docker required)
npx tsx test-sam-local-origin-request.ts
npx tsx test-sam-local-viewer-request.ts

# SAM local invocation (requires Docker)
sam local invoke OriginRequest -e events/origin-request-event.json
sam local invoke ViewerRequest -e events/viewer-request-event.json
```

### 6. Deploy

Deploy after any change to the code or SAM template (always run `sam build` first).

```bash
# Standard deploy (creates a new IAM role automatically)
sam deploy --region us-east-1

# Deploy using an existing IAM role instead of creating one (replace 123456789012 with your account id)
sam deploy --region us-east-1 --parameter-overrides ExistingRoleArn=arn:aws:iam::123456789012:role/your-role-name
```

> **DeletionPolicy:** By default, both `OriginRequest` and `ViewerRequest` Lambda functions are deleted when the stack is deleted (`DeletionPolicy` is commented out on both). To retain a function after stack deletion — preserving it and all its published versions — uncomment `#DeletionPolicy: Retain` on the relevant function in [`template.yaml`](template.yaml) before deploying.

### 7. Attach to CloudFront

After deployment, SAM outputs the Lambda version ARNs and origin request policy names:

| Output | What it is | When to use |
|--------|-----------|-------------|
| `ViewerRequestVersionARN` | Version ARN for the viewer-request Lambda | **Recommended.** Attach as the `viewer-request` Lambda@Edge trigger. Runs before the cache on every request with all viewer headers. |
| `OriginRequestVersionARN` | Version ARN for the origin-request Lambda | Attach as the `origin-request` Lambda@Edge trigger. Only runs on cache misses. The Viewer Request is the recommended approach but this one is also an option to use in specific cases  |
| `OriginRequestPolicy` | Origin request policy (with host header) | Use with the **origin-request** trigger when your origin supports the CloudFront distribution hostname. Forwards RTI-relevant headers + host. |
| `OriginRequestPolicyNoHost` | Origin request policy (no host header) | Use with the **origin-request** trigger when your origin expects its own hostname and cannot resolve the CloudFront distribution hostname (e.g. S3 REST endpoints). |
| `OriginRequestPolicyTrustedIP` *(conditional)* | Same as `OriginRequestPolicy` + the custom header specified by `TrustedIPHeader` | Only created when `TrustedIPHeader` parameter is set during deployment. The exact use case for TrustedIPHeader is unclear — carried over from the old repo without documentation. |
| `OriginRequestPolicyNoHostTrustedIP` *(conditional)* | Same as `OriginRequestPolicyNoHost` + the custom header specified by `TrustedIPHeader` | Only created when `TrustedIPHeader` parameter is set during deployment. The exact use case for TrustedIPHeader is unclear — carried over from the old repo without documentation. |

> **Note:** Origin request policies are only relevant for the **origin-request** trigger. The viewer-request trigger always receives all viewer headers automatically — no origin request policy is needed. You can use those policies but probably you like to control them yourself for your origin.

In your CloudFront distribution → **Behaviors** → **Edit**:
- Set **Lambda function associations** → add the `ViewerRequestVersionARN` as the `viewer-request` trigger (recommended), or `OriginRequestVersionARN` as the `origin-request` trigger
- If using origin-request: set **Origin request policy** to the policy name that matches your origin type (see table above)

---

## Configuration Reference

All configuration lives in [`src/config.ts`](src/config.ts) as a single exported `config` object.

### Required Fields

| Field | Type | Description |
|-------|------|-------------|
| `apiKey` | `string` | Your CHEQ API key. Available in Paradome Console (See Prerequisites section). |
| `tagHash` | `string` | Your tag hash. Available in Paradome Console (See Prerequisites section) |
| `mode` | `Mode` | `Mode.MONITORING` = observe only (no blocking). `Mode.BLOCKING` = enforce actions. Start with MONITORING to validate traffic patterns before enforcing. |


### Action Routing

These determine which traffic classification triggers which action. All fields accept arrays of numeric codes from the RTI response.
The preferable way is to do it via **Defend → Policy Management** where most of the options are available and not require redeploying the lambda

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `blockTTCodes` | `number[]` | `undefined` | Threat-type classification codes that trigger a BLOCK action. Maps to `rtiResponse.classification.code`. |
| `blockReasons` | `number[]` | `undefined` | Reason codes that trigger BLOCK. Maps to `rtiResponse.cheqDetection.reasons`. |
| `challengeTTCodes` | `number[]` | `undefined` | Threat-type codes that trigger a CHALLENGE action. |
| `challengeReasons` | `number[]` | `undefined` | Reason codes that trigger CHALLENGE. |
| `redirectTTCodes` | `number[]` | `undefined` | Threat-type codes that trigger a REDIRECT action. |
| `redirectReasons` | `number[]` | `undefined` | Reason codes that trigger REDIRECT. **Must** be paired with `redirectLocation`: `npm test` fails when `redirectReasons` has a code and `redirectLocation` is not set. |
| `redirectLocation` | `string` | `'https://www.cheq.ai/'` | URL to redirect to when a REDIRECT action is triggered. Set it when a setting can redirect: a code in `redirectReasons` or `redirectTTCodes`, `REDIRECT` as `blockingStrategy` or `challengingStrategy`, or `Action.REDIRECT` in `actionOnSuspicious` or in the interstitial's `onSecondVerdict` / `onSessionNotFound`. The config check of `npm test` (`src/validate-config.spec.ts`) fails when such a setting has no `redirectLocation` (left out or `''`), and when `redirectLocation` is set while `redirectReasons` is left out and no other setting can redirect. The check reads the settings as written: `mode` does not matter, and `Action.REDIRECT` in an `interstitial` block counts too, although this Lambda does not read that block. The Lambda does not run this check: without `redirectLocation`, a REDIRECT goes to `https://www.cheq.ai/`. |

**Evaluation priority (first match wins, only in `Mode.BLOCKING`):**

1. **BLOCK** — if `verdict === 'malicious'` OR `classification.code` is in `blockTTCodes` OR any of `cheqDetection.reasons` is in `blockReasons`
2. **CHALLENGE** — else if `verdict === 'suspicious'` OR `classification.code` is in `challengeTTCodes` OR any reason is in `challengeReasons`
3. **REDIRECT** — else if `classification.code` is in `redirectTTCodes` OR any reason is in `redirectReasons`
4. **ALLOW** — if none of the above match, or if `mode === Mode.MONITORING`

Within each tier, `verdict` is checked first, then `TTCodes`, then `reasons`. BLOCK always takes precedence over CHALLENGE, which always takes precedence over REDIRECT — there is no way for a REDIRECT rule to fire if a BLOCK or CHALLENGE condition also matches.

**Rollout:** after the upgrade, `npm test` (step 3 of the [Quick Start](#quick-start)) fails when a setting can redirect and `redirectLocation` is not set. Before, such visitors were sent to `https://www.cheq.ai/`, and only `redirectReasons` without a `redirectLocation` failed the test. Set `redirectLocation`. `sam build` and `sam deploy` (steps 4 and 6) do not run the tests, so they do not stop on this.

### Action Strategies

These control *how* a BLOCK or CHALLENGE is executed.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `blockingStrategy` | `ActionStrategy` | `ActionStrategy.ACCESS_DENIED` | How to respond to a BLOCK decision. `ACCESS_DENIED` = HTTP 403. `NOT_FOUND` = HTTP 404. `REDIRECT` = HTTP 302 to `redirectLocation`. `CAPTCHA` = invoke the `challenge` function. |
| `challengingStrategy` | `ActionStrategy` | `ActionStrategy.CAPTCHA` | How to respond to a CHALLENGE decision. Same options as `blockingStrategy`. Not used for a `GET` page load while the [interstitial](#interstitial) is on. |

### Path Filtering

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `ignorePaths` | `string[]` | `undefined` | Array of regex pattern strings. Paths matching any pattern are passed through without RTI evaluation. Example: `['example1', '\\.css$', '\\.js$', '\\.png$', '^/health']`. Note: patterns are strings, not regex literals — do not wrap in `/` delimiters. |
| `routeToEventType` | `RouteToEventType[]` | `undefined` | Maps URL path + HTTP method patterns to CHEQ event types (e.g. PAGE_LOAD, PURCHASE, SEARCH). Used for analytics segmentation in the RTI payload. |

**`RouteToEventType` structure:**
This one seems less important for rti v4 and kept in case it will be needed.

```typescript
{
  path: string,        // regex string matched against the request pathname
  method: string,      // regex string matched against the HTTP method (e.g. 'POST|PUT')
  event_type: EventType
}
```

### Challenge Functions (CloudFront-specific)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `challenge` | `(request: CloudFrontRequest, response: RTIResponse, addRtiResultHeader?: (headers: CloudFrontHeaders) => void) => Promise<CloudFrontRequestResult \| CloudFrontResponseResult>` | `undefined` | Called when action strategy is `CAPTCHA` (and the visitor has no valid session, and the request is not a prefetch: a prefetch gets an empty 403, see [Which request gets a page](#which-request-gets-a-page)). In `BLOCKING` mode also called for every reply to the challenge page when RTI allows it or the strategy is `CAPTCHA`, with or without a valid session, and when the request cannot be evaluated (see [The reply to the challenge page](#the-reply-to-the-challenge-page)). Any other strategy is enforced as usual. Receives the full CloudFront request and RTI response. Must return a CloudFront response (e.g. challenge page) or the request (pass-through). `addRtiResultHeader` sets `x-cheq-rti-result` on the headers you pass it; call it on the responses that should carry the verdict (the example does so only on the 302 after a solved challenge). See `turnstile-challenge-example.ts` for a reference implementation. |
| `validateChallenge` | `(request: CloudFrontRequest, isDebug?: boolean) => Promise<boolean>` | `undefined` | Called only when the RTI action strategy is `CAPTCHA` and `challenge` is set, and never for a reply that `isChallengeResponse` recognizes (in `BLOCKING` mode that reply goes to `challenge` first, see [The reply to the challenge page](#the-reply-to-the-challenge-page)). An unrecognized reply (no `isChallengeResponse`, or it returns something other than `true` or throws) goes through the usual flow, including this check. Return `true` when the visitor already solved the challenge (e.g. a valid session cookie): the challenge is waived and the request is forwarded with `x-cheq-rti-result` carrying the real verdict. It does **not** skip RTI: every request still gets a verdict. Only the `CAPTCHA` strategy is waived: `ACCESS_DENIED`, `NOT_FOUND` and `REDIRECT` are always enforced. If you set `blockingStrategy: CAPTCHA`, a valid session also waives blocked (malicious) traffic. If it throws, the request is passed through without the header (fail-open). |
| `isChallengeResponse` | `(request: CloudFrontRequest) => boolean` | `undefined` | Recognizes the reply to the challenge page; in `BLOCKING` mode such a reply always goes to `challenge` (see [The reply to the challenge page](#the-reply-to-the-challenge-page)). The Turnstile example looks for `cf-turnstile-response` in the query. Only a synchronous `true` counts: any other value, a `Promise` included, means no reply. If it throws, the request is handled as no reply and the error is logged. Not set while `challenge` is: replies are not recognized, and a warning is logged once per cold start. Not called in `MONITORING` mode, without `challenge`, or when the request is blocked, 404'd or redirected anyway. |
| `keepHeadersNames` | `string[]` | — | **Required** (pass `[]` to send all headers). When non-empty, only these header names are sent to RTI, on both triggers. Useful for reducing payload size when only certain headers are relevant. On origin-request, the origin request policy also limits which headers exist in the first place. |

### Interstitial

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `interstitial` | `InterstitialSettings` | off without the block | The passive interstitial: a `GET` page load that RTI wants challenged first gets a short CHEQ page that runs your CHEQ tag and reloads, and RTI decides again with the tag's data. Ships as `enabled: true` with `tag: "REPLACE_ME"`, which is off until the tag line is pasted. Every setting: [Interstitial](#interstitial). |

### Network & Endpoints

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `timeout` | `number` | `2000` | RTI API request timeout in milliseconds. The viewer-request Lambda has a 5-second hard limit — keep this well below 5000 for viewer-request deployments. Values around 150ms are too low for cold starts; see [Memory, CPU and Cold Starts](#memory-cpu-and-cold-starts) before choosing a value. |
| `rtiServiceURI` | `string` | `'https://rti-global.cheqzone.com/defend/4.1/traffic'` | Override the RTI service endpoint. Leave `undefined` for production. Set to a dev/staging URL for testing. |
| `rtiLoggerURI` | `string` | `'https://rtilogger.production.cheq-platform.com'` | Override the RTI logger endpoint. Leave `undefined` for production. |

### Debug & Observability

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `debug` | `boolean` | `false` | Enables verbose `console.log` output: full CloudFront event, RTI request payload, RTI response, determined action, and action strategy. These appear in CloudWatch Logs. Cookie values, the challenge session token and `authorization` are redacted (cookie names are kept; see [Debug Mode](#debug-mode)). **Disable in production** — logs contain full request data. |
| `telemetry` | `boolean` | — | Required. When `true`, sends RTI request duration (`rti_duration: {ms}`) to the logger endpoint after each RTI call. The handler waits for it (up to 1,000ms), so keep it `false` unless you are measuring. See [Telemetry](#telemetry). |
| `logErrors` | `boolean` | `true` | When `true`, errors caught while handling a request (including challenge errors) are sent to the logger endpoint. Set to `false` to stop sending them; they are still written to `console.error` (CloudWatch Logs). |

### Complete Config Example

```typescript
// Replaces the `turnstileConfig` block and the `config` object in src/config.ts. All imports are shown for
// completeness: src/config.ts already has Mode and createTurnstileChallenge, so add only ActionStrategy and EventType.
import { Mode } from '../../core/models/mode.model';
import { Action } from '../../core/models/action.model'; // already in src/config.ts
import { ActionStrategy } from '../../core/models/action-strategy.model';
import { EventType } from '../../core/models/event-type.model';
import { createTurnstileChallenge } from './turnstile-challenge-example';

const turnstileConfig = {
  siteKey: "REPLACE_ME",
  secretKey: "REPLACE_ME",
  sessionSigningSecret: "REPLACE_ME", // NOT the Turnstile secret: `openssl rand -hex 32`
  sessionTtlSeconds: 300,
};
const turnstileChallenge = createTurnstileChallenge(turnstileConfig); // all three undefined until configured

export const config: CloudfrontConfig = {
  // --- Required ---
  apiKey: 'YOUR_API_KEY',
  tagHash: 'YOUR_TAG_HASH',
  mode: Mode.BLOCKING,
  telemetry: false, // true adds a logger call (up to 1s) to every request, see Telemetry

  // --- Action routing ---
  // Block traffic classified with threat type code 15 (known bot)
  blockTTCodes: [15],
  // Block traffic that triggered reason code 9005
  blockReasons: [9005],
  // Challenge suspicious traffic (code 14)
  challengeTTCodes: [14],
  // Redirect specific reason codes to a landing page
  redirectReasons: [100],
  redirectLocation: 'https://your-domain.com/blocked',

  // --- Strategies ---
  blockingStrategy: ActionStrategy.ACCESS_DENIED,    // 403
  challengingStrategy: ActionStrategy.CAPTCHA,        // invoke challenge function

  // --- Path filtering ---
  // Skip RTI for static assets, bots/crawlers, monitoring, and known-safe internal paths.
  // Each entry is a regex string matched against the request pathname (not the full URL).
  ignorePaths: [
    // Static assets — no user interaction, no value in RTI evaluation
    '\\.css$', '\\.js$', '\\.mjs$', '\\.map$',
    '\\.png$', '\\.jpg$', '\\.jpeg$', '\\.gif$', '\\.webp$', '\\.svg$', '\\.ico$',
    '\\.woff$', '\\.woff2$', '\\.ttf$', '\\.eot$',
    '\\.mp4$', '\\.webm$', '\\.mp3$',
    '\\.pdf$', '\\.zip$',

    // Well-known browser/crawl requests
    '^/favicon\\.ico$',
    '^/robots\\.txt$',
    '^/sitemap.*\\.xml$',
    '^/ads\\.txt$',

    // Health checks and monitoring (AWS ALB, Route53, uptime services)
    '^/health$',
    '^/healthcheck$',
    '^/ping$',
    '^/status$',

    // Internal / infrastructure paths
    '^/_next/',        // Next.js static files and HMR
    '^/__webpack',     // Webpack HMR
    '^/static/',       // Generic static directory
    '^/assets/',       // Generic assets directory
  ],

  // Map checkout to a PURCHASE event type for analytics
  routeToEventType: [
    { path: '^/checkout', method: 'POST', event_type: EventType.PURCHASE },
    { path: '^/search', method: 'GET', event_type: EventType.SEARCH },
  ],

  // --- Challenge (CAPTCHA) ---
  challenge: turnstileChallenge.challenge,
  validateChallenge: turnstileChallenge.validateChallenge,
  isChallengeResponse: turnstileChallenge.isChallengeResponse,

  // --- Origin-request header filtering ---
  // [] or undefined = forward all available headers to RTI (recommended)
  // Explicit list = forward only these headers (reduces payload size, use when you want fine-grained control)
  keepHeadersNames: [],
  // keepHeadersNames: [
  //   // Standard viewer request headers (forwarded by all policies)
  //   'user-agent',
  //   'accept',
  //   'accept-language',
  //   'referer',
  //   'host',                               // not included in NoHost policies
  //   // IP identification
  //   'x-forwarded-for',
  //   'true-client-ip',
  //   // CloudFront TLS + fingerprint headers (forwarded by all policies)
  //   'cloudfront-viewer-tls',
  //   'cloudfront-viewer-ja3-fingerprint',
  //   'cloudfront-viewer-ja4-fingerprint',
  //   // CloudFront geo + device headers (only forwarded with OriginRequestPolicyAllHeadersAllowed)
  //   'cloudfront-viewer-country',
  //   'cloudfront-viewer-city',
  //   'cloudfront-is-mobile-viewer',
  //   'cloudfront-is-tablet-viewer',
  //   'cloudfront-is-smarttv-viewer',
  //   'cloudfront-viewer-header-order',
  //   'cloudfront-viewer-header-count',
  // ],

  // --- Interstitial (see "Interstitial"): off until `tag` holds your tag line ---
  interstitial: {
    enabled: true,
    tag: '<script async src="https://…/i/YOUR_TAG_HASH.js" data-ch="…" class="ct_clicktrue_…" data-jsonp="…"></script>',
    onSecondVerdict: Action.ALLOW,   // suspicious again, RTI has the tag's session
    onSessionNotFound: Action.ALLOW, // suspicious again, a valid mark, no tag session
  },

  // --- Network ---
  timeout: 2000, // lower values make cold starts time out, see Memory, CPU and Cold Starts
  // rtiServiceURI: undefined,  // uses production default
  // rtiLoggerURI: undefined,   // uses production default

  // --- Debug ---
  debug: false,
};
```

---

## Request Processing Flow

The full RTI flow is implemented in [`src/request-helper.ts`](src/request-helper.ts). Both `origin-request.ts` and `viewer-request.ts` are thin wrappers that call this shared helper with a `RequestType` enum value.

### Step-by-step

```
CloudFront Event
       │
       ▼
┌─────────────────────────────────────────────────────────────────┐
│ 1. DEBUG LOGGING                                                 │
│    If config.debug: log event, secrets redacted, + type label    │
└─────────────────────────────────────────────────────────────────┘
       │
       ▼
┌─────────────────────────────────────────────────────────────────┐
│ 2. IGNORE PATH CHECK                                             │
│    shouldIgnore(requestURL.pathname)                             │
│    Match against config.ignorePaths (regex strings)             │
│    YES → return cfRequest unchanged (pass-through, no RTI call)  │
└─────────────────────────────────────────────────────────────────┘
       │
       ▼
┌─────────────────────────────────────────────────────────────────┐
│ 3. BUILD RTI PAYLOAD                                             │
│    - Interstitial on: read the mark cookie (_cq_it) first.       │
│      A valid one for this page adds customId3, and in "header"   │
│      mode x-cheq-original-referer                                │
│    - URL: constructed from host header + uri + querystring       │
│    - Headers: all headers, or filtered by keepHeadersNames       │
│    - Cookies: _cq_duid, _cq_pvid extracted (v4.0+);              │
│              _cq_s extracted (v4.1+, sent as sCookie)            │
│    - JA3/JA4: from cloudfront-viewer-ja3/ja4-fingerprint headers │
│    - Event type: from routeToEventType mapping or PAGE_LOAD      │
│    - Channel: "cloudfront-cdn-integration"                       │
└─────────────────────────────────────────────────────────────────┘
       │
       ▼
┌─────────────────────────────────────────────────────────────────┐
│ 4. CALL RTI API                                                  │
│    POST to config.rtiServiceURI (timeout: config.timeout ms)    │
│    On HTTP >= 400: throw Error (caught below → fail-open)       │
│    On network error: throw Error (caught below → fail-open)     │
└─────────────────────────────────────────────────────────────────┘
       │
       ▼
┌─────────────────────────────────────────────────────────────────┐
│ 5. TELEMETRY                                                     │
│    If config.telemetry: log "rti_duration: {ms}" via logger     │
└─────────────────────────────────────────────────────────────────┘
       │
       ▼
┌─────────────────────────────────────────────────────────────────┐
│ 6. DETERMINE ACTION                                              │
│    getAction(rtiResponse) → ALLOW | BLOCK | CHALLENGE | REDIRECT │
│    In MONITORING mode: always returns ALLOW                      │
│    (interstitial on: a "would-show" line for a page load that    │
│     would get the page in BLOCKING mode)                         │
└─────────────────────────────────────────────────────────────────┘
       │
       ├─── BLOCKING + config.challenge, no strategy (ALLOW), CAPTCHA or INTERSTITIAL (isChallengeReplyAllowed),
       │    and config.isChallengeResponse(req) === true (a throw counts as false, logged)
       │                  config.challenge(req, resp) → verify token, 302 to original_url
       │                  (before the session waiver; on error: fail-open)
       │
       ├─── ALLOW ──────────────────────────────────────────────────►
       │                  Inject x-cheq-rti-result header
       │                  Return cfRequest to origin
       │
       └─── BLOCK / CHALLENGE / REDIRECT
                    │
                    ▼
         getStrategyForRequest(action, method, path, pageLoad, interstitialOn)
         (see "Which request gets a page"; no strategy, e.g. a CHALLENGE
          that is not a page load → as ALLOW: header with the real verdict)
         INTERSTITIAL (a GET page load, interstitial on, see "Interstitial"):
           the reload, no tag session yet → ask RTI again, up to 6 × 350 ms
           RTI has the tag's session → onSecondVerdict
           else a valid mark         → onSessionNotFound
           else a prefetch           → empty 403 (no body)
           else                      → the interstitial page
           (ALLOW → as ALLOW; BLOCK / REDIRECT / CHALLENGE → the strategies below)
                    │
            ┌───────┼────────────────┬────────────────┐
            │       │                │                │
      ACCESS_DENIED  NOT_FOUND    REDIRECT          CAPTCHA
       HTTP 403      HTTP 404     HTTP 302       no config.challenge → as ALLOW
       block page    block page   Location hdr   validateChallenge(req) true
                                                   → as ALLOW (header, real verdict)
                                                 else a prefetch → empty 403 (no body)
                                                 else config.challenge(req, resp)
                                                   → challenge page / cookie redirect
                                                 On error: fail-open (no header)

┌─────────────────────────────────────────────────────────────────┐
│ ERROR HANDLING (outer try/catch)                                 │
│ Any exception → console.error (+ logger unless logErrors: false) │
│                → BLOCKING challenge reply: config.challenge      │
│                  (stand-in response, see the challenge section)  │
│                → otherwise return cfRequest                      │
│ FAIL-OPEN: on any error, traffic is allowed through              │
└─────────────────────────────────────────────────────────────────┘
```

### `x-cheq-rti-result` Header Format

This header is set on a request forwarded to the origin after an RTI verdict: ALLOW, a request with a CAPTCHA verdict that gets no page (for example a script's `GET`, see [Which request gets a page](#which-request-gets-a-page)), a CAPTCHA waived by a valid session, or a CAPTCHA with no `challenge` configured. A request forwarded because `validateChallenge` or `challenge` threw does not get it. The Turnstile example also adds it to the 302 after a solved challenge (seen by the browser). A copy sent by the client is always removed first, so the origin never receives a verdict the client made up (for example on an ignored path or when RTI fails):

```
x-cheq-rti-result: version={v};verdict={v};threat-type-code={n};ids={json}
```

Example:
```
x-cheq-rti-result: version=4.1;verdict=benign;threat-type-code=0;ids={"rayId":"abc123",...}
```

Your origin server can read this header for logging, analytics, or additional business logic.

If your origin answers differently depending on `x-cheq-rti-result`, make that answer uncacheable: send
`Cache-Control: private, no-store`, and keep the minimum TTL of the cache behavior at 0. With a minimum TTL above 0,
CloudFront caches the answer for that time anyway
([Manage how long content stays in the cache](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Expiration.html)).
A suspicious `GET` that is not a page load now reaches the origin with the verdict, and a cache that stores the origin's
answer to it would serve that answer to other visitors.

---

## Action Decision Logic

### `getAction()` — Priority Order

Evaluated **only in `Mode.BLOCKING`**. In `Mode.MONITORING`, always returns `ALLOW`.

The first matching condition wins (BLOCK is evaluated before CHALLENGE, which is before REDIRECT):

| Priority | Condition | Action |
|----------|-----------|--------|
| 1 (highest) | `rtiResponse.decision.verdict === 'malicious'` | `BLOCK` |
| 1 | `classification.code` is in `blockTTCodes` | `BLOCK` |
| 1 | any of `cheqDetection.reasons` is in `blockReasons` | `BLOCK` |
| 2 | `rtiResponse.decision.verdict === 'suspicious'` | `CHALLENGE` |
| 2 | `classification.code` is in `challengeTTCodes` | `CHALLENGE` |
| 2 | any of `cheqDetection.reasons` is in `challengeReasons` | `CHALLENGE` |
| 3 | `classification.code` is in `redirectTTCodes` | `REDIRECT` |
| 3 | any of `cheqDetection.reasons` is in `redirectReasons` | `REDIRECT` |
| 4 (lowest) | none of the above | `ALLOW` |

### `getActionStrategy()` — How to Execute the Action

| Action | Strategy used | HTTP Response |
|--------|--------------|---------------|
| `BLOCK` | `config.blockingStrategy` (default: `ACCESS_DENIED`) | 403, 404, 302, or CAPTCHA |
| `CHALLENGE` | `config.challengingStrategy` (default: `CAPTCHA`) | 403, 404, 302, or CAPTCHA |
| `REDIRECT` | Always `REDIRECT` | HTTP 302 → `config.redirectLocation` |
| `ALLOW` | `null` | Request forwarded to origin |

### Block Page Response

For `ACCESS_DENIED` (403) and `NOT_FOUND` (404), the response body is a white HTML page generated by `generateDefaultBlockPage()` in core. It has the look of the [interstitial](#interstitial) page. From top to bottom:

- CHEQ's logo: the pink CHEQ wordmark, inline in the page
- the status number (`403` or `404`) and the title ("Access Denied" or "Not Found"). The page's `<title>` holds both, for example `403 Access Denied`
- the sentence "Access to this resource has been denied by security policy."
- a box "Reference ID" with RTI's Ray ID (`rtiResponse.ids.rayId`), or "Reference IDs" with `rayId: …` and `pageViewId: …` when RTI gave a page view id
- a box "Additional Platform ID" with the CloudFront request ID (`x-amz-cf-id`)
- the footer "Protected by Cheq.ai". "Cheq.ai" is a link to `https://cheq.ai`, which the design says opens in a new tab

The words are the same as before. The logo and the footer are new. The block page's own settings (`blockPage`: a logo, a headline, a message and a language) are Cloudflare only for now: this integration does not read them.

**Rollout:** after the upgrade the block page is white, with CHEQ's logo on top and "Protected by Cheq.ai" at the bottom. It was dark. Its words, its status and its headers are the same. Nothing to change.

---

## SAM Template Resources

The [`template.yaml`](template.yaml) defines all AWS infrastructure.

### Parameters

| Parameter | Type | Default | Usage |
|-----------|------|---------|-------|
| `TrustedIPHeader` | `String` | `''` | Name of a custom header to add to the origin request policy whitelist. When set, two additional origin request policy variants are created that include this header alongside the standard RTI headers. |
| `ExistingRoleArn` | `String` | `''` | ARN of an existing IAM execution role for the Lambdas. When empty, a new role is created automatically. |

### Lambda Functions

| Resource | Trigger | Timeout | Memory | Entry point |
|----------|---------|---------|--------|-------------|
| `OriginRequest` | `origin-request` | 30 s | 128 MB (can be raised to 10,240 MB) | `origin-request.ts` → `handle` |
| `ViewerRequest` | `viewer-request` | **5 s** (hard limit) | **128 MB** (AWS maximum for viewer triggers) | `viewer-request.ts` → `handle` |

Both functions:
- Runtime: `nodejs20.x`, x86_64
- Built with esbuild (minified, ES2020 target, no sourcemaps)
- `AutoPublishAlias: live` — automatically publishes a new version on each deploy
- IAM role: created automatically or reused via `ExistingRoleArn`

> **Important:** The viewer-request 5-second timeout is a hard CloudFront limit. The `config.timeout` (RTI API timeout) must be kept well below 5000ms for viewer-request deployments.

### Memory, CPU and Cold Starts

AWS limits for Lambda@Edge ([Lambda@Edge Limits and Quotas](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-requirements-limits.html)):

| Trigger | Max memory | Max timeout |
|---------|-----------|-------------|
| Viewer-request / viewer-response | **128 MB** | **5 s** |
| Origin-request / origin-response | 10,240 MB | 30 s |

Lambda allocates CPU in proportion to memory. At 128 MB a function gets roughly 7% of one vCPU (a full vCPU corresponds to 1,769 MB). The viewer-request Lambda cannot be given more CPU; moving to origin-request is the only way to raise memory, at the cost of the trade-offs described in [Origin-Request Flow vs Viewer-Request Flow](#origin-request-flow-vs-viewer-request-flow).

**Why this matters for `timeout`:** the `config.timeout` timer starts when the RTI call starts, so it covers everything that call does. On a warm container that is only the request itself. On a cold container (the first request it serves) the same call also pays for:

1. Loading the HTTP client. Node 20's global `fetch` (undici) is loaded and compiled on first use, which is why this integration uses `node:https` (`RTIHttpsService`) instead.
2. DNS lookup, TCP connect and the TLS handshake to the RTI endpoint.

Both are CPU-heavy, so on 128 MB they take far longer than on a developer machine. When they exceed `config.timeout`, the call fails with `request error: The operation was aborted due to timeout` and the request is passed through without an RTI decision (fail-open).

**Observed in production:** a viewer-request deployment with `timeout: 1500` saw 8–17% of RTI calls per day abort with this error. The failed CloudFront request ids we investigated were cold starts. Low-traffic deployments are hit hardest: traffic is spread across many edge regions, so containers are often new or idle.

**Measured cost** (cold first POST to the RTI endpoint, Node 20 in Docker with CPU capped at 0.072 vCPU to approximate 128 MB, from one developer location):

| Client | Cold call, CPU capped | Cold call, no CPU cap | Warm call |
|--------|----------------------|-----------------------|-----------|
| `fetch` (previous implementation, `RTIService`) | 1,445–2,090 ms (median ~1,600) | ~670–700 ms | ~155 ms |
| `node:https` (current implementation, `RTIHttpsService`) | 1,117–1,340 ms (median ~1,180) | ~655–680 ms | ~155 ms |

These numbers show that the network cost is the same for both clients and the difference is CPU spent by the client on a cold start. Docker CPU limits only approximate Lambda's allocation and network latency from an AWS edge region differs, so treat them as indicative rather than exact.

**Guidance:**

- Do not set a timeout around 150ms for viewer-request: every cold call will time out. The fallback when `config.timeout` is not set is 2000ms.
- Switching to `node:https` removes most of the client's cold-start cost, but the connection setup (DNS, TCP, TLS) remains. At ~1.2 s per cold call in our measurement, a 1,500ms timeout leaves little margin, so edge regions far from the RTI endpoint may still time out on cold starts.
- Use the `rti_duration` telemetry (sent to the CHEQ logger endpoint, not to CloudWatch) and CloudWatch `REPORT` lines (an `Init Duration` field marks a cold start) to see how often your deployment hits this.

**The logger call adds to the same request.** The handler waits for the RTI logger before it answers the viewer: on every error (unless `logErrors` is `false`), and after every RTI call when `telemetry` is on. On a cold container this is a second new TLS connection, to a different host. The logger therefore also uses `node:https` (`RTIHttpsLoggerService`) and gives up after 1,000ms, so a slow logger cannot push the request past the 5 s viewer-request limit. Each awaited log call can add up to 1,000ms. A request can await: telemetry after the RTI call; an error log when anything fails (the RTI call, the decision, the challenge); and, for a reply to the challenge page, a log when `isChallengeResponse` throws or when the stand-in `rayId` is replaced (see [The reply to the challenge page](#the-reply-to-the-challenge-page)). Usually at most two come together (e.g. an RTI error, then a challenge error), so the worst case is about `config.timeout` + 2 × 1,000ms, plus the challenge's own time. Up to four only when several of these fail in the same request. Keep `config.timeout` at or below about 2,500ms for viewer-request. A log that times out is written to CloudWatch (`rti logger api error (continue running): ...`) and dropped. The logger endpoint also closes idle connections after 60s, so its connections are closed after 50s like the RTI ones.

#### Reused connections

Warm invocations reuse the open connection, which saves the cost of a new TLS connection: 460–765ms at the 128 MB CPU cap in our freeze test, against ~155ms on a reused connection. Both the RTI and the logger endpoint close a connection after 60s idle, so the client closes its own after 50s. Two mechanisms enforce that (the agent's timer also honours a shorter `Keep-Alive: timeout=` hint from the server; the clock check uses 50s):

- While the process runs, the agent's idle timer closes the connection.
- Between invocations the Lambda is frozen and timers do not run, so after a thaw the request could start before that overdue timer fires. Each call therefore also checks the idle time by the clock (`Date.now()` keeps moving during a freeze) and closes connections idle for 50s or more before sending.

That leaves one case: the server's close and our next request can cross on the wire. The request then fails at once with `ECONNRESET` (`socket hang up`) or `EPIPE`, usually before the server read it. The client then **retries once on a new connection**, inside the same deadline: `config.timeout` for RTI, 1,000ms for the logger (no retry is started once that time is used up). Without the retry, such a request would pass through without an RTI decision. In rare cases the server had already processed the request before the connection was reset; that request is then evaluated (or logged) twice. It is never retried when:

- the connection was new (the failure is real);
- a response had started (the server may already have handled the request);
- the error is a timeout or any other error;
- it was already retried once.

#### Differences from the previous `fetch` client

`node:https` is lower level than `fetch` and does less on its own. With the default `rtiServiceURI` and `rtiLoggerURI` none of this matters; it only does if you point them somewhere else:

- **User-Agent:** `node:https` sends none, and some firewalls reject requests without one. `HttpsClient` sends `User-Agent: cheq-rti-cloudfront` on the RTI and logger calls, which also makes them easy to find in the endpoints' logs.
- **Redirects are not followed.** `fetch` followed a 301/302/307/308 automatically; `node:https` returns it as the answer. For RTI the redirect has no JSON body, so the call fails with a JSON parse error (e.g. `request error: Unexpected end of JSON input`) and the request passes through without a decision; for the logger the log line is lost. If you override a URL, use the final address (for example `https://`, not an `http://` URL that redirects to it).
- **A byte order mark (BOM) at the start of the response is not removed.** `fetch` strips a leading `U+FEFF` before parsing; `node:https` passes it on, and `JSON.parse` fails on it (`request error: Unexpected token ...`). The RTI endpoint does not send one; a proxy or custom endpoint in front of it must not add one either.

### Origin Request Policy Resources

Four CloudFront origin request policies are always created, plus two more (`…TrustedIP`) when `TrustedIPHeader` is set. They control which headers CloudFront forwards to the origin (and, on origin-request, to the Lambda).

| Resource | Headers | Use case |
|----------|---------|----------|
| `OriginRequestPolicy` (**default**) | All viewer headers + `cloudfront-viewer-tls`, `-ja3-fingerprint`, `-ja4-fingerprint` | Most origins. `x-cheq-rti-result`, `true-client-ip`, `x-forwarded-for` and any trusted IP header all reach the origin |
| `OriginRequestPolicyAllExceptHost` | All viewer headers except `host` | Origins that expect their own domain in `host`: API Gateway, Lambda function URLs, S3. No TLS/JA3/JA4 (this mode can't add CloudFront headers) |
| `OriginRequestPolicyAllHeadersAllowed` | All viewer headers + CloudFront TLS, JA3/JA4, geo and device headers | When RTI or the origin should also get country, city and device type |
| `OriginRequestPolicyNoHost` | Header list, no `host` | Origin expects its own hostname and you want only named headers (and TLS/JA3/JA4 on origin-request) |
| `OriginRequestPolicyNoHostTrustedIP` | Header list, no `host`, + `TrustedIPHeader` | As above, plus your trusted IP header |
| `OriginRequestPolicyTrustedIP` | Header list with `host`, + `TrustedIPHeader` | 11 headers: needs a raised quota (see below) |

**Why "all viewer headers" is the default.** A header list holds at most 10 headers (AWS quota "Headers per origin request policy", which can be raised with a Service Quotas request), and only listed headers reach the origin. The old default list was full, so adding the `x-cheq-rti-result` verdict header meant dropping one that some customer needs. With all viewer headers nothing is picked, and the limit only counts the CloudFront headers. It's the same approach as AWS's managed `AllViewerAndCloudFrontHeaders-2022-06` policy (all viewer headers), but with only the TLS, JA3 and JA4 CloudFront headers (AWS's has every CloudFront header up to June 2022, so no JA4). It doesn't change caching: the cache key comes from the cache policy, not this one.

**The header-list policies** forward all cookies, all query strings and `cloudfront-viewer-tls`, `cloudfront-viewer-ja3-fingerprint`, `cloudfront-viewer-ja4-fingerprint`, `accept`, `accept-language`, `referer`, `user-agent`, `x-forwarded-for`, `true-client-ip` (plus `host` or `TrustedIPHeader` as in the table). They don't forward `x-cheq-rti-result`: add it to the list (within the quota) if the origin needs the verdict.

> **Updating an existing stack** changes `OriginRequestPolicy` in place from the old header list to all viewer headers, for every behavior that uses it.

> The exact use case for `TrustedIPHeader` is unclear — it was carried over from the old repo without documentation. It adds a custom header name to the origin request policy whitelist.

### Outputs

| Output Key | Description |
|-----------|-------------|
| `OriginRequestVersionARN` | Version ARN to attach as origin-request Lambda@Edge trigger |
| `ViewerRequestVersionARN` | Version ARN to attach as viewer-request Lambda@Edge trigger |
| `OriginRequestPolicy` | Default policy name: all viewer headers (with host) + TLS/JA3/JA4 |
| `OriginRequestPolicyAllExceptHost` | Policy name: all viewer headers except host (API Gateway, Lambda URLs, S3) |
| `OriginRequestPolicyNoHost` | Policy name for S3/own-domain origins |
| `OriginRequestPolicyNoHostTrustedIP` | *(if TrustedIPHeader set)* Policy name without host, with trusted IP |
| `OriginRequestPolicyTrustedIP` | *(if TrustedIPHeader set)* Policy name with host and trusted IP |

`OriginRequestPolicyAllHeadersAllowed` has no output; it is named `<stack name>-origin-request-policy-all-headers-allowed`.

---

## Origin Request Policies

An origin request policy decides which headers reach the **origin**. On the **origin-request** trigger it also decides which viewer headers the Lambda (and so RTI) gets.

> The viewer-request Lambda always receives all viewer headers. The policy still matters there: it decides whether the `x-cheq-rti-result` header the Lambda adds reaches the origin.

### Decision Guide

```
Which origin request policy should I use?
                    │
       ┌────────────┴───────────────┐
       │                            │
  Using S3 REST origin?       Using custom origin?
  (or origin has its own       (ALB / EC2 / API GW)
   domain name)                     │
       │                ┌───────────┴──────────┐
       │           Origin resolves           Origin needs
       │           by its own host?          CloudFront host?
       │                │                        │
  AllExceptHost     AllExceptHost            Default policy
  (no host header)  (no host header)        (all viewer headers)

Want only named headers to reach the origin? Use the header-list policies (NoHost, TrustedIP variants) and add
x-cheq-rti-result to them. Use AllHeadersAllowed for CloudFront's geo and device headers too.
```

### Why Policies Matter for RTI

The RTI API uses HTTP headers (user-agent, accept-language, referer, TLS fingerprints, etc.) as signals for bot detection. The more headers available in the Lambda, the higher the detection accuracy. The origin request policy whitelists the specific headers that CloudFront will forward to the Lambda.

The `keepHeadersNames` config option provides a second layer of filtering — it controls which of the forwarded headers are actually included in the RTI payload. Leave it empty (`[]`) to include all forwarded headers.

---

## Interstitial

While the interstitial is on, a page load that RTI wants challenged first gets a short CHEQ page. The page runs your
CHEQ tag and reloads by itself, and RTI then decides a second time, with the tag's data. Without the interstitial, the
tag's data reaches RTI only with the visitor's next request, so a bot that loads one page and leaves is judged without
that data.

It is the same feature as in the Cloudflare integration. The decision, the page and its cookie come from the shared
core (`core/services/interstitial.service.ts`), so both CDNs decide the same way. This section says how it works and
what is different on CloudFront. The [Cloudflare README](../cloudflare/README.md#interstitial) explains each setting,
the tag line and the mark cookie in more detail.

The shipped `config.ts` has the `interstitial` block with `enabled: true` and `tag: "REPLACE_ME"`. So the interstitial
stays off, with one warning at cold start, until you paste your tag line (see [The tag line](#the-tag-line)).
`enabled: false` is "Standard mode": a challenge gets the CAPTCHA (if it is set up), as before. A `config.ts` without
the block (one written before this version) behaves as before, with no warning.

**How it was tested.** Unit tests cover the flow on both triggers (`src/request-helper.interstitial.spec.ts`). The
built Lambda ran locally in headless Chromium, behind a small stand-in for CloudFront, RTI and the tag, on both entry
points (2026-12-02). On 2026-12-03 it ran at viewer-request on a dev distribution with a real tag and the production
RTI, in Chrome: the page, the tag, the mark, the reload, `customId3` and the original Referer worked. That run forced
the challenge with `challengeTTCodes`, so no real suspicious verdict was seen, and it showed the early reload (see
[A reload before RTI knows the session](#a-reload-before-rti-knows-the-session)). The origin-request trigger ran on
the same distribution.

### How it works

```
request 1   GET /sofas?gclid=abc             no tag cookies yet
            RTI call 1: suspicious
            a GET page load, no mark  ->  the interstitial page, at the same URL (403)

browser     the page adds your CHEQ tag, and the tag writes its cookies (_cq_pvid among them)
            the page's script waits for a new _cq_pvid value, writes the mark cookie _cq_it, and reloads

request 2   GET /sofas?gclid=abc             the tag's cookies and the mark
            the Lambda checks the mark ("header" mode: it sets x-cheq-original-referer
            when the reload's own Referer is missing or is the page itself)
            RTI call 2, now with the tag's data, and customId3: interstitial:<ray id of call 1>
            (no tag session yet: ask RTI again, up to 6 times, 350 ms apart)
              benign                                    -> the origin
              malicious                                 -> the blockingStrategy answer (the block page by default)
              suspicious, RTI found the tag's session   -> onSecondVerdict (Action.ALLOW by default)
              suspicious, no tag session, a valid mark  -> onSessionNotFound (Action.ALLOW by default)
```

The reload keeps the URL, its query and its `#fragment`, so the visitor lands on the page they asked for.

A page load gets the interstitial when all of these hold:

1. The mode is `BLOCKING`, and the interstitial is on: `enabled` is `true` and the tag line can be read.
2. RTI says challenge: a suspicious verdict, or a match in `challengeTTCodes` or `challengeReasons`. A block verdict is
   checked first, and is handled as before.
3. The request is a `GET` page load (see [Which request gets a page](#which-request-gets-a-page)), and no rule of
   `actionOnSuspicious` that covers it says otherwise. A rule's `Action.CHALLENGE` for it means the interstitial too.
4. RTI has not found the tag's session: `metadata.sessionFound` is not `true`. A visitor whose session RTI has gets
   `onSecondVerdict` at once, with no page: on the reload, or when the tag ran on an earlier page.
5. The request has no valid mark (see [The mark cookie](#the-mark-cookie)). A request with one gets
   `onSessionNotFound`.

Two more cases: a prefetch of the page (`Sec-Purpose` or `Purpose` contains `prefetch`) gets an empty 403 in its place,
as in place of the CAPTCHA page. A reply to the CAPTCHA page that `isChallengeResponse` recognizes goes to
`config.challenge` first.

**With the defaults, the visitor gets the site after the reload** unless RTI's second answer is a block: both
`onSecondVerdict` and `onSessionNotFound` are `Action.ALLOW`, which forwards the request with `x-cheq-rti-result`. To
stop such page loads, set them (see [The interstitial and the CAPTCHA](#the-interstitial-and-the-captcha)).

**The Lambda does not check for good bots.** A declared good bot (a crawler such as Google's or Bing's) is expected to
get a benign verdict from RTI, and so no interstitial. If your policy makes such a crawler suspicious, it gets the
interstitial like any visitor, and a crawler that runs no JavaScript cannot pass it. The fix is in the policy screen of
the CHEQ console, or in `challengeReasons` / `challengeTTCodes` when a code there matches the crawler.

**The page** is our own HTML, answered at the URL the visitor asked for, with the status `statusCode` (403 by default)
and the headers `Content-Type: text/html;charset=UTF-8`, `Cache-Control: no-store, no-cache, must-revalidate` and
`X-Robots-Tag: noindex`. It is white, and shows the logo, a turning ring, the headline ("Checking your browser"), the
message, `Ray ID:` with the ray id of RTI call 1, and "Protected by Cheq.ai". The [block page](#block-page-response)
has the same look. With its headers it is about 8 KB, far below the 40 KB that a viewer-request function may answer
with. Its one script adds your tag, waits for a new `_cq_pvid` cookie (or for the tag to fail, or for `maxWaitMs`),
writes the mark and reloads. If the mark is already there, it stops and shows "We could not check your browser." with a
**Try again** button, so it cannot loop. With cookies blocked or JavaScript off, it says so and does not reload.

### Settings

`config.interstitial` in [`src/config.ts`](src/config.ts). Without the block the interstitial is off. While it is on,
a wrong value of a setting other than `enabled` and `tag` gets a warning and its default, and the interstitial stays
on.

| Setting | What it is | Default | Allowed |
|---|---|---|---|
| `enabled` | Turns the interstitial on | none (`true` in the shipped `config.ts`) | `true` or `false`. Anything else: off, with a warning |
| `tag` | Your tag line, see [The tag line](#the-tag-line) | none (`"REPLACE_ME"` as shipped) | one `<script …></script>` line. Not set or not readable: off, with a warning |
| `onSecondVerdict` | What a `GET` page load gets when RTI wants it challenged and has found the tag's session | `Action.ALLOW` | `Action.ALLOW`, `Action.BLOCK`, `Action.REDIRECT` or `Action.CHALLENGE` |
| `onSessionNotFound` | What a `GET` page load with a valid mark gets when RTI wants it challenged and has no tag session | `Action.ALLOW` | the same four |
| `maxWaitMs` | How long the page waits for the tag before it reloads anyway, in milliseconds | `5000` | a whole number from 1000 to 30000 |
| `rtiSessionRetry` | How the reload asks RTI again when RTI does not know the tag's session yet, see [A reload before RTI knows the session](#a-reload-before-rti-knows-the-session) | `{ tries: 6, waitMs: 350 }` | `tries`: a whole number from 0 (`0`: off), `waitMs`: a whole number from 0, in milliseconds |
| `statusCode` | The HTTP status of the page | `403` | `200`, or a whole number from 400 to 599. On origin-request, read [The interstitial on origin-request](#the-interstitial-on-origin-request) |
| `originalRefererVia` | How the original Referer is delivered after the reload | `"header"` | `"header"` (`x-cheq-original-referer`) or `"cookie"` (`_cq_ref`) |
| `binding` | Which client a mark belongs to | `{ ip: "exact", userAgent: true }` | `ip`: `"exact"` or `"none"`, `userAgent`: `true` or `false`. The IP is `request.clientIp`, as for the CAPTCHA's [session binding](#session-binding) |
| `logoUrl` | The logo on the page | The CHEQ wordmark, inline | an `https://` URL of at most 200 characters |
| `headline` | The page's headline and `<title>` | `"Checking your browser"` | text of 1 to 60 characters |
| `message` | The text under the headline | `"This usually takes about a second."` | text of 1 to 160 characters |
| `lang` | The page's language | `"en"` | a language tag such as `"en"` or `"en-US"` |
| `logOutcomes` | One line per interstitial decision to the RTI logger, see [Monitoring and logs](#monitoring-and-logs) | `true` | `true` or `false` |

`Action.CHALLENGE` in `onSecondVerdict` or `onSessionNotFound` is the CAPTCHA. `Action.REDIRECT` there sends the
visitor to `redirectLocation`: set `redirectLocation` too, or the config check of `npm test` fails.

**`challengingStrategy` is not used for page loads while the interstitial is on.** Only a `GET` page load can get the
interstitial. Every other request (a `POST`, a `HEAD`, a script's `fetch`) gets the answer it gets with the
interstitial off, `challengingStrategy` included.

**Cold start.** The Lambda logs one warning per problem, as
`[interstitial] <problem> (see "Interstitial" in the README)`, after the `[config]` and `[challenge]` warnings. For
example:

- `interstitial.tag is not set, the interstitial is off: paste the tag line from the CHEQ console` (as shipped)
- `interstitial.tag cannot be read (<why>), the interstitial is off`
- `interstitial.enabled: <value> is not true or false, the interstitial is off`
- `interstitial.maxWaitMs: 10 is not a whole number from 1000 to 30000, using 5000`
- `interstitial.tag: the hash in its src is not tagHash, check that the tag line and tagHash belong to the same tag`
- `challengingStrategy is set but not used for page loads while the interstitial is on`

### The tag line

Paste the tag line of your tag snippet in the CHEQ console into `tag`, as one string: the whole
`<script …></script>` line. Put it in single quotes, because the line holds double quotes:

```ts
tag: '<script async src="https://…/i/<tagHash>.js" data-ch="…" class="ct_clicktrue_…" data-jsonp="…"></script>',
```

The Lambda reads the line once, at cold start, and never writes it into the page as text: the page's script builds the
`<script>` element itself and sets the line's attributes on it one by one. `async`, `defer` and every `on…` attribute
are left out. A line that is not one `<script>` element, has text between its tags, a `src` that is not `https://`, no
`class`, an unsafe attribute, or more than 800 characters turns the interstitial off, with a warning that says why.

- **Your tag needs its option `ck4`.** The tag writes `_cq_pvid` only with `ck4`, and the page waits for a new
  `_cq_pvid`. Without it each interstitial waits the whole `maxWaitMs`, RTI finds no tag session on the reload, and
  `onSessionNotFound` decides. Open the `src` of your tag line and look for `"ck4":1`.
- **On a test host such as `*.cloudfront.net` the tag also needs its option `apd`.** The tag writes its cookies for
  the site's main domain, and a browser refuses a cookie for a public suffix such as `cloudfront.net` (the Cloudflare
  README says that Chrome did, checked on 2026-11-18). `apd` makes the tag write them for the host only.
- **`tagHash`.** The hash in the line's `src` (`…/i/<hash>.js`) should be your `tagHash`. When it is not, the Lambda
  warns at cold start, and the interstitial stays on.

### A reload before RTI knows the session

The page reloads as soon as the tag has written its cookie, about a second after the page was served. RTI can need
longer than that to learn the tag's new session. On the dev distribution (2026-12-03, four runs from one place) RTI
answered `sessionFound: false` on every reload, 0.7 to 1.1 seconds after the page, and `true` for a request 4.6
seconds after it. Without help, such a reload gets `onSessionNotFound`, and the tag's data is not used.

So the Lambda asks RTI again. When all of these hold, it waits 350 ms and calls RTI once more with the same payload,
up to 6 times (the defaults of `rtiSessionRetry`), and stops at the first answer with a session. It decides on the last
answer it got:

1. The request would get the interstitial's decision: a `GET` page load that RTI wants challenged.
2. It has a valid mark for this page (the reload of the page).
3. RTI found no tag session (`sessionFound` is not `true`).
4. It is not a reply to the challenge page (`isChallengeResponse`): `challenge` answers a reply whatever RTI says.
5. The visitor has no valid CAPTCHA session (`validateChallenge`), or `onSessionNotFound` or `onSecondVerdict` is
   `Action.BLOCK` or `Action.REDIRECT`. Otherwise both let the visitor through, and asking again changes nothing: this
   covers the page after a solved CAPTCHA.

What to know:

- **It stops early** when RTI has the session, when RTI's verdict changes (benign or a block), when a call fails, or
  when a call gets no answer in time. A failure is logged as an interstitial error. Without a usable extra answer the
  first answer decides. If RTI has no session after the last try, `onSessionNotFound` decides.
- **A visitor whose tag was blocked waits too,** since there is no session to find, and then gets
  `onSessionNotFound`.
- **The time is capped.** The first RTI call, the waits and the extra calls together get 3.5 seconds. A try that would
  not fit is skipped, so the function stays inside the 5 seconds of a viewer-request trigger. With a fast RTI the six
  tries add up to about 2.5 seconds.
- **The visitor waits** up to that long on the reload (a white tab, the page is gone by then).
- **RTI gets up to seven calls** for that request, all with the same `customId3`. The log line and `x-cheq-rti-result`
  carry the ray id of the last one. With `telemetry` on, `rti_duration` counts the waits and the extra calls too.
- **You can change it** with `rtiSessionRetry: { tries, waitMs }` in the `interstitial` block. `tries: 0` turns it off:
  the first answer decides. The 3.5 seconds stay as they are, so a try that would not fit is skipped.

### The interstitial and the CAPTCHA

"CAPTCHA on" means that `config.challenge` is set: with the shipped Turnstile example, once its three secrets are
filled in. The tables are for `BLOCKING` mode and a `GET` page load that RTI wants challenged, from a visitor for whom
RTI has no tag session yet.

| Interstitial | CAPTCHA | The first page the visitor gets |
|---|---|---|
| off | off | None. The request goes to the origin with `x-cheq-rti-result`. |
| off | on | The CAPTCHA, as before. |
| on | off | The interstitial. |
| on | on | The interstitial. |

After the interstitial the page reloads, and RTI answers a second time:

| RTI's second answer | What happens |
|---|---|
| Benign | The origin. |
| Malicious | The `blockingStrategy` answer: the block page by default. |
| Suspicious again, and RTI found the tag's session (`sessionFound: true`) | The setting `onSecondVerdict`. |
| Suspicious again, and RTI found no tag session | The setting `onSessionNotFound`. |

Both settings take the same four values:

| Value | What the visitor gets |
|---|---|
| `Action.ALLOW` (default) | The origin, with `x-cheq-rti-result`. |
| `Action.BLOCK` | The `blockingStrategy` answer: the block page by default. |
| `Action.REDIRECT` | A 302 to `redirectLocation`. |
| `Action.CHALLENGE` | The CAPTCHA when it is on, whatever `challengingStrategy` says. As for any CAPTCHA, a valid session (`validateChallenge`; `_cq_se` with the Turnstile example) waives it, and a prefetch gets the empty 403. When the CAPTCHA is off: the origin, with `x-cheq-rti-result`. |

So a visitor sees both pages only when the CAPTCHA is on and the reload gets it: one of the two settings is
`Action.CHALLENGE`, or the reload gets a block with `blockingStrategy: CAPTCHA`. In `MONITORING` mode no page is shown
in any row, and the Lambda logs what it would have shown.

### The mark cookie

```
_cq_it=<setup id>|<expiresAt>.<signature>|<ray id of RTI call 1>|<page tag>|<original Referer>
    ; Max-Age=60; Path=/; SameSite=Lax; Secure; Domain=<the site's main domain, when the browser accepts it>
```

The page's script writes it right before the reload, and the reload brings it. It says that the page ran, so a visitor
whose tag did not run gets `onSessionNotFound` and not the page again. And it carries where the visitor came from
before the page.

- **Signed.** HMAC-SHA256 over the expiry, the ray id, the page tag, the Referer and the client binding. The key is
  made from your `apiKey`, so there is no new secret to set, and a new `apiKey` ends every open mark. The Cloudflare
  Worker signs the same way.
- **Bound to the client** (`binding`): the IP (`request.clientIp`) and the User-Agent. The mark holds neither. A
  request from another IP or with another User-Agent has no valid mark. For visitors whose IP changes between the page
  and the reload (a VPN, iCloud Private Relay), set `binding: { ip: "none", userAgent: true }`.
- **60 seconds.** The browser keeps it 60 seconds. The Lambda accepts it until `maxWaitMs` plus 70 seconds after the
  page was served.
- **Counts on every page of the site** for those 60 seconds, so a redirect of the reload (a trailing slash, a locale)
  does not show a second interstitial. `customId3` and the mark's Referer stay on the mark's own path.
- **Why a cookie that the page's script writes:** a `Set-Cookie` on our page would hand the mark to any client that
  keeps cookies, also to one that does not run the page.
- **Checked on every request** while the interstitial is on, after the ignored paths and before RTI is called. A
  missing, expired, forged or foreign mark is ignored without a log line.

### The original Referer after the interstitial

Our page starts the reload, so in Chrome the reload's own `Referer` is the page itself. The mark carries the Referer of
the first request, built as the CAPTCHA builds it (see [The original Referer](#the-original-referer)): from another
site only its origin, from this host the full URL. `originalRefererVia` says who gets it:

- `"header"` (the default): when the reload's own `Referer` is missing or is the page itself, the Lambda adds
  `x-cheq-original-referer` to the request, before RTI is called. RTI and the origin get it. A value that
  `config.originalReferer` gives (with the Turnstile example, a valid `_cq_rf`) wins. The origin must receive the
  header: a header-list origin request policy must list `x-cheq-original-referer`.
- `"cookie"`: the page's script also writes `_cq_ref` for 60 seconds, in the CAPTCHA's format, for your site's own
  scripts. The Lambda adds no header. When a CAPTCHA follows on the reload, the request that `config.challenge` gets
  carries the header for that call only, so the CAPTCHA page can carry the value on.

Use the same value as the CAPTCHA's `originalRefererVia` (in `turnstileConfig`), so a visitor who gets both pages gives
your site the same signal.

### Monitoring and logs

Two kinds of lines go to the RTI logger as info lines, unless `logOutcomes` is `false`. With `debug: true` they also go
to CloudWatch:

```
interstitial: shown, rayId=<ray id of call 1>, verdict=<verdict>, reasons=<codes>, request=<CloudFront request id>
interstitial: <outcome>, firstRayId=<ray id of call 1>, rayId=<ray id of call 2>, verdict=<verdict>, reasons=<codes>, sessionFound=<true|false|null>, request=<CloudFront request id>
```

- **`shown`** is written when the page is served. **`would-show`** takes its place in `MONITORING` mode, where no page
  is shown: it says that the page load would get the page in `BLOCKING` mode.
- **The reload line** (the second format) is written in `BLOCKING` mode for a page load with a valid mark for its own
  page, when it is not a prefetch. `<outcome>` is `passed`, `blocked` or `redirected` when RTI's action is ALLOW, BLOCK
  or REDIRECT. When RTI wants it challenged again, it is `second-verdict:<ACTION>` or `no-session:<ACTION>`, with the
  value of `onSecondVerdict` or `onSessionNotFound`.
- The first ray id comes from the mark, so the two lines of one visitor can be joined. A `shown` line without a reload
  line means that the visitor left. Count per interstitial with the first reload line per `firstRayId`.
- **The handler waits for each line** (up to 1,000 ms, like [Telemetry](#telemetry)): a Lambda cannot log after it
  answered. Only flagged page loads get a line, so other requests are not slowed. `logOutcomes: false` removes the
  wait.

**`customId3`.** A request with a valid mark for its own page sends RTI `customId3: interstitial:<ray id of call 1>`,
in both modes, whatever `logOutcomes` says. In RTI's data the row of call 2 can then be joined to the row of call 1.

**Debug lines** (`debug: true`): `interstitial: forward, not-a-page-load`,
`prefetch: an empty 403 in place of the interstitial`,
`interstitial: no tag session on the reload, try <n> of <tries> after <waitMs> ms: sessionFound=<true|false|null>` (or
`no answer in time`), and the strategy line `action strategy: INTERSTITIAL (4), …`.

**Errors** are logged as `Interstitial error handling request '<id>'`, to CloudWatch and, unless `logErrors` is
`false`, to the RTI logger. An error while the mark is read counts as no mark (RTI is still called). An error in a log
line changes nothing else. An error in the decision or the page forwards the request with the verdict.

### The interstitial on origin-request

Viewer-request is the recommended trigger (see [Architecture](#architecture)), and the interstitial needs nothing
extra there. On origin-request, check these first:

- **CloudFront can keep the page in its cache for a few seconds.** CloudFront caches an answer that an origin-request
  function makes
  ([Generate HTTP responses in request triggers](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-generating-http-responses.html)).
  For an error status other than 404, 410, 414 and 501 it ignores `no-store`, and keeps the answer for the error caching
  minimum TTL, 10 seconds by default
  ([Control how long CloudFront caches errors](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/custom-error-pages-expiration.html)).
  That page describes answers of an origin, and does not say whether it covers an answer of a function. If it does,
  another visitor who asks for the same URL in those seconds gets the cached page without the Lambda running. The page
  holds a mark for another client, so the reload has no valid mark: when the cache has expired, RTI decides for that
  visitor as for any request, and a benign visitor gets the site. While the page is still cached, the reload gets it
  again, and it shows "We could not check your browser." with **Try again**. Tested: CloudFront did not cache the
  page. The 403 CAPTCHA page and the block pages are answered the same way, so this is not new with the interstitial. What you can
  do: use viewer-request (its answers are never cached), or set the error caching minimum TTL of the page's status to
  0 in the distribution's error pages, or use `statusCode: 200` on a cache behavior whose minimum TTL is 0.
- **A cached page skips the Lambda,** and with it RTI and the interstitial (see
  [Cache bypasses RTI (origin-request)](#cache-bypasses-rti-origin-request)).
- **The cookies must reach the function:** the mark `_cq_it` and the tag's `_cq_duid`, `_cq_pvid` and `_cq_s`. All the
  policies in `template.yaml` forward every cookie. With a policy that does not, the Lambda never sees the mark, and
  the visitor ends on "We could not check your browser."
- **`Sec-Fetch-Dest` or `Accept` must reach the function,** as for the CAPTCHA
  (see [Which request gets a page](#which-request-gets-a-page)). A `GET` with neither counts as a page load, and the
  Lambda warns once per cold start.
- **Forward the viewer's `User-Agent`** (all the policies in `template.yaml` do). Otherwise every client has the
  User-Agent `Amazon CloudFront`, and the mark is bound by IP only.
- **Without the viewer's `Host`** (`OriginRequestPolicyAllExceptHost`, the `NoHost` policies) the function sees the
  origin's host name. The mark still works. But the Lambda cannot tell that the reload's `Referer` is the page itself,
  so in `"header"` mode it adds no `x-cheq-original-referer`, and the origin sees the page's own URL as the Referer.
  `"cookie"` mode is not affected: the page's script writes `_cq_ref` in the browser.

### Known limits

- **A client can avoid the page by not asking for one.** A bot can send the headers of a script's call
  (`Sec-Fetch-Dest: empty`), and a client such as `curl` does not ask for a page at all. Such a request gets no page,
  neither the interstitial nor the CAPTCHA, and is forwarded with the verdict. `methods: { GET: Action.CHALLENGE }`
  gives such a `GET` the CAPTCHA.
- **The Lambda cannot keep a forwarded page out of the browser's cache.** It runs on the request and never sees the
  origin's answer, so it cannot add `Cache-Control: no-store` to it as the Cloudflare Worker does. A page that was
  forwarded while RTI wanted it challenged (`onSecondVerdict: Action.ALLOW`, or a script's fetch of a page) can be
  shown again from the browser's cache without a request (see the known limits of
  [Which request gets a page](#which-request-gets-a-page)).
- **A site on plain http.** The function builds the request's URL as `https://`, so the page writes its cookies with
  `Secure`, and a browser refuses those on a plain http page: the visitor ends on "Please allow cookies for this site,
  then reload the page." Use the viewer protocol policy "Redirect HTTP to HTTPS". Not tested on a real http site (a
  local run cannot show it: Chrome accepts `Secure` cookies on `localhost`).
- **A custom error page for the page's status.** Tested: on origin-request, a custom error response of the
  distribution for 403 (common in front of S3) replaces a 403 that the function answers with. On viewer-request it
  does not. The CAPTCHA page has had the same status since before this version.
- **With `onSessionNotFound: Action.ALLOW` (the default), a client that blocks the tag passes** after one extra
  request: the page, then the reload with the mark. A client that copies the mark out of the page without running it
  passes the same way. `BLOCK` or `CHALLENGE` stops such a client, but also real visitors whose ad blocker blocks the
  tag.
- **For the 60 seconds of a mark, a client without a tag session gets the no-session action on every page of the
  site that RTI wants challenged,** not only on the page that showed the interstitial.
- **A visitor whose tag is blocked gets the interstitial again,** about once a minute (each time the mark has expired),
  as long as RTI wants their page loads challenged.
- **Reload too early.** If RTI still has no tag session after the extra calls, the visitor gets the
  no-session action without the tag's verdict (see
  [A reload before RTI knows the session](#a-reload-before-rti-knows-the-session)).
- **A visitor whose IP or User-Agent changes** between the page and the reload has no valid mark. When RTI has no tag
  session either, the visitor gets the page again, and it shows "We could not check your browser." with **Try
  again**. `binding: { ip: "none", userAgent: true }` turns the IP part off.
- **A `Content-Security-Policy` that forbids inline scripts stops the page.** The page's script is inline. If a
  response headers policy of the distribution adds such a header to the function's answer, the page stays on "Checking
  your browser". Not checked: whether CloudFront applies a response headers policy to an answer that a function makes.
- **The reload line names RTI's action, not what the visitor got:** a `BLOCK` with `blockingStrategy: CAPTCHA` logs
  `blocked` while the visitor gets the CAPTCHA.

The [Cloudflare README](../cloudflare/README.md#known-limits) lists more cases that come from the shared page and mark
(two tabs at once, a frozen tab, redirects of the reload).

---

## Turnstile CAPTCHA Integration

This is just an example for Captcha using Cloudflare Turnstile, the customer can replace it with any implementation he wants or we can provide one.

[`src/turnstile-challenge-example.ts`](src/turnstile-challenge-example.ts) is a fully functional reference implementation of a challenge flow using [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/).

### Setup

The settings live in the `turnstileConfig` block at the top of [`src/config.ts`](src/config.ts). Replace three values:

| Setting | Where it comes from |
|---------|---------------------|
| `siteKey` | Turnstile dashboard → site key (rendered in the challenge page) |
| `secretKey` | Turnstile dashboard → secret key (sent to Cloudflare's `siteverify`) |
| `sessionSigningSecret` | A random string of at least 32 bytes: run `openssl rand -hex 32`, which prints 64 hex characters such as `4f8c2a9e61d07b35c9e2f4a18d6b03e7a5c1f9d2e8b47a06c3d5e1f9b2a84c7d` (generate your own; never reuse an example). Shorter or guessable values work but can be brute-forced, which lets anyone forge sessions. It signs the `_cq_se` session cookie. **Not the Turnstile secret.** Changing it ends every open session (visitors are challenged again). |

`sessionTtlSeconds` (default 300) sets how long a solved challenge is remembered. It must be a positive whole number of seconds, at most 34,560,000 (400 days, the most browsers keep a cookie); any other value (0, negative, fractional, a string, or more than 400 days) logs a warning and 300 is used.

`allowedHostnames` (optional, e.g. `["example.com"]`): a solved CAPTCHA is accepted only if Cloudflare says it was
solved on one of these hosts or a subdomain of one. `example.com` also covers `www.example.com` and `shop.eu.example.com`,
but not look-alikes such as `evilexample.com` or `example.com.evil.net`. List only domains whose every subdomain you
trust: a subdomain that serves other people's content would count too. Without the setting, the CAPTCHA must have been
solved on exactly the request's own `Host`. Set it on
origin-request with an origin request policy that doesn't forward `Host` (`OriginRequestPolicyAllExceptHost` or
`OriginRequestPolicyNoHost`): the Lambda then sees the origin's hostname (an S3 bucket, a Lambda URL) and would reject
every solve, a CAPTCHA loop with the warning `hostname '…' ≠ request host '…'`. Also set it for a site with several
domains. Case and a `:port` are ignored. A list with anything but host names in it is ignored with a warning, and the
`Host` check is used.

`originalRefererVia` (default `"header"`): how the page the visitor came from before the CAPTCHA reaches the site,
in the `x-cheq-original-referer` request header (`"header"`) or the `_cq_ref` cookie for the site's scripts
(`"cookie"`); see [The original Referer](#the-original-referer). Any other value logs a warning and `"header"` is used.

`sessionBinding` (default `{ ip: "exact", userAgent: true }`) binds the session to the client that solved the challenge,
so a copied cookie does not work elsewhere; see [Session binding](#session-binding). `ip` is `"exact"` or `"none"`,
`userAgent` is `true` or `false`; any other value logs a warning and the default is used.

`siteverifyErrorsToPause` (default 3) and `siteverifyPauseSeconds` (default 60): when Cloudflare's siteverify fails that
many times in a row (timeout, network error, 5xx or a body that is not JSON), the CAPTCHA is paused for that many
seconds and challenged traffic is forwarded with `x-cheq-rti-result`. Any other error while answering a solved CAPTCHA
(a bug or an unexpected input, e.g. while signing the session) counts the same way, so a step that always fails can't
keep visitors on the CAPTCHA. A reply answered without an error (even a rejected token) resets the count. A 4xx (e.g. a 429 rate limit) never counts: it is shown as a failed check, so flooding junk tokens can't
switch the CAPTCHA off. `siteverifyErrorsToPause: 0` turns the pause off: during a Cloudflare
outage visitors get the CAPTCHA again and again, but it is never skipped. `siteverifyErrorsToPause` must be a whole number
from 0, `siteverifyPauseSeconds` from 1; any other value logs a warning and the default is used.

#### Siteverify pause

What to do when siteverify is down is set by `siteverifyErrorsToPause`:

| Value | Behavior |
|---|---|
| 1 or more (fail open) | The CAPTCHA is skipped after that many errors in a row, for `siteverifyPauseSeconds`. 1 skips it right away; the default 3 lets visitors retry first. |
| 0 (fail closed) | The CAPTCHA is never skipped: visitors get it again, with "We couldn't verify you right now. Please try again.", until Cloudflare is back. |

**The count is per Lambda instance, not for the whole site.** CloudFront runs your Lambda as many separate instances
(several in each edge region), and they share no memory. Each one counts its own siteverify errors and pauses on its own.

What visitors see during a siteverify outage:

1. The first visitors on each instance solve the CAPTCHA and get it again, with "We couldn't verify you right now.
   Please try again." (not "Verification failed": it isn't their fault).
2. The error that reaches the limit (3 by default) pauses that instance: that visitor is sent back to the page and passes,
   and so do its other challenged visitors during the pause, with `x-cheq-rti-result`. With `1` this is the first error.
3. In a real outage every busy instance reaches 3 within seconds. Until then it is mixed: one request may pass on a
   paused instance and the next get the CAPTCHA on another.
4. After `siteverifyPauseSeconds` each instance tries siteverify again; if it still fails, it pauses again after 3 errors.

This is the usual way a "stop calling a failing service" switch works in serverless code. Sharing one count between
instances would need a store such as a DynamoDB global table, read on every challenged request, with its own latency,
cost and failure modes. That is not worth it for an outage that lasts minutes.

**Known limit:** if all of Cloudflare is down, the Turnstile widget itself does not load. No token is sent, siteverify is
never called and the pause never starts, so visitors stay on a CAPTCHA they can't solve. This is the same for any CAPTCHA
vendor outage. A fallback would have to trust the browser ("the widget failed"), which a bot can fake.

#### Which request gets a page

By default only a page load gets the CAPTCHA page: a background call (a script's `fetch`, an API client) expects data and
cannot use a page. A rule or a method's default of `actionOnSuspicious` can say otherwise. When RTI says CHALLENGE and the
strategy is `CAPTCHA` (the default `challengingStrategy`), three questions decide, in this order:

1. **Does a rule of `actionOnSuspicious.rules` match the path and cover the method?** The first such rule decides. A
   rule may name `GET` and `HEAD`. A rule without `methods` covers the five methods with a body, not `GET` or `HEAD`, so
   a rule written before this version keeps its meaning.
2. **Is the request a page load?** Then it gets the CAPTCHA page (a prefetch gets an empty 403 instead, see the known
   limits below).
3. **Otherwise** the method's default in `actionOnSuspicious.methods` decides. Without a default the action is `ALLOW`:
   the request is forwarded with `x-cheq-rti-result`.

While the [interstitial](#interstitial) is on, the page of question 2 is the interstitial page for a `GET` page load,
whatever `challengingStrategy` says, and a rule's `Action.CHALLENGE` for such a page load means the interstitial too.
Every other request is handled as this section says.

An example with two rules and no defaults: `{ path: '^/login$', methods: ['POST'], action: Action.CHALLENGE }` and
`{ path: '^/api/', methods: ['GET'], action: Action.ALLOW }`. What a request that RTI wants challenged gets:

| # | Request | Before this version | Now | Question |
|---|---|---|---|---|
| 1 | `GET /sofas`, a page load | the CAPTCHA page | the CAPTCHA page | 2 |
| 2 | `GET /api/cart`, from the page's script | the CAPTCHA page, the script breaks | forwarded | 1 |
| 3 | `GET /search/suggest`, from the page's script, no rule | the CAPTCHA page, the script breaks | forwarded | 3 |
| 4 | `GET /sofas`, from a client that sends `Sec-Fetch-Dest: empty` | the CAPTCHA page | forwarded | 3 |
| 5 | `HEAD /sofas` | the CAPTCHA page | forwarded | 3 |
| 6 | `POST /login` | the CAPTCHA page, for the page it came from | the CAPTCHA page, for the page it came from | 1 |
| 7 | `POST /api/order` | forwarded | forwarded | 3 |

**A page load** is a `GET` for a document, decided by the request's headers:

- `Sec-Fetch-Dest: document` is a page load, any other value is not. A browser sends `document` for a top-level
  navigation, such as a click on a link, and `empty` for `fetch()` and `XMLHttpRequest`
  ([MDN: Sec-Fetch-Dest](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Dest)).
- Without `Sec-Fetch-Dest`, `Accept` decides: a page load asks for `text/html`. The browsers MDN lists send an `Accept`
  with `text/html` for a page opened from the address bar or a link
  ([MDN: default Accept values](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Content_negotiation/List_of_default_Accept_values)).
- A prefetch is judged like a visit: the prefetch of a page is a page load. `Sec-Purpose: prefetch` marks a request
  for a page the visitor may open next
  ([MDN: Sec-Purpose](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Purpose)). Where a visit
  would get the challenge page, a request whose `Sec-Purpose` or `Purpose` contains `prefetch` gets an empty 403
  instead (see the known limits below).
- `HEAD`, `POST` and every other method are not page loads.
- With neither `Sec-Fetch-Dest` nor `Accept`, a `GET` counts as a page load, as before this version.

Header values are compared in any case, and spaces around `Sec-Fetch-Dest` do not count. A header sent more than once is
judged as one value, its values joined with `, `: `Sec-Fetch-Dest` sent twice as `document` reads `document, document`,
which is not a page load. With `debug: true` the strategy line ends with the result: `..., method: GET, pageLoad: true`.

**Which setup gets which headers.** The Lambda decides with the headers it gets:

- **Viewer-request:** the function runs when CloudFront receives the request from the viewer, and gets the headers the
  viewer sent. The four above are not among the few headers a function never sees. Nothing to set up. (AWS:
  [CloudFront events that can trigger a Lambda@Edge function](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-cloudfront-trigger-events.html),
  [Lambda@Edge event structure](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-event-structure.html),
  [Restrictions on all edge functions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-function-restrictions-all.html).)
- **Origin-request with a cache policy:** the function runs when CloudFront forwards the request to the origin, and gets
  the headers of that origin request (the same first two pages). A viewer header is in it only when the origin request
  policy, or the cache key of the cache policy, includes it
  ([Control origin requests with a policy](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/controlling-origin-requests.html)).
  With your own header list, only the headers it names reach the Lambda.
- **Origin-request with legacy cache settings:** CloudFront removes `Accept` unless the cache behavior caches on it, and
  forwards `Sec-Fetch-Dest`, `Sec-Purpose` and `Purpose`, which fall under the row "Other-defined headers" (AWS:
  [Request and response behavior for custom origins](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/RequestAndResponseBehaviorCustomOrigin.html),
  table "HTTP request headers and CloudFront behavior"). A browser's page load is still known by its `Sec-Fetch-Dest`,
  but a client that sends none has neither header there: its `GET` counts as a page load, and the first such `GET` that
  RTI wants challenged logs the warning below, once per cold start (while the CAPTCHA is on, and not for a prefetch),
  although such a setup has no origin request policy. To fix it, give the cache behavior a cache policy and an origin
  request policy that forwards both headers (for example `OriginRequestPolicy` of `template.yaml`; AWS recommends
  policies over legacy settings on its
  [Quotas](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html) page). Or add
  `Accept` to the headers the cache behavior caches on, which puts it into the cache key.

The origin request policies of [`template.yaml`](template.yaml), for origin-request:

| Policy | Headers it forwards | `accept` | `sec-fetch-dest`, `sec-purpose`, `purpose` | What decides |
|---|---|---|---|---|
| `OriginRequestPolicy` (default) | all viewer headers + 3 CloudFront headers | forwarded | forwarded | `Sec-Fetch-Dest`, else `Accept` |
| `OriginRequestPolicyAllExceptHost` | all viewer headers except `host` | forwarded | forwarded | `Sec-Fetch-Dest`, else `Accept` |
| `OriginRequestPolicyAllHeadersAllowed` | all viewer headers + 10 CloudFront headers | forwarded | forwarded | `Sec-Fetch-Dest`, else `Accept` |
| `OriginRequestPolicyNoHost` | a list of 9 headers | forwarded | not forwarded | `Accept` only |
| `OriginRequestPolicyNoHostTrustedIP` | a list of 10 headers | forwarded | not forwarded | `Accept` only |
| `OriginRequestPolicyTrustedIP` | a list of 11 headers | forwarded | not forwarded | `Accept` only |

**What to do:** at origin-request, the origin request policy must forward `Sec-Fetch-Dest` and `Accept`. A prefetch is
recognized only when it forwards `Sec-Purpose` or `Purpose` too. At viewer-request there is nothing to do. Otherwise:

- **`Accept` alone** (the header lists above): the rule still works, less exactly. A background call that asks for
  `text/html` counts as a page load and gets the page, and a prefetch is not recognized.
- **Neither header:** a `GET` counts as a page load. One that RTI wants challenged gets the page, also a background
  call, as before this version (a rule that covers it still decides first). At origin-request, while the CAPTCHA is on
  (`challenge` is set), the Lambda logs this once per cold start, for a `GET` that is not a prefetch (a prefetch gets
  the empty 403, see the known limits below):
  `[config] a GET that RTI wants challenged has no Sec-Fetch-Dest and no Accept header, so it is handled as a page load and gets the challenge page. At origin-request the origin request policy must forward both headers (see "Which request gets a page" in the README)`

`template.yaml` is not changed by this version. A header list holds at most 10 headers by default (AWS quota "Headers
per origin request policy": 10, which can be raised; see
[Quotas](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html)).
`OriginRequestPolicyNoHost` lists 9, so it has a free place: add `sec-fetch-dest` to it in your copy of the template.
The two `TrustedIP` lists have no free place without a raised quota.

**What `Action.CHALLENGE` means** when a rule or a default gives it: the CAPTCHA page. A `GET` or `HEAD` gets it in
place, a request with a body gets it for the page the visitor came from (see [actionOnSuspicious](#actiononsuspicious)).
A challenge page can't carry a request body through its redirect (login, checkout, a bank's 3D Secure return). `ALLOW`
forwards with the verdict, and `BLOCK` and `REDIRECT` are carried out the usual way.

**A request RTI wants blocked is handled as before.** Blocks, 404s and redirects from RTI apply to every method. A block
with `blockingStrategy: ActionStrategy.CAPTCHA` has the CAPTCHA strategy: a `GET` or `HEAD` gets the CAPTCHA page,
whatever its page-load headers and the `GET` and `HEAD` settings say, and a request with a body follows
`actionOnSuspicious`; with the shipped `ALLOW` it is forwarded with `x-cheq-rti-result`. A site that wants those
requests stopped sets `Action.BLOCK` or `Action.CHALLENGE` for their methods or paths (with this `blockingStrategy`,
`Action.BLOCK` gives the CAPTCHA page too).

**To give a `GET` or `HEAD` the CAPTCHA page again, as before this version**, set one line in `methods`:
`GET: Action.CHALLENGE, HEAD: Action.CHALLENGE`. Then a `GET` or `HEAD` that RTI wants challenged and no rule
covers gets the CAPTCHA page. To keep API calls working with it, add `ALLOW` rules for their paths, as in row 2. The
shipped `config.ts` names `GET: Action.ALLOW` and `HEAD: Action.ALLOW`, so the switch can be seen.

**Known limits:**

- The client decides what it sends. A bot that sends the headers of a background call (`Sec-Fetch-Dest: empty`) gets no
  page: it is forwarded with `x-cheq-rti-result` (or gets what `actionOnSuspicious` says), so the origin can still
  decide. So does a client that sends `Accept: */*` without `Sec-Fetch-Dest`, as `curl` 8.14.1 does, unless the setup
  removes `Accept` (legacy cache settings, above).
- **A prefetch of a page gets an empty 403.** A browser can load a page before the visitor clicks: it sends
  `Sec-Purpose: prefetch` when it prefetches a page, and `Sec-Purpose: prefetch;prerender` when it prerenders one
  ([MDN: Speculation Rules API](https://developer.mozilla.org/en-US/docs/Web/API/Speculation_Rules_API)). Where a visit
  would get the challenge page, a request whose `Sec-Purpose` or `Purpose` contains `prefetch` gets a 403 with no body
  instead. The same MDN page says that a page answered with a status outside 200 to 299 is not prefetched or
  prerendered, that a prefetched page is kept and used when the visitor opens it, and that a prerendered page is
  activated instead of the usual navigation. So the browser does not keep that page, and the visitor's own visit goes
  through RTI as usual. Nobody ran this in a browser here. A valid CAPTCHA session still waives the CAPTCHA, and
  without `challenge` the prefetch is forwarded, as a visit would be. What is left: a prefetch that is not a page load
  (`Sec-Fetch-Dest: empty`, for example) is forwarded like any background `GET`
  (`methods: { GET: Action.CHALLENGE }` gives it the empty 403 too, unless a rule covers it). And at origin-request
  with a header list that forwards neither `sec-purpose` nor `purpose` (the lists of `template.yaml`), a prefetch is
  not recognized: it is judged like a visit, so the prefetch of a page gets the challenge page, which in the Turnstile
  example is a 403 as well.
- **A page that a site names in `<link rel="prefetch">` is forwarded.** The browser requests it with
  `Sec-Purpose: prefetch` and `Sec-Fetch-Dest: empty`, so it is not a page load and is forwarded like any background
  `GET`. The browser keeps the answer in its HTTP cache and may show it from there when the visitor opens the page
  ([MDN: rel="prefetch"](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/rel/prefetch)).
  Seen on 2026-11-24 in Chromium 131, with the Cloudflare Worker before its `no-store` change: the click showed the
  prefetched page, without the challenge page (Firefox 132 and WebKit 18.2 sent no prefetch request). The Worker now
  marks that answer `no-store`, and the click gets the challenge page. CloudFront cannot change the answer (next
  item), so here the limit stays. To give such a request the empty 403, set `GET: Action.CHALLENGE` in `methods`,
  with `ALLOW` rules for the paths of your background calls. At origin-request with a header list that forwards
  `accept` but neither `sec-fetch-dest` nor `sec-purpose` (the lists of `template.yaml`), its `Accept` decides: it is
  the one of a visit (the same MDN page), so the request counts as a page load and gets the challenge page.
- **A page that a script fetched can be shown from the browser's cache, without the CAPTCHA.** A suspicious `GET`
  that is not a page load is forwarded, and the origin's answer reaches the browser as the origin sent it: this
  integration runs on the request (viewer-request or origin-request) and cannot change the answer. If the answer is a
  page that the browser may keep, the browser can show it later for a link click, a redirect or Back without asking
  CloudFront, so the challenge page never comes. That was seen with the Cloudflare Worker in Chromium 131 and Firefox
  132 on 2026-11-23, with an origin that sends no `Cache-Control`; the Worker now sets `Cache-Control: no-store` on
  such an HTML answer (Cloudflare README, "Which request gets a page"). Here the origin has to: send
  `Cache-Control: no-store` for its HTML pages (`no-cache` protects a link click but not Back), or add a response
  trigger that sets it (not part of this integration).
  A fix in this integration would need a third Lambda@Edge function, on the response side, and a decision on which:
  - **viewer-response** runs for every answer that goes to the browser and changes only what the browser gets. It
    costs one more function call on every request, and every deployment has to attach one more trigger.
  - **origin-response** runs only when CloudFront asks the origin. Marking the answer there also keeps CloudFront's
    own cache from storing it (a stored copy skips the check at origin-request, see
    [Cache bypasses RTI (origin-request)](#cache-bypasses-rti-origin-request)), but an answer that
    is already in that cache does not pass through it.

  Either one has to tell which answers to mark: a suspicious `GET` that was forwarded because `actionOnSuspicious` let
  it through, with an HTML answer. Whether the response event shows the request headers that our request function set
  (such as `x-cheq-rti-result`) has not been checked.
- A suspicious `HEAD` is forwarded by default.
- The Fetch Metadata spec adds `Sec-Fetch-Dest` only to a request for a potentially trustworthy URL, such as `https:`
  ([Fetch Metadata Request Headers](https://w3c.github.io/webappsec-fetch-metadata/), section 3). Over plain `http:`,
  `Accept` decides. Safari before 16.4 does not send it either
  ([MDN's compatibility data](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Dest#browser_compatibility)).

**Rollout:** after the upgrade a `GET` that is not a page load (a script's `fetch`, an API client) is forwarded with
`x-cheq-rti-result` where it got the CAPTCHA page before, and so is a suspicious `HEAD`. Page loads still get the
CAPTCHA page, and the prefetch of a page gets an empty 403 in its place.
`methods: { GET: Action.CHALLENGE, HEAD: Action.CHALLENGE }` brings the old behavior back (a prefetch keeps the empty
403). On origin-request, check which headers your origin request policy forwards (above). At viewer-request with a
header-list origin request policy, add `x-cheq-rti-result` to the list (within the quota), or these requests reach the
origin without the verdict (see [Origin Request Policies](#origin-request-policies)).

#### actionOnSuspicious

| Action | What the request gets |
|---|---|
| `Action.ALLOW` (default for every method) | Forwarded with `x-cheq-rti-result`, so the origin decides. |
| `Action.CHALLENGE` | The CAPTCHA page. A `GET` or `HEAD` gets it in place. A request with a body gets it built for the page the visitor came from (the `Referer`, same site only; without one, or from another site, the site's home page `/`): after solving they are back on that page and send the form again. The body itself is not kept. A visitor with a valid session is not challenged: the request is forwarded. |
| `Action.BLOCK` | The `blockingStrategy` answer (403 by default, or 404; the CAPTCHA page with `blockingStrategy: CAPTCHA`). |
| `Action.REDIRECT` | A 302 to `redirectLocation`. |

```ts
actionOnSuspicious: {
    methods: {
        GET: Action.ALLOW, HEAD: Action.ALLOW, // a GET that is not a page load, and a HEAD: forwarded
        POST: Action.ALLOW, PUT: Action.ALLOW, PATCH: Action.ALLOW, DELETE: Action.ALLOW, OPTIONS: Action.ALLOW,
    },
    rules: [
        { path: '^/login$', methods: ['POST'], action: Action.CHALLENGE }, // login form: CAPTCHA, then log in again
        { path: '^/api/', methods: ['GET'], action: Action.ALLOW },        // a GET under /api/, page load or not: forwarded
        { path: '^/api/', action: Action.BLOCK },                          // every body method under /api/
    ],
},
```

- `methods` is the default per method: `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE` and `OPTIONS`. A method left
  out is `ALLOW`. The `GET` default is for a `GET` that is not a page load (see
  [Which request gets a page](#which-request-gets-a-page)).
- `rules` match the path with a regex (like `ignorePaths`) and, optionally, a list of methods. They are checked in
  order; the first match wins over `methods`, also for a page load. A rule without `methods` covers the five methods
  with a body (`POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`), not `GET` or `HEAD`: name them to cover them.
  In the Turnstile example the reply to the CAPTCHA page is a `GET` to the page that showed it (its form has no
  `action`). A `GET` rule that says `BLOCK` (unless `blockingStrategy` is `CAPTCHA`) or `REDIRECT` for that path stops
  the reply too when RTI wants the reply challenged, also after the visitor solved the CAPTCHA. On a path where a
  request can get the CAPTCHA, give `GET` the action `ALLOW` or `CHALLENGE`.
- `OPTIONS` is the browser's CORS preflight, sent before a cross-site call. Blocking or challenging it breaks that call.
- A typo is logged as a warning once per cold start (`[config] <problem> (see "actionOnSuspicious" in the README)`).
  What it does depends on where it is. A key in `methods` that isn't one of these seven is not used (a method left out
  is `ALLOW`), and a value that isn't an `Action`, in `methods` or as a rule's `action`, counts as `ALLOW`. A rule with
  a bad regex never matches, and a method misspelled in a rule's `methods` (`'post'`, `'PST'`) is never matched by it:
  the next rule or the method's default applies, and that can be `BLOCK`.
- **Known limit: keep exactly the shape shown above.** `config.ts` is TypeScript, which enforces it. A value forced past
  it (`as any`, or a config built in plain JS) is not checked when the Lambda runs:
  - **Every rule needs a `path`, written as a string** (`'^/login$'`, not `/^\/login$/`). JavaScript turns any other
    value into a regex: a rule **without** a `path` matches **every** path, so `{ methods: ['POST'], action:
    Action.BLOCK }` blocks every suspicious `POST`, and `path: null` matches paths containing `null`. The cold-start
    warning does not catch it.
  - `rules` that aren't a list, a rule that isn't an object (`null`, a hole in the list), `methods` that aren't a list,
    or a value that JSON can't write (a bigint, a circular object) can throw. During the cold-start check the Lambda
    then fails to start, so every request fails; during a request it fails open (forwarded without `x-cheq-rti-result`).
  - `methods: 'POST'` as a string, not a list, is matched as a substring.
- On origin-request, `CHALLENGE` for a request with a body needs the viewer's `Referer` in the origin request policy (the
  default policy forwards all viewer headers). Without it, the visitor goes to the site's home page after the CAPTCHA.
- A `Referer` on another site is never used: the visitor goes to the home page instead. Sending them back to another
  site would turn the CAPTCHA into an open redirect.

`config.ts` passes them to `createTurnstileChallenge(turnstileConfig)`, which returns `challenge`, `validateChallenge` and `isChallengeResponse`. Until all three secrets are set (not empty, not `REPLACE_ME`) it returns none of them and logs a warning once per cold start: the CAPTCHA is disabled, and challenged traffic is forwarded to the origin with `x-cheq-rti-result`.

### How the Challenge Flow Works

```
Request arrives → strategy is CAPTCHA (CHALLENGE by default, or BLOCK with blockingStrategy: CAPTCHA;
                which requests get it: see Which request gets a page)
                and there is no valid session, and it is not a prefetch → config.challenge() called
                    (in BLOCKING mode also for every reply, see The reply to the challenge page)
        │
        ▼
 Does the request have a `cf-turnstile-response` query parameter?
        │
   NO ──┤──► Return HTTP 403 with CAPTCHA challenge page
        │       (Turnstile widget + hidden form; `original_url` holds the path and query string,
        │        `original_referer` where the visitor came from, see The original Referer)
        │       User solves the CAPTCHA
        │       Turnstile widget injects hidden `cf-turnstile-response` input into the form
        │       Form (no action) submits (GET) to the page's own URL: the query becomes original_url,
        │       request_id and cf-turnstile-response (the visitor's own query travels inside
        │       original_url; the page's script adds the #fragment, which never reaches the server)
        │
   YES ──► POST token to Cloudflare siteverify API (server-side, 1.5 s timeout)
               │
          siteverify error ──► 403 with the widget again and "We couldn't verify you right now".
          (timeout, network,      Enough errors in a row pause the CAPTCHA (siteverifyErrorsToPause /
           5xx, not JSON,         siteverifyPauseSeconds): then a 302 back to original_url, no session.
           or any error           Never thrown, so the token never reaches the origin.
           answering it)
               │
          Verification fails ──► Return 403 with the widget again and "Verification failed. Please try again."
          (or hostname / action
           do not match: Token checks)
               │
          Verification passes
               │
               ▼
          Generate signed session token, bound to this client (IP + User-Agent, see Session binding):
          "{expiresAt}.{HMAC-SHA256(sessionSigningSecret, ["se", expiresAt, rayId, bindingKey])[0:32 hex]}"
               │
               ▼
          Return HTTP 302 redirect to original URL
          (host from the Host header, never the query string; original_url must be a
           same-site path, or the request's own path plus ?query / #fragment (kept even
           for a path like //page), otherwise the request URI is used)
          Set-Cookie: _cq_se={token}|{rayId}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=300
          Set-Cookie: _cq_rf={signed original Referer}; Path={landing path}; HttpOnly; Secure; SameSite=Lax; Max-Age=60
          (only with an original_referer; with originalRefererVia: "cookie" instead
           _cq_ref={return URL}|{Referer}; Path=/; Secure; SameSite=Lax; Max-Age=60; see The original Referer)
          x-cheq-rti-result: version=…;verdict=…;threat-type-code=…;ids={…}
```

> **The 302 carries `x-cheq-rti-result`.** The example adds it with the `addRtiResultHeader` function the handler passes to
> `challenge`. It is a response to the **browser**, not the origin, so the client (bots included) can read the verdict,
> threat-type code and ids. The redirected request goes through RTI again and gets its own header on the way to the origin.

> **Why `SameSite=Lax` and not `Strict`:** visitors who arrive from another site (a link, an ad, a redirect) make a cross-site
> top-level navigation. With `Strict` the browser does not send `_cq_se` on that request, so the challenge validation sees no
> session and the visitor is challenged again every time they come in from outside. `Lax` sends the cookie on top-level `GET`
> navigations while still withholding it from cross-site subrequests (iframes, images, `fetch`) and cross-site `POST`s.
> Keep `Lax` if you copy or adapt the challenge example.

On subsequent requests RTI always runs. `config.validateChallenge` is called only when RTI asks for a CAPTCHA again
(and the request is not a reply that `isChallengeResponse` recognizes, which goes to `config.challenge` instead):

```
Read _cq_se (from all Cookie headers) → parse _cq_se as {token}|{rayId}
  (an x-cheq-challenge / x-cheq-ray-id request header, if present, overrides the token / rayId)
     │
     ▼
Split token → {expiresAt}.{signature}
     │
     ├── not exactly two parts, or expiresAt not spelled as issued → return false (challenged again)
     │     (see Session Cookie Format)
     │
     ├── expired? (Date.now() > expiresAt) → return false (challenged again)
     │
     └── Recompute HMAC(sessionSigningSecret, ["se", expiresAt, rayId, bindingKey]), constant-time compare,
         with bindingKey from THIS request's IP and User-Agent (see Session binding)
              │
         Matches? → return true (CAPTCHA waived: forwarded with x-cheq-rti-result, real verdict)
         No match? → return false (challenged again: forged, tampered, or another client)
```

A valid session waives only the `CAPTCHA` strategy (with `blockingStrategy: CAPTCHA` that includes blocked traffic). An `ACCESS_DENIED`, `NOT_FOUND` or `REDIRECT` response is enforced as usual, and a benign verdict is forwarded
with the header without checking the cookie (unless it is a reply to the challenge page). The session expiry is fixed (not extended on later requests).

> **Cost:** a request with a valid session now makes an RTI call too, which matters for cold-start timeouts on viewer-request
> (see [Memory, CPU and Cold Starts](#memory-cpu-and-cold-starts)). Checking the signature itself takes microseconds.

### Token checks

siteverify's `success` only says a token is genuine for the site key. The example accepts a token only when siteverify
also reports that it was solved **on this host** (`hostname` equals the request's `Host`; both are compared in
lowercase, without a `:port`, and without a scheme, userinfo, path or trailing dot should either ever carry one) and
**on the CHEQ widget** (`action` is `cheq-challenge`, set by `data-action` on the challenge page).
That stops a token solved on another site that shares the site key, or on another Turnstile widget of this site (the
customer's own login or newsletter form), from buying a CHEQ session. A rejected token gets the usual
"Verification failed" response, and when the token was genuine the cause is logged (`console.warn`, never the token):
`[turnstile] token valid but hostname 'x' ≠ request host 'y'`, or `... action '' ≠ 'cheq-challenge' (is data-action
missing from the challenge page?)`.

- **Do not remove `data-action="cheq-challenge"`** from the challenge page (or change `CHALLENGE_ACTION` on one side
  only). Without it every token is rejected, and visitors loop on the CAPTCHA. An empty or missing action is never
  accepted as a fallback: the site's other widgets usually have none, so that would let exactly those tokens through.
- **Do not give the challenge form an `action` built from the request URI.** The example leaves `action` out, so the
  browser submits to the page's own URL. A path like `//evil.com/` in an `action` is a link to another site, and the
  solved form (and its token) would go there. To keep a `#fragment`, which never reaches the server, add `location.hash`
  to `original_url` on submit, as the example does.
- **Origin-request trigger:** CloudFront sets `Host` to the **origin's** domain unless the origin request policy forwards
  the viewer's `Host` (`OriginRequestPolicy` does, `OriginRequestPolicyNoHost` does not). Then every token fails the
  hostname check. Forward `Host`, or run the challenge on viewer-request. The redirect after the challenge depends on the
  same header (it is built from `Host`). A request with no `Host` at all is rejected. Forward the viewer's `User-Agent`
  too, for the [session binding](#session-binding).
- **Test keys:** Cloudflare's dummy secret keys answer with fixed values, not your host or `cheq-challenge` (their
  [testing docs](https://developers.cloudflare.com/turnstile/troubleshooting/testing/) show `hostname: "localhost"`,
  `action: "test"`), so both checks reject every test token. Use real keys to test the whole flow end to end.
- **The token stays in the URL.** The challenge form submits with `GET`, so `cf-turnstile-response` appears in the query
  string (browser history, CloudFront and origin logs). That is a known, low-risk limitation: a token is single-use and
  expires within minutes. Moving it to a `POST` body would need Lambda@Edge body access and is not done.

### The reply to the challenge page

The solved form is a new request, so RTI gives it a new verdict. When that verdict is no longer a CAPTCHA (e.g. `ALLOW`),
or a valid `_cq_se` session would waive it (two tabs, Back, refresh), forwarding it would send the origin
`?original_url=…&request_id=…&cf-turnstile-response=…` instead of the visitor's query string, without setting a session.
So in `BLOCKING` mode the handler passes every reply to `config.challenge`, which answers it (the Turnstile example
verifies the token and redirects to `original_url`):

```
BLOCKING mode, config.challenge set, and the strategy allows a reply?   (isChallengeReplyAllowed)
     │
     ├── any other strategy (ACCESS_DENIED / NOT_FOUND / REDIRECT) → enforced as usual (isChallengeResponse is not called)
     │
     └── no strategy (ALLOW) or CAPTCHA, with or without a session
              │
         config.isChallengeResponse(request) === true?   (Turnstile example: cf-turnstile-response in the query, with a value)
              │
              ├── no, not set, or it throws → the usual flow (forward, CAPTCHA, session waiver, ...)
              │
              └── yes → config.challenge (the Turnstile example:)
                         Verified → 302 to original_url with a new _cq_se session (same sessionTtlSeconds)
                         Failed (used, expired or forged token, or one solved on another site or widget:
                                 see Token checks) → 403 with the widget again and an error message
                         siteverify error, or any error answering it → 403 with the widget again, or once the
                                 CAPTCHA is paused, 302 to original_url, no session
```

- **The challenge recognizes its own reply.** `config.isChallengeResponse` comes with the challenge (the Turnstile
  example returns it from `createTurnstileChallenge`), so the handler knows nothing about any CAPTCHA's field names.
- **Field name only.** The Turnstile example's `isChallengeResponse` looks only for the Turnstile field name. A site's own
  `GET` form with a Turnstile widget therefore looks like a reply too: in `BLOCKING` mode it is verified by
  `config.challenge` and redirected to its own URL instead of reaching the origin. Exclude such pages with `ignorePaths`.
- **Customer code, handled defensively.** Only a synchronous `true` counts (an `async` detector's `Promise` means no reply).
  If it throws, the request is handled as no reply (the usual flow) and the error is logged, also when RTI is down.
  Without `isChallengeResponse` replies are not recognized, and a warning is logged once per cold start.
- **RTI down.** When a recognized reply cannot be evaluated (RTI error or timeout, a malformed RTI response, or any other
  error before the decision, which all end in the handler's outer `catch`), it still goes to `config.challenge`, without
  `addRtiResultHeader` and with a stand-in `response` that is **not an RTI answer**: only `ids` exists, with
  `ids.rayId` and `ids.customParam2` set to the CloudFront request id (like `customId2` in the normal RTI payload) and every
  other id `null`. There is no `decision`, `classification` or anything else.
  - **Why `ids.rayId` is set:** `challenge` needs a non-empty, unique id. The example signs the `_cq_se` session with it and
    stores it in the cookie, and `validateChallenge` rejects a session with an empty one. It is never compared with RTI, so
    the session works like any other: the visitor proved they are human to Cloudflare, only the RTI verdict is missing.
  - **Always a plain, unique id.** CloudFront does not document the request id's characters, so it is checked: if it is
    not 1 to 200 of `A-Z a-z 0-9 _ = . -` (e.g. our own `on_error_request_id (...)` fallback, which has spaces), or it
    is the constant `unknown_request_id`, `ids.rayId` is a random `cf-fallback-<uuid>` instead. `ids.customParam2` keeps
    the real CloudFront request id. Both values are logged (`console.warn`, and the RTI logger unless `logErrors` is
    `false`), so the session can be traced to the request.
  - **It is not an RTI ray id.** Do not log or report it as one in a custom `challenge`, and check any other field before
    reading it (a throw is caught and the reply is forwarded).
  - It is never taken from `request_id` in the query: the client controls that value, and it would end up in `Set-Cookie`.
  - **Cost:** while RTI is failing, each reply makes a siteverify call that a plain fail-open forward would not.
- It never lengthens a session or skips RTI: a new `_cq_se` still needs a token that Cloudflare verifies, and the
  redirected request is checked by RTI again. `MONITORING` mode forwards replies unchanged, like everything else.
- **The example never throws on a reply.** A siteverify error, or any other error answering the reply (a bug or an
  unexpected input, e.g. while signing the session), gets the widget again with "We couldn't verify you right now", and
  counts toward the pause (see [Siteverify pause](#siteverify-pause)). Once paused: a 302 back to `original_url` without
  a session, where the CAPTCHA is waived. Either way the token never reaches the origin, and the visitor's own query
  string comes back with `original_url`. If a custom `config.challenge` throws, the reply is forwarded (fail-open): the
  origin gets `?original_url=…&request_id=…&cf-turnstile-response=…` instead of the visitor's query string, so a custom
  challenge should answer its own errors the same way.

### Session Cookie Format

```
_cq_se={expiresAtMs}.{hexSignature}|{rayId}
```

- `expiresAtMs`: Unix timestamp in milliseconds (TTL default: 300 seconds)
- **Only the exact form issued is accepted.** The token must be exactly two parts (`{expiresAtMs}.{hexSignature}`, so
  `….junk` is rejected), and `expiresAtMs` must read back as itself: `String(Number(x)) === x` for a safe integer.
  Leading zeros, spaces, `+`, exponents, hex or trailing letters (`parseInt` would read `123abc` as `123`) are rejected
  before the signature is checked, even when they would name the same number.
- `hexSignature`: first 32 hex characters of HMAC-SHA256 keyed with `sessionSigningSecret` over the JSON array `["se", expiresAtMs, rayId, bindingKey]`, where `bindingKey` is `JSON.stringify([ip, userAgent])` of the client (see [Session binding](#session-binding)). Without the secret nobody can make a valid cookie. Cookies issued by earlier versions (the unkeyed SHA-256 of `{expiresAtMs}:{rayId}`, or the HMAC over `["se", expiresAtMs, rayId]` without a binding) fail validation, so those visitors are challenged once more after the upgrade.
- **The cookie carries no IP and no User-Agent.** `bindingKey` is only part of the HMAC input; validation recomputes it from the request.
- **Not bound to `_cq_duid`:** on a first visit the challenge is solved before the CHEQ tag has set `_cq_duid`, so a session bound to it stopped working as soon as the cookie appeared and the visitor had to solve the CAPTCHA twice. The IP and User-Agent are there from the first request, so the session is bound to those instead.
- `rayId`: the RTI ray ID of the request that was answered with the session, i.e. the reply to the challenge page (not
  the request that showed the page). When RTI was down, the CloudFront request id or a random `cf-fallback-<uuid>` (see
  the **RTI down** item in [The reply to the challenge page](#the-reply-to-the-challenge-page)).

### Session binding

A `_cq_se` session works only from the client that solved the challenge, like Cloudflare's `cf_clearance`, which is tied
to the visitor and device. Without a binding, a copied cookie worked from any client until it expired. It is bound to:

- **The User-Agent, exactly** (all `User-Agent` headers of the request, joined). Another browser, or the same browser
  after an update that changes its User-Agent, needs a new CAPTCHA.
- **The client IP, exactly** (`request.clientIp`). An IPv6 address is first written in Node's standard spelling
  (`2001:0DB8:0:0:0:0:0:1` → `2001:db8::1`), so every spelling of it is the same client. An IPv4-mapped IPv6
  (`::ffff:203.0.113.7`) is another client than `203.0.113.7`.

```ts
sessionBinding: { ip: "exact", userAgent: true }, // in turnstileConfig, config.ts (the default)
```

| `ip` | Bound to | A new CAPTCHA when |
|------|----------|--------------------|
| `"exact"` (default) | the address | the address changes at all |
| `"none"` | nothing | never because of the IP |

`userAgent: false` stops binding the User-Agent. With `{ ip: "none", userAgent: false }` a session works from any
client again, as before binding.

**Visitors whose address changes** are challenged again each time it does: IPv6 privacy addresses that rotate,
carrier-grade NAT, corporate proxies, VPNs and iCloud Private Relay that hand out a different address from a pool,
Wi-Fi ↔ cellular, and dual-stack (IPv4 on one connection, IPv6 on the next). If that traffic matters, use `ip: "none"`
(the session is then bound by User-Agent only).

**A mismatch is never a block:** `validateChallenge` returns `false`, so RTI's CAPTCHA strategy shows the widget again,
and the visitor gets a new session for their new address or browser once they solve it.

**Never stored.** The IP and User-Agent are only inside the HMAC input (`bindingKey`, see
[Session Cookie Format](#session-cookie-format)); the cookie looks the same as before, and validation recomputes
`bindingKey` from the request. The debug log of a failed check says
`signature match: false (session binding mismatch (ip or user-agent), or a forged or tampered session)`: it cannot
tell which, because the cookie has no binding to compare, and it never logs the IP or User-Agent.

**The session in headers** (`x-cheq-challenge` + `x-cheq-ray-id`) is bound the same way: the request carrying it must
come from the same User-Agent and IP.

**Rollout:** the HMAC input changed, so every session issued before this version fails after the deploy, and those
visitors are challenged once more (with a 5-minute TTL, at most for those 5 minutes). Changing `sessionBinding` later does
the same, since the binding key changes. There is no backwards-compatible path.

**Origin-request trigger: forward the viewer's `User-Agent`.** On origin-request CloudFront replaces `User-Agent` with
`Amazon CloudFront` unless the origin request policy forwards the viewer's. Then every client has the same User-Agent and
that half of the binding means nothing (sessions still work, bound by IP only). All the policies in `template.yaml`
forward `user-agent` (`OriginRequestPolicy`, `OriginRequestPolicyNoHost`, the `TrustedIP` variants and
`OriginRequestPolicyAllHeadersAllowed`); a custom policy must too. The example logs a warning once per cold start when it
sees `User-Agent: Amazon CloudFront`. `request.clientIp` is the viewer's address on both triggers.

### The original Referer

After a CAPTCHA, the landing page's `Referer` (and `document.referrer`) is the CAPTCHA page, not the page the visitor
came from (Google, an ad, a partner). The example carries the original Referer through the CAPTCHA:

1. The challenge page puts it in a hidden field, `original_referer`, the way a browser sends a Referer by default:
   - from another site, only its origin, as browsers send it: `https://www.google.com/`
   - from this host, the full URL without the `#fragment`: `https://shop.com/category?page=2`
   - cut to 420 characters (the most GA4 keeps for `page_referrer`), never in the middle of an encoded character
   - nothing for no Referer, or one that is not an http(s) URL

   The page takes it from the request's `x-cheq-original-referer` header when that header has a value, else from the
   request's `Referer`.
2. The form sends it with the token. It is in the answer's URL, like the Referer already is in CloudFront's logs.
3. Only on the 302 after a **verified** solve, the Lambda checks it again (the client controls the URL) and hands it
   on in a cookie (below). A failed token, a retry page or a paused CAPTCHA set nothing.

`originalRefererVia` in `turnstileConfig` says who gets it:

| `originalRefererVia` | Cookie on the 302 | Who gets the Referer |
|---|---|---|
| `"header"` (default) | `_cq_rf`, signed and `HttpOnly`, landing page only, 60 seconds | The origin and RTI: on the landing request the Lambda adds `x-cheq-original-referer: https://www.google.com/` |
| `"cookie"` | `_cq_ref`, readable by scripts, `Path=/`, 60 seconds | The site's own scripts (snippet below). The Lambda never reads it back |

**`"header"`:**

- `_cq_rf={expiresAt}.{signature}|{Referer, URL-encoded}`. The signature is an HMAC with `sessionSigningSecret` over
  the expiry, the Referer, the landing page's path and the client binding (IP and User-Agent, per `sessionBinding`),
  like `_cq_se`. A made-up, edited, expired or copied cookie, or one sent to another page, adds no header.
- An `x-cheq-original-referer` sent by the client is always removed first, so only a solved CAPTCHA can set it.
- The header is added before the RTI call, so RTI gets it too (with `keepHeadersNames: []`).
- The cookie can't be deleted after use (a forwarded request has no response to set it on), so a reload of the
  landing page within 60 seconds gets the header again.
- The origin must receive the header: the default `OriginRequestPolicy` forwards all viewer headers; a header-list
  policy must list `x-cheq-original-referer`.
- If the origin writes it into the HTML (for analytics), that page must not be cached, or the next visitor gets it too.
- A custom challenge can set it the same way: `config.originalReferer(request)` is called on every request, and what it
  returns becomes the header.

- The landing page's path goes into `_cq_rf`'s `Path` (`/` if it has a `;`, `,` or a space).

**`"cookie"`:** the same format as version 1.0.0, so a site that already reads it needs no change:
`_cq_ref={return URL}|{Referer}`, both URL-encoded, `Path=/; Secure; SameSite=Lax; Max-Age=60` (1.0.0 used 120). Read it before the
analytics tag reads the referrer:

```js
const carried = document.cookie.split('; ').find(c => c.startsWith('_cq_ref='));
const originalReferrer = carried ? decodeURIComponent(carried.split('|')[1] ?? '') : document.referrer;
```

A planted or edited `_cq_ref` can only fool the site's own scripts: RTI and the origin never get its value.

In both modes, **a request with a body** (`actionOnSuspicious` CHALLENGE) carries its own Referer, the form page.

### Implementing a Custom Challenge

Replace `turnstileChallenge.challenge` / `turnstileChallenge.validateChallenge` / `turnstileChallenge.isChallengeResponse` in `config.ts` with your own functions (any of them) matching these signatures:

```typescript
// config.challenge
async (
  request: CloudFrontRequest,
  rtiResponse: RTIResponse, // when RTI failed (reply only): a stand-in with only `ids`, see "RTI down"
  addRtiResultHeader?: (headers: CloudFrontHeaders) => void // optional: adds x-cheq-rti-result to these headers
): Promise<CloudFrontRequestResult | CloudFrontResponseResult>

// config.validateChallenge
async (
  request: CloudFrontRequest,
  isDebug?: boolean
): Promise<boolean>

// config.isChallengeResponse (synchronous: only `true` counts)
(
  request: CloudFrontRequest
): boolean
```

The `challenge` function must return either:
- A CloudFront **response** object (e.g. 403 with challenge page HTML, or 302 redirect)
- The original **request** (pass-through, if you want to allow after custom logic). It reaches the origin **without** `x-cheq-rti-result` unless you call `addRtiResultHeader(request.headers)` first.

A custom `challenge` must also handle the reply to its own page (see [The reply to the challenge page](#the-reply-to-the-challenge-page)),
and `isChallengeResponse` must recognize that reply (e.g. by your CAPTCHA's token field). `challenge` is called for every
request it recognizes, also when RTI allows it, when the visitor has a valid session, and when RTI fails (a stand-in
`response` with only `ids`, where `ids.rayId` is the CloudFront request id and not an RTI ray id, and no
`addRtiResultHeader`: see the **RTI down** item there). Without `isChallengeResponse`, replies are not recognized (a warning is
logged once per cold start): in `BLOCKING` mode a reply that RTI allows then reaches the origin with the form fields.

A custom `challenge` finds the original Referer where the example's challenge page finds it: in the
`x-cheq-original-referer` header of the request it gets when that header has a value, else in its `Referer` (see
[The original Referer](#the-original-referer)).

> **Note:** If `config.challenge` throws, the error is caught and the request is passed through (fail-open). Errors are logged via `console.error`, and to the RTI logger unless `logErrors` is `false`. For a reply to the challenge page, passing it through means the origin gets the token and the form fields in place of the visitor's query string: handle errors on a reply inside `challenge` instead (the Turnstile example shows the widget again, then redirects to `original_url` once paused).

---

## Build, Test & Deploy

### Build

```bash
sam build
```

SAM reads `template.yaml` and invokes esbuild for each Lambda entry point:

```
src/origin-request.ts ──esbuild──► .aws-sam/build/OriginRequest/origin-request.js
src/viewer-request.ts ──esbuild──► .aws-sam/build/ViewerRequest/viewer-request.js
```

The entire `../../core/` shared library is bundled into each Lambda at build time (no runtime dependency on the core package). Minification is enabled and sourcemaps are disabled to stay within Lambda@Edge's 1 MB package size limit.

> After **any** code or config change, always run `sam build` before deploying or local testing.

### Unit Tests

```bash
npm test
# Runs: tsc (type-check) then vitest --reporter=verbose --watch false
```

Tests are in:
- `src/request-helper.spec.ts` — the handler's own tests plus the shared behavioral suite (`core/testing/shared-unit-tests.ts`)
- `src/request-helper.integration.spec.ts` — the shared integration suite and the challenge-reply cases, with the real decision logic
- `src/request-helper.startup.spec.ts` — what `request-helper.ts` logs when it loads (`challenge` without `isChallengeResponse`)
- `src/turnstile-challenge-example.spec.ts` — challenge page, reply detection, siteverify, session signing and validation
- `src/config.spec.ts` — the shipped `config.ts`: defaults and Turnstile wiring
- `src/validate-config.spec.ts` — verifies `config.ts` passes validation
- `../../core/services/*.spec.ts` — unit tests for core services (run separately from `integrations/core/`)

### Local Testing

Three approaches, from fastest to most complete:

**Option 1: Direct TypeScript execution** (fastest, no Docker)
```bash
npx tsx test-sam-local-origin-request.ts
npx tsx test-sam-local-viewer-request.ts
```
These scripts import the handler directly, call it with a test event, and print the result including the parsed `x-cheq-rti-result` header.

**Option 2: SAM local invoke** (requires Docker, closer to production)
```bash
sam build
sam local invoke OriginRequest -e events/origin-request-event.json
sam local invoke ViewerRequest -e events/viewer-request-event.json
```

**Option 3: VS Code debugger**
Use the launch configurations in `.vscode/launch.json` at the repository root:
- `Debug Origin-Request (Direct TS)` — run with breakpoints
- `Debug CloudFront Tests (Vitest)` — debug unit tests

To use a custom test event, edit the JSON files in `events/` or create a new one. The event structure must match the [CloudFront Lambda@Edge event format](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-event-structure.html).

### Deploy

Lambda@Edge **must** be deployed to `us-east-1` regardless of your CloudFront distribution's region.

```bash
# Standard deploy
sam deploy --region us-east-1

# Deploy with trusted IP header parameter
sam deploy --region us-east-1 --parameter-overrides TrustedIPHeader=X-Real-IP

# Deploy with existing IAM role
sam deploy --region us-east-1 --parameter-overrides ExistingRoleArn=arn:aws:iam::123456789:role/my-role
```

The stack name and other defaults are configured in [`samconfig.toml`](samconfig.toml).

### Attaching to CloudFront

After deploying, note the ARNs from the SAM output. In the AWS Console or via CLI:

1. Go to **CloudFront** → select your distribution → **Behaviors** tab
2. Click **Edit** on the behavior you want to protect
3. Under **Function associations**:
   - For origin-request: set the `OriginRequestVersionARN` as the origin request Lambda@Edge
   - For viewer-request: set the `ViewerRequestVersionARN` as the viewer request Lambda@Edge
4. Under **Origin request policy** (origin-request only): select the policy name from the SAM output

> When using the origin-request approach, ensure your cache policy is configured to allow the Lambda to run on every request. If your distribution has caching enabled and you need the Lambda on every request, create a separate CloudFront distribution pointing to your existing distribution as an origin.

---

## Monitoring & Debugging

### Debug Mode

Set `debug: true` in `config.ts` to enable verbose logging. The Lambda will emit to CloudWatch Logs:

```
Original CF Event (Origin Request Flow): {"Records":[...]}
RTI Request payload: {"tagHash":"...","endUserParams":{"clientIp":"...","headers":{...}}}
RTI Response: {"metadata":{"version":"..."},"decision":{"verdict":"benign"},...}
action upon response: ALLOW (0)
```

> Never leave `debug: true` in production — logs contain full request data including headers and IP addresses.

**Redacted in debug logs:** the event, the RTI payload and the Turnstile example's `[validateChallenge]` lines show
cookie **names** only (`cookie: _ga, _cq_duid, _cq_se`), never their values, and `[REDACTED]` for the challenge
session token (`x-cheq-challenge`) and `authorization` / `proxy-authorization`. On origin-request, every value of the
origin's custom headers (`origin.custom.customHeaders` / `origin.s3.customHeaders`, often a shared secret for the
origin) is `[REDACTED]` too; their names are kept. Only the log changes: the origin and RTI still receive the real
headers. CHEQ's own ids in the payload (`duidCookie`, `pvidCookie`, `sCookie`) are kept, since they are needed to
debug RTI.

### Telemetry

Set `telemetry: true` to send the RTI call duration to the CHEQ RTI logger endpoint for centralized monitoring, as a log message like:

```
rti_duration: 145
```

It is not written to CloudWatch (only the logger's response line is, with `debug: true`).

**Cost:** the handler waits for this log call before it answers the viewer. Usually that is one fast POST on a reused connection, but on a cold start it opens a new TLS connection, and if the logger endpoint is slow it waits up to 1,000ms. Keep `telemetry: false` (as shipped in `config.ts`) unless you are actively measuring.

### CloudWatch Logs

Lambda@Edge functions log to CloudWatch in the region **closest to the viewer**, not us-east-1. Find logs at:

```
/aws/lambda/us-east-1.{function-name}
```

**Finding the right region from a request:** The `x-amz-cf-id` response header that CloudFront adds to every response encodes the edge POP (Point of Presence) that served the request. You can decode it to find which AWS region handled the request and therefore where its CloudWatch logs are:

1. Take the `x-amz-cf-id` value from the browser DevTools → Network tab (response headers)
2. Base64-decode the first part (before the `_`) — it contains the POP code (e.g. `LHR`, `IAD`, `NRT`)
3. Map the POP code to its AWS region — e.g. `LHR` = `eu-west-2`, `IAD` = `us-east-1`, `NRT` = `ap-northeast-1`
4. Open CloudWatch Logs in that region and search for `/aws/lambda/us-east-1.{function-name}`

Alternatively, check the CloudFront access logs for the `x-edge-location` field, which directly shows the POP code for each request.

If you don't want to decode manually, check multiple regions or enable CloudFront access logs to see the `x-edge-location` field alongside each request.

### The `x-cheq-rti-result` Header

For a request forwarded after an RTI verdict (ALLOW, a request with a CAPTCHA verdict that gets no page, a waived CAPTCHA, or a CAPTCHA with no challenge configured), this header is injected into the request before it reaches your origin (not when `validateChallenge` or `challenge` threw). Your origin server can read it to:
- Log RTI verdicts without modifying the Lambda
- Apply additional business logic based on threat scores
- Debug discrepancies between edge and origin behavior

---

## Troubleshooting

### Lambda times out

**Symptom:** CloudWatch shows `Task timed out after X seconds`.

**Cause:** The whole handler took longer than the Lambda limit (5 s for viewer-request, 30 s for origin-request). A slow RTI call alone does not cause this: it is aborted after `config.timeout` and the request passes through. The handler's time is `config.timeout` + up to 1,000ms per awaited logger call (telemetry, errors, and the challenge-reply logs: usually at most two in one request, up to four when several things fail) + the challenge's own time. The Turnstile example verifies tokens with the same HTTPS client as the RTI call, with a 1.5 s timeout.

**Fix:** When `config.timeout` is not set, the RTI call times out after 2000ms. Increase it if your network latency to the RTI endpoint is higher. For viewer-request, keep it at or below about 2,500ms so the RTI call, two logger calls (1,000ms each, the usual maximum) and the challenge fit in the 5 s limit. Use the origin-request approach if you need more time. Consider checking `rti_duration` logs to understand your P99 latency.

### RTI call aborted due to timeout

**Symptom:** CloudWatch shows `request error: The operation was aborted due to timeout` for a share of requests, and those requests pass through without an RTI decision.

**Cause:** Usually a cold start. The first RTI call in a new container has to load the HTTP client and open the TLS connection on the limited CPU of a 128 MB Lambda, and that can take longer than `config.timeout`. See [Memory, CPU and Cold Starts](#memory-cpu-and-cold-starts).

**How to confirm:** In the regional log group (`/aws/lambda/us-east-1.<function-name>` in the region that ran the request), find the `REPORT` line for the failed invocation. If it has an `Init Duration` field, the failure was a cold start.

**Fix:** The viewer-request Lambda's memory (and so its CPU) cannot be raised. Raising `config.timeout` gives cold calls more room, at the cost of a slower fail-open when RTI really is unreachable.

### Headers missing from RTI payload

**Symptom:** RTI decisions seem inaccurate; expected headers not in debug payload logs.

**Cause (origin-request):** The header is not whitelisted in the origin request policy attached to the behavior.

**Fix:** Check which policy is attached to the CloudFront behavior. Use the default `OriginRequestPolicy` (all viewer headers), or add the missing header to your header-list policy.

**Cause (viewer-request):** `keepHeadersNames` is set and the header name is not in the list.

**Fix:** Add the header name to `keepHeadersNames`, or set it to `[]` to forward all headers.

### Cache bypasses RTI (origin-request)

**Symptom:** Some requests reach the origin without the `x-cheq-rti-result` header.

**Cause:** Those requests are cache hits. Origin-request Lambda does not run on cache hits.

**Fix:** This is expected behavior. If you need RTI on every request, either: (1) disable caching on the behavior, (2) switch to the viewer-request approach, or (3) configure a cache policy with a very short TTL for sensitive paths.

### Turnstile challenge loops infinitely

**Symptom:** Users keep seeing the CAPTCHA after completing it.

**Cause:** The `_cq_se` cookie is not being set or not being sent on subsequent requests (e.g. the cookie was set with `SameSite=Strict`, which the browser drops when the visitor arrives from another site, or the cookie domain is wrong).

**Fix:** Verify the `Set-Cookie` header in the 302 response. Check that the cookie `Path=/` is correct for your URL structure. Make sure the cookie uses `SameSite=Lax` (the shipped example does). `SameSite=Strict` breaks visitors coming from other sites: the cookie is not sent on the cross-site navigation, so they are challenged again.

**Another cause, the session binding:** the session only works from the same User-Agent and IP
(see [Session binding](#session-binding)). A visitor whose address changes (a rotating IPv6 privacy address, a NAT or
proxy pool, IPv4 ↔ IPv6, Wi-Fi ↔ cellular), or whose browser changes its User-Agent, is challenged again. Turn on
`debug` and look for `signature match: false (session binding mismatch ...`. Use `ip: "none"` for such traffic.

A third cause: the `_cq_session` cookie name starts with `_cq_se` — the example matches `_cq_se=` (with the `=`) to avoid this collision. Verify this is the case in your implementation.

### "Verification failed" after a refresh, Back, or a long wait

**Symptom:** The visitor sees the challenge page again with "Verification failed. Please try again." above the widget.

**Cause:** The Turnstile token is single-use and expires after 300 seconds. The challenge form is sent with `GET`, so the token stays in the URL (`?cf-turnstile-response=...`). Refreshing or going Back after a successful challenge, opening a shared or bookmarked URL, or submitting the form more than 5 minutes after solving it sends a used or expired token. Cloudflare's siteverify rejects it (`timeout-or-duplicate`) and the example shows the widget again with the error message. In `BLOCKING` mode this happens whether RTI allows the reply or asks for a CAPTCHA: either way it goes to `config.challenge` (see [The reply to the challenge page](#the-reply-to-the-challenge-page)).

**Second cause, for every visitor and every token:** the token is genuine but fails the [token checks](#token-checks):
the hostname does not match the request's `Host` (origin-request without the viewer's `Host` forwarded, or Cloudflare's
test keys) or the action is not `cheq-challenge` (`data-action` removed from the challenge page). CloudWatch then shows
a `[turnstile] token valid but …` warning naming the mismatch. Fix the setup as described there.

**Fix:** The visitor solves the widget again; the new token works. If it fails for every visitor, look for the token-check warnings above, or siteverify `error-codes` such as `invalid-input-secret` (the `secretKey` in `config.ts` is wrong).

### SAM deploy fails with `CAPABILITY_NAMED_IAM`

**Fix:** Ensure your `samconfig.toml` includes `capabilities = "CAPABILITY_NAMED_IAM"` under `[default.deploy.parameters]`, or pass `--capabilities CAPABILITY_NAMED_IAM` to the deploy command.

### Fail-open behavior

If the RTI API is unreachable, times out, or returns an unexpected error, the Lambda **always passes the request through** to the origin unchanged (apart from removing any client-sent `x-cheq-rti-result`). This is by design — the integration prioritizes availability over security in error scenarios. One exception: in `BLOCKING` mode a reply to the challenge page still goes to `config.challenge`, which redirects it to the original URL (see [The reply to the challenge page](#the-reply-to-the-challenge-page)); if that throws too, the reply is passed through. A malformed `rtiServiceURI` or `rtiLoggerURI` also fails open: the services are created when the Lambda starts, but the URL is only checked on each call.

Errors are logged to CloudWatch (via `console.error`) and, unless `logErrors` is `false`, to the RTI logger endpoint (via `RTIHttpsLoggerService`, which gives up after 1,000ms).

---

## Core Library Reference

The `integrations/core/` package is a shared TypeScript library bundled into each Lambda at build time. You should not need to modify it for standard use cases.

### Services

| Service | File | Purpose |
|---------|------|---------|
| `RTIHttpsService` | `services/rti-https.service.ts` | RTI caller used by this integration. Sends `POST` with the request payload over `node:https` with a keep-alive agent (idle connections are closed after 50s, before the RTI endpoint's 60s idle timeout; if a pooled connection is still found dropped, the call is retried once on a new one, see [Reused connections](#reused-connections)), applies `config.timeout` to the whole call (connect, send, read body), parses the JSON response. |
| `RTIService` | `services/rti.service.ts` | `fetch`-based RTI caller used by the other CDN integrations. Same timeout handling (`config.timeout` covers the whole call) and HTTP-status error messages as `RTIHttpsService` (network errors differ: fetch reports `fetch failed`, `node:https` the Node error such as `connect ECONNREFUSED ...`), but falls back to a 150ms timeout (instead of 2000ms) when `config.timeout` is not set; handles timeouts via `AbortSignal.timeout()`. Both extend `RTIServiceBase` (`services/rti-service.base.ts`), which resolves the URL and timeout from config. |
| `RTIHelperService` | `services/rti-helper.service.ts` | Decision logic: `shouldIgnore()`, `getEventType()`, `parseCookies()`, `getAction()`, `getActionStrategy()`, `isChallengeReplyAllowed()`, `buildRtiResultHeader()`, `errorMessage()`, `getCheqCookie()`, `getHeaderByName()`, `validateConfig()`. |
| `RTIHttpsLoggerService` | `services/rti-https-logger.service.ts` | Logger used by this integration. Sends log messages to the RTI logger endpoint over `node:https` with a keep-alive agent (idle connections closed after 50s) and gives up after 1,000ms. Swallows all errors to avoid breaking the request flow. |
| `RTILoggerService` | `services/rti-logger.service.ts` | `fetch`-based logger used by the other CDN integrations. Same payload and error handling, no timeout. Both extend `RTILoggerServiceBase` (`services/rti-logger.service.base.ts`). |
| `InterstitialService` | `services/interstitial.service.ts` | The passive [interstitial](#interstitial), shared with the Cloudflare integration: reads `config.interstitial`, decides (`decide()`), builds the page (`page()`) and checks the mark cookie (`readMark()`). It uses no `crypto` itself: the Lambda passes it the HMAC (`src/signing.ts`). |
| `HttpsClient` | `services/https-client.ts` | Keep-alive JSON `POST` client on `node:http`/`node:https`, shared by `RTIHttpsService` and `RTIHttpsLoggerService`. Sends `User-Agent: cheq-rti-cloudfront`; does not follow redirects or strip a BOM (see [Differences from the previous `fetch` client](#differences-from-the-previous-fetch-client)). |

### Key Enums

| Enum | Values | File |
|------|--------|------|
| `Action` | `ALLOW=0, CHALLENGE=1, BLOCK=2, REDIRECT=3` | `models/action.model.ts` |
| `ActionStrategy` | `ACCESS_DENIED=0, NOT_FOUND=1, REDIRECT=2, CAPTCHA=3, INTERSTITIAL=4` (`INTERSTITIAL` is not a value for `blockingStrategy` or `challengingStrategy`: only `config.interstitial` turns it on) | `models/action-strategy.model.ts` |
| `Mode` | `MONITORING=0, BLOCKING=1` | `models/mode.model.ts` |
| `EventType` | `PAGE_LOAD, PURCHASE, SEARCH, REGISTRATION, ...` | `models/event-type.model.ts` |

### RTI Response Shape

The RTI API returns an `RTIResponse` object. The fields used by the integration logic are:

```typescript
{
  metadata: {
    version: string        // response schema version
  },
  decision: {
    verdict: 'benign' | 'suspicious' | 'malicious'
  },
  classification: {
    code: number           // threat type code (matched against blockTTCodes, etc.)
  },
  ids: {
    rayId: string          // unique request trace ID (included in block pages + headers)
  },
  cheqDetection: {
    reasons: number[]      // reason codes contributing to detection
  }
}
```

The full response schema (including device fingerprints, geo data, ASN, and 40+ additional fields) is documented in [`core/models/rti-response.model.ts`](../core/models/rti-response.model.ts).

---

## Additional Resources

- [Lambda@Edge Developer Guide](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-at-the-edge.html)
- [Lambda@Edge Limits and Quotas](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-requirements-limits.html) — pay attention to package size (1 MB), timeout limits, and supported runtimes
- [CloudFront Origin Request Policies](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/controlling-origin-requests.html)
- [CloudFront Lambda@Edge Event Structure](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-event-structure.html)
- [Cloudflare Turnstile Documentation](https://developers.cloudflare.com/turnstile/)
- [AWS SAM CLI Documentation](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/using-sam-cli.html)
- [docs/LAMBDA-EDGE-COMPARISON.md](docs/LAMBDA-EDGE-COMPARISON.md) — in-depth comparison of origin-request vs viewer-request approaches with cost analysis, security trade-offs, and real-world scenarios

---

**Integration Version:** 0.2.0  
**Lambda Runtime:** Node.js 20.x  
**Last Updated:** October 2026
