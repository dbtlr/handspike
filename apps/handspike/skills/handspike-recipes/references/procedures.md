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

A step takes `inputs`, `outputs`, `check`, `apply`, `elevation`, `checkAs`, `passwordlessSudo`, `changesNetwork`, `checkTimeoutSeconds` and `changeTimeoutSeconds`, as [a script step](scripts.md#declare-a-step) does. It has no `state`, no `down` and no `needsFacts`: planning refuses each.

The `check` is optional here, and that is a trap. A step without one is an **action**: nothing can tell whether its work is done, so every procedure run that reaches it repeats it, and one that an Agent's restart interrupts has an unknown outcome that a person must look into.

Ask of each step: *can a command tell that this is already done?* If it can, write the check, with [the same exit codes](scripts.md#write-the-check). An install has a version to compare. A migration has a list of pending changes. A restarted service has a start time or a running version. The step then settles without its apply when a stopped procedure starts again, and its apply is verified.

Leave the check out only when repeating is what you want, or when the evidence of an earlier run would lie. `snapshot` above has none because a file from an earlier run would satisfy a check without holding today's data. Say in your answer which steps are actions and why.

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
- **A rollout of apt packages relies on full passwordless sudo** on each Node of the stage, with the default `apt.elevation`. apt changes run through sudo, and a procedure carries no password. The plan warns for a Node that is not known to allow it.
- **Run soon after a package edit and the stage waits.** A Node must first check in and capture its packages as the folder now declares them. An earlier stage waits for that up to 10 minutes, and the last stage leaves the Node to catch up.
- **A listed declaration can wait for work outside the list**, such as an unlisted package it requires. The stage never does that work, so the Node fails it. The plan warns, except for a settled step on a Node that an earlier stage selects. Apply the Node first, or list the other declaration too.
- **The last stage does not need every Node.** One that is off takes the release by itself when it returns. An earlier stage needs all its Nodes, so put the machines that sleep last. A job change or a network change still waits on a returning Node for an operator's apply.

## Pass values

- **Procedure inputs.** `${version}` in a step's environment input inserts the operator's value. Nothing else in the file takes one: Bash source, names and selectors stay literal.
- **Fleet variables.** `${backups}` inserts [a variable](composition.md) with the value the step's own Node composes. A procedure input hides a variable of the same name. `$${` writes a literal `${`.
- **Outputs.** `{step: <name>, output: <output>}` takes an output of a step above it in the same stage. A step with a check writes its outputs from the check. An action writes them from its apply, which gets `HANDSPIKE_OUTPUTS` for that purpose. An output never reaches another stage or another Node, so pass such a value through a variable or a path both steps know.
- **Secrets.** Input values appear in the plan and in the Hub's record. Never take a password, token or key as an input.

## Hand it to the operator

You write the file. The operator reviews the plan on the Hub and starts it with the digest of that plan, which approves the whole run.

```sh
handspike-hub procedure plan update-service --with version=2.4.0 --fleet "$checkout"
handspike-hub procedure run update-service --with version=2.4.0 --digest "$digest"
handspike-hub procedure status update-service
```

`plan` reads the checkout that `--fleet` names. `run` takes no `--fleet`: the serving Hub plans from the checkout that it was started with, `serve --fleet`. Edit that checkout and plan from it, or the digests differ and nothing starts.

- **Sudo.** A procedure carries no password. An elevated step works only where the Node's own rules allow it without one, and the plan warns where they are not known to. Prefer steps that need none.
- **Jobs.** The digest approves each job a rollout changes, one for another account included.
- **Network changes.** Set `changesNetwork: true` on a step that can change connectivity. The digest approves it, and the Hub proves a fresh connection after it. On a Node whose check needs the administrator's identity file, planning refuses the step: use [an ordinary apply](../SKILL.md#mark-changes-to-connectivity) there.
- **After a stop.** A failed step skips the rest on its Node, and no later stage starts. Fix the cause, then plan and run again. From the start, checked steps settle and actions repeat. To keep an action in an earlier stage from repeating, give `--from <stage>` to both `plan` and `run`.
- **Edits.** Editing the file, a variable it uses or a tag it selects by stops a procedure that is running, before its next stage. Let a run end before you change what it does. No command stops one part way.
