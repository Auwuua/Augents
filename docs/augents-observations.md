# Augents Observations

This local module reads aTimeLogger directly. The standalone CLI and the
programmatic API use the same provider. The provider uses the standard
Node fetch API and does not depend on the NanoClaw Host or a model.

## Query locally

Use Node 22 or newer and the checkout's pnpm. Set the deployment root to
the directory containing its private `.env` file.

```sh
pnpm --silent run observations current --deployment-root "$DEPLOYMENT_ROOT"
pnpm --silent run observations latest --deployment-root "$DEPLOYMENT_ROOT"
pnpm --silent run observations current --deployment-root "$DEPLOYMENT_ROOT" --summary
```

Without that flag, the CLI honors `NANOCLAW_DEPLOYMENT_ROOT` or uses its
working directory. `ATL_TOKEN` may come from the process environment or the
deployment `.env`. The timezone is the first valid value from process
`TZ`, the deployment's `TZ`, and the Mac timezone, with UTC as the final
fallback. The CLI counts available results, including idle or empty, as
success. An unavailable or stale result exits with code 1. Bad usage
exits with code 2. `--summary` omits timer and interval details.

## Provider contract

Import `getATLCurrentState()` and `getATLLatestActivity()` from
`src/observations/index.ts` or its built JavaScript equivalent.
Use `createATLProvider` to give an instance explicit configuration.

Current returns `running`, `paused`, `idle` or `unknown`. A running
timer takes precedence in the summary, and every running or paused timer
is returned with its own ID, category ID and available event time. A
reported running start is the current segment's start. A paused timer's
latest closed segment end is used when available. Category names are
enriched through a separate lookup and the category ID remains available
if that lookup fails. The current query reads current timers and, when
needed, categories.

Latest returns `found`, `empty` or `unknown`. History is requested on
demand. It reads the current and preceding calendar days in the deployment
timezone, with at most two pages. The chosen interval has the latest
saved end time in that window. The history window rolls over at local
midnight. The server's POST on `/api/intervals` is a read query.

Each result includes its source and availability. On success `observedAt`
is when the API response was read. A fresh in-memory result keeps that
timestamp when served from cache. It describes the cloud reading time.
Device sync time is outside the observed API contract. An expired sample
with a failed refresh returns `unknown`, `stale`, the old observation
time and the refresh failure. Failures without a sample distinguish
missing credentials, request failure and invalid response. HTTP failures
may include the status and an interpreted `Retry-After` time.

Current and latest each default to a 60-second freshness period, separate
from any future scheduling interval. Concurrent queries for the same
sample share the request. Deployment-level getters reuse the provider for
the life of the process. Separate one-shot CLI invocations start fresh
processes. Cache stays in memory. Request failure bodies and credentials
are excluded from diagnostics.

## Verify with synthetic data

```sh
pnpm exec vitest run src/observations src/env.test.ts
pnpm exec tsc --noEmit
```

The tests exercise the actual CLI in child processes with synthetic
HTTP and a temporary deployment. Provider fixtures use a fixed clock
and include a history interval that started before local midnight and
finished after it.
