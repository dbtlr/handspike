// Where the Hub's and the Agent's APIs are served. The Agent's listener serves only health; every
// call the Hub makes to an Agent travels over the Agent connection (ADR-0054). `v1` is the generation of the API, not
// handspike's version: compatibility between versions follows the `Handspike-Version` header and
// the API's grow-only rule (ADR-0040). A breaking redesign of the whole API would be served under
// `/api/v2` beside this one, which keeps serving.

/** The prefix of every path of the Hub's and the Agent's APIs. */
export const apiPrefix = '/api/v1';

/** The health endpoint's path, outside the version check. */
export const healthPath = `${apiPrefix}/health`;

/**
 * The Hub's status call (ADR-0053), behind the version check and the credential check. It answers
 * the Hub's version and who the caller is.
 */
export const statusPath = `${apiPrefix}/status`;

/**
 * The Agent's report to the Hub (ADR-0043): the state-shift log entries the Hub does not hold yet,
 * and the Agent's facts. Behind the version check and the Agent's credential.
 */
export const reportPath = `${apiPrefix}/report`;

/** Where the Agent publishes its inventory to the Hub (ADR-0049). */
export const inventoryPath = `${apiPrefix}/inventory`;

/** The prefix of the Hub's run read, `hubRunRoute`. */
export const runsPath = `${apiPrefix}/runs`;

// The CLI's requests to the Hub (ADR-0046), served by the Hub behind the version check and a CLI's
// credential. Each acts on the Node the credential belongs to; none names a Node.

/** The Hub's plan request: plans the caller's Node and answers the plan, changing nothing. */
export const planPath = `${apiPrefix}/plan`;

/** The Hub's apply request: plans the caller's Node again and pushes the plan when its digest matches. */
export const applyPath = `${apiPrefix}/apply`;

/** The Hub's state request: what the Hub holds about the caller's Node, as a summary. */
export const statePath = `${apiPrefix}/state`;

/** The Hub's route of the run read, `GET /api/v1/runs/<run>`: one run of the caller's Node. */
export const hubRunRoute = `${runsPath}/:run`;

/** The path of the Hub's run read for `run`, which `hubRunRoute` serves. */
export const hubRunPath = (run: string): string => `${runsPath}/${encodeURIComponent(run)}`;

/**
 * The Agent connection's secure WebSocket upgrade (ADR-0051, ADR-0054), served to an Agent at any
 * version, behind the Agent's credential.
 */
export const connectionPath = `${apiPrefix}/connection`;

/**
 * The Hub's route of the build download (ADR-0054), `GET /api/v1/builds/<target>/<program>`: the
 * bytes of the Hub's own version's build of `program`, `agent` or `cli`, for the build target
 * `target`, which an Agent downloads for an update call. Served to an Agent at any version, and
 * never changes in shape.
 */
export const buildsRoute = `${apiPrefix}/builds/:target/:program`;

/** The path of the build download of `program` for `target`, which `buildsRoute` serves. */
export const buildPath = (target: string, program: string): string =>
  `${apiPrefix}/builds/${encodeURIComponent(target)}/${encodeURIComponent(program)}`;

// The pairing exchange (ADR-0053), served by the Hub behind the version check and outside the
// credential check: an Agent that asks to be paired has no credential the Hub knows.

/** The Hub's trust anchor: its certificate, which an Agent takes before it can verify the Hub. */
export const pairingAnchorPath = `${apiPrefix}/pairing/anchor`;

/** Where an Agent posts a pairing request. */
export const pairingRequestsPath = `${apiPrefix}/pairing/requests`;

/** The Hub's route of the read of one pairing request, by its signature. */
export const pairingRequestRoute = `${pairingRequestsPath}/:signature`;

/** The path of the read of the pairing request `signature`, which `pairingRequestRoute` serves. */
export const pairingRequestPath = (signature: string): string =>
  `${pairingRequestsPath}/${encodeURIComponent(signature)}`;
