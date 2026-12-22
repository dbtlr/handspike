# Run ordered work across Nodes

A procedure runs work on several Nodes in an order the fleet chooses, such as
backing up a server, updating it, and then updating its clients. Each stage
starts only after the stage before it has succeeded on every one of its Nodes.
An operator starts a procedure on the Hub. Nothing starts one automatically,
and a Node's CLI cannot.

Use a procedure for work that happens once per occasion and in order. Keep the
state a Node should always have in its
[Fleet configuration scopes](fleet-configuration.md), where the Agent checks it
for drift and a behind Node catches up.

## Write a procedure

Put one file per procedure in `fleet/procedures/<name>.yaml`, beside the Node
files. The file name is the procedure's name: a lowercase letter first, then
up to 47 more lowercase letters, digits or hyphens.

```yaml
# fleet/procedures/update-service.yaml
inputs: [version]
stages:
  - name: backup
    on: {node: node-a}
    steps:
      - name: snapshot
        inputs: {TARGET: "${backups}/before-${version}.tar"}
        apply: '/usr/local/bin/service-backup "$TARGET"'
  - name: server
    on: {node: node-a}
    steps:
      - name: install
        inputs: {VERSION: "${version}"}
        check: |
          current=$(/usr/local/bin/service --version) || exit 3
          test "$current" = "$VERSION" || exit 2
        apply: '/usr/local/bin/service-install "$VERSION"'
      - name: migrate
        apply: /usr/local/bin/service migrate
  - name: clients
    on: {tag: service-client}
    steps:
      - name: install
        inputs: {VERSION: "${version}"}
        check: |
          current=$(/usr/local/bin/service-client --version) || exit 3
          test "$current" = "$VERSION" || exit 2
        apply: '/usr/local/bin/service-client-install "$VERSION"'
```

A procedure holds two fields:

- `inputs` lists the names of the values the operator supplies at each start.
  A name uses only ASCII letters, digits, `-` and `_`, and appears once. Omit
  the field when the procedure takes none.
- `stages` lists the stages in the order they run. A procedure has at least
  one. Stage names follow the rule for a procedure's name and are unique in
  the procedure.

A stage holds three fields:

- `name`.
- `on` selects the stage's Nodes: `{node: <name>}` for one Node, or
  `{tag: <name>}` for every Node that declares the tag. A stage that selects
  no Node is refused.
- `steps` lists the stage's steps in the order they run on each Node. A stage
  has at least one. Step names are unique in the stage.

### Write a step

A step takes the fields of a step in
[`scripts.yaml`](fleet-configuration.md#run-script-steps): `inputs`,
`outputs`, `check`, `apply`, `elevation`, `checkAs`, `passwordlessSudo`,
`changesNetwork`, `checkTimeoutSeconds` and `changeTimeoutSeconds`. It runs
the same way: as the managed account by default, from its home folder, with
its declared environment inputs. A procedure's step differs in these ways:

- **The check is optional.** A step with a check runs it first, with the
  [exit codes of a present step](fleet-configuration.md#run-script-steps):
  when the check exits 0 the step is settled and its apply does not run, and
  after an apply the check must exit 0. A step without a check is an
  **action**. An action runs once in each procedure run that reaches it.
  Write a check whenever one can tell that the work is already done, so that
  a second run does not repeat it. In the example, `install` has one. The
  backup has none, because a file left by an earlier run would satisfy a
  check without holding the current data.
- **Steps run in the order written.** On each Node, a step starts after the
  step above it has completed. When a step fails, the steps below it are
  skipped on that Node.
- **A step is never monitored for drift.** It is work of one procedure run,
  not a declaration of the Node's state. A check-in never runs it again, and
  a Node that was away does not catch up on it.
- **A step has no `state`, no `down` and no `needsFacts`.** Planning refuses
  each. A Node's check-ins collect the facts its own configuration needs,
  and a procedure's steps are not part of it. Test what a step needs in its
  check or at the top of its apply.

In an environment input, `${name}` inserts one of the procedure's inputs, or
a [fleet variable](fleet-configuration.md#share-values) with the value the
step's Node composes. A procedure input hides a fleet variable of the same
name inside that procedure. `$${` writes a literal `${`. Nothing but an
environment input receives a procedure input.

A step can take an output from a step above it in the same stage, with
`{step: <name>, output: <output>}`, as
[steps in a scope do](fleet-configuration.md#pass-a-result-to-another-step).
The value passes between the two steps on one Node. It never reaches another
stage, another Node or the Hub, and planning refuses a reference that would
need it to. A step with a check writes its outputs from the check. An action
writes them from its apply, which gets `HANDSPIKE_OUTPUTS` for that purpose.
A value that another Node needs comes from a fleet variable or a path both
steps know.

## Review the plan

Run the plan on the Hub. Give each input with `--with`.

```sh
handspike-hub procedure plan update-service --with version=2.4.0 --fleet "$checkout"
```

The plan pushes nothing and records nothing. It shows, for every stage in
order, the Nodes the stage selects and each step it would run there. It marks
each action. It marks each step that sets `changesNetwork: true` and names
the connection checks that follow it, because this plan is the only review
that change gets. It shows the input values. It ends with a digest. For the
procedure above, on a fleet where `node-b` has the tag `service-client`, it
prints this:

```text
update-service: 3 stage(s), from backup.
Inputs: version=2.4.0
Stage backup:
  node-a
    run snapshot once (user) [action: every run that reaches it repeats it]
      TARGET=/srv/backups/before-2.4.0.tar
Stage server:
  node-a
    check install and run apply if needed (user, check as user)
      VERSION=2.4.0
    run migrate once (user) [action: every run that reaches it repeats it]
Stage clients:
  node-b
    check install and run apply if needed (user, check as user)
      VERSION=2.4.0
Digest: f89839519b78d2932ea3e3518184b56a46feb88cdc14baaca4e5f2d251171718
```

The same plan goes to stdout as JSON, with each step's Bash and the digest under
`digest`.

The plan refuses a procedure it cannot run as written, and changes nothing:
an input the procedure does not declare, a declared input with no value, a
stage that selects no Node, an unknown field, a reference to a step that is
not above it in the same stage, a `--from` stage the procedure does not
have, or a stage with more steps or more text than one run carries. It also refuses a step that sets
`changesNetwork: true` on a Node whose connection check needs the operator's
[administrator identity file](network-recovery.md#review-and-apply). A
procedure takes no identity file, because the Hub keeps none and a procedure
must be able to continue after a Hub restart. Make that change with
`handspike-hub node apply`.

Input values appear in the plan and in the Hub's record of the run, which
`procedure status` shows. Keep secrets out of them. A Node's activity audit
log names the procedure and the stage, and never an input value.
The plan and the record hide a value under a sensitive name, such as
`api-token`, and one shaped like a known credential. The
[redaction](activity.md#read-what-a-run-changed) can miss others. To continue
after a restart, the Hub keeps the values as given, encrypted in
[its store](hub-store.md), until the run ends.

The plan warns about these, and the operator may still go ahead:

- A step with `elevation: sudo` or `elevation: root` on a Node whose sudo
  rules are not known to allow it without a password. A procedure carries no
  password. A step with `elevation: sudo` that lists its commands under
  `passwordlessSudo` relies on the Node's
  [rules for those commands](fleet-configuration.md#check-existing-passwordless-sudo-permissions).
  Any other elevated step, and every step with `elevation: root`, relies on
  [full passwordless sudo](fleet-configuration.md#use-full-passwordless-sudo).
  The plan warns on every answer but `allowed`, including a Node that has not
  answered yet, and the step fails as needing sudo when the Node's rules ask
  for a password.
- A Node that the run's start would refuse, as the next section describes.

## Run it

Start the run with the digest of the plan you reviewed. The Hub must be
serving, and it plans from the checkout that `serve --fleet` was started with.

```sh
handspike-hub procedure run update-service --with version=2.4.0 --digest "$digest"
```

The digest is the approval, and it is the only one a procedure asks for. It
covers every stage of the run, including each step that sets
`changesNetwork: true`. It
binds the procedure's name, the input values, the stage the run starts from,
the Nodes each stage it covers selects, and each of their steps as the Node
will receive it, with its inputs filled in. When any of those differs from the plan you reviewed,
the run is refused and you review a new plan. A change in a Node's observed
state does not change the digest.

Before anything runs, the Hub checks every Node of every stage the run
covers. If any check fails, the run does not start and nothing changes.

- The Node is [Ready](glossary.md), and its Agent can run a procedure's steps.
- The Node has no
  [network recovery hold](network-recovery.md#recover-a-failed-check).
- The Node is in no other procedure run that is still going. Two procedures
  can run at the same time when they share no Node.
- The Hub has settled every run an earlier procedure run sent the Node. A
  Node that went away during a stopped procedure is refused until it has
  reported what it did.

Then the stages run in order:

1. The Hub reads the folder again. If anything the digest binds has changed
   since the approval, the procedure stops before this stage and says what
   changed. It also stops when the Hub cannot read what it needs to plan
   the stage again: every Node file, because a tag can select any Node, and
   the variables of each of the procedure's Nodes. A half-written file for
   another Node is enough. Other edits to the Fleet configuration do not
   affect it.
2. The Hub waits until every Node of the stage is Ready and has no other run
   in progress, such as an apply or a catch-up. It waits at most 10 minutes.
   If a Node of the stage has a network recovery hold, or one of its steps
   now needs the operator's identity file, the Hub does not wait. In each of
   these cases the procedure stops and the stage reaches none of its Nodes.
3. The Hub sends the stage's steps to all of the stage's Nodes at the same
   time. Each Node works through its steps in order.
4. The stage succeeds when every step on every Node completed, or was settled
   by its check. Only then does the next stage start.

The command follows the run and prints each stage as it ends. Interrupting
the command leaves the procedure running. It exits 0 when the procedure
completes and with a failure status when it stops.

```text
Started update-service.
Stage backup: completed
  node-a: completed
    snapshot (action): completed, apply exited 0
Stage server: completed
  node-a: completed
    install: completed, apply exited 0
    migrate (action): completed, apply exited 0
Stage clients: completed
  node-b: completed
    install: completed, already holds
update-service completed.
```

| Exit | What happened |
| --- | --- |
| 0 | The procedure completed. |
| 65 | The procedure stopped, or it cannot run as written or as you asked for it. |
| 69 | No Hub serves the database. |
| 75 | Nothing started: a Node failed a check, or the digest is not the plan the Hub makes now. |
| 78 | The Hub serves without a Fleet configuration: start it with `serve --fleet`. |
| 130, 143 | A signal interrupted the command, such as Ctrl-C. The procedure goes on. |

An ordinary apply still works while a procedure runs, with one limit. While a
Node works on a stage, the Hub pushes it no second run: an apply for that
Node is not pushed and marks the Node behind, as it does during any run.
Routine work then reaches the Node by catch-up when the stage's run ends, and
attended work needs a new apply. Between stages, an apply or a catch-up runs
as usual, and the next stage waits for it as step 2 describes.

### What stops a procedure

A stopped procedure starts no further stage. Whatever stops it, the other
Nodes of the stage finish their steps first. Its result names each stage and
Node that completed, each that did not, and each whose outcome is unknown.

- **A step fails.** The rest of that Node's steps in the stage are skipped.
- **A Node goes away.** A Node that disconnects during its stage has 10
  minutes to return. Its Agent finishes the step it was running and starts no
  other until the Hub hears from it. When the Node returns in time, the Hub
  settles what it did from its report, and the Node goes on with its steps.
  Otherwise the procedure stops, and that Node's outcome is unknown. When the
  Node does return, the Hub ends its run: the steps it had not started are
  skipped, and none of them runs. `procedure status` then shows what the Node
  did. The procedure stays stopped.
- **An Agent restarts.** A restart ends the Node's run for the stage. The
  step it was running is interrupted, the steps below it are skipped, and
  the procedure stops. A step with a check tells on the next run whether its
  work was done. An interrupted action cannot: its outcome is unknown, and
  neither the Agent nor the Hub runs it again. Check the Node before you
  start again.
- **The stage cannot be sent**, as steps 1 and 2 describe.
- **A network check fails.** A step that sets `changesNetwork: true` is
  followed by the [fresh connection check](network-recovery.md#review-and-apply).
  A failed check stops the procedure and leaves the Node's network recovery
  hold in place.

The serving Hub records a procedure's progress as it goes. After a Hub
restart it first settles how the stage that was running ended, from each
Node's report, and then continues under the same approval. It sends a Node
nothing new while the outcome of what it already sent is unsettled. Time the
Hub is not serving counts toward no 10-minute wait: each wait starts again
when the Hub serves.

### Start again after a stop

Fix the cause, then plan and run the procedure again. The new run needs its
own plan and digest.

- From the start, every stage runs again. Steps whose checks hold are settled
  without running their apply. **Actions run again.**
- With `--from <stage>` on both `plan` and `run`, the run starts at the named
  stage. Use it to keep an action in an earlier stage, such as a backup, from
  repeating. The run leaves the stages before it alone: the plan, the digest,
  the checks before the start and the comparison with the folder cover only
  the named stage and the stages after it. The whole file must still be
  valid. `--from` needs no earlier run.

```sh
handspike-hub procedure plan update-service --with version=2.4.0 --from clients --fleet "$checkout"
handspike-hub procedure run update-service --with version=2.4.0 --from clients --digest "$digest"
```

## Read what happened

```sh
handspike-hub procedure status
handspike-hub procedure status update-service
```

Without a name, the command lists each procedure that has run, with the
state of its latest run: running, completed or stopped. With a name, it shows
that procedure's latest run: its input values, the stage it started from,
each stage with its Nodes, each step's
[operation status](activity.md#follow-an-attempt) on each Node, and why it
stopped. A report that arrives after the procedure stopped still updates the
statuses of the steps it settles. The command reads the Hub's database, so it
works while the Hub is not serving.

```text
update-service: stopped, started 2026-12-22T19:01:37.198Z, ended 2026-12-22T19:04:02.514Z.
Inputs: version=2.4.0
Stage backup: completed
  node-a: completed
    snapshot (action): completed, apply exited 0
Stage server: stopped
  node-a: did not complete
    install: completed, apply exited 0
    migrate (action): failed, apply exited 1. Check the script in scripts.yaml, package setup or the procedure, its inputs and the managed account’s local sudo policy.
Stage clients: not started
  node-b: not started
    install: pending
It stopped: Stage server did not succeed: action migrate failed on node-a: apply exited 1. Check the script in scripts.yaml, package setup or the procedure, its inputs and the managed account’s local sudo policy.
```

A step that an Agent's restart interrupted shows as `interrupted`. The command
exits 0 whatever the run came to, and 65 for a procedure that has not run.

Each stage's work on a Node is a run in that Node's
[activity audit log](activity.md), with the procedure and the stage named.
Step outputs are never recorded.
