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

A stage holds three fields: its name, its Nodes and its work.

- `name`.
- `on` selects the stage's Nodes: `{node: <name>}` for one Node, or
  `{tag: <name>}` for every Node that declares the tag. A stage that selects
  no Node is refused.
- `steps` lists the stage's steps in the order they run on each Node. A stage
  has at least one. Step names are unique in the stage. A stage that delivers
  a change to the Fleet configuration has `rollout` in its place, as
  [Roll out declarations in a stage](#roll-out-declarations-in-a-stage)
  describes.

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

## Roll out declarations in a stage

A stage can deliver a change to the Fleet configuration in place of running
steps. Edit the configuration first. The Hub never writes to the folder. The
stage decides when the edit reaches its Nodes: until then, every plan for
those Nodes holds the change.

Give a stage `rollout` in place of `steps`, never both. `rollout` lists the
declarations the stage delivers. This procedure updates a server, then its
clients, and the clients cannot take the new version first.

```yaml
# fleet/procedures/update-service.yaml
stages:
  - name: server
    on: {node: node-a}
    rollout:
      - use: service
  - name: clients
    on: {tag: service-client}
    rollout:
      - use: service-client
      - package: "apt:service-tools"
```

Each entry names one thing, as the plan names it on the Node
([how each declaration is named](fleet-configuration.md#know-how-each-declaration-is-named-and-waits)):

| Entry | Names |
| --- | --- |
| `use: <name>` | A [recipe use](fleet-configuration.md#use-a-recipe) and everything it places: its steps, packages, files, links, keys and jobs, with those of the uses and additions inside it. Name a use inside another with dots, such as `api.source`. |
| `step: <name>` | One step, such as `site.clone` |
| `package: <identity>` | One package: `apt:<name>`, `mise:<name>` or `brew:<kind>:<name>`, such as `apt:jq` or `brew:cask:example-app` |
| `file: <destination>` | One file, link or removal, such as `~/bin/report` |
| `key: <name>` | One shared setting, such as `site.config.editor` |
| `job: <name>` | One scheduled job, such as `report-api` |

List uses where you can. A use keeps the parts of one piece of software
together, so no part is left behind for an ordinary apply to deliver early.

A declaration that an entry names is **listed** for every Node of the stage.
A Node outside the stage is not held, even when it declares the same thing.
A procedure can mix stages that roll out declarations with stages that run
steps.

Every plan for every Node reads every procedure file, because a file it
skipped would stop holding what it lists. These rules keep the lists honest.
A plan refuses, for every Node, while a procedure file cannot be read or a
rollout stage breaks one of them, and the message names the file, the stage
and the entry. It refuses for every Node too while a Node that a rollout
stage selects does not compose, because the Hub then cannot tell what the
stage lists on it. That message names the procedure, the stage and the Node.
Nothing is planned and no hold is dropped until the file is fixed.

- A rollout stage selects at least one Node.
- An entry names something the folder declares, present or `state: absent`,
  for at least one Node of its stage. A misspelt entry would hold nothing, so
  it is refused. For the same reason, take a declaration off the list in the
  same edit that deletes it from the whole folder.
- For one Node, a declaration is listed in one stage of one procedure. A
  second listing is refused and the message names both. One stage can name a
  declaration twice, such as through a use and singly.
- A listed package does not set `autoUpdate: true`. Automatic updates let a
  Node choose its own moment to upgrade, and a listing gives that choice to
  the stage. The two cannot govern one package. Taking `autoUpdate` off a
  package is an ordinary change to the Node's update policy: apply it before
  the procedure runs, or the stage fails on that Node as work that waits for
  unlisted work.
- A rollout cannot use the procedure's inputs. A Node that was away catches
  up from the folder, where the inputs do not exist.

### What a listing holds

A plan for a Node holds every operation on a listed declaration: an install,
an update, a removal that `state: absent` declares, and a withdrawal. The
plan shows the operation as held and names the procedure and stage it waits
for:

```text
Held, not sent (2):
  write ~/service-client.conf: it waits for stage clients of procedure update-service to release it. Review it on the Hub with handspike-hub procedure plan update-service
    placed by use.service-client in tag-service-client (recipe service-client from base), at recipes.service-client.files.~/service-client.conf
  install apt service-tools at 2.4.0-1: it waits for stage clients of procedure update-service to release it. Review it on the Hub with handspike-hub procedure plan update-service
```

Work that depends on a held operation is held with it. Everything else on the
Node proceeds. The hold applies in an operator's plan and apply, in a request
from the Node's CLI and in catch-up, so no path delivers the change early.

A withdrawal is held when it takes away something a listing covers:

- What a single entry names, on a Node of the stage that stops declaring it
  while another Node of the stage still does.
- A part that a listed use placed and an edit dropped or renamed, such as a
  job whose name comes from an input. The Hub knows what the use placed from
  the stage's last release.
- Until a release covers every entry now on the stage's list, the Hub has no
  such record for some of them: before the stage's first release, and again
  once you add an entry. It then holds every withdrawal on the stage's Nodes,
  whatever it takes away, and the plan says that the stage has not released
  all it lists yet. A renamed step that a stage lists is the exception: its
  old name goes with its new one, so this rule does not hold it.

A Node that already matches a listed declaration has no operation for it, so
nothing is held.

A hold of this kind never marks a Node as behind, and never clears a Node
that is behind. A Node that missed a stage stays behind until the folder's
text for it is one the stage released and the Node matches that text,
whatever else is held on it. When an apply has nothing left but work that
waits for a stage, it exits 0 and says so.

### What a stage releases

When a procedure run sends a rollout stage, the stage **releases** its listed
declarations: for each one, the exact text each of its Nodes composes at that
moment, or that the Node no longer declares it. The release also records
what each listed use places. The Hub records the release before it sends
anything, and keeps it after the procedure ends, whether it completed or
stopped.

From then on, an operation that brings a Node of the stage to a released
declaration is not held:

- A Node that was away takes it through catch-up.
- A Node that drifted is repaired by an ordinary apply or catch-up.
- A Node added to the stage's selection later takes it too, when it composes
  the same text as a Node the release recorded. A Node that composes a
  different text, such as one with its own value for a variable, is held
  until the procedure runs again.

Any other edit to a listed declaration is held again, including an edit back
to an earlier text, and needs another procedure run. A later release of a
declaration replaces the earlier one. Before a stage has released a
declaration for the first time, every operation on it is held, the repair of
drift included: run the procedure once after you list something that Nodes
already have.

Releases belong to the procedure and stage by name. Renaming either starts
again with nothing released. Taking a declaration off every list ends its
holds, and the next plan treats it like any other declaration.

### How a rollout stage runs

The plan shows, for each Node of a rollout stage, the listed declarations as
the Node composes them and the changes they would make as of the Node's
latest report. For a Node that has not reported, the plan shows the
declarations and warns that it cannot preview their changes. The digest
binds each listed declaration as each Node composes it, and each part that
the stage's last release recorded and the Node no longer declares. An edit
to a listed declaration after the approval stops the procedure before its
next stage, as an edit to a step does. A change in what a Node reports does
not.

A rollout stage follows the numbered sequence under [Run it](#run-it). At
step 3 the Hub releases the stage's declarations, plans each Node again from
what the Node reports then, and sends every Node its part at the same time.
The release comes after the comparison with the folder and after any wait,
so a stage that stops before it is sent releases nothing.

A Node's part carries only operations on the stage's listed declarations.
Nothing else that is pending on the Node rides along. One read is the
exception: a listed step that takes an output from an unlisted step gets it
as usual, through that step's check. The check never changes the Node, and
the unlisted step's apply and down never run in the stage.

When an earlier stage of the procedure selects the Node, including one that
`--from` skipped, that stage may have undone a listed step since the Node
last reported, so the part carries every listed step of the Node: each
step's check runs first, and its apply runs only when the check does not
hold.

The stage succeeds on a Node when the Node then matches every listed
declaration: each operation of its part completed, and no listed declaration
is still held or could not be applied. A Node with a listed declaration that
is held or cannot be applied fails the stage, even when the Hub sent it
nothing. One case of this is a listed declaration that waits for unlisted
work that is not settled. The plan warns when it sees this coming: apply the
Node first. A shared setting whose declaration leaves the Node's own value
in place counts as matching.

The one approval covers what an ordinary apply would ask for separately on
these declarations: a job change, a job for another account that needs
`--approve-jobs`, and a network change, each of which the plan marks. The
connection checks still follow each network change. Sudo works as it does
for steps: no password, and the plan warns. A package or step that changes
the network on a Node that needs the operator's identity file is refused in
the plan.

A rollout stage that is not the last one needs all its Nodes, as a stage
with steps does, and the same rules stop the procedure.

For a stage that lists a package, a Node also counts as not Ready until it
has captured its packages as the folder now declares them, which its
check-ins do after an edit to them. The start does not check this. A stage
that is not the last one waits for the capture before it releases anything,
within the 10 minutes of step 2, and the last stage leaves the Node behind.

**The last stage can finish without a Node** when it is a rollout stage. The
start does not require its Nodes to be Ready, and the stage does not wait for
them. A Node that is not Ready, or is busy with another run, is recorded as
behind and takes the released declarations through catch-up, with no other
command. A Node that goes away during the stage has the usual 10 minutes,
and is then left to catch up too. A machine the stage selects that is not
paired yet cannot be recorded as behind: the stage skips it and names it,
and it takes the released declarations with its first apply as a Node. The
procedure ends as complete and names each Node that still has to catch up.
An operation that fails on a Node still stops the procedure.

Catch-up delivers routine work only. A released change that is attended on
its Node, such as a job change or a network change, waits there for an
operator's `handspike-hub node apply`, as it does after any apply the Node
missed.

## Review the plan

Run the plan on the Hub. Give each input with `--with`.

```sh
handspike-hub procedure plan update-service --with version=2.4.0 --fleet "$checkout"
```

The plan pushes nothing and records nothing. It shows, for every stage in
order, the Nodes the stage selects and each step it would run there. It marks
each action. It marks each step that sets `changesNetwork: true` and names
the connection checks that follow it, because this plan is the only review
that change gets. For a rollout stage it shows each Node's listed
declarations and the changes they would make, as
[How a rollout stage runs](#how-a-rollout-stage-runs) describes. It shows the
input values. It ends with a digest. For the
first procedure above, on a fleet where `node-b` has the tag `service-client`, it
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

A rollout stage shows each listed declaration in brief, and then its change,
`no change` when the Node matches, or `not previewed`. The JSON holds the
whole declaration, with a file's content as its SHA-256. A sensitive value is
redacted in both. In a fleet where the use `service-client` places a file and
a job, and `node-b` has only the job, the second stage of
[the rollout example](#roll-out-declarations-in-a-stage) reads like this:

```text
Stage clients:
  node-b
    file ~/service-client.conf (content 7f2497b516a5): write ~/service-client.conf
    job service-report (/usr/local/bin/service-client report): no change
    package apt:service-tools (version 2.4.0-1): install apt service-tools at 2.4.0-1
```

The plan refuses a procedure it cannot run as written, and changes nothing:
an input the procedure does not declare, a declared input with no value, a
stage that selects no Node, an unknown field, a reference to a step that is
not above it in the same stage, a `--from` stage the procedure does not
have, or a stage that runs steps with more steps or more text than one run
carries. The plan does not measure a rollout stage: one too large for one run
stops the procedure when the Hub sends it, and the reason says so. The plan
also refuses a step that sets `changesNetwork: true` on a Node whose connection check needs the operator's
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
the Nodes each stage it covers selects, each of their steps as the Node
will receive it, with its inputs filled in, each listed declaration of a
rollout stage as each of its Nodes composes it, and each part that the
stage's last release recorded and the Node no longer declares. When any of
those differs from the plan you reviewed, the run is refused and you review a
new plan. A change in a Node's observed
state does not change the digest.

Before anything runs, the Hub checks every Node of every stage the run
covers. If any check fails, the run does not start and nothing changes.

- The Node is [Ready](glossary.md), and its Agent can run a procedure's
  steps. The Nodes of a last stage that rolls out declarations are exempt:
  [that stage can finish without them](#how-a-rollout-stage-runs).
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
   another Node is enough. When the procedure has a rollout stage, the Hub
   also reads every procedure file and composes every Node that a rollout
   stage of any procedure selects, so an error in one of those stops it too.
   Other edits to the Fleet configuration do not affect it, with one
   exception. With `--from`, the digest covers only the named stage and the
   stages after it, so an edit to a skipped stage's selector does not stop the
   procedure, and it can change which listed steps are checked again.
2. The Hub waits until every Node of the stage is Ready and has no other run
   in progress, such as an apply or a catch-up. It waits at most 10 minutes.
   If a Node of the stage has a network recovery hold, or one of its steps
   or listed declarations now needs the operator's identity file, the Hub
   does not wait. In each of these cases the procedure stops and the stage
   reaches none of its Nodes.
3. The Hub sends the stage's work to all of the stage's Nodes at the same
   time. For a stage with steps, each Node works through its steps in order.
   For a rollout stage, each Node gets its part of the listed declarations.
4. A stage with steps succeeds when every step on every Node completed, or
   was settled by its check. A rollout stage succeeds when every Node matches
   every listed declaration. Only then does the next stage start. A last
   rollout stage has [its own rule](#how-a-rollout-stage-runs) for a Node
   that is away.

The command follows the run and prints each stage as it ends. When the last
stage finished without a Node, the last line names it, as `Still to catch up:
node-c.` Interrupting the command leaves the procedure running. It exits 0
when the procedure completes and with a failure status when it stops.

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
  Otherwise the procedure stops, and that Node's outcome is unknown. A
  [last rollout stage](#how-a-rollout-stage-runs) is the exception: it leaves
  the Node to catch up, and the procedure does not stop for it. When the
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
each stage with its Nodes, the
[operation status](activity.md#follow-an-attempt) of each step or listed
declaration on each Node, the Nodes that still have to catch up, and why it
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

A rollout stage shows each listed declaration in place of a step. One that the
stage could not bring about shows as `held`, with the reason. A Node the last
stage finished without shows as `still has to catch up`, and as `caught up`
once the folder's text for it is one the stage released and the Node matches
that text:

```text
Stage clients: completed
  node-b: completed
    file ~/service-client.conf: completed, wrote 15 bytes
    job service-report: completed, already holds
    package apt:service-tools: completed, ran apt-get install --no-remove service-tools=2.4.0-1
  node-c: still has to catch up
    file ~/service-client.conf: pending
    job service-report: pending
    package apt:service-tools: pending
Still to catch up: node-c.
```

A step that an Agent's restart interrupted shows as `interrupted`. The command
exits 0 whatever the run came to, and 65 for a procedure that has not run.

Each stage's work on a Node is a run in that Node's
[activity audit log](activity.md), with the procedure and the stage named.
Step outputs are never recorded.
