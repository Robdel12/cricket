# Cricket Vision

Cricket is a functional, domain-first Node API framework built to document
itself. The code is the documentation: contracts, folders, and frozen
definitions say what the app does, for humans and agents alike.

The bet is simple: backend code stays easier to grow when every part of the
system is plain, explicit, immutable by default, and easy to compose. Cricket
should make the right shape obvious without turning app code into framework
ceremony.

## Principles

**Plain functions win.** Models, normalizers, serializers, services, rules,
routes, jobs, and middleware should be plain functions and plain objects.

**Data stays plain.** Cricket should not introduce model instances, hidden
mutation, decorators, or ORM-style lifecycles.

**Definitions stay stable.** Cricket-owned app, endpoint, rule, model,
serializer, normalizer, machine, and job contracts should not drift after construction.
Immutable snapshots must copy caller-owned plain data before freezing it.

**Composition beats magic.** Prefer explicit inputs and outputs over containers,
class hierarchies, auto-wiring by name, or hidden runtime behavior.

**Contracts live at real boundaries.** Validate request input, durable row
shape, normalized source data, job input, serializer output, and API responses.
Do not add schemas for theater.

**First-class does not mean hidden ownership.** Cricket can scaffold, load,
inspect, document, and test a shape. Apps still own product policy, auth,
tables, migrations, imports, queues, workers, health, and deployment.

**Agents are users.** Predictable files, predictable exports, small functions,
explicit dependencies, inspect output, OpenAPI output, and boundary tests make
apps easier for humans and agents to change safely.

**Guidance is a contract, not a changelog.** Guides, examples, and generated
agent skills should describe the current framework as one cohesive system.
Rewrite surrounding guidance and remove obsolete instructions when contracts
change instead of preserving the order implementation work happened.

## App Shape

Cricket apps should be readable from the filesystem:

```text
api/
  index.js
  domains/
  middleware/
  services/
  workers/
  migrations/
  dev/
```

`api/index.js` wires the app. `api/domains/` holds product behavior.
`api/middleware/` owns HTTP edge behavior. `api/services/` holds shared
capabilities. `api/workers/` starts background workers. `api/migrations/` holds
database history. `api/dev/` is local support, not production runtime.

This shape is an enforced default, not a suggestion. If an app earns another
folder, it can have one, but product endpoints, machines, jobs, and models still enter the
runtime through domains. Existing applications may use an explicit manual
architecture while migrating. That escape hatch is visible tech debt, not a
parallel best practice.

## Domains

The domain folder is Cricket's core contract:

```text
schema.model.js
input.validations.js
source.normalizers.js
output.serializers.js
domain.service.js
access.rules.js
http.routes.js
*.machine.js
*.jobs.js
behavior.test.js
```

Each file has one job:

- `model` defines durable row contracts, visibility, and sensitive fields.
- `validations` defines reusable body, params, query, source, and service input
  schemas.
- `normalizers` turns outside data into app data.
- `serializers` shapes outgoing API data.
- `service` does data and integration work.
- `rules` handles auth, existence, ownership, billing, and business guards.
- `routes` composes HTTP behavior.
- `machine` declares product states and the events that move between them.
- `jobs` defines validated asynchronous work.
- `test` proves behavior at the API or worker boundary.

Domains can use only the files they earn. Optional files stay optional, and
domain-local filenames can describe the slice they contain as long as they keep
Cricket's standard suffixes.

### Plugins compose domains

Packages may export a `defineCricketPlugin({ name, domains })` descriptor made
from already-built, named Cricket domains. Apps register descriptors explicitly
with `defineCricketApp({ domains: './domains', plugins: [...] })`. Cricket
resolves the app's domain root first, then appends plugin domains in declaration
order. Contributions use the same route, service, model, machine, job, inspect, and docs
paths as app domains. Descriptor containers are copied and frozen while built
contracts keep their identities.

A plugin can also export a `definePluginSchema` with Zod input and output
schemas for the app service methods it needs. The app supplies those methods;
Cricket checks that each one exists at runtime setup and validates its inputs
and results. The plugin owns the shared data shape, while the app maps its own
tables and services into that shape. Trusted actor and scope facts come from
app rules, then pass to adapters as explicit input.

The plugin boundary stays domain-only. Cricket does not discover package paths,
load plugin migrations, or let a package control app auth or product data. The
app supplies rules and services that adapt its own users, support,
moderation, and actions to the plugin's endpoint contracts. Models contributed
by a plugin still need app-owned migrations. This keeps shared tools useful
across products with different tables and policies.

Plugin descriptors stay backend-only. Shared UI and styles use separate package
exports and the app's frontend build. Apps can combine shared screens with custom
pages backed by their own domains and schemas. The app owns routing, permissions,
audit data and sessions; product workflows do not require a shared table schema.

API compatibility belongs at the endpoint boundary. Apps may share an
immutable `defineApiVersions` family across routes, but each endpoint opts in
explicitly and declares only its historical normalizer and serializer deltas.
The endpoint schemas remain the base contract. Historical requests normalize
through the same body schema. Responses validate canonical data first, then run
one validated public serializer: the historical override or the base response's
serializer. Canonical-only data must not appear in generated public schemas.

Endpoint rules and handlers may use the negotiated version to choose data
requirements. Services receive those explicit requirements and stay versionless;
selectors and loading policy belong to the app. Keep public projections pure,
validate each promised response shape, and preserve field stripping. Models don't
own API versions, and `defineCricketApp` has no version registry. Endpoints
without version metadata leave version headers alone.

## Runtime

Cricket provides its HTTP runtime. It should not wrap another web framework or pass
foreign request/response objects through app code as an escape hatch.

Integrations that already use the Web Fetch API can own an endpoint through
`fetch(request, context)`. Cricket adapts Node HTTP requests and responses at
its boundary, keeps streaming and cancellation inside the runtime, and checks
declared status and media types without buffering response bodies. These
endpoints document wire formats but do not claim parsed response schemas.

Proxy trust belongs to the native HTTP boundary. Defaults ignore forwarding;
apps explicitly allow verified socket peers or CIDRs. Cricket validates authority
and forwarded IP hops once, exposes plain peer/client facts, and stops the IP
walk at the nearest untrusted hop. Cricket endpoints and protocol integrations
use those same request facts. Apps own proxy deployment, header replacement,
network access, and the list of accepted public hosts. The runtime rejects an
empty configured host list and waits for an affirmative predicate decision.
The Fetch request carries the validated authority. Integrations get client IP
and proxy facts from Cricket's context. IP values stay out of automatic request
snapshots.

OAuth is an opt-in domain plugin. Cricket owns the authorization flow and
token rules. Apps own user sign-in, consent, permissions, and the durable store.
Atomic code exchange and token rotation keep each connection independent.
OAuth verifies the configured origin's host and scheme using Cricket's
normalized request facts. Public origins require HTTPS.

Handler, middleware, and fallback return values are domain bodies by default.
Only explicit, function-shaped Cricket response helpers control status,
headers, cookies, redirects, streaming, and cleanup. This keeps domain objects
from accidentally becoming transport instructions because they happen to have
a field named `status` or `redirect`.

A status-specific response map covers each handler result. An unlisted status
must match a declared range or default, or Cricket rejects the response. Form
parsing caps both bytes and field count, and collects repeated values in order.
Route matching walks path segments and takes the rightmost valid separators
for parameters that share a segment.

Known-length file streams should preserve their byte metadata without loading
an entire file into memory. The runtime verifies framing, retains backpressure,
and owns cancellation and cleanup. Applications supply the source and expected
length; they do not bypass the HTTP runtime to preserve download headers.

Early request rejection must deliver the HTTP error even when the client is still uploading.
The runtime owns response flushing and bounded discard of unread request bytes, without
parsing rejected uploads or keeping their body in memory. Discard shares the endpoint's
byte limit and stays in request cleanup until it ends or the connection closes, including
on the host HTTP server's timeout. Valid keep-alive connections remain reusable; a requested
close waits for both the response and request body before ending the connection.

The runtime should expose capabilities deliberately at the phase that owns
them, not imply one universal bag:

- Setup returns one explicit `{ dependencies, services, protocolHosts, cleanup }` contract. A protocol host is a first-party Cricket integration that owns its protocol engine and transport privately; apps supply plain policy hooks and facts, not raw requests, responses, or framework contexts.
- `responseHeaders(request)` returns immutable-by-copy default headers after
  request normalization. Ordinary responses merge explicit headers over
  defaults without regard to header-name casing; protocol hosts apply the same
  defaults after their own header policy so provider checks and explicit headers
  keep precedence. A host may reserve headers whose absence carries a policy
  decision.
- `requestPolicy({ request })` can return `undefined` to continue or an explicit
  Cricket response to end a request before protocol-host dispatch and ordinary
  middleware. Use it for narrow early decisions such as trusted-origin
  preflight, not route authorization or as a replacement for middleware.
- Setup, service composition, and middleware initialization receive lifecycle
  and logger before request or job identity exists.
- Request context, rules, and handlers receive services, lifecycle, setup
  dependencies, and request-scoped logger and trace capabilities.
- Job `run` and failure handlers receive services, lifecycle, logger, trace,
  jobs, progress, and the same envelope and attempt identity for app-owned
  writes. Recovery receives evidence, time, logger, and trace for a
  pure decision.
- Shutdown hooks receive the assembled runtime rather than a synthetic request
  or job trace.

When Cricket provides `db`, it is a setup dependency and follows dependency
injection into request code. Jobs should normally reach data work through
services rather than a raw database handle.

Apps may read lifecycle state, but product health remains app responsibility. A Cricket
runtime can say it is starting, ready, shutting down, or stopped. It should not
decide whether your product is healthy enough to receive traffic.

Queue connection checks follow that boundary. The Redis driver's explicit
`checkConnection()` sends `PING` on its existing command connection and reports
`connected`, `disconnected`, or `closed` after cleanup begins. It neither opens
another client nor treats a responding Redis server as evidence of worker
progress. The app owns ledger, capacity, blocking-wait, and readiness checks.

The HTTP runtime owns an accepted request until its awaited application work,
response transport, stream pipeline, response cleanup, and terminal observers
settle. A disconnected socket does not finish a handler or cancel a write;
body parsing must also settle if the client left before parsing began.
Response completion errors stay observable without rewriting a committed
response. Ordinary client cancellation is not a drain failure when cleanup
succeeds.

`runtime.requests.pause()` returns an independent immutable admission hold with
`idle({ signal })` and `resume()`. New app requests receive 503 before middleware
or handlers run; each owner explicitly resumes its own hold. Aborting an idle
wait keeps admission closed. These holds support maintenance and reusable app
setup without changing runtime lifecycle or owning product state reset.

Terminal cleanup closes admission and joins accepted work before destroying
dependencies. Standalone shutdown first runs app hooks that stop producers and
end long-lived streams, then drains requests and closes the listener, including
keep-alive sockets that become idle during shutdown. Startup publishes its
actual bound origin only after listening succeeds. Test runtimes use the same
HTTP and cleanup paths without installing standalone shutdown policy.

Control operations must live outside the runtime they pause. Independently
started jobs, queues, detached promises, and surrounding servers remain app
resources. Request tracking does not discover or reset them.

## Data

Cricket is not an ORM.

It blesses Knex as the database path and can provide the runtime handle,
migration CLI, and named database environments. Apps still define table design,
migrations, indexes, transactions, query strategy, and product data policy.

`api/migrations/` is the convention. Cricket should not run migrations on server
start or invent a second database abstraction.

## Domain Machines

Cricket ships XState v6 and makes native charts visible in the domain
contract. A machine applies one validated event to an XState snapshot.
Guards and state updates use the data passed by the caller. Routes and jobs
reach the same decision through an explicitly imported machine in a service.

Services own the read and write around each decision. App rows are enough
when they contain the full state. Versioned XState checkpoints preserve
history and context for charts that need them. Cricket checks the chart to
decide whether a saved state can be active or done. Apps own transactions,
concurrency, migrations, and any durable event or outbox records. Cricket
Jobs handles asynchronous work and can return a result as another machine
event.

## Jobs

Jobs are Cricket contracts for background work.

A job should be an immutable envelope with validated input, explicit context,
queue metadata, retry policy, observable execution, recovery policy, and a
plain `run` function. Job execution reuses assembled app services, lifecycle,
and logger, then adds job-scoped trace, jobs, and progress capabilities.
Recovery reads execution evidence and returns a pure decision.

Queue ownership should always be explicit. Local mode rejects a second driver
choice at startup. Workers wait for driver wakeups or
the next known delayed or cron boundary, and shutdown aborts that wait. They do
not poll on a framework interval. Between jobs, the continuous worker checks
recovery, due cron slots, and delayed availability even while ready work remains.

A local driver gives a single process wakeups, delayed jobs, and coordination
without a separate service. A pending wakeup can be replaced or cancelled by
job and key while an active run finishes. Its queue is transient. Apps that
need restart recovery rebuild local work from durable product rows.

Redis coordinates hot execution: queues, wakeups, leases, attempts, idempotency,
delayed availability, schedule materialization, and attempt evidence. The
app database keeps product truth. Cricket's `cricket_jobs` table is an
execution ledger for debugging and operators, not a domain state model.

Queue policy should be executable, not descriptive metadata. Claims prefer
higher numeric priority in the ready work they observe, with stable ties.
Global and partition limits travel as resolved immutable envelope data so
drivers evaluate the same keys and limits when choosing work. Idempotency owns
one unfinished run and releases after completion or final failure. Enqueue,
claim, retry, completion/failure, delayed promotion, and schedule
materialization are atomic. Each attempt owns Cricket's lease, evidence, retry,
and settlement writes. Cricket rejects stale coordination updates to those
fields. Apps still own idempotency or attempt-awareness for product-side
effects. The Redis driver retains envelopes, run state, events, attempt evidence, and
schedule-slot ownership after completion or failure. Apps can expire logs and
spans sooner after successful completion. Keep recovery evidence for unfinished
work and full diagnostics for failures. Apps own retention windows and schedule
cleanup. Short-lived cron slot markers can keep schedulers from duplicating a
run when an app removes the finished records promptly. Cricket owns a safe removal capability that
accepts finished job IDs, verifies their status, and removes its internal Redis
records without exposing key shapes.

Scheduled work should stay inside the job contract. Apps define the cron,
timezone, enablement rule, and input for each due slot. Cricket uses a thin cron
parser for schedule math, then materializes due slots into normal immutable job
envelopes. No separate app cron sidecars.

Recovery is a job-owned decision over normal Cricket signals: run state,
ledger, logs, spans, and progress. Cricket keeps those facts available and
executes the returned decision. The app defines what stuck, dead, or out of
bounds means. Recovery may be evaluated concurrently, so the decision stays
pure and idempotent while Cricket fences the resulting attempt transition and
reports whether it was applied.

Failure handling is first-class because retries are where framework truth and
product truth drift. Retry policy decides whether Cricket schedules another
attempt after thrown errors and when that attempt becomes available.
Exponential backoff is execution behavior, not inspect-only metadata.
`jobFailure({ retrying, exhausted })` lets app code sync product records after
that decision without knowing Redis internals.

## Observability

Cricket provides structured logs, sparse scalar traces, HTTP error reporting, and
runtime lifecycle state. Each explains work using stable request or job identity; none
should become a storage backend or observability product.

Development logs should be easy to scan without an app-owned formatter. Pretty
output leads with the event and useful request/job/span facts, followed by
redacted metadata and full IDs. JSON remains the collection format. Keep an
explicit link from HTTP to the job envelope so either the request ID or a job
run ID can find the workflow in `cricket trace`. Jobs explicitly link work
they start so scheduled jobs and their children can share a trace too.

Keep exports off the request and worker completion paths. Deliver individual
events through a bounded queue. A slow destination can lose telemetry without
holding up product work or replacing the evidence that job recovery reads.
Apps own the export client and its flush policy.

HTTP reporting belongs at the runtime boundary. One `onError` hook receives
original thrown errors and handled failures marked with `withError`. Responses
still obey their contracts. Request execution and later response cleanup are
separate reporting phases, while retries and product failure policy remain with
background jobs.

Default logs and observer events use route templates and omit the raw path and
query string. They exclude raw auth headers, cookies, request/response bodies,
`Set-Cookie` values, raw error objects, and open-ended
trace dumps. Optional reporting adapters add only bounded metadata and reuse
app-owned SDKs. Apps own initialization,
exception scrubbing, and flushing after HTTP work drains; shutdown hooks stop
producers before that drain, and setup cleanup releases resources afterward.

Observer events are immutable copies. Emitting an event must never freeze or
otherwise mutate the app value used to create it.

## Testing

Cricket's test layer should stay a thin vertical integration over the runtime it
already owns.

Tests should still be normal `node:test` files. Cricket can provide a real HTTP
client, worker hooks, safe request/job traces, structured logs, spans, timings,
and a small `cricket test` wrapper.

Cricket should not reset databases, fake auth, create factories, enforce speed
budgets, or bypass endpoint handling. Apps own setup and data policy.

## Inspect And Documentation

OpenAPI describes the HTTP API: validated requests, serialized responses,
authentication methods, and headers. Rules enforce access, services handle data,
and handlers return headers. Docs generation includes both the default response
and declared status-specific responses, with an explicit status-specific
definition taking precedence on a duplicate status. It should fail when it can't
describe a schema accurately. Recursive Zod schemas keep their structure through
local component references; documentation must not weaken them to accept
anything.

Numeric path, query, and header parameters document their typed values and
constraints. OpenAPI serializes those values as text. Request body schemas
describe the input itself, so coercions there need an explicit contract.

A normal response can document one schema under several exact media types using
`contentTypes`. The list is immutable by copy and excludes the singular
`contentType` option. Handlers still return the actual header and body; documentation
metadata does not rewrite transport behavior.

Exclude private model views from automatic components. Apps still review their
endpoint responses before publishing. Generate frozen docs without changing
caller-owned objects or starting services.

`cricket inspect` is the framework topology map: architecture, domains, models,
sensitive fields, rules, services, machines, jobs, routes, operation IDs, database
posture, and observability posture.

`cricket check` fails invalid architecture contracts and reports manual mode as
migration debt. Validation begins in `defineCricketApp` so runtime, workers,
docs, inspect, and tests share one contract rather than reconstructing intent.

Keep those separate. Clients get a clean API spec. Humans and agents get the
framework shape.

## CLI And Agents

The CLI should create structure and orientation, not product behavior.

`cricket new domain` requires apps to select the files a domain actually needs.
Domain names must start with a letter so the CLI can generate valid JavaScript exports.
Its test scaffold is a visible todo until the app proves behavior through the
HTTP or worker boundary.
`cricket init` scaffolds the small app shell, project guidance, and local
Cricket skills together so agents learn the same architecture humans use.
Focused `init app` and `init agents` commands remain useful when adopting
Cricket inside an existing repository, but they are not the default path.

Keep the generated `AGENTS.md` block short. It points to the right domain file
and skill. Put task-specific choices in the skills and deeper examples in the
guides. When a public contract changes, update the skill or reference agents
use for that work. Keep the links usable from an installed app.

Database timing is opt-in on Cricket-owned Knex connections. The runtime reports query counts, round-trip and pool timings, and a bounded set of slow or failed calls through its existing observation events. Apps choose where those events go.

## What Cricket Is Not

Cricket is not an ORM, generic backend platform, validation-only helper,
codegen-heavy CLI, or web-framework wrapper.

It is the small framework around the shape: immutable contracts, functional
composition, explicit runtime capabilities, and boring files that make sturdy
Node APIs easier to build.

## Product Feel

Cricket should make API architecture feel obvious.

Node APIs that explain themselves.
