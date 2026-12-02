// Where the Hub's and the Agent's APIs are served. `v1` is the generation of the API, not
// handspike's version: compatibility between versions follows the `Handspike-Version` header and
// the API's grow-only rule (ADR-0040). A breaking redesign of the whole API would be served under
// `/api/v2` beside this one, which keeps serving.

/** The prefix of every path of the Hub's and the Agent's APIs. */
export const apiPrefix = '/api/v1';

/** The health endpoint's path, outside the version check. */
export const healthPath = `${apiPrefix}/health`;

/**
 * The Agent's update call (ADR-0040, ADR-0041). Its path, request, and answer never change in
 * shape, since a Hub at any version calls an Agent at any version through it.
 */
export const updatePath = `${apiPrefix}/update`;

/**
 * The status call (ADR-0042), served by the Hub and by each Agent behind the version check and the
 * credential check. It answers who the receiver is, and for the Hub who the caller is.
 */
export const statusPath = `${apiPrefix}/status`;

/**
 * The Agent's report to the Hub (ADR-0043): the state-shift log entries the Hub does not hold yet,
 * and the Agent's facts. Behind the version check and the Agent's credential.
 */
export const reportPath = `${apiPrefix}/report`;

/**
 * The Agent's run call (ADR-0044): the Hub pushes a run here, once. Behind the version check and the
 * Hub's credential.
 */
export const runsPath = `${apiPrefix}/runs`;

/**
 * The Agent's withdrawal (ADR-0044): the Hub settles a push that got no answer here. Behind the same
 * checks as the run call.
 */
export const withdrawPath = `${apiPrefix}/runs/withdraw`;
