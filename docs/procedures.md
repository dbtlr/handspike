# Run ordered work across Nodes

A procedure runs work on several Nodes in an order the fleet chooses, such as
backing up a server, updating it, and then updating its clients. Each stage
starts only after the stage before it has succeeded on every one of its Nodes.
An operator starts a procedure on the Hub. Nothing starts one automatically,
and a Node's CLI cannot. When a step fails, a procedure can
[roll back](#roll-back) what it changed.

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

A procedure holds three fields:

- `inputs` lists the names of the values the operator supplies at each start.
  A name uses only ASCII letters, digits, `-` and `_`, and appears once. Omit
  the field when the procedure takes none.
- `onFailure` says what a failed step does: `rollback` or `stop`.
  [Choose what a failed step does](#choose-what-a-failed-step-does) gives its
  default.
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
`outputs`, `check`, `apply`, `down`, `elevation`, `checkAs`,
`passwordlessSudo`, `changesNetwork`, `checkTimeoutSeconds` and
`changeTimeoutSeconds`. It runs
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
- **A step has no `state` and no `needsFacts`.** Planning refuses each. A
  Node's check-ins collect the facts its own configuration needs, and a
  procedure's steps are not part of it. Test what a step needs in its check
  or at the top of its apply.
- **A `down` takes the step's work back when the procedure rolls back.** It
  never runs for any other reason: a procedure's step cannot be declared
  absent. [Roll back](#roll-back) describes it.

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
  unlisted work. On a Node with an automatic apt upgrade, declaring, changing
  or withdrawing any apt package can change that policy too. The policy also
  changes once after you update to the release that protects declared apt
  packages. Any stage with package work then waits for the same apply.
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

An apt package can also change as a dependency of another package. While a
listed package that the Node declares waits for its stage, Handspike refuses any other apt install,
upgrade or removal that would install or move it, as
[apt items](packages.md#apt-items) describes. The refusal comes when the change
runs, because the plan does not show what else apt would install or move.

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

A Node that already matches a listed file or link has no operation to hold. The
one operation it can have starts or ends the
[drift check](files-and-links.md#files-that-already-match) of a file or link
that is already as declared. It changes nothing on the Node, so an apply sends
it whether or not the stage has released the declaration, and the stage itself
leaves it out. This exemption covers only files and links. A listed settings key
or package that matches but has no drift check gets an operation that the stage
holds, like any other change.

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
latest report. When something holds a change as of that report, the plan
shows the change all the same, says that it is held, and says why. For a Node
that has not reported, the plan shows the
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
hold. The plan shows each of these steps as one the stage checks, even when
the Node last reported it as settled.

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
`--approve-jobs`, and a network change. The plan marks each of these, also
when it is held or the Hub cannot preview the Node's changes. The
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

To find a mistake in a procedure's file before the Hub has its Nodes,
[check the folder](fleet-configuration.md#check-a-folder-before-you-plan).

Run the plan on the Hub. Give each input with `--with`.

```sh
handspike-hub procedure plan update-service --with version=2.4.0 --fleet "$checkout"
```

The plan pushes nothing and records nothing. It says what a failed step
does: `rollback` or `stop`. It shows, for every stage in order, the Nodes the
stage selects and each step it would run there. It marks each action and
each step that declares a down. It marks each step that sets
`changesNetwork: true` and names the connection checks that follow it,
because this plan is the only review that change gets. For a rollout stage it shows each Node's listed
declarations and the changes they would make, as
[How a rollout stage runs](#how-a-rollout-stage-runs) describes. It shows the
input values. It ends with a digest. For the
first procedure above, on a fleet where `node-b` has the tag `service-client`, it
prints this:

```text
update-service: 3 stage(s), from backup.
Inputs: version=2.4.0
On failure: stop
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
Digest: 5b02595d57090fe83d7291885b8c397f5191ae463fed42680b7e412f125147f8
```

The same plan goes to stdout as JSON, with each step's Bash and the digest under
`digest`.

A rollout stage shows each listed declaration in brief, and then one of
these:

- its change;
- `no change`, only when the Node matches;
- `not planned`, when the Hub has no change it can make and cannot count the
  Node as matching, such as for a file whose path holds a folder or whose
  source is not UTF-8 text;
- `not previewed`, when the Hub cannot plan for the Node. Here `not declared`
  marks a part that this Node does not declare, and that another Node of the
  stage declares or the stage's last release recorded. It shows whether or not
  the Node has the part.

A `held` line under a change, or under `not planned`, says why the change
waits. The JSON holds the
whole declaration, with a file's content as its SHA-256, and the reason under
`held`. A sensitive value is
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

Between the edit that declares the package and the next check-in of `node-b`,
the package reads like this:

```text
    package apt:service-tools (version 2.4.0-1): install apt service-tools at 2.4.0-1
      held: the Agent has not captured its packages as the folder now declares them. Plan again after its next check-in
```

The digest is the same before and after that check-in. It binds the text of
each declaration, which fixes the account of a job and an explicit
`changesNetwork`. The built-in list of network packages comes with the Hub and
is not in the digest. Neither is what the Node reports. The digest of a plan
that shows a held change therefore approves that change: the stage sends it if
nothing holds it by then and the Node still needs it. While the change is
held, the stage cannot succeed on that Node. Only an edit to the folder ends
some holds, and that edit changes the digest. The approval also covers a
declaration shown as `no change`, which carries no mark: if the Node drifts
before the stage runs, the stage sends it.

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
[redaction](activity.md#read-what-a-run-changed) can miss others. A hidden value
shows as a marker with the start of its SHA-256 hash, so a short or guessable
value, such as a PIN, can be recovered from the marker. The Hub
keeps the values as given, encrypted in [its store](hub-store.md), to
continue after a restart and to fill the downs of a
[rollback](#roll-back). It keeps the values of an attempt's latest run until
the attempt is rolled back or a run starts a new attempt.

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
- A listed declaration that is held, with the reason.
- A Node that the run's start would refuse, as the next section describes.
- A step that declares a `down` in a stage before a rollout stage, as
  [Rollout stages are not rolled back](#rollout-stages-are-not-rolled-back)
  describes.

When the run would continue an attempt, the plan also lists each step that
earlier runs left [in place](#what-a-rollback-covers), by stage and Node,
with the down a rollback would run for it. It marks each of those downs
whose step has an unknown outcome. It names each step that a rollback would
leave in place, without that mark. It warns
when the input values differ from those of the run before, because a
rollback fills every down with the values of the latest run.

## Run it

Start the run with the digest of the plan you reviewed. The Hub must be
serving, and it plans from the checkout that `serve --fleet` was started with.

```sh
handspike-hub procedure run update-service --with version=2.4.0 --digest "$digest"
```

The digest is the approval, and it is the only one a procedure asks for. It
covers every stage of the run, including each step that sets
`changesNetwork: true`. It
binds the procedure's name, the input values, what a failed step does, the
stage the run starts from,
the Nodes each stage it covers selects, each of their steps as the Node
will receive it, with its inputs filled in and its down, each step that
earlier runs of the attempt left in place, with the down a rollback would
run for it and whether its outcome is unknown, the run or rollback that the
procedure did last, each listed declaration of a
rollout stage as each of its Nodes composes it, and each part that the
stage's last release recorded and the Node no longer declares. When any of
those differs from the plan you reviewed, the run is refused and you review a
new plan. A digest therefore starts one run: after any run or rollback of the
procedure, plan again. A change in a Node's observed
state does not change the digest.

Before anything runs, the Hub checks every Node of every stage the run
covers. When a failed step would roll back, it also checks every Node that a
rollback would send a down to for work that earlier runs of the attempt left
in place. If any check fails, the run does not start and nothing changes.

- No run or rollback of the same procedure is still going, on whatever
  Nodes. An attempt has one run or one rollback at a time.
- The Node is [Ready](glossary.md), and its Agent can run a procedure's
  steps. The Nodes of a last stage that rolls out declarations are exempt:
  [that stage can finish without them](#how-a-rollout-stage-runs).
- The Node has no
  [network recovery hold](network-recovery.md#recover-a-failed-check).
- The Node is in no other procedure run or rollback that is still going. Two
  procedures can run at the same time when they share no Node.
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
   exception. With `--from`, the digest covers the named stage and the
   stages after it, and each step that earlier runs left in place in a
   skipped stage, with its down. An edit to a skipped stage's selector binds
   nothing, so it does not stop the procedure, and it can change which listed
   steps are checked again.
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
| 65 | The procedure stopped, whether or not it rolled back, or it cannot run as written or as you asked for it. |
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

A stopped procedure starts no further stage. The other Nodes of the stage
finish their steps first, unless a change of pairing or a failure of the Hub
itself stops it. Its result names each stage and
Node that completed, each that did not, and each whose outcome is unknown.
A failed step can then start a rollback, as
[When a failed step rolls back](#when-a-failed-step-rolls-back) describes. No
other stop does.

- **A step fails.** The rest of that Node's steps in the stage are skipped.
  A step that reaches its time limit fails once it has stopped.
- **A step may still run past its limit.** Its outcome is unknown when
  Handspike [cannot stop everything it started](fleet-configuration.md#what-happens-at-the-limit),
  as when a step with `elevation: sudo` runs a slow command through sudo. The
  steps below it are skipped, and no rollback starts. Check the Node before
  you start again. The Hub starts no catch-up for the Node until you apply, or
  until a later run or rollback of this procedure has ended there.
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
- **A Node is paired again or revoked.** The procedure stops at once, before it
  sends anything more to any Node, and no rollback starts. Each other Node of
  the stage finishes the step at work and skips the rest, also when it was away
  and returns later. When the stage is a last rollout stage that has released
  its declarations, the other Nodes that had not finished it are left to
  [catch up](#how-a-rollout-stage-runs). The Node itself is not. Before you start
  again, say [whether the Node is the same machine](#when-a-node-was-paired-again-since).
- **The stage cannot be sent**, as steps 1 and 2 describe. A stage is not sent
  to a Node where another run has left an outcome unknown since the approval.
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
own plan and digest. It continues the [attempt](#what-a-rollback-covers), so
a later rollback still covers what the runs before it left in place. To take
the work back instead, [roll back by command](#roll-back-by-command).

- From the start, every stage runs again. Steps whose checks hold are settled
  without running their apply. **Actions run again.**
- With `--from <stage>` on both `plan` and `run`, the run starts at the named
  stage. Use it to keep an action in an earlier stage, such as a backup, from
  repeating. The run leaves the stages before it alone: the plan, the digest,
  the checks before the start and the comparison with the folder cover only
  the named stage and the stages after it. The whole file must still be
  valid. `--from` needs no earlier run. A rollback is the exception: it
  reaches the steps that earlier runs left in place in the skipped stages.
  The plan, the digest and the comparison with the folder cover those steps
  and their downs, and the checks before the start cover their Nodes.

```sh
handspike-hub procedure plan update-service --with version=2.4.0 --from clients --fleet "$checkout"
handspike-hub procedure run update-service --with version=2.4.0 --from clients --digest "$digest"
```

### When a Node was paired again since

A Node can be [paired again or revoked](pairing.md#what-a-new-pairing-or-a-revocation-sets-aside)
after an attempt worked on it. The Hub cannot tell whether the machine is the
same, with new credentials, or a new one under the same name. On a new machine,
a down could remove something the procedure never made, and `--from` could skip
a stage the machine never had. So neither a run that continues the attempt nor
a rollback of it starts until you say which it is.

The plan names each such Node under `Warnings`. Check the machine, then give
`--machine` once for each Node, both to the plan and to the start:

```sh
handspike-hub procedure plan update-service --rollback --machine node-a=same --fleet "$checkout"
handspike-hub procedure rollback update-service --machine node-a=same --digest "$digest"
```

- **`node-a=same`**: it is still the same machine. What the attempt did there is
  in place, and a rollback takes it back.
- **`node-a=new`**: it is another machine, it was set up afresh, or it is gone.
  What the attempt did there is not on it. A rollback names that work and leaves
  it alone, and takes back the rest. A run starts with nothing in place there.
  With `--from`, the plan names the stages that the run leaves out, because the
  new machine may never have had them.

The digest binds each answer and the pairing it is about. Once a run or a
rollback has started with it, the Hub keeps the answer with the attempt, and
asks again only after another change of pairing.
A Node that the run or the rollback has no work for needs no answer. Neither does
a run that starts a new attempt.

## Roll back

A step can declare a `down`, which takes the step's work back. A rollback
runs the downs of the steps that a procedure applied, in reverse order. A
failed step starts a rollback when the procedure asks for one, and
`handspike-hub procedure rollback` starts one when you ask for it.

### Give a step a down

```yaml
# fleet/procedures/update-service.yaml
inputs: [version, previous]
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
        inputs: {VERSION: "${version}", PREVIOUS: "${previous}"}
        check: |
          current=$(/usr/local/bin/service --version) || exit 3
          test "$current" = "$VERSION" || exit 2
        apply: '/usr/local/bin/service-install "$VERSION"'
        down: '/usr/local/bin/service-install "$PREVIOUS"'
      - name: migrate
        inputs: {BACKUP: "${backups}/before-${version}.tar"}
        apply: /usr/local/bin/service migrate
        down: '/usr/local/bin/service-restore "$BACKUP"'
```

A down is Bash, as an apply is. It runs as the step's apply runs: as the same
account, with the same elevation, from the home folder and within
`changeTimeoutSeconds`, with [the same end at that limit](fleet-configuration.md#what-happens-at-the-limit).
`changesNetwork: true` on a step marks its down as
well as its apply. A step with or without a check can declare a down, and a
step without one is left as it is when the procedure rolls back.

A down gets these values, and nothing else from the run that applied the
step:

- **The step's environment inputs**, with each `${name}` filled in as the plan
  of the rollback shows it.
- **The step's own outputs, when the step has a check.** The check runs just
  before the down. Each declared output that the check writes reaches the
  down under the output's name, as it does for
  [the down of an absent step](fleet-configuration.md#pass-a-result-to-another-step),
  and the same rules for those names apply. An output that the check did not
  write is not set.
- **An output of a step above, when an input takes one.** The rollback runs
  that step's check again to read the output, after it has read what that
  check takes from the steps above it in the same way. A check never changes
  the Node. When one of those checks exits with anything but 0, 1 or 2, or
  does not write the output, the down fails without running. Nothing can read
  an action's output a second time. So planning refuses a step with a `down`
  when one of its inputs takes an output from an action, or from a step
  whose own inputs lead back to an action's output.

Nothing is kept for a down. The Agent keeps no output after a stage's run,
and the Hub never holds one. When the down needs a value that only the apply
learned, such as an id that a service returned, have the apply write it to a
file that the down reads:

```yaml
- name: window
  apply: '/usr/local/bin/monitor open service > "$HOME/service-window"'
  down: '/usr/local/bin/monitor close "$(cat "$HOME/service-window")"'
```

A down runs in one of two ways:

- **For a step with a check**, the check runs first. When it exits 0, 1 or 2,
  the down runs. Any other exit fails the down without running it. After the
  down exits 0, the check runs again and must exit 1 or 2: a step that still
  holds was not rolled back.
- **For an action**, the down runs alone and succeeds when it exits 0.

Write a down that is safe to run after an apply that failed part way, because
a rollback runs the down of a failed step whose apply started.

### Back up and restore a service that migrates its own data

Many servers migrate their data when a new version starts, so the update and
the migration are one step. When that step fails, the old version can refuse
the data the new one left, even when only some of the migrations ran.
Reinstalling the old version is then not enough. The
[Mimir update](../packages/test-rig/fixtures/mimir-update/fleet/procedures/update-mimir.yaml)
is a tested example that updates a server and then its clients. Its
[rig proof](../packages/test-rig/README.md#prove-the-mimir-update-across-three-nodes)
fails a real migration. It follows these rules:

- **Restore the data and the version together,** in the down of the step that
  starts the new version. Read the whole copy before the down removes
  anything.
- **Copy the data after the service stops,** in a step of the same stage. No
  write is then lost between the copy and the update. Give that step the down
  that starts the service again.
- **Copy everything the clients depend on.** A service's own export can leave
  things out. An export from Mimir holds no client pairing, so the example
  copies the server's whole data volume.
- **Give the backup a check only if it can tell which data the copy holds.**
  Without a check, a rerun after a stop copies the half-migrated data over the
  good copy. With a check that only looks for a file, an old copy passes for
  the current data. The example copies again while the server answers with
  another version, and keeps the copy while the server does not answer.
- **Mark the copy before the new version starts,** and take the mark away only
  when the service itself says that it did not start. From the start on, the
  new version can write data that the copy does not hold, and a command that
  gave up waiting does not prove otherwise. The example looks for the line that
  Mimir logs when a migration fails. The example's backup check fails
  on a marked copy when the server is down, and the down refuses to restore
  one. The down has to refuse too: a rollback covers the whole attempt, so a
  step that fails in a rerun also runs the downs of earlier runs.
- **Retire a copy before the old version starts again** on the data it
  restored, for the same reason. The example renames it.
- **Mark a restore that has not finished.** The old data is gone from its
  start, and a server can start on an empty folder and answer. No step of the
  example starts a server until the restore has ended, whatever version it is
  for.
- **Check that the copy belongs to the update the down takes back.** The down
  gets the fleet variables as they are when it runs. The example's down
  refuses a copy when the server's own settings name another update.
- **Exit 1, not 3, when the service does not answer.** That is the state a
  failed update leaves, and a down runs only after its check exits 0, 1 or 2.
- **Name the new version in a fleet variable** when a rollout stage delivers
  the clients. A rollout cannot use the procedure's inputs, and one variable
  keeps the server and its clients on one version.

A rollback by command after the update has succeeded would discard what the
service wrote since, so the example's down refuses it until an operator removes
the mark, `~/mimir/backups/before-<version>/started`, on the server. Leave the
version variable at the version you are taking back until the rollback has
finished. The clients stay on the new version, which an old server can refuse,
as Mimir's does.

### Choose what a failed step does

`onFailure` in the procedure file takes `rollback` or `stop`:

```yaml
# fleet/procedures/update-service.yaml
onFailure: stop
```

Without the field, a procedure rolls back when at least one of its steps
declares a `down`, and stops otherwise. `--on-failure rollback` or
`--on-failure stop` chooses for one run. Give it to both `procedure plan` and
`procedure run`, because the digest binds the choice.

### What a rollback covers

A rollback covers an **attempt**, not one run. An attempt is every run of a
procedure, with every rollback of those runs, from a first start until the
procedure completes or is rolled back. A run continues the attempt when it
starts after a run that stopped or after a rollback that stopped, whether it
starts from the first stage or with `--from`. A run starts a new attempt when
it starts after a rollback that completed, or after a run that completed with
no rollback since.

A step's work is **in place** on a Node when a run of the attempt started the
step's apply there and no down of that step has completed since. An apply
that failed counts, and so does one whose outcome is unknown. When a later
run finds that such a step's check holds, the step is in place and its
outcome is known. A step that
each run settled by its check is not in place, because the attempt did not
make it so. Neither is a step whose check failed before its apply.

A rollback runs the down of every step that is in place, on every Node, once.
It reaches the stages that a `--from` run skipped, and a Node that a stage no
longer selects. It runs the downs that the procedure file declares when the
rollback is approved, because the Hub keeps no step's Bash. It fills each
`${name}` with the input values of the attempt's latest run.

A rollback leaves these in place and names each one:

- A step that declares no `down`.
- A step that the procedure file no longer declares under the same stage and
  name.
- A step on a Node that the Fleet configuration no longer declares.
- A step from before the Node became
  [a new machine](#when-a-node-was-paired-again-since).
- What a rollout stage released, as
  [Rollout stages are not rolled back](#rollout-stages-are-not-rolled-back)
  describes.

### When a failed step rolls back

A procedure rolls back without another command in one case: its failure
choice is `rollback`, a step failed in a stage that runs steps, and the Hub
knows how every step of that stage ended on every one of its Nodes. A step
fails when its check fails, when its apply fails, or when its check does not
hold after its apply. The other Nodes of the stage finish their steps first.

Every other stop leaves the work in place and waits for you:

- The failure choice is `stop`.
- A stage could not be sent.
- A Node went away, an Agent's restart interrupted a step, or a step may still
  run past its time limit, so an outcome in the stage is unknown.
- A network check failed.
- A rollout stage did not succeed.

After one of these, check the Nodes, and then start the procedure again or
[roll back by command](#roll-back-by-command).

A rollback runs in this order:

1. The stages roll back in reverse order, from the last stage of the
   procedure that has work in place to the first. After a rerun, that can be
   a stage after the one that failed. A stage with nothing in place is passed
   over, and so is a rollout stage.
2. Before each stage, the Hub reads the folder again, as it does before a
   stage of a run. If anything that the digest binds has changed since the
   approval, the rollback stops before that stage and says what changed.
3. The Hub waits until every Node with work in place in the stage is Ready
   and has no other run in progress. It waits at most 10 minutes. Then it
   sends those Nodes their downs at the same time. On each Node the downs run
   in the reverse of the order written. A failed step whose apply started is
   in place, so its own down runs before the downs of the steps above it.
4. A stage is rolled back when every down completed on every Node. Only then
   does the stage before it roll back.

The approval of the run covers this rollback. The digest binds the failure
choice, each step's down with the checks that run for it, and each step that
earlier runs of the attempt left in place. It covers each down of a step that sets `changesNetwork: true`, and
the connection checks follow that down as they follow an apply.

`procedure run` prints each stage as it is rolled back, and exits 65: the
procedure stopped. When the rollback itself stops, the last line reads
`update-service stopped, and its rollback stopped.` with the reason, and the
stages the rollback did not reach show as `not started`.

```text
Stage server: stopped
  node-a: did not complete
    install: completed, apply exited 0
    migrate (action): failed, apply exited 1. Check the script in scripts.yaml, package setup or the procedure, its inputs and the managed account’s local sudo policy.
Rolling back.
Stage server: rolled back
  node-a: rolled back
    migrate (action): rolled back, down exited 0
    install: rolled back, down exited 0
Stage backup: left in place
  node-a: left in place
    snapshot (action): left in place, it declares no down
update-service stopped and was rolled back.
```

### Roll back by command

Plan the rollback on the Hub, then start it with the digest of the plan you
reviewed.

```sh
handspike-hub procedure plan update-service --rollback --fleet "$checkout"
handspike-hub procedure rollback update-service --digest "$digest"
```

The command rolls back the procedure's latest attempt, whether its last run
stopped or completed, until a run starts a new attempt. It takes no `--with`,
`--from` or `--on-failure`. The Hub must be serving.

The plan pushes nothing and records nothing. It says when the attempt's
latest run ended and how. Then it shows the stages in the order they would
roll back, each Node with work in place, and each down with its inputs
filled in. It marks each down that changes the network. It names what the
rollback would leave in place, and it ends with a digest.

```text
update-service: rollback of the attempt that stopped 2026-12-22T19:04:02.514Z.
Inputs: version=2.4.0, previous=2.3.1
Stage server:
  node-a
    run the down of migrate (user) [outcome unknown: its apply may not have run]
      BACKUP=/srv/backups/before-2.4.0.tar
    run the down of install (user, check as user)
      VERSION=2.4.0
      PREVIOUS=2.3.1
Left in place:
  Stage backup, node-a: snapshot declares no down.
Digest: 5d0c1f0e6c1b7d6a8b1b5a8f3f6f1f2f0a4d0a6c7b8e9f001122334455667788
```

A step whose outcome is unknown is marked, as `migrate` is here. Its apply
may have done all of its work, part of it or none, and its down runs all the
same. A down that an earlier rollback may already have run is marked
`[outcome unknown: its down may have run already]`. Check the Node before you
approve.

The plan warns about these, and you may still go ahead:

- A Node that the start would refuse.
- A down with `elevation: sudo` or `elevation: root` on a Node whose sudo
  rules are not known to allow it without a password, as for a step.
- The attempt's latest run completed. The plan cannot show what has changed
  on the Nodes since.
- A Node that was paired again or revoked since. The start is refused until you
  [say whether it is the same machine](#when-a-node-was-paired-again-since).

The plan refuses a rollback it cannot run, and changes nothing:

- a procedure that has never run, or whose file cannot be read;
- an attempt that was rolled back already;
- an attempt with no step in place that declares a down;
- the downs of one stage for one Node that are more than one run carries;
- a run or a rollback of the procedure that is still going;
- a procedure with inputs whose values the [Hub's store](hub-store.md) no
  longer holds;
- a down that changes the network on a Node whose connection check needs the
  operator's [administrator identity file](network-recovery.md#review-and-apply),
  as for a step;
- a down whose step takes an input that the attempt's latest run gave no
  value for, such as an input the procedure gained since.

The rollback goes to the Nodes that hold work in place, whatever each stage
selects now. Its plan does not refuse a stage that no longer selects a Node,
and it fills each down with the variables its Node composes now.

The digest binds the procedure's name, the input values, and each down as its
Node will receive it, with the checks that run for it: its step's check and
the check of each step it reads an output from. It binds whether each down's
outcome is unknown. It also binds the run or rollback that the procedure did
last, so a plan is good for one start: after any run or rollback of the
procedure, review a new plan. Before anything runs, the Hub checks every Node it
would send a down to, as it does [before a run](#run-it): the Node is Ready,
has no network recovery hold, is in no other procedure run or rollback that is
still going, and has reported what earlier runs sent it. A Node whose steps
all stay in place is not checked. If a check fails, nothing starts.

The rollback then runs in [the order above](#when-a-failed-step-rolls-back),
from the last stage of the procedure that has work in place. The command
follows it and prints each stage as it ends, in the form a rollback after a
failed step prints. Its last line is `update-service was rolled back.`, or
`The rollback of update-service stopped.` with the reason. Interrupting the
command leaves the rollback running.

| Exit | What happened |
| --- | --- |
| 0 | The attempt was rolled back. |
| 65 | The rollback stopped, or it cannot run as written or as you asked for it. |
| 69 | No Hub serves the database. |
| 75 | Nothing started: a Node failed a check, or the digest is not the plan the Hub makes now. |
| 78 | The Hub serves without a Fleet configuration: start it with `serve --fleet`. |
| 130, 143 | A signal interrupted the command, such as Ctrl-C. The rollback goes on. |

### What stops a rollback

A stopped rollback rolls back no further stage. Whatever stops it, the other
Nodes of the stage finish their downs first. Its result names each step that
was rolled back, each that is still in place, and each down whose outcome is
unknown.

- **A down fails.** The rest of that Node's downs in the stage are skipped.
- **A down's outcome is unknown.** An Agent's restart interrupted it, it may
  still run past its time limit, or its Node went away and did not return
  within 10 minutes. Neither the Agent nor
  the Hub runs it again without a new approval.
- **A stage's downs cannot be sent.** A Node is not Ready and free of other
  runs within 10 minutes, a Node has a network recovery hold, or a down now
  needs the operator's identity file.
- **The folder changed** since the approval, in something that the digest
  binds.
- **A network check fails** after a down that changes the network. The Node
  keeps its network recovery hold.
- **The Hub's store no longer holds the input values.**

After a Hub restart, the Hub settles the downs it already sent and then
continues under the same approval, as it does for a stage.

A report that arrives after the rollback stopped still settles the downs it
names. When such reports leave no step in place that declares a down, the
rollback is complete and the attempt ends, with no other command.

To finish a stopped rollback, fix the cause, plan the rollback again and run
it. The new rollback covers what is still in place. A down that completed
does not run again. A down whose outcome is unknown is marked in the plan,
and it runs again when you approve that plan.

You can also start the procedure again in place of finishing the rollback.
That run continues the attempt, and a later rollback covers whatever is in
place then.

### Rollout stages are not rolled back

A rollback passes over a rollout stage. What the stage released stays
released, its Nodes keep the declarations, and a Node that was away still
catches up to them. The Hub never writes to the Fleet configuration, so it
has no earlier text to put back. The result names each rollout stage that
released as delivered and not rolled back, and says to restore the earlier
text in the folder and run the procedure again.

To take a released change back, restore the earlier text in the folder and
run the procedure again. That edit is held like any other edit to a listed
declaration until its stage releases it.

A down in a stage before a rollout stage still runs. The plan warns when a
procedure has one, for two reasons. After the rollback, the Nodes hold the
released declarations beside whatever the downs restored, such as old data
under new software. And when a down changes something that a released
declaration manages, the Node's next check-in reports it as drift, and its
next apply or catch-up repairs it back.

### After a rollback

A rollback that completes ends the attempt, and `procedure status` shows the
procedure as rolled back. The next run starts a new attempt from nothing in
place. The steps that a rollback left in place stay as they are, and no later
rollback covers them.

## Read what happened

```sh
handspike-hub procedure status
handspike-hub procedure status update-service
```

Without a name, the command lists each procedure that has run, with the
state of its latest run: running, completed or stopped. When a rollback
is the latest thing the procedure did, with no run started since, the list
shows that in its place: rolling back, rolled back, or the rollback stopped. With a name, it shows
that procedure's latest run: its input values, the stage it started from,
each stage with its Nodes, the
[operation status](activity.md#follow-an-attempt) of each step or listed
declaration on each Node, the Nodes that still have to catch up, and why it
stopped. When a rollback followed that run, it then shows the latest such
rollback: each stage in the order it rolled back, each Node, each down, what
was left in place and why, and why the rollback stopped. A report that arrives after the procedure stopped still updates the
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
that text. A Node that was
[paired again or revoked](pairing.md#what-a-new-pairing-or-a-revocation-sets-aside)
before it caught up shows as `missed the stage, and is sent nothing until you
apply`:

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

A step that an Agent's restart interrupted, or that may still run past its
time limit, shows as `interrupted`. The command
exits 0 whatever the run came to, and 65 for a procedure that has not run.

In a rollback, a down shows as `rolled back`, `down failed`, `interrupted`,
`skipped` or `pending`, and a step that the rollback does not touch shows as
`left in place` with the reason. A rollout stage that released shows as
`delivered, not rolled back`, with the advice to restore the earlier text in
the folder and run the procedure again.

Each stage's work on a Node is a run in that Node's
[activity audit log](activity.md), with the procedure and the stage named. So
is each stage's rollback, which the log names as a rollback.
Step outputs are never recorded.
