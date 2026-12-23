// The Hub database's migrations, in order. They run through the runner of `@handspike/service`,
// which backs the database up before it changes and applies every later migration in one
// transaction. A migration is never edited once released: a change to the schema is a new
// migration with the next number.

import { instant, optionalInstant } from '@handspike/service/migrations.js';
import type { Migration } from '@handspike/service/migrations.js';

export const migrations: readonly Migration[] = [
  {
    name: 'Node state and the state-shift log',
    number: 1,
    // Node state: the current observed state of each Node, one row per Node. `state`
    // is a JSON object in the form capture records. `observed_at` is when the Agent observed it,
    // so a report that arrives late never replaces a newer one.
    //
    // Text order is time order only for years 0000 to 9999, the years strftime reads, so the
    // CHECK refuses the six-digit years toISOString writes outside them.
    //
    // The state-shift log: an append-only record of every change to each Node's state.
    // The Agent keeps its own log and replays it to the Hub, so the same entry can arrive more
    // than once. An entry is identified by the Node, the identity of the Agent's log, and the
    // entry's sequence number in that log. An Agent starts a new log identity whenever its
    // sequence numbers start again, such as after moving aside local state it cannot read.
    // Triggers refuse every update, every delete, and every insert under a key
    // already held, the last because `INSERT OR REPLACE` would otherwise delete the old row
    // without firing the delete trigger. `arrival` counts entries in the order the Hub recorded
    // them, one more than the largest before, so the order of arrival never depends on a clock.
    // `arrival` is a second key, so the held-key trigger refuses a held arrival as well. The
    // table has no rowid, so no replace can reach a row through any other key. The held-key
    // trigger also aborts `INSERT OR IGNORE` and `ON CONFLICT DO NOTHING` on a held key, so a
    // writer reads the key before it inserts.
    sql: `
      CREATE TABLE node_state (
        node TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (json_valid(state) AND json_type(state) = 'object'),
        ${instant('observed_at')},
        ${instant('recorded_at')}
      ) STRICT;

      CREATE TABLE state_shift (
        node TEXT NOT NULL,
        log TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
        ${instant('occurred_at')},
        ${instant('recorded_at')},
        kind TEXT NOT NULL,
        payload TEXT NOT NULL CHECK (json_valid(payload)),
        arrival INTEGER NOT NULL UNIQUE CHECK (arrival >= 1),
        PRIMARY KEY (node, log, sequence)
      ) STRICT, WITHOUT ROWID;

      CREATE TRIGGER state_shift_refuses_a_held_key BEFORE INSERT ON state_shift
      WHEN EXISTS (
        SELECT 1 FROM state_shift
        WHERE node = NEW.node AND log = NEW.log AND sequence = NEW.sequence
      ) OR EXISTS (SELECT 1 FROM state_shift WHERE arrival = NEW.arrival)
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log is append-only');
      END;

      CREATE TRIGGER state_shift_refuses_update BEFORE UPDATE ON state_shift
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log is append-only');
      END;

      CREATE TRIGGER state_shift_refuses_delete BEFORE DELETE ON state_shift
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log is append-only');
      END;
    `,
  },
  {
    name: 'Paired Nodes and their credentials',
    number: 2,
    // The Nodes the Hub has paired and their credentials. `node` records each Node the
    // Hub has paired, under its identity, once: pairing it again sets `paired_at` anew and clears
    // `revoked_at`, and revoking it sets `revoked_at` and keeps the row, so the Node's state and
    // history stay its own.
    //
    // `credential` holds the SHA-256 of each Node's Agent and CLI credentials, never a credential,
    // one of each kind per Node, so a presented credential is found by its hash. `hub_credential`
    // holds the Hub's own credential for each Agent, which the Hub presents and so keeps whole, in
    // plain form until the migration to the encrypted store.
    // Revoking a Node deletes its rows in both.
    sql: `
      CREATE TABLE node (
        identity TEXT PRIMARY KEY,
        ${instant('paired_at')},
        ${optionalInstant('revoked_at')}
      ) STRICT;

      CREATE TABLE credential (
        hash TEXT PRIMARY KEY CHECK (length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),
        node TEXT NOT NULL REFERENCES node (identity),
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'cli')),
        ${instant('issued_at')},
        UNIQUE (node, kind)
      ) STRICT, WITHOUT ROWID;

      CREATE TABLE hub_credential (
        node TEXT PRIMARY KEY REFERENCES node (identity),
        credential TEXT NOT NULL,
        ${instant('issued_at')}
      ) STRICT;
    `,
  },
  {
    name: 'Reports: digests, logs, gaps, last reports, and Node state as a fold',
    number: 3,
    // The report protocol.
    //
    // `state_shift` gains each entry's `digest`, which chains it to the entries before it in its
    // log. The Hub keeps the Agent's time of the entry in `occurred_at` and its own in
    // `recorded_at`, which is authoritative. An entry recorded before this migration has no
    // digest, so the column takes NULL, but a trigger refuses a new entry without one. The Hub
    // cannot verify a chain against an entry without a digest, so a report that names one is a
    // conflict, and its Agent starts a new log.
    //
    // `node_log` records each log identity the Hub has heard from each Node: when the Agent
    // created it, its origin, which says why the Agent started it from nothing, and when the Hub
    // first heard it. `heard` counts logs in the order the Hub heard them, as `arrival` counts
    // entries, so a Node's current log, the last new log identity the Hub recorded for it, is its
    // log with the greatest `heard`, whatever the Hub's clock did. A log heard before this
    // migration is recorded from its entries, in the order they arrived, without a creation time
    // or an origin, which the Hub never received.
    //
    // `gap` records each break in a Node's history, append-only like `state_shift`: when the Hub
    // heard the new log, the log before it and the last sequence the Hub holds from it, NULL for
    // none, and the new log's identity, creation time, and origin, which give the reason. Only the
    // first log the Hub hears from a Node makes no gap.
    //
    // `node_report` keeps the facts of each Node's last report: when the Hub heard it, the Agent's
    // instance identity, its version and the CLI's, the check-in interval in seconds, the formulas
    // and the completed attempts as JSON arrays, and the last report problem, NULL when the last
    // report brought none.
    //
    // `node_state` is rebuilt as the Node's current log folded in sequence order: each provider's
    // latest `observed` payload, keyed by the provider, with the log and the last sequence it
    // reflects, NULL while none is folded in. Times no longer decide which state is newer. The old
    // rows are dropped, since the Agent's clock ordered them, and each Node with a log gets an
    // empty state over its current log: entries recorded before this migration are not
    // `observed` entries and cannot be folded.
    sql: `
      ALTER TABLE state_shift ADD COLUMN digest TEXT
        CHECK (digest IS NULL OR (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'));

      CREATE TRIGGER state_shift_needs_a_digest BEFORE INSERT ON state_shift
      WHEN NEW.digest IS NULL
      BEGIN
        SELECT RAISE(ABORT, 'a state-shift entry carries its digest');
      END;

      CREATE TABLE node_log (
        node TEXT NOT NULL,
        log TEXT NOT NULL,
        ${optionalInstant('created_at')},
        origin TEXT CHECK (origin IS NULL OR (json_valid(origin) AND json_type(origin) = 'object')),
        ${instant('heard_at')},
        heard INTEGER NOT NULL UNIQUE CHECK (heard >= 1),
        PRIMARY KEY (node, log)
      ) STRICT, WITHOUT ROWID;

      CREATE INDEX node_log_in_heard_order ON node_log (node, heard);

      INSERT INTO node_log (node, log, created_at, origin, heard_at, heard)
      SELECT first.node, first.log, NULL, NULL, first.recorded_at,
             ROW_NUMBER() OVER (ORDER BY first.arrival)
      FROM state_shift AS first
      WHERE first.arrival = (
        SELECT MIN(arrival) FROM state_shift WHERE node = first.node AND log = first.log
      );

      CREATE TABLE gap (
        node TEXT NOT NULL,
        ${instant('heard_at')},
        previous_log TEXT NOT NULL,
        previous_sequence INTEGER
          CHECK (previous_sequence IS NULL OR previous_sequence BETWEEN 1 AND 9007199254740991),
        log TEXT NOT NULL,
        ${instant('created_at')},
        origin TEXT NOT NULL CHECK (json_valid(origin) AND json_type(origin) = 'object'),
        PRIMARY KEY (node, log),
        FOREIGN KEY (node, log) REFERENCES node_log (node, log),
        FOREIGN KEY (node, previous_log) REFERENCES node_log (node, log)
      ) STRICT, WITHOUT ROWID;

      CREATE TRIGGER gap_refuses_a_held_key BEFORE INSERT ON gap
      WHEN EXISTS (SELECT 1 FROM gap WHERE node = NEW.node AND log = NEW.log)
      BEGIN
        SELECT RAISE(ABORT, 'the gaps of a Node''s history are append-only');
      END;

      CREATE TRIGGER gap_refuses_update BEFORE UPDATE ON gap
      BEGIN
        SELECT RAISE(ABORT, 'the gaps of a Node''s history are append-only');
      END;

      CREATE TRIGGER gap_refuses_delete BEFORE DELETE ON gap
      BEGIN
        SELECT RAISE(ABORT, 'the gaps of a Node''s history are append-only');
      END;

      CREATE TABLE node_report (
        node TEXT PRIMARY KEY,
        ${instant('heard_at')},
        instance TEXT NOT NULL,
        agent_version TEXT NOT NULL,
        cli_version TEXT,
        interval_seconds INTEGER NOT NULL CHECK (interval_seconds >= 1),
        formulas TEXT NOT NULL CHECK (json_valid(formulas) AND json_type(formulas) = 'array'),
        completed_attempts TEXT NOT NULL
          CHECK (json_valid(completed_attempts) AND json_type(completed_attempts) = 'array'),
        problem TEXT
      ) STRICT;

      DROP TABLE node_state;

      CREATE TABLE node_state (
        node TEXT PRIMARY KEY,
        log TEXT NOT NULL,
        sequence INTEGER CHECK (sequence IS NULL OR sequence BETWEEN 1 AND 9007199254740991),
        state TEXT NOT NULL CHECK (json_valid(state) AND json_type(state) = 'object'),
        FOREIGN KEY (node, log) REFERENCES node_log (node, log)
      ) STRICT;

      INSERT INTO node_state (node, log, sequence, state)
      SELECT current.node, current.log, NULL, '{}'
      FROM node_log AS current
      WHERE current.heard = (SELECT MAX(heard) FROM node_log WHERE node = current.node);
    `,
  },
  {
    name: 'Runs: the Agent address, the record of each run and its operations, and answered places',
    number: 4,
    // The run protocol.
    //
    // `node` gains `agent_origin`, the origin at which the Hub reaches the Node's Agent, as
    // `new URL(origin).origin` writes it. An operator gives it when pairing the Node, and pairing
    // again replaces it. NULL while none is given: the Hub pushes no run to such a Node.
    //
    // `run` records each run the Hub pushed, under its identity, a random UUID the Hub picks: the
    // Node, the log the push named, and the outcome of the call. `pending` holds from before the
    // call until its outcome is recorded, and a Hub that starts with a run still pending holds it as
    // `unanswered`, since the push may have reached the Agent. `refusal` is the refusal's code, or
    // why no connection could be made, and is set only for a refused run. The place of the
    // acceptance, by log, sequence, and digest, is set for an accepted run and kept when the run is
    // lost. `recorded_at` is when the Hub recorded the run, `settled_at` when it last recorded the
    // outcome, and `ended_at` when the run's record ended: the Hub holds its `ended` entry, or lost
    // it. Every time is the Hub's. `recorded` counts runs in the order the Hub recorded them, as
    // `arrival` counts entries, so a Node's runs come back in that order whatever the clock did.
    //
    // `run_operation` records each operation of a run, at its position in the push: what the push
    // carried but its inputs, which can carry secret values and which no record reads, and its
    // status as the Hub holds it. `detail` is set once the operation ends. `outcome_unknown` marks a
    // failure the Agent's start or a lost run decided while the operation may have been working;
    // `never_ran` marks one the Agent failed at its start whose `working` entry the Hub first held
    // in the same report, so it never had leave to start, and its outcome is known. `status_at` is
    // the Hub's time of the latest status, and `status_occurred_at` the Agent's, NULL for a status
    // the Hub decided itself.
    //
    // `answered_place` keeps every place in a Node's log that an answer to a push or a withdrawal
    // named, with its digest, before the Hub held the entry there. A report that carries other
    // content at that place has forked from the log the Agent answered from.
    sql: `
      ALTER TABLE node ADD COLUMN agent_origin TEXT
        CHECK (agent_origin IS NULL OR agent_origin GLOB 'http://?*' OR agent_origin GLOB 'https://?*');

      CREATE TABLE run (
        identity TEXT PRIMARY KEY,
        node TEXT NOT NULL REFERENCES node (identity),
        log TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (
          outcome IN ('pending', 'accepted', 'refused', 'unanswered', 'withdrawn', 'lost')
        ),
        refusal TEXT CHECK ((refusal IS NOT NULL) = (outcome = 'refused')),
        accepted_log TEXT,
        accepted_sequence INTEGER
          CHECK (accepted_sequence IS NULL OR accepted_sequence BETWEEN 1 AND 9007199254740991),
        accepted_digest TEXT CHECK (
          accepted_digest IS NULL OR (length(accepted_digest) = 64 AND accepted_digest NOT GLOB '*[^0-9a-f]*')
        ),
        ${instant('recorded_at')},
        recorded INTEGER NOT NULL UNIQUE CHECK (recorded >= 1),
        ${optionalInstant('settled_at')},
        ${optionalInstant('ended_at')},
        CHECK ((settled_at IS NULL) = (outcome = 'pending')),
        CHECK (
          (accepted_log IS NOT NULL) = (outcome IN ('accepted', 'lost'))
          AND (accepted_log IS NULL) = (accepted_sequence IS NULL)
          AND (accepted_log IS NULL) = (accepted_digest IS NULL)
        ),
        CHECK (ended_at IS NULL OR outcome IN ('accepted', 'lost')),
        CHECK (outcome <> 'lost' OR ended_at IS NOT NULL),
        FOREIGN KEY (node, log) REFERENCES node_log (node, log),
        FOREIGN KEY (node, accepted_log) REFERENCES node_log (node, log)
      ) STRICT;

      CREATE INDEX run_of_node ON run (node, outcome);

      CREATE TABLE run_operation (
        run TEXT NOT NULL REFERENCES run (identity),
        position INTEGER NOT NULL CHECK (position >= 0),
        operation TEXT NOT NULL CHECK (length(CAST(operation AS BLOB)) BETWEEN 1 AND 1024),
        formula TEXT NOT NULL CHECK (length(formula) >= 1),
        formula_version INTEGER NOT NULL CHECK (formula_version >= 1),
        requires TEXT NOT NULL CHECK (json_valid(requires) AND json_type(requires) = 'array'),
        attended INTEGER NOT NULL CHECK (attended IN (0, 1)),
        barrier INTEGER NOT NULL CHECK (barrier IN (0, 1)),
        status TEXT NOT NULL CHECK (status IN ('pending', 'working', 'completed', 'failed', 'skipped')),
        detail TEXT CHECK ((detail IS NULL) = (status IN ('pending', 'working'))),
        outcome_unknown INTEGER NOT NULL DEFAULT 0
          CHECK (outcome_unknown IN (0, 1) AND (outcome_unknown = 0 OR status = 'failed')),
        never_ran INTEGER NOT NULL DEFAULT 0
          CHECK (never_ran IN (0, 1) AND (never_ran = 0 OR (status = 'failed' AND outcome_unknown = 0))),
        ${instant('status_at')},
        ${optionalInstant('status_occurred_at')},
        PRIMARY KEY (run, operation),
        UNIQUE (run, position)
      ) STRICT, WITHOUT ROWID;

      CREATE TABLE answered_place (
        node TEXT NOT NULL,
        log TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
        digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
        run TEXT NOT NULL REFERENCES run (identity),
        event TEXT NOT NULL CHECK (event IN ('accepted', 'withdrawn')),
        ${instant('learned_at')},
        PRIMARY KEY (node, log, sequence, digest),
        FOREIGN KEY (node, log) REFERENCES node_log (node, log)
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    name: 'Runs the Hub carries out itself, and the SSH route to each Node',
    number: 5,
    // A run over SSH can start before the machine is paired, so `hub_run.node` has no foreign
    // key to `node`. These runs have no Agent push, acceptance or state-shift log.
    //
    // `hub_run` records each such run under its identity, a random UUID the Hub picks. `recorded_at`
    // is when the Hub recorded it, before it opened any connection, and `ended_at` when every
    // operation was decided, by the run or by the next run on that Node ending a stopped one.
    // `recorded` counts these runs in the order the Hub recorded them, as `run.recorded` does.
    //
    // `hub_run_operation` records each operation, at its position in the run, as `run_operation`
    // does, without its inputs. `login` is the login its executor goes through: `bootstrap` for the
    // bootstrap credential, `hub` for the Hub's own key. `account` names the account the executor
    // acts as, `root` for root. The Hub decides every status itself, so there is no Agent time and
    // no `never_ran`. `outcome_unknown` marks an operation that was working when the Hub stopped.
    //
    // `ssh_route` records, for each Node the Hub has pinned, the route it reaches the machine by:
    // the address and port `ssh` takes, and the Hub's own account there. The host keys are pinned
    // in the Hub's known-hosts file under that address and port. The row is written as
    // soon as a first contact pins the keys, and kept whether or not the run succeeds. Adopting the
    // Node again at the same address and port keeps the row; at another, it is refused before any
    // connection. A machine's address and port are one Node's route alone.
    sql: `
      CREATE TABLE hub_run (
        identity TEXT PRIMARY KEY,
        node TEXT NOT NULL,
        ${instant('recorded_at')},
        recorded INTEGER NOT NULL UNIQUE CHECK (recorded >= 1),
        ${optionalInstant('ended_at')}
      ) STRICT;

      CREATE INDEX hub_run_of_node ON hub_run (node, ended_at);

      CREATE TABLE hub_run_operation (
        run TEXT NOT NULL REFERENCES hub_run (identity),
        position INTEGER NOT NULL CHECK (position >= 0),
        operation TEXT NOT NULL CHECK (length(CAST(operation AS BLOB)) BETWEEN 1 AND 1024),
        formula TEXT NOT NULL CHECK (length(formula) >= 1),
        formula_version INTEGER NOT NULL CHECK (formula_version >= 1),
        requires TEXT NOT NULL CHECK (json_valid(requires) AND json_type(requires) = 'array'),
        attended INTEGER NOT NULL CHECK (attended IN (0, 1)),
        barrier INTEGER NOT NULL CHECK (barrier IN (0, 1)),
        login TEXT NOT NULL CHECK (login IN ('bootstrap', 'hub')),
        account TEXT NOT NULL CHECK (length(account) >= 1),
        status TEXT NOT NULL CHECK (status IN ('pending', 'working', 'completed', 'failed', 'skipped')),
        detail TEXT CHECK ((detail IS NULL) = (status IN ('pending', 'working'))),
        outcome_unknown INTEGER NOT NULL DEFAULT 0
          CHECK (outcome_unknown IN (0, 1) AND (outcome_unknown = 0 OR status = 'failed')),
        ${instant('status_at')},
        PRIMARY KEY (run, operation),
        UNIQUE (run, position)
      ) STRICT, WITHOUT ROWID;

      CREATE TABLE ssh_route (
        node TEXT PRIMARY KEY,
        address TEXT NOT NULL CHECK (length(address) >= 1),
        port INTEGER NOT NULL CHECK (port BETWEEN 1 AND 65535),
        account TEXT NOT NULL CHECK (length(account) >= 1),
        ${instant('recorded_at')},
        UNIQUE (address, port)
      ) STRICT;
    `,
  },
  {
    name: 'The Node facts of the last report',
    number: 6,
    // `node_report` gains the Node's home folder and platform, as the Agent's last report named
    // them. Each report replaces both, with NULL when it names none, as one from an
    // Agent of a version before this one does; so does every row recorded before this migration.
    sql: `
      ALTER TABLE node_report ADD COLUMN home TEXT CHECK (home IS NULL OR substr(home, 1, 1) = '/');
      ALTER TABLE node_report ADD COLUMN platform TEXT CHECK (platform IS NULL OR length(platform) >= 1);
    `,
  },
  {
    name: 'The Nodes that are behind',
    number: 7,
    // `node_behind` holds a row for each Node that has planned changes not known to have completed:
    // why it is behind, one sentence for the operator, the run the reason is about, and
    // since when. A mark keeps `since` and moves `recorded_at` forward, so a plan that started
    // before the latest mark never clears it. `run` names a run the Hub is about to record, so it
    // has no foreign key: the mark comes first.
    sql: `
      CREATE TABLE node_behind (
        node TEXT PRIMARY KEY REFERENCES node (identity),
        reason TEXT NOT NULL CHECK (
          reason IN ('applying', 'unreached', 'run-in-progress', 'unanswered-run', 'not-at-hub-version', 'held', 'incomplete')
        ),
        detail TEXT NOT NULL CHECK (length(detail) >= 1),
        run TEXT CHECK (run IS NULL OR length(run) >= 1),
        ${instant('since')},
        ${instant('recorded_at')},
        CHECK (recorded_at >= since)
      ) STRICT;
    `,
  },
  {
    name: "A Node's runs in recorded order",
    number: 8,
    // An index of each Node's runs in the order the Hub recorded them, so the latest runs of a
    // Node that the state request answers are read newest first and the read stops at its limit,
    // with no sort of every run the Node has.
    sql: `
      CREATE INDEX run_in_recorded_order ON run (node, recorded);
    `,
  },
  {
    name: "A Node's latest drift",
    number: 9,
    // The drift snapshot: `node_drift` holds each Node's latest, one row
    // per Node, replaced by each report that carries one. `heard_at` is when the Hub received the
    // snapshot, which is authoritative; `checked_at` is when the Agent re-checked, by its own
    // clock; `omitted` is how many more things did not hold than the rows name.
    //
    // `node_drift_thing` holds one row per thing in the snapshot: the thing, the formula and
    // version that reached it, its outcome, a short redacted detail, `since`, the Agent's account
    // of when it first saw that outcome, and `heard_at`, the Hub's time of first hearing the thing
    // with that outcome, which a later snapshot keeps while the outcome stays the same.
    sql: `
      CREATE TABLE node_drift (
        node TEXT PRIMARY KEY,
        ${instant('heard_at')},
        ${instant('checked_at')},
        omitted INTEGER NOT NULL CHECK (omitted >= 0)
      ) STRICT;

      CREATE TABLE node_drift_thing (
        node TEXT NOT NULL REFERENCES node_drift (node),
        thing TEXT NOT NULL CHECK (length(thing) >= 1),
        formula TEXT NOT NULL CHECK (length(formula) >= 1),
        formula_version INTEGER NOT NULL CHECK (formula_version >= 1),
        outcome TEXT NOT NULL CHECK (outcome IN ('drifted', 'unrecognized', 'unchecked')),
        detail TEXT NOT NULL,
        ${instant('since')},
        ${instant('heard_at')},
        PRIMARY KEY (node, thing)
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    name: 'Why a drifted thing could not be checked',
    number: 10,
    // The typed reason of a drifted thing, which the Hub plans from: NULL for a thing
    // an older Agent reported or one with no reason the Hub acts on.
    sql: `
      ALTER TABLE node_drift_thing
        ADD COLUMN reason TEXT CHECK (reason IS NULL OR reason IN ('formula-version-lost'));
    `,
  },
  {
    name: "Bringing a Node to the Hub's version",
    number: 11,
    // The update steps that bring a Node's Agent and CLI to the Hub's version.
    //
    // `node_update` holds, for each Node the Hub has started bringing to a version, where that
    // stands: `version` is the Hub's version the steps bring it to, and `state` is `step-1` or
    // `step-2` while that step is under way, with its `attempt` while an attempt at it runs, so a
    // step whose attempt ended stays under way until the next step starts or the steps end;
    // `operator` once both failed (step
    // 3, which waits for `node update` or a new Hub version), `offline` when the Hub reached neither
    // the Agent nor the machine, and `current` once a step succeeded. `step_1_failure` and
    // `step_2_failure` hold one sentence each on how the last attempt at that step failed, NULL
    // when it did not, and are cleared when the Hub starts over at step 1. `since` is when the
    // Hub started over at step 1, and `recorded_at` when the state last changed.
    //
    // `update_attempt` records each attempt at step 1 or step 2: its attempt identity, the Node,
    // the version, the step, what started it (`report`, `schedule`, or `operator`), and, once it
    // ended, how: `succeeded`, `failed`, `unreached` when nothing reached the Agent or the machine,
    // or `stopped` when the Hub stopped before the step ended, with one sentence.
    //
    // `node_target` holds each Node's build target as the Hub last learned it: from a connection
    // over SSH, which reads it from the machine, or from a report that names it.
    //
    // `ssh_route` gains `managed_account`, the account the Agent runs as and manages, which
    // adoption records and the reinstall of step 2 acts as. NULL for a route recorded before.
    sql: `
      CREATE TABLE update_attempt (
        attempt TEXT PRIMARY KEY CHECK (length(attempt) = 36),
        node TEXT NOT NULL,
        version TEXT NOT NULL CHECK (length(version) >= 5),
        step INTEGER NOT NULL CHECK (step IN (1, 2)),
        cause TEXT NOT NULL CHECK (cause IN ('report', 'schedule', 'operator')),
        ${instant('started_at')},
        ${optionalInstant('ended_at')},
        outcome TEXT CHECK (outcome IS NULL OR outcome IN ('succeeded', 'failed', 'unreached', 'stopped')),
        detail TEXT,
        CHECK ((ended_at IS NULL) = (outcome IS NULL)),
        CHECK ((outcome IS NULL) = (detail IS NULL))
      ) STRICT;

      CREATE INDEX update_attempt_of_node ON update_attempt (node, started_at);

      CREATE TABLE node_update (
        node TEXT PRIMARY KEY,
        version TEXT NOT NULL CHECK (length(version) >= 5),
        state TEXT NOT NULL CHECK (state IN ('step-1', 'step-2', 'operator', 'offline', 'current')),
        attempt TEXT REFERENCES update_attempt (attempt),
        step_1_failure TEXT,
        step_2_failure TEXT,
        ${instant('since')},
        ${instant('recorded_at')},
        CHECK (attempt IS NULL OR state IN ('step-1', 'step-2'))
      ) STRICT;

      CREATE TABLE node_target (
        node TEXT PRIMARY KEY,
        target TEXT NOT NULL CHECK (length(target) BETWEEN 1 AND 64),
        source TEXT NOT NULL CHECK (source IN ('ssh', 'report')),
        ${instant('recorded_at')}
      ) STRICT;

      ALTER TABLE ssh_route ADD COLUMN managed_account TEXT
        CHECK (managed_account IS NULL OR length(managed_account) >= 1);
    `,
  },
  {
    name: 'The things whose formula was retired',
    number: 12,
    // Lost coverage, apart from drift: the kept things the Agent stopped checking
    // because handspike retired the formula that reached them. `node_drift.retired_omitted` is how
    // many more there are than the rows name, or NULL when the latest snapshot came from an Agent
    // that names none. `node_retired_thing` holds one row per thing the snapshot names, with
    // `since`, the Agent's account of when it found the formula retired, and `heard_at`, the Hub's
    // time of first hearing the thing as retired, which a later snapshot naming it keeps.
    sql: `
      ALTER TABLE node_drift ADD COLUMN retired_omitted INTEGER
        CHECK (retired_omitted IS NULL OR retired_omitted >= 0);

      CREATE TABLE node_retired_thing (
        node TEXT NOT NULL REFERENCES node_drift (node),
        thing TEXT NOT NULL CHECK (length(thing) >= 1),
        formula TEXT NOT NULL CHECK (length(formula) >= 1),
        formula_version INTEGER NOT NULL CHECK (formula_version >= 1),
        ${instant('since')},
        ${instant('heard_at')},
        PRIMARY KEY (node, thing)
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    name: 'The current inventory of a pairing',
    number: 13,
    // Both revocation and pairing again delete the old Agent credential. The sequence orders
    // publications within that pairing, independent of the clocks on the Agent and Hub.
    sql: `
      CREATE TABLE node_inventory (
        agent TEXT PRIMARY KEY REFERENCES credential (hash) ON DELETE CASCADE,
        sequence INTEGER NOT NULL CHECK (sequence > 0),
        ${optionalInstant('received_at')},
        ${optionalInstant('failed_at')},
        inventory TEXT CHECK (inventory IS NULL OR json_valid(inventory)),
        last_known TEXT NOT NULL CHECK (json_valid(last_known)),
        CHECK ((inventory IS NULL) = (received_at IS NULL)),
        CHECK (inventory IS NOT NULL OR failed_at IS NOT NULL)
      ) STRICT;
    `,
  },
  {
    name: 'Sudo decisions for one operation',
    number: 14,
    sql: `
      ALTER TABLE run_operation ADD COLUMN authorized INTEGER NOT NULL DEFAULT 0
        CHECK (authorized IN (0, 1));
      ALTER TABLE run_operation ADD COLUMN reason TEXT
        CHECK (reason IN ('needs-sudo', 'sudo-password-refused', 'sudo-validation-failed'));
      ALTER TABLE node_behind ADD COLUMN needs_sudo INTEGER NOT NULL DEFAULT 0
        CHECK (needs_sudo IN (0, 1));
    `,
  },
  {
    name: 'The encrypted store',
    number: 15,
    // The Hub's store. `store_entry` holds each entry's value only as ciphertext, with
    // the nonce it was sealed with and the identity of the key that sealed it. `store_state` is one
    // row, absent until the Hub makes or adopts a store key: the identity of the key the entries
    // use, and the trust count in its lineage, which the trust file beside the database also holds.
    //
    // The table of plain Hub credentials goes, and none of them moves into the store: a Node
    // paired before this migration is paired again.
    //
    // Dropping the table does not clear the pages it freed while it shrank, which still hold
    // credentials, and the log still holds the pages this migration replaces. So the migration
    // leaves a row in `owed_rebuild` when the Hub ever paired a Node, and `open.ts` rebuilds the
    // file and empties the log before any command works on the database, and deletes the row only
    // once both are done. A database that never paired a Node has nothing to remove.
    sql: `
      CREATE TABLE store_entry (
        name TEXT PRIMARY KEY,
        key_id TEXT NOT NULL,
        nonce BLOB NOT NULL CHECK (length(nonce) = 12),
        sealed BLOB NOT NULL CHECK (length(sealed) >= 16)
      ) STRICT, WITHOUT ROWID;

      CREATE TABLE store_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        key_id TEXT NOT NULL,
        lineage TEXT NOT NULL,
        trust_count INTEGER NOT NULL CHECK (trust_count >= 0)
      ) STRICT;

      DROP TABLE hub_credential;

      CREATE TABLE owed_rebuild (id INTEGER PRIMARY KEY CHECK (id = 1)) STRICT;
      INSERT INTO owed_rebuild (id) SELECT 1 WHERE EXISTS (SELECT 1 FROM node);
    `,
  },
  {
    name: 'Pairing requests, spent codes, and Agent connections',
    number: 16,
    // The pairing exchange.
    //
    // `pairing_request` holds each pairing request the Hub holds, under its signature. `number` is
    // the small number an operator names it by in `node refuse`, never given twice, so a number an
    // operator read names the same pairing request until it is dropped. It holds the Node identity
    // and the two hashes the pairing request carried, never a credential or a code. A pairing
    // request is `pending` until `expires_at`, and expired after it without a write; `refused` and
    // `approved` set `ended_at`. An approved one holds the hash of the Hub credential its approval
    // made and the proof, neither a secret.
    //
    // `spent_code` holds the digest of each code `node approve` was given that made the signature
    // of a pairing request the Hub held, so a code works once. The Hub stores no code.
    //
    // `agent_connection` records each Agent connection the serving Hub opened: when it opened, when
    // it answered the probe the Hub sent at its opening, and when it closed. `opened` counts
    // connections in the order the Hub opened them, so a Node's latest is found whatever the clock
    // did.
    //
    // Every pairing made by a pairing bundle ends: its credentials travelled without the Hub's
    // encryption and their holders have no anchor. The hashes of every Agent and CLI credential and
    // every Hub credential go, and each Node's row, state and history stay, so `node list` shows it
    // as one to pair again. The trust count is not raised: this ends pairings, it makes none. The
    // hashes are no secret and the Hub credentials were held only as ciphertext, and the database
    // overwrites what it deletes, so no rebuild is owed.
    sql: `
      CREATE TABLE pairing_request (
        number INTEGER PRIMARY KEY AUTOINCREMENT,
        signature TEXT NOT NULL UNIQUE
          CHECK (length(signature) = 64 AND signature NOT GLOB '*[^0-9a-f]*'),
        node TEXT NOT NULL CHECK (length(node) >= 1),
        agent_credential_sha256 TEXT NOT NULL CHECK (
          length(agent_credential_sha256) = 64 AND agent_credential_sha256 NOT GLOB '*[^0-9a-f]*'
        ),
        cli_credential_sha256 TEXT NOT NULL CHECK (
          length(cli_credential_sha256) = 64 AND cli_credential_sha256 NOT GLOB '*[^0-9a-f]*'
        ),
        ${instant('arrived_at')},
        ${instant('expires_at')},
        state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'refused')),
        ${optionalInstant('ended_at')},
        hub_credential_sha256 TEXT CHECK (
          hub_credential_sha256 IS NULL
          OR (length(hub_credential_sha256) = 64 AND hub_credential_sha256 NOT GLOB '*[^0-9a-f]*')
        ),
        proof TEXT CHECK (proof IS NULL OR (length(proof) = 64 AND proof NOT GLOB '*[^0-9a-f]*')),
        CHECK ((ended_at IS NULL) = (state = 'pending')),
        CHECK ((hub_credential_sha256 IS NOT NULL) = (state = 'approved')),
        CHECK ((proof IS NOT NULL) = (state = 'approved'))
      ) STRICT;

      CREATE INDEX pairing_request_of_node ON pairing_request (node, state);

      CREATE TABLE spent_code (
        digest TEXT PRIMARY KEY CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
        ${instant('spent_at')}
      ) STRICT, WITHOUT ROWID;

      CREATE TABLE agent_connection (
        connection TEXT PRIMARY KEY CHECK (length(connection) = 36),
        node TEXT NOT NULL CHECK (length(node) >= 1),
        opened INTEGER NOT NULL UNIQUE CHECK (opened >= 1),
        ${instant('opened_at')},
        ${optionalInstant('ready_at')},
        ${optionalInstant('closed_at')}
      ) STRICT;

      CREATE INDEX agent_connection_of_node ON agent_connection (node, opened);

      DELETE FROM credential;
      DELETE FROM store_entry WHERE name GLOB 'hub-credential/*';
    `,
  },
  {
    name: 'No Agent address',
    number: 17,
    // The Hub calls an Agent only over the Agent connection, so it keeps no address for
    // one: `node` loses `agent_origin`, which migration 4 added, with the CHECK on it. Nothing else
    // existed for it. Every row and every other column stays.
    sql: `
      ALTER TABLE node DROP COLUMN agent_origin;
    `,
  },
  {
    name: 'Activity audit log',
    number: 18,
    // The Hub appends to this projection in the transaction that records each new entry.
    // Positions also order holds found here, which have no Agent log entry.
    sql: `
      CREATE TABLE activity (
        position INTEGER PRIMARY KEY CHECK (position BETWEEN 1 AND 9007199254740991),
        node TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('operator', 'agent')),
        subject TEXT NOT NULL,
        event TEXT NOT NULL,
        ${instant('occurred_at')},
        ${instant('recorded_at')},
        evidence TEXT NOT NULL CHECK(json_valid(evidence))
      ) STRICT, WITHOUT ROWID;

      CREATE TRIGGER activity_takes_next_position BEFORE INSERT ON activity
      WHEN NEW.position IS NOT (SELECT COALESCE(MAX(position), 0) + 1 FROM activity)
      BEGIN
        SELECT RAISE(ABORT, 'the activity audit log is append-only');
      END;
      CREATE TRIGGER activity_refuses_update BEFORE UPDATE ON activity
      BEGIN
        SELECT RAISE(ABORT, 'the activity audit log is append-only');
      END;
      CREATE TRIGGER activity_refuses_delete BEFORE DELETE ON activity
      BEGIN
        SELECT RAISE(ABORT, 'the activity audit log is append-only');
      END;

      CREATE INDEX activity_by_node ON activity (node, position);
      CREATE INDEX apply_hold ON activity (node, subject, position)
        WHERE source = 'operator' AND event IN ('held','hold-changed','cleared');
      CREATE INDEX independent_attempt ON activity
        (node, json_extract(evidence, '$.log'), json_extract(evidence, '$.attempt'), position)
        WHERE source = 'agent';
    `,
  },
  {
    name: 'Scheduled jobs in the activity audit log',
    number: 19,
    // SQLite needs a new table to widen the source CHECK. Keep every position and
    // restore the append-only guards before any new activity can be recorded.
    sql: `
      CREATE TABLE activity_next (
        position INTEGER PRIMARY KEY CHECK (position BETWEEN 1 AND 9007199254740991),
        node TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('operator', 'agent', 'job')),
        subject TEXT NOT NULL,
        event TEXT NOT NULL,
        ${instant('occurred_at')},
        ${instant('recorded_at')},
        evidence TEXT NOT NULL CHECK(json_valid(evidence))
      ) STRICT, WITHOUT ROWID;

      INSERT INTO activity_next SELECT * FROM activity;
      DROP TABLE activity;
      ALTER TABLE activity_next RENAME TO activity;

      CREATE TRIGGER activity_takes_next_position BEFORE INSERT ON activity
      WHEN NEW.position IS NOT (SELECT COALESCE(MAX(position), 0) + 1 FROM activity)
      BEGIN
        SELECT RAISE(ABORT, 'the activity audit log is append-only');
      END;
      CREATE TRIGGER activity_refuses_update BEFORE UPDATE ON activity
      BEGIN
        SELECT RAISE(ABORT, 'the activity audit log is append-only');
      END;
      CREATE TRIGGER activity_refuses_delete BEFORE DELETE ON activity
      BEGIN
        SELECT RAISE(ABORT, 'the activity audit log is append-only');
      END;

      CREATE INDEX activity_by_node ON activity (node, position);
      CREATE INDEX apply_hold ON activity (node, subject, position)
        WHERE source = 'operator' AND event IN ('held','hold-changed','cleared');
      CREATE INDEX independent_attempt ON activity
        (node, json_extract(evidence, '$.log'), json_extract(evidence, '$.attempt'), position)
        WHERE source = 'agent';

      CREATE INDEX job_occurrence ON activity
        (node, subject, json_extract(evidence, '$.occurrence.installation'),
         json_extract(evidence, '$.occurrence.scheduledAt'), position)
        WHERE source = 'job';
      CREATE INDEX job_observations ON state_shift (node, arrival)
        WHERE kind = 'observed' AND json_extract(payload, '$.provider') = 'jobs';
    `,
  },
  {
    name: 'Operator-approved SSH access routes',
    number: 20,
    // Separate from ssh_route. Only adoption grants the Hub a route for automatic reinstall.
    sql: `
      CREATE TABLE access_route (
        node TEXT PRIMARY KEY,
        ssh TEXT NOT NULL CHECK (json_valid(ssh))
      ) STRICT, WITHOUT ROWID;
      CREATE UNIQUE INDEX access_machine ON access_route
        (json_extract(ssh, '$.address'), json_extract(ssh, '$.port'));
    `,
  },
  {
    name: 'Network barriers and recovery approvals',
    number: 21,
    sql: `
      ALTER TABLE run_operation ADD COLUMN network TEXT CHECK (network IN ('agent','access','adoption'));
      CREATE TABLE network_hold (
        node TEXT PRIMARY KEY REFERENCES node(identity),
        run TEXT NOT NULL REFERENCES run(identity),
        operation TEXT NOT NULL,
        checks TEXT NOT NULL CHECK (checks IN ('agent','access','adoption')),
        phase TEXT NOT NULL CHECK (phase IN ('changing','checking','verifying','passed','failed','verified')),
        detail TEXT NOT NULL,
        proof TEXT,
        connection TEXT,
        CHECK ((phase = 'verified') = (proof IS NOT NULL AND connection IS NOT NULL))
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    name: 'Procedure runs',
    number: 22,
    // One row for each start of a procedure, its stages in order, and the Nodes and step names of
    // each stage. `inputs` holds the input values redacted; the true values are an encrypted entry
    // of the store until the run ends. A stage's work on a Node is a row of `run`, which names the
    // procedure run and the stage. `given_up_at` marks such a run whose Node stayed away too long:
    // the Agent is told to end it when the Node returns.
    sql: `
      CREATE TABLE procedure_run (
        identity TEXT PRIMARY KEY,
        recorded INTEGER NOT NULL UNIQUE CHECK (recorded >= 1),
        procedure TEXT NOT NULL,
        digest TEXT NOT NULL,
        from_stage TEXT,
        inputs TEXT NOT NULL CHECK (json_valid(inputs) AND json_type(inputs) = 'object'),
        state TEXT NOT NULL CHECK (state IN ('running', 'completed', 'stopped')),
        reason TEXT,
        ${instant('started_at')},
        ${optionalInstant('ended_at')},
        CHECK ((state = 'running') = (ended_at IS NULL)),
        CHECK ((state = 'stopped') = (reason IS NOT NULL))
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX procedure_run_of_name ON procedure_run (procedure, recorded);

      CREATE TABLE procedure_stage (
        procedure_run TEXT NOT NULL REFERENCES procedure_run (identity),
        stage INTEGER NOT NULL CHECK (stage >= 0),
        name TEXT NOT NULL,
        state TEXT NOT NULL
          CHECK (state IN ('pending', 'waiting', 'running', 'completed', 'stopped')),
        PRIMARY KEY (procedure_run, stage)
      ) STRICT, WITHOUT ROWID;

      CREATE TABLE procedure_stage_node (
        procedure_run TEXT NOT NULL,
        stage INTEGER NOT NULL,
        node TEXT NOT NULL,
        steps TEXT NOT NULL CHECK (json_valid(steps) AND json_type(steps) = 'array'),
        PRIMARY KEY (procedure_run, stage, node),
        FOREIGN KEY (procedure_run, stage) REFERENCES procedure_stage (procedure_run, stage)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX procedure_stage_of_node ON procedure_stage_node (node);

      ALTER TABLE run ADD COLUMN procedure_run TEXT REFERENCES procedure_run (identity);
      ALTER TABLE run ADD COLUMN procedure_stage INTEGER
        CHECK ((procedure_stage IS NULL) = (procedure_run IS NULL));
      ALTER TABLE run ADD COLUMN ${optionalInstant('given_up_at')};
      CREATE INDEX run_of_procedure ON run (procedure_run, procedure_stage, node, recorded)
        WHERE procedure_run IS NOT NULL;
    `,
  },
  {
    name: 'Procedure releases',
    number: 23,
    // What the rollout stages of procedures released, by the names of the procedure and the stage:
    // for each thing a stage lists, the digest of its text on each Node, or NULL for a Node that
    // does not declare it. `entries` holds the list entries that named the thing, so that a part a
    // use no longer places can still be told to be the use's. `procedure_missed` holds the Nodes a
    // last stage finished without, until each matches what it released. `stage_held` holds the
    // operations a stage already held when an apply left the Node behind, which that apply does not
    // owe. It is NULL for a Node that is behind only for a stage it missed.
    // On a stage's Node, `listed` names what a rollout stage delivers, `part` says, once it is
    // planned, whether there is work to send and what keeps the Node from matching, and `missed`
    // why the stage finished without it.
    sql: `
      CREATE TABLE procedure_release (
        procedure TEXT NOT NULL,
        stage TEXT NOT NULL,
        procedure_run TEXT NOT NULL REFERENCES procedure_run (identity),
        ${instant('released_at')},
        PRIMARY KEY (procedure, stage)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE procedure_release_text (
        procedure TEXT NOT NULL,
        stage TEXT NOT NULL,
        thing TEXT NOT NULL,
        node TEXT NOT NULL,
        name TEXT NOT NULL,
        text TEXT,
        entries TEXT NOT NULL CHECK (json_valid(entries) AND json_type(entries) = 'array'),
        PRIMARY KEY (procedure, stage, thing, node),
        FOREIGN KEY (procedure, stage) REFERENCES procedure_release (procedure, stage)
      ) STRICT, WITHOUT ROWID;
      CREATE TABLE procedure_missed (
        node TEXT NOT NULL,
        procedure TEXT NOT NULL,
        stage TEXT NOT NULL,
        PRIMARY KEY (node, procedure, stage)
      ) STRICT, WITHOUT ROWID;

      ALTER TABLE node_behind ADD COLUMN stage_held TEXT DEFAULT '[]'
        CHECK (stage_held IS NULL OR json_valid(stage_held));
      ALTER TABLE procedure_stage ADD COLUMN work TEXT NOT NULL DEFAULT 'steps'
        CHECK (work IN ('steps', 'rollout'));
      ALTER TABLE procedure_stage_node ADD COLUMN listed TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(listed));
      ALTER TABLE procedure_stage_node ADD COLUMN part TEXT
        CHECK (part IS NULL OR json_valid(part));
      ALTER TABLE procedure_stage_node ADD COLUMN missed TEXT
        CHECK (missed IN ('behind', 'unpaired'));
    `,
  },
  {
    name: 'Work an apply owes',
    number: 24,
    // `owed` holds the operations an apply still owes a Node that is behind, so that it stays behind
    // for them, and for nothing else, once a stage has come to hold them. It takes the place of
    // `stage_held`, from which work edited after the apply cannot be told apart. It is NULL for a Node
    // marked before this, which may be owed anything.
    sql: `
      ALTER TABLE node_behind DROP COLUMN stage_held;
      ALTER TABLE node_behind ADD COLUMN owed TEXT CHECK (owed IS NULL OR json_valid(owed));
    `,
  },
  {
    name: 'Procedure attempts and rollbacks',
    number: 25,
    // Each row of `procedure_run` is a run of a procedure or a rollback, and belongs to an attempt,
    // named by the attempt's first run. `on_failure` is what a failed step of a run does, and
    // `on_failure_given` whether the operator chose it for that run rather than the procedure's file.
    // `on_failure` is NULL for a rollback, and for a run recorded before attempts were: each of those
    // is an ended attempt of its own. `earlier` holds what the approval of a run bound of the work
    // that earlier runs of its attempt left in place, and `stage_order` names every stage of the
    // procedure at that approval, in the order written. In a rollback, a stage's `steps` on a Node are
    // the downs to run, in their order, and `left_in_place` is what it leaves there and why.
    // `apply_started` marks an operation that went on from its check to its apply.
    sql: `
      ALTER TABLE procedure_run ADD COLUMN kind TEXT NOT NULL DEFAULT 'run'
        CHECK (kind IN ('run', 'rollback'));
      ALTER TABLE procedure_run ADD COLUMN attempt TEXT REFERENCES procedure_run (identity);
      UPDATE procedure_run SET attempt = identity;
      ALTER TABLE procedure_run ADD COLUMN on_failure TEXT
        CHECK (on_failure IN ('rollback', 'stop'));
      ALTER TABLE procedure_run ADD COLUMN on_failure_given INTEGER NOT NULL DEFAULT 0
        CHECK (on_failure_given IN (0, 1));
      ALTER TABLE procedure_run ADD COLUMN earlier TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(earlier));
      ALTER TABLE procedure_run ADD COLUMN stage_order TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(stage_order));
      CREATE INDEX procedure_run_of_attempt ON procedure_run (attempt, recorded);
      ALTER TABLE procedure_stage_node ADD COLUMN left_in_place TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(left_in_place));
      ALTER TABLE run_operation ADD COLUMN apply_started INTEGER NOT NULL DEFAULT 0
        CHECK (apply_started IN (0, 1));
    `,
  },
  {
    name: 'Accepted Agent updates',
    number: 26,
    // `accepted_at` is when the Hub heard that the Agent accepted an attempt's update call and would
    // restart into the new build, and `accepted_by` the instance that did. Both are NULL for an
    // attempt no Agent accepted, one that staged the CLI alone, and one made before this.
    sql: `
      ALTER TABLE update_attempt ADD COLUMN ${optionalInstant('accepted_at')};
      ALTER TABLE update_attempt ADD COLUMN accepted_by TEXT
        CHECK (accepted_by IS NULL OR length(accepted_by) = 36);
    `,
  },
  {
    name: 'Network holds of runs the Hub does not hold',
    number: 27,
    // `run` no longer references a run of this database: after a restore or a pairing with a new Hub,
    // an Agent can hold after a change that this Hub never sent.
    sql: `
      CREATE TABLE network_hold_next (
        node TEXT PRIMARY KEY REFERENCES node(identity),
        run TEXT NOT NULL,
        operation TEXT NOT NULL,
        checks TEXT NOT NULL CHECK (checks IN ('agent','access','adoption')),
        phase TEXT NOT NULL CHECK (phase IN ('changing','checking','verifying','passed','failed','verified')),
        detail TEXT NOT NULL,
        proof TEXT,
        connection TEXT,
        CHECK ((phase = 'verified') = (proof IS NOT NULL AND connection IS NOT NULL))
      ) STRICT, WITHOUT ROWID;
      INSERT INTO network_hold_next SELECT * FROM network_hold;
      DROP TABLE network_hold;
      ALTER TABLE network_hold_next RENAME TO network_hold;
    `,
  },
  {
    name: 'What ends the work of a run',
    number: 28,
    // Two things end what a run leaves open, besides its own end. `unknown_settled_at` is when an operator
    // applied after an operation of the run ended with an unknown outcome, and that apply sent nothing: no
    // later run then shows it. It is NULL for a run recorded before this.
    // `pairing_ended_at` is when the pairing that a run was pushed under was replaced or revoked. It is
    // NULL while that pairing stands. The run says it itself, because the times of the two cannot: the
    // Hub's clock may have been set back between them. For the runs recorded before this, the times are
    // all there is. `machines` holds what the operator said, for a run or a rollback of a procedure, of
    // each Node whose pairing ended after the attempt worked on it: the pairing it has now, by the hash
    // of its Agent's credential, and whether it is the same machine or a new one.
    sql: `
      ALTER TABLE run ADD COLUMN ${optionalInstant('pairing_ended_at')};
      UPDATE run SET pairing_ended_at = (
        SELECT COALESCE(revoked_at, paired_at) FROM node WHERE identity = run.node
          AND (revoked_at IS NOT NULL OR paired_at > run.recorded_at));
      ALTER TABLE run ADD COLUMN ${optionalInstant('unknown_settled_at')};
      ALTER TABLE procedure_run ADD COLUMN machines TEXT NOT NULL DEFAULT '[]'
        CHECK (json_valid(machines));
    `,
  },
];

/** The number of the newest migration of the Hub's own list. */
export const latestMigration = migrations.length;
