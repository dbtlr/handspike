# Procedures

Read this when work must happen once per occasion and in order, on one Node or across several, such as backing up a server, updating it, and then updating its clients.

A **procedure** is an ordered list of **stages**. Each stage works on the Nodes it selects, either by running steps of its own or by [rolling out declarations](#roll-out-declarations-in-order), and starts only after the stage before it has succeeded on every one of its Nodes. An operator starts a procedure on the Hub. Nothing starts one by itself, and a Node's CLI cannot.

Keep the state a Node should always have in its scopes, not in a procedure. The Agent checks a declaration for drift and a Node that was away catches up on it. A procedure's step runs in one procedure run and is never checked again.

Choose by what the work leaves behind:

| The work | Write |
| --- | --- |
| Software, files, settings or jobs a Node should keep, where one Node must change before another | Declare them in scopes, and list them in `rollout` stages |
| Something done once per occasion, such as a backup, a migration or a restart | A stage with `steps` |

One procedure can mix both, such as a backup step before a rollout.

## Declare a procedure

Put one file per procedure in `fleet/procedures/`. The file's name is the procedure's name.

`fleet/procedures/update-service.yaml`:
```yaml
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
        check: |
          pending=$(/usr/local/bin/service migrate --pending) || exit 3
          test -z "$pending" || exit 2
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

`layers/base/variables.yaml`:
```yaml
backups: /srv/backups
relay: 3.2.0-1
```

`fleet/hosts/node-a.yaml`:
```yaml
name: node-a
os: debian
```

`fleet/hosts/node-b.yaml`:
```yaml
name: node-b
os: debian
tags: [service-client]
```

| Field | Meaning |
| --- | --- |
| `inputs` | The names of the values the operator gives at each start. Letters, digits, `-` and `_`. Omit it when there are none. |
| `stages` | The stages, in the order they run. At least one. |
| `name` of a stage | A lowercase letter first, then up to 47 lowercase letters, digits or hyphens, as for the procedure's own name. Unique in the procedure. |
| `on` | `{node: <name>}` for one Node, or `{tag: <name>}` for every Node with the tag. A stage that selects no Node is refused. |
| `steps` | The stage's steps, in the order they run on each Node. At least one, each with a unique `name`. |
| `rollout` | In place of `steps`, never beside it: [the declarations the stage delivers](#roll-out-declarations-in-order). At least one. |

All Nodes of a stage run it at the same time. To update one Node before another, put them in two stages. When the prompt or the operator names an order between machines, that order is the order of the stages.

## Write a check whenever one is possible

A step takes `inputs`, `outputs`, `check`, `apply`, `down`, `elevation`, `checkAs`, `passwordlessSudo`, `changesNetwork`, `checkTimeoutSeconds` and `changeTimeoutSeconds`, as [a script step](scripts.md#declare-a-step) does. It has no `state` and no `needsFacts`: planning refuses each. Its `down` never removes anything by declaration: it runs only when [the procedure rolls back](#take-the-work-back-when-a-step-fails).

The `check` is optional here, and that is a trap. A step without one is an **action**: nothing can tell whether its work is done, so every procedure run that reaches it repeats it, and one that an Agent's restart interrupts, or that may still run [past its time limit](scripts.md#set-time-limits), has an unknown outcome that a person must look into.

Ask of each step: *can a command tell that this is already done?* If it can, write the check, with [the same exit codes](scripts.md#write-the-check). An install has a version to compare. A migration has a list of pending changes. A restarted service has a start time or a running version. The step then settles without its apply when a stopped procedure starts again, and its apply is verified.

Leave the check out only when repeating is what you want, or when the evidence of an earlier run would lie. `snapshot` above has none because a file from an earlier run would satisfy a check without holding today's data. Say in your answer which steps are actions and why.

## Take the work back when a step fails

Give a step a `down` when the fleet wants a failed procedure to put things back. A rollback runs the downs of the steps the procedure applied, last first, across its stages and Nodes. When any step declares a `down`, a failed step starts a rollback by itself.

`fleet/procedures/upgrade-service.yaml`:
```yaml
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
        check: |
          pending=$(/usr/local/bin/service migrate --pending) || exit 3
          test -z "$pending" || exit 2
        apply: /usr/local/bin/service migrate
        down: '/usr/local/bin/service-restore "$BACKUP"'
```

When `migrate` fails here, its own down restores the backup, then the down of `install` puts the previous version back. `snapshot` declares no down, so the backup file stays.

Write each down by these rules:

- **A down gets the step's `inputs` and nothing the apply learned.** No output is kept from the run that applied the step. Give the down what it needs as an input, such as `previous` above, or have the apply write it to a file that the down reads: `apply: 'monitor open > "$HOME/window"'` with `down: 'monitor close "$(cat "$HOME/window")"'`.
- **A step with a check gets its own outputs again.** The check runs just before the down, and each output it writes reaches the down under the output's name. One it does not write is not set.
- **An input that takes an output of a step above is read again from that step's check.** So a step with a `down` cannot take an output that comes from an action, directly or through another step: planning refuses it. Have the action write the value to a file.
- **A down must leave the check failing.** After the down, the step's check must exit 1 or 2. A check that still exits 0 means the work was not taken back, and the rollback stops there.
- **A down must be safe after half an apply.** The rollback runs the down of the step that failed when its apply had started.
- **A down runs as the apply does**: the same account, `elevation` and time limit. `changesNetwork: true` covers it too.

A procedure rolls back when at least one step declares a `down`. To make it stop instead and leave the decision to the operator, write `onFailure: stop` at the top of the file. Write `onFailure: rollback` only to say it out loud. The operator can choose for one run with `--on-failure`.

What a rollback does not take back, and what to tell the operator:

- **A step with no `down` stays as it is.** The rollback names it. Give a down to every step whose work would be wrong to keep, and say in your answer which steps have none and why.
- **A rollout stage is never rolled back.** What it released stays on its Nodes. To take that back, the operator restores the earlier text in the folder and runs the procedure again. Keep downs out of the stages before a rollout stage unless the old state and the released declarations can live together: the plan warns about them.
- **Only a failed step rolls back by itself.** When a Node goes away, an Agent restarts during a step, a step may still run past its time limit, a stage cannot be sent or a rollout stage fails, the procedure stops with the work in place, and the operator decides.

## Roll out declarations in order

Use this when an edit to the configuration must reach Nodes in an order, such as a server before its clients. Declare the software in the scopes as always. Then list it in the stages. From then on an edit to a listed declaration waits: no apply, from the Hub or the Node, and no catch-up delivers it before its stage.

`fleet/procedures/roll-out-relay.yaml`:
```yaml
stages:
  - name: server
    on: {node: node-a}
    rollout:
      - use: relay-server
  - name: clients
    on: {tag: service-client}
    rollout:
      - use: relay-client
      - package: "apt:relay-tools"
```

`layers/base/recipes.yaml`:
```yaml
recipes:
  relay-server:
    inputs: [version]
    packages:
      server: {manager: apt, name: relay-server, version: "${version}"}
    files:
      "~/.config/relay/server.conf": {content: "listen = 7070\n"}
  relay-client:
    inputs: [version]
    packages:
      client: {manager: apt, name: relay-client, version: "${version}"}
    files:
      "~/.config/relay/client.conf": {content: "server = node-a:7070\n"}
```

`layers/host-node-a/recipes.yaml`:
```yaml
use:
  relay-server: {recipe: relay-server, with: {version: "${relay}"}}
```

`layers/tag-service-client/recipes.yaml`:
```yaml
use:
  relay-client: {recipe: relay-client, with: {version: "${relay}"}}
```

`layers/tag-service-client/packages.yaml`:
```yaml
items:
  - {manager: apt, name: relay-tools, version: "3.2.0-1"}
```

`relay` is a fleet variable, written once beside `backups` in `layers/base/variables.yaml`, so one edit moves both stages.

**List the use, not its parts.** Put the parts of one piece of software in one recipe and list its use. The use then covers every part, with the uses and additions inside it, and a part that a later edit adds or drops. A part you forget to list singly is delivered early by the next ordinary apply, which is the failure this exists to prevent. Use a single entry only for something no use places.

| Entry | Names |
| --- | --- |
| `use` | A use and everything it places. A use inside another, or an addition, takes dots: `api.source`. |
| `step` | One step by its full name, such as `site.clone`. |
| `package` | `apt:<name>`, `mise:<name>` or `brew:<kind>:<name>`, such as `brew:cask:example-app`. |
| `file` | One file, link or removal by its destination, such as `~/bin/report`. |
| `key` | One shared setting by its full name, such as `site.config.editor`. |
| `job` | One scheduled job by its name on the Node. |

Planning refuses every plan of the fleet, not only the procedure's, while a list breaks one of these rules:

- An entry must name something that at least one Node of the stage declares. In the edit that deletes a declaration from the whole folder, take its entry off too.
- For one Node, list a declaration in one stage of one procedure. For Nodes that go one after another, select different Nodes in each stage.
- A listed package has no `autoUpdate: true`: the stage chooses the moment, not the Node.
- Every Node that a rollout stage selects must compose. A mistake in one Node's own scopes stops the plans of the others too.
- An entry cannot use the procedure's inputs. The version of a rollout lives in the configuration, so leave `inputs` out unless a step needs one.

What to tell the operator:

- **Run the procedure once after you list something**, even when the Nodes already have it. Until then every operation on it is held, the repair of drift included.
- **Edit, then run.** The edit alone changes nothing on a Node. The run releases the exact text the folder holds at that moment. Any later edit waits for another run.
- **Drift is repaired only to a released text.** After a stage's first release, an ordinary apply or catch-up still brings a Node back to what the stage released. An edit ends that for the declarations it changes: the folder then holds only their new text, which waits, so nothing restores the old one until the run. What the edit left alone is still repaired.
- **A rollout of apt packages relies on full passwordless sudo** on each Node of the stage, with the default `apt.elevation`. apt changes run through sudo, and a procedure carries no password. A stage that only starts checking packages the Node already has needs none. The plan warns for a Node that is not known to allow it.
- **Run soon after a package edit and the stage waits.** A Node must first check in and capture its packages as the folder now declares them. An earlier stage waits for that up to 10 minutes, and the last stage leaves the Node to catch up.
- **A listed declaration can wait for work outside the list**, such as an unlisted package it requires. The stage never does that work, so the Node fails it. The plan warns. Apply the Node first, or list the other declaration too.
- **The last stage does not need every Node.** One that is off takes the release by itself when it returns. An earlier stage needs all its Nodes, so put the machines that sleep last. A job change or a network change still waits on a returning Node for an operator's apply.

## Pass values

- **Procedure inputs.** `${version}` in a step's environment input inserts the operator's value. Nothing else in the file takes one: Bash source, names and selectors stay literal.
- **Fleet variables.** `${backups}` inserts [a variable](composition.md) with the value the step's own Node composes. A procedure input hides a variable of the same name. `$${` writes a literal `${`.
- **Outputs.** `{step: <name>, output: <output>}` takes an output of a step above it in the same stage. A step with a check writes its outputs from the check. An action writes them from its apply, which gets `HANDSPIKE_OUTPUTS` for that purpose. An output never reaches another stage or another Node, and none is kept for a `down`, so pass such a value through a variable or a path both steps know.
- **Secrets.** Input values appear in the plan and in the Hub's record. Never take a password, token or key as an input.

## Hand it to the operator

You write the file. The operator reviews the plan on the Hub and starts it with the digest of that plan, which approves the whole run.

```sh
handspike-hub procedure plan update-service --with version=2.4.0 --fleet "$checkout"
handspike-hub procedure run update-service --with version=2.4.0 --digest "$digest"
handspike-hub procedure status update-service
```

Give `--with` once for each input. `plan` reads the checkout that `--fleet` names. `run` takes no `--fleet`: the serving Hub plans from the checkout that it was started with, `serve --fleet`. Edit that checkout and plan from it, or the digests differ and nothing starts.

- **Sudo.** A procedure carries no password. An elevated step works only where the Node's own rules allow it without one, and the plan warns where they are not known to. Prefer steps that need none.
- **Jobs.** The digest approves each job a rollout changes, one for another account included.
- **Held changes.** The plan shows a held change with the reason. The digest approves that change too: the stage sends it if nothing holds it by then and the Node still needs it. While it is held, the stage cannot succeed on that Node, so clear the reason and plan again.
- **Network changes.** Set `changesNetwork: true` on a step that can change connectivity. The digest approves it, and the Hub proves a fresh connection after it. On a Node whose check needs the administrator's identity file, planning refuses the step: use [an ordinary apply](../SKILL.md#mark-changes-to-connectivity) there.
- **After a failed step.** A failed step skips the rest on its Node, and no later stage starts. When the procedure has a `down`, it then rolls back by itself, and the run's output shows each step taken back and each left in place.
- **After any other stop.** The work stays in place. Fix the cause, then plan and run again. From the start, checked steps settle and actions repeat. To keep an action in an earlier stage from repeating, give `--from <stage>` to both `plan` and `run`. When that action is a backup, first make sure that a good copy from before the change exists. `handspike-hub procedure status <procedure>` shows whether the latest run completed the backup step. When that run started from a later stage, look at the backup itself, because `--from` never checks it. With a good copy, always give `--from`: from the start, `snapshot` copies half-changed data over the good copy, and a rollback then restores the bad data. With `--from server` it does not run again. Without a good copy, run from the start only when no later stage has changed the data and no backup still runs on the Node. Otherwise find another copy from before the change first. Keep a backup in a stage of its own, before the stage that changes the data. The new run continues the same attempt, so a later rollback still takes back what the earlier runs did.
- **Take it back on purpose.** The operator can roll back the latest attempt of a procedure that declares a `down`, such as [`upgrade-service`](#take-the-work-back-when-a-step-fails), stopped or completed, with its own plan and digest. It takes no `--with`: the Hub kept the values of the latest run.

  ```sh
  handspike-hub procedure plan upgrade-service --rollback --fleet "$checkout"
  handspike-hub procedure rollback upgrade-service --digest "$digest"
  ```
- **A Node paired again.** When a Node was paired again or revoked after the attempt worked on it, neither a new run of the attempt nor its rollback starts until the operator says which machine it is: `--machine node-a=same` or `--machine node-a=new`, on both the plan and the start. On a new machine, a rollback leaves that Node alone. The operator must check, so do not choose for them.
- **Edits.** Editing the file, a variable it uses or a tag it selects by stops a procedure that is running, before its next stage. Let a run end before you change what it does. No command stops one part way.
