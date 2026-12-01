// Where the Hub's and the Agent's APIs are served. `v1` is the generation of the API, not
// handspike's version: compatibility between versions follows the `Handspike-Version` header and
// the API's grow-only rule (ADR-0040). A breaking redesign of the whole API would be served under
// `/api/v2` beside this one, which keeps serving.

/** The prefix of every path of the Hub's and the Agent's APIs. */
export const apiPrefix = '/api/v1';

/** The health endpoint's path, outside the version check. */
export const healthPath = `${apiPrefix}/health`;
