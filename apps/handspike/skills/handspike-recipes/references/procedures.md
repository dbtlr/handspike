# Procedures

Read this when work must happen once per occasion and in order, on one Node or across several, such as backing up a server, updating it, and then updating its clients.

A **procedure** is an ordered list of **stages**. Each stage runs its steps on the Nodes it selects, and starts only after the stage before it has succeeded on every one of its Nodes. An operator starts a procedure on the Hub. Nothing starts one by itself, and a Node's CLI cannot.

Keep the state a Node should always have in its scopes, not in a procedure. The Agent checks a declaration for drift and a Node that was away catches up on it. A procedure's step runs in one procedure run and is never checked again.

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

All Nodes of a stage run it at the same time. To update one Node before another, put them in two stages. When the prompt or the operator names an order between machines, that order is the order of the stages.

## Write a check whenever one is possible

A step takes `inputs`, `outputs`, `check`, `apply`, `elevation`, `checkAs`, `passwordlessSudo`, `changesNetwork`, `checkTimeoutSeconds` and `changeTimeoutSeconds`, as [a script step](scripts.md#declare-a-step) does. It has no `state`, no `down` and no `needsFacts`: planning refuses each.

The `check` is optional here, and that is a trap. A step without one is an **action**: nothing can tell whether its work is done, so every procedure run that reaches it repeats it, and one that an Agent's restart interrupts has an unknown outcome that a person must look into.

Ask of each step: *can a command tell that this is already done?* If it can, write the check, with [the same exit codes](scripts.md#write-the-check). An install has a version to compare. A migration has a list of pending changes. A restarted service has a start time or a running version. The step then settles without its apply when a stopped procedure starts again, and its apply is verified.

Leave the check out only when repeating is what you want, or when the evidence of an earlier run would lie. `snapshot` above has none because a file from an earlier run would satisfy a check without holding today's data. Say in your answer which steps are actions and why.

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

- **Sudo.** A procedure carries no password. An elevated step works only where the Node's own rules allow it without one, and the plan warns where they are not known to. Prefer steps that need none.
- **Network changes.** Set `changesNetwork: true` on a step that can change connectivity. The digest approves it, and the Hub proves a fresh connection after it. On a Node whose check needs the administrator's identity file, planning refuses the step: use [an ordinary apply](../SKILL.md#mark-changes-to-connectivity) there.
- **After a stop.** A failed step skips the rest on its Node, and no later stage starts. Fix the cause, then plan and run again. From the start, checked steps settle and actions repeat. To keep an action in an earlier stage from repeating, give `--from <stage>` to both `plan` and `run`.
- **Edits.** Editing the file, a variable it uses or a tag it selects by stops a procedure that is running, before its next stage. Let a run end before you change what it does. No command stops one part way.
