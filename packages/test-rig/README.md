# @handspike/test-rig

The test rig starts throwaway test machines on the development Mac, so that work on the Hub and the Agent is tried on a fresh machine before it touches a real Node. A test machine is a Satellite: nothing manages it until a test makes it a Node.

The rig has two test machines, both [Tart](https://tart.run) virtual machines cloned from Cirrus Labs base images pinned by digest:

- `handspike-rig-linux`: Debian 13, booting systemd.
- `handspike-rig-macos`: macOS 15, with Remote Login on.

The rig mounts no Mac folder into a test machine, and starts it with `--no-graphics --no-clipboard`, so a formula that goes wrong as root has no mounted path to the Mac's files. A test machine does have network access through the Mac, which is how the Mac reaches it. So the Mac's own listening services, such as Remote Login when it is on, are reachable from a test machine, and a formula that acts on the network, such as one that joins a tailnet, can reach beyond it.

Each test machine accepts an SSH password login to an administrator account named `user`, whose `sudo` asks for the same password. That password is the test machine's bootstrap credential. The rig generates it when the test machine starts and keeps it only in the rig's state directory, so the repository holds no credential. It reaches the test machine on the standard input of `tart exec`, never in a command's arguments or environment on the Mac.

The base images come with an account named `admin` whose password is publicly known. Before `up` returns, the rig configures each test machine to refuse SSH logins to it. Until then, from boot, that login is open on the test machine's address on the Mac's private network. The rig keeps using `admin` only through `tart exec`, which acts as the machine's console.

Each start generates new SSH host keys, so every test machine has an identity of its own.

On macOS, SSH access does not imply a desktop session. An Agent installed as a login agent runs only while the account is logged in to the desktop.

## Requirements

- macOS on Apple silicon, with Tart 2.42 or later. The first start pulls the base images: about 2 GB for Debian and 30 GB for macOS.
- OpenSSH 8.4 or later, for `SSH_ASKPASS_REQUIRE`.

macOS runs at most two macOS virtual machines at once, and other projects on the Mac may hold one of them. When none is free, the macOS test machine cannot start, and `up` fails with Tart's error. The Linux test machine does not count against that limit.

## Commands

Run these from the repository root.

- `bun run rig:up`: start both test machines, then print how to reach each. Add `--only linux` or `--only macos` to start one.
- `bun run rig:status`: print how to reach the test machines that run, or `No test rig runs.` when there is none. It exits with status 1 and names `rig:down` when the state and the virtual machines disagree.
- `bun run rig:down`: stop and remove every test machine and the rig's state.

There is one rig on the Mac at a time. `up` refuses to start while any test machine exists, even one started from another checkout, or while the state directory holds a `rig.json`, and names `rig:down` as the fix. So `up --only macos` after `up --only linux` is refused too. `down` succeeds when nothing is there. When `up` fails partway, it removes the virtual machines it cloned and its own state files before it reports the failure. If a virtual machine's `tart run` ends while `up` waits on it, `up` stops waiting on that machine and fails with Tart's log, once the other test machine has finished starting. When a failed `up` leaves a test machine behind, its error names it and `rig:down`; when removing them fails too, the error gives both failures and `rig:down`.

The rig takes no lock. Run one `up` at a time on the Mac: two that overlap can both pass the check, and then they interfere. The slower one may fail, or, with the same state directory, remove the state the other recorded.

Once the base images are cached, `up` starts both test machines in about 30 seconds, and `down` removes them in under a second.

`up` prints a block for each test machine:

```text
handspike-rig-linux (linux)
  address   192.0.2.10:22
  user      user
  password  .scratch/test-rig/handspike-rig-linux.password
  host keys ssh-ed25519 AAAA...
            ecdsa-sha2-nistp256 AAAA...
  ssh       SSH_ASKPASS=.scratch/test-rig/handspike-rig-linux.askpass SSH_ASKPASS_REQUIRE=force ssh -F none -o 'UserKnownHostsFile=".scratch/test-rig/known_hosts"' -o GlobalKnownHostsFile=none -o StrictHostKeyChecking=yes -o PubkeyAuthentication=no -o PreferredAuthentications=password -o NumberOfPasswordPrompts=1 -o ConnectTimeout=5 -p 22 user@192.0.2.10
```

The rig reads the host keys from inside the test machine, not over SSH, so a test can declare them and check that the first contact pins them. The `ssh` line is the command the rig itself logs in with: it trusts only the rig's `known_hosts`, not the Mac's own SSH configuration or known hosts, and never offers a key.

## State

The rig keeps its state in `.scratch/test-rig/` at the repository root, which git ignores. Each file is readable only by its owner.

- `rig.json`: the test machines that run, in the shape `status` returns.
- `<name>.password`: the bootstrap credential, one line.
- `<name>.askpass`: a script that prints the password, for `SSH_ASKPASS`.
- `known_hosts`: one line per host key of each test machine.
- `<name>.log`: the output of `tart run`.

`down` deletes those files, then the directory when it is empty. It leaves the base images cached, so the next `up` does not pull them again.

## API

Tests import the same operations from `@handspike/test-rig`.

```ts
type MachineKind = 'linux' | 'macos';

type Machine = {
  name: string; // handspike-rig-linux or handspike-rig-macos
  kind: MachineKind;
  address: string; // reachable from the Mac
  port: number; // 22
  user: string; // user
  passwordFile: string; // absolute path
  askpassFile: string; // absolute path
  hostKeys: string[]; // each "<type> <base64>", as in a known_hosts line
};

type Rig = {
  stateDir: string; // absolute path
  knownHostsFile: string; // absolute path
  machines: Machine[];
};

type RigOptions = {
  stateDir?: string; // defaults to .scratch/test-rig at the repository root; no `"` or `\` in it
};

type UpOptions = RigOptions & {
  only?: MachineKind[]; // defaults to both
};

function up(options?: UpOptions): Promise<Rig>;
function status(options?: RigOptions): Promise<Rig | null>;
function down(options?: RigOptions): Promise<{ removed: string[] }>; // names of the test machines it removed
```

`up` returns once each test machine is ready: a password login as `user` succeeds, and `sudo` accepts the password.

`status` returns null when no test machine exists and the state directory holds no `rig.json`. It returns the rig when `rig.json` names exactly the test machines that run, at the addresses they have, with the host keys it recorded. Each start makes new host keys, so a test machine another checkout started in the recorded one's place does not pass, even at the same address. Otherwise it throws an error that names `rig:down`, because the state belongs to another rig or to none. The commands use the default state directory; a caller that passed its own `stateDir` clears it with `down` and the same `stateDir`.

`down` removes every virtual machine whose name starts with `handspike-rig-`, whether or not the state directory lists it.

## Tests

Run one rig test file at a time. The tests change the same machines. Do not edit the checkout while a suite runs: the Hub tests build programs from it during the run.

Set `HANDSPIKE_RIG=1` only on the test command. Never export it or set it for `bun run verify`. The Hub tests use a running rig, but the rig's own integration test starts and removes one.

### Know which connections work

A test machine reaches the Mac at the gateway address of the rig network. It does not reach the other test machine. The system's own programs on the Mac, such as `ssh`, `nc` and `curl`, reach every port of a test machine. macOS can refuse the same connection from Bun and Node.js with `ECONNREFUSED` or `EHOSTUNREACH`. So let a system program open each connection from the Mac: forward a port with `ssh`, as `src/mimir-update.rig.test.ts` does, or relay through `/usr/bin/nc`, as `src/access.rig.test.ts` does.

### Run a Hub test

From the repository root, start the rig in a detached `tmux` session. Machines started directly from a harness's shell can stop minutes later.

```sh
tmux new-session -d -s handspike-rig -c "$PWD" 'bun run rig:up; exec "$SHELL"'
```

Check the output with `tmux capture-pane -p -t handspike-rig`. Wait for `rig:up` to finish, then run `bun run rig:status` from the repository root. Check that it lists both machines before you run the suite.

Run the test from `apps/hub`. Point `HANDSPIKE_RIG_STATE` at the state directory in the checkout that started the rig. For example, from the repository root:

```sh
(
  cd apps/hub || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/phase-one.rig.test.ts
)
```

For the update suite, replace the filename with `src/update/update.rig.test.ts`, and for adoption with `src/adoption/adopt.rig.test.ts`. After the last test, run `bun run rig:down` from the repository root and close the session with `tmux kill-session -t handspike-rig`.

Each suite serves its own Hub on the Mac, at the Mac's address on the rig network. The Hub calls an Agent only over the Agent connection, so `node apply`, `node update`, and `node inventory --refresh` hand their work to that serving Hub. The Agent listens only on the test machine's loopback address. A test asks the Agent's health on the test machine itself, through `tart exec`, which logs no account in and so starts no session.

### Test Homebrew on disposable Macs

Use a new macOS rig for each case. Run the command below with
`HANDSPIKE_BREW_RIG=existing`, remove the rig, then repeat on another new
rig with `HANDSPIKE_BREW_RIG=fresh`. Both cases need network access. The
existing case grants group write access inside the VM after checking the
hold. It also upgrades the image’s older `python@3.14` within its named channel and checks the next plan. The fresh case moves the base image's Homebrew aside and installs
Homebrew with the rig account's one-run authorization. Discard the VM
afterward. Neither case restores the guest's installation.

```sh
(
  cd apps/hub || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    HANDSPIKE_BREW_RIG=existing bun --bun vp test --run src/phase-one.rig.test.ts \
    -t 'compiled Hub adopts|CLI reaches the Hub|Homebrew package convergence'
)
```

### Test the rig itself

`bun run test` runs the unit tests. With no rig running, run the integration test from `packages/test-rig`. It starts a real rig, logs in to each test machine with its password, and removes the rig, twice:

```sh
HANDSPIKE_RIG=1 bun --bun vp test --run src/rig.integration.test.ts
```

CI leaves `HANDSPIKE_RIG` unset because it runs on Linux without Tart.

### Prove pairing on the guests

The pairing test, `src/pairing.rig.test.ts`, proves [pairing](../../docs/pairing.md) with the shipped programs on each test machine. It needs a running rig, and runs one test for each test machine. Run the file alone: with `HANDSPIKE_RIG=1`, the rig's own integration test in this package starts and removes a rig of its own.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/pairing.rig.test.ts
)
```

The test runs the Hub's `serve` and its own commands on the Mac from the checkout, with a scratch database. The Hub listens on the Mac's loopback, and its serving certificate names the Mac's address on the rig network, where a relay on the Mac carries the guest's connections to it and can cut them. The test compiles the Agent and the CLI for the test machine with `loom build --release`, and copies them over the rig's own SSH login into `~/handspike-pairing`, which it empties first and removes last. Every command there runs as the rig's account with its own `HOME` and state folder in that folder, so it leaves the account's own Agent and CLI files alone. The Hub's code makes no SSH connection, and the Agent listens only on the test machine's loopback.

On each test machine the test pairs `node-a` with `pair --no-wait`, `node approve`, and `pair`, starts the Agent's `serve`, waits for `node list` to show it ready, and reads `state` with the test machine's CLI. It then checks that the Agent connection opens again after the relay cuts it; that an unsolicited pairing request for the paired Node, made from another state folder, leaves it ready while a wrong code and the right code without `--replace` approve nothing and `node refuse` ends it; that a code given a second time approves nothing; that a `pair` stopped while it waits finishes after the approval with no new code; and that the Hub and then the Agent stop and start again with no new pairing. An expired pairing request needs the Hub's clock moved, which only the in-process round trip, `apps/agent/src/actions/pair-round-trip.test.ts`, can do.

The test then gives another Agent a fresh state folder and CLI home on the same guest. It requests the same Node name. The original CLI still works after ordinary approval fails. Before that, a procedure stops with the work of one step in place on the guest. Only approval with `--replace` ends the old credentials. The test checks the old CLI refusal and connection closure, waits for the replacement to reach `ready` and reads its state. A rollback without `--machine` then starts nothing, one planned with `--machine node-a=new` has nothing to roll back, and a file of the replacement's own stays. Next, the test stops that Agent, makes an apply that leaves the Node behind, and replaces the pairing again. The third Agent receives nothing of the owed apply over two check-ins, and a new apply delivers it. Finally, `node revoke` refuses the replacement CLI at once and closes the Agent connection by the Hub's next 15-second check.

See the [operator walkthrough results](../../docs/mac-pilot.md#repeat-the-pilot-with-a-separate-hub) for the standard account and offline change.

### Prove delivery over the Agent connection

The delivery test, `src/delivery.rig.test.ts`, proves with the shipped programs on each test machine that the Hub calls an Agent only over the Agent connection. It needs a running rig, and runs nine tests for each test machine, in order. Run the file alone, as the pairing test:

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/delivery.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

Each test machine takes about one minute. To run one, add `-t linux` or `-t macos`. The test prints the times it measures, each on a line that starts with `[delivery`.

The test sets up the Hub and the guest as the pairing test does, in `~/handspike-delivery` on the guest, and pairs `node-a` by approval, so the Hub holds no SSH route to the Node and no address for its Agent. The Hub's `serve` plans from a Fleet configuration checkout in the scratch folder, which declares one file for the Node. The Agent checks in every 15 minutes. It runs under a small script that starts it again after every exit, as a service manager does, so that an update call's restart takes effect.

On each test machine, the test checks that:

1. `node apply --yes` ends with the run ended and every operation completed within seconds, and the Hub's database and output name no address for the Agent.
2. The plan the guest's `handspike plan` shows and the plan `node apply` shows carry the same digest, and `handspike apply --yes` applies it.
3. `node inventory --refresh` answers with a newer inventory each time.
4. With the relay refusing the guest's connections moments after a run of the Node ended, `node apply --yes` pushes nothing and leaves the Node behind. When the connection returns, the Node gets the change within seconds, with no further command. That is well inside half its check-in interval of the earlier run's end, because the wait after a run's end does not hold an apply whose push never reached the Agent.
5. After the Hub stops and starts again, the Agent connection opens again and an apply completes.
6. After the Agent stops and starts again, the Hub records the connection closed, the connection opens again, and an apply completes.
7. A run call the Agent receives while it is stopped with `SIGSTOP` gets no answer, and the Hub records the run as unanswered. Once the Agent continues, the run ends either accepted with each operation completed once, or withdrawn with none carried out. The declared file is then on the machine, and neither the Agent's log nor the Hub records an operation carried out twice.
8. A Hub restarted as the compiled next version, `0.0.1`, brings the Agent and the CLI to it through the update call and the build download. Then a Hub at `0.3.0` does the same for that Agent, which is outside the Hub's version window. Each update succeeds at step 1, and an apply then completes.
9. The Hub's output and database, and the Agent's output and log, hold neither the Agent credential nor the Hub credential.

### Run the Debian server pilot

Start a fresh Debian guest as [above](#run-a-hub-test), using
`bun run rig:up --only linux` in the detached session. Check
`bun run rig:status`. The guest needs access to the mise and Node.js
downloads. Run this file alone from the repository root.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    mise exec -- bun --bun vp test --run src/server-pilot.rig.test.ts \
    --reporter=verbose --disableConsoleIntercept --silent=false
)
```

Allow several minutes for downloads and two scheduled backups. The
[server pilot](../../docs/server-pilot.md) creates a disposable standard
account and enables lingering on the guest. It pairs by approval, installs
Node.js through mise and starts a user service in one plan and one apply, adds a timer, checks optional registration against a local
stand-in and interrupts the relay twice. Save the `[server pilot]` lines
with the test result. The test removes the account on exit. Run
`bun run rig:down` and close the tmux session even after a failure.

### Verify standing sudo permissions and one-run approval

Start both disposable guests. Run this file alone from the repository root.

```sh
(
  cd packages/test-rig
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/permissions.rig.test.ts --reporter=verbose
)
```

The rig administrator creates a standard account on each guest and controls
its temporary sudo rules. On macOS it also admits the account to Remote Login
before pairing. Pairing leaves the account’s permissions unchanged.
The test checks that independent work can proceed while a command lacks a
verified grant, revokes a grant between plan and apply, then restores it.
It also checks that authorizing one run cannot override local policy or
authorize a later run. A rule for one command then releases only the elevated
step that lists it. With full passwordless sudo a root step runs in an
ordinary apply, a system schedule installs and leaves the same way, and the
root step reports drift at a scheduled check-in and, with an apt install
on Debian, lands in catch-up after the Node was away. The apt install needs
network access. A slow root step is stopped at its limit with everything it
started, under full passwordless sudo and under a one-run password. A slow
command that a step starts through sudo leaves the outcome unknown, and the
step after it is skipped. The test removes the guest account, marker directory
and temporary rules on exit. Use fresh guests after an interrupted test.

### Verify additional accounts and SSH keys

Start fresh Debian and macOS guests together. From the repository root, run
this file alone.

```sh
(
  cd packages/test-rig
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/access.rig.test.ts --reporter=verbose
)
```

The test prepares a separate administrator on each guest. It checks that
pairing leaves SSH access alone, creates an additional account by explicit
request and verifies logins with disposable device keys. It interrupts the
route to one guest during revocation, checks which server confirmed removal
and verifies that the retained key still works. It also checks exact lists,
stale approvals and loss of administrator access before last-key removal.
Remove both disposable guests after the test.

### Verify recovery after a network change

Start fresh Debian and macOS guests together. Run this file alone from
the repository root. Allow several minutes for the scheduled jobs and
the 60-second verification deadline on each guest.

```sh
(
  cd packages/test-rig
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    mise exec -- bun --bun vp test --run src/network.rig.test.ts --reporter=verbose
)
```

The guest forwards the encrypted Agent connection through either of two
private relays. The test switches paths, breaks connectivity, restarts the
Agent and Hub and restores the original working path. It checks that an
installed job keeps running and that a new plan needs explicit approval
after [network recovery](../../docs/network-recovery.md). It then restores the
Hub's database from before a second failed change, and checks that the Hub
takes up the Agent's hold and that the same steps clear it.

On Debian the test also uses an empty package in a guest-local apt
repository to compare ordinary offline upgrades with the pause during a
network hold. A separate administrator login lets the test interrupt SSH
alone while the Agent remains reachable. Remove the disposable guests
after the suite.

### Prove the mise adapter

The mise test, `src/mise.rig.test.ts`, proves the mise package adapter of [Managing packages](../../docs/packages.md) with the shipped programs on each test machine. It needs a running rig and network access, because the setup step downloads mise and mise downloads each tool. Run the file alone, as the pairing test:

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/mise.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

Each test machine takes a few minutes. To run one, add `-t linux` or `-t macos`. The test prints the key lines of each proof, each on a line that starts with `[mise`.

The test sets up the Hub and the guest as the delivery test does, in `~/handspike-mise` on the guest. It pairs two Nodes there by approval, each with its own home folder and state folder in that folder, so neither sees the other's mise. Their Agents check in every 20 seconds, so a change to a declaration or to a file on the guest reaches the Hub's plan within a check-in. `node-a` starts with no mise. `node-b` has mise installed in its home before the Hub plans, by the pinned installer the setup step uses, run outside Handspike. The macOS base image has Homebrew's mise in `/opt/homebrew/bin`, so on macOS the test moves it aside with `sudo` before it starts and puts it back at the end.

On each test machine, the test checks that:

1. For `node-a`, the plan puts the `packages.mise` setup step first, and each mise item requires it. The step runs as the managed account with no sudo, and installs the pinned mise release to `~/.local/bin/mise`. Then the items install.
2. A short selector, `jq` at `"1.7"`, is written to `~/.config/mise/conf.d/handspike.toml` and installed, and a second plan needs no operation.
3. For `node-b`, the plan has no setup step, and the apply leaves its `~/.local/bin/mise` unchanged. An inherited 100-year delay holds jq. A per-tool waiver allows 1.8.1 within `>=1.7 <1.8.2` and leaves 1.8.2 out.
4. With the version omitted, the installed `jq` stays at its version under a `latest` entry, and `handspike state` reports it outdated. Declared `latest`, it is upgraded.
5. With `jq` asked for in `~/.config/mise/config.toml`, the item is held, the hold names that file, and the apply leaves the file as it was.
6. A withdrawn declaration retires its check, leaves the entry in `handspike.toml` and the tool installed, and `handspike state` reports the tool undeclared.
7. `state: absent` removes the entry from `handspike.toml` and the tool's versions, and a second plan needs no operation.
8. `handspike state` shows the mise rows with their installed versions.

### Prove the apt adapter

The apt test, `src/apt.rig.test.ts`, proves the apt package adapter of [Managing packages](../../docs/packages.md) with the shipped programs on the Linux test machine. apt does not exist on the macOS test machine, so the test has no macOS case. It needs a running rig and network access, because every authorized install refreshes the package index and downloads packages. Run the file alone, as the pairing test:

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/apt.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

It takes about three minutes. The test prints the key lines of each proof, each on a line that starts with `[apt`.

The test sets up the Hub and the guest as the delivery test does, in `~/handspike-apt` on the guest, and pairs one Node, `node-a`, by approval. Its Agent checks in every 20 seconds, so a change to a declaration or to a package on the guest reaches the Hub's plan within a check-in. apt is the machine's own, so the test changes the guest's packages. Before it starts, it removes its own rule file, `/etc/sudoers.d/handspike-apt-rig`, and `/etc/sudoers.d/90-apt`, a rule granting `apt-get` without a password that an earlier experiment on a rig may have left, so the default `apt.elevation` is tried with no such rule. It does not look for other rules. It stops Debian's `apt-daily` and `apt-daily-upgrade` timers, waits for a run of either to end, and starts the timers again at the end, so no unattended upgrade changes the packages during the test. It records what dpkg lists, and at the end it releases the hold it set, removes its sudo rule, purges each package it brought in, and checks that dpkg lists what it listed before.

For the upgrade proof, the test builds three empty Debian packages under `/var/local/handspike-apt-rig` in the guest and adds a local apt source for them. The first index advertises 18.1 and 18.2. The test publishes 19 only after planning an upgrade. Cleanup removes that source and the test repository.

On the Linux test machine, the test checks that:

1. Under the default `apt.elevation`, `sudo`, the plan holds each apt install as needing sudo, and `handspike plan` names `handspike apply --sudo-stdin --yes`. An ordinary `handspike apply --yes` pushes no run, leaves the packages as they were, and exits 80, as needing sudo.
2. `handspike apply --sudo-stdin --yes`, with the account's password on its input, refreshes the package index and installs `hello` and `iperf3`. dpkg lists both installed, `handspike state` reports the newer refresh time, and a second plan needs no operation.
3. A `latest` item for the upgrade package, installed at its older version and pinned with `apt-mark hold`, is held, and the hold names that package. `handspike state` reports it outdated and held, and the refresh time it reported before that install, which downloaded a package but refreshed nothing. An authorized apply exits 75, as held, and leaves its version as it was.
4. After `apt-mark unhold`, a pin keeps 18.1. With `>=18 <19` approved and 18.2 planned, a refresh that reveals 19 stops the upgrade. The next apply reports a hold. Once apt prefers 18.2 again, an authorized apply installs exactly 18.2 and a second plan needs no operation.
5. `state: absent` for `libiperf0` is held, because apt would also remove `iperf3`, and the hold names `iperf3`. `state: absent` for `iperf3` removes it, dpkg lists it with only its configuration files, `libiperf0` stays installed, and `handspike state` reports `libiperf0` as an undeclared dependency.
6. A withdrawn declaration of `hello` retires its check and leaves the package installed, and `handspike state` reports it undeclared.
7. `handspike state` shows the apt rows with their installed versions, the outdated packages of the base image, the undeclared packages with their reasons, and the time the index was last refreshed.
8. Under the default elevation, an ordinary apply takes the installed `hello` under management with no sudo. While a package that the test leaves half-configured is on the machine, the plan holds the removal of `hello` and names that package, its state and `sudo dpkg --configure -a`. `handspike state` names it too. An authorized apply exits 75, as held, and changes neither package. After the repair, the removal goes ahead.
9. With `apt.elevation: user` and the sudo rule `user ALL=(root) NOPASSWD:SETENV: /usr/bin/apt-get` in `/etc/sudoers.d`, the plan sends an install with ordinary work, and an ordinary apply installs `tree` with no password. With the rule removed, an ordinary apply of `figlet` ends with that operation failed as needing sudo and exits 80. The next plan holds it as a discovered need, and an authorized apply installs it.
10. A second plan after the applies settle needs no operation.

### Prove workspace placement

The workspace test, `src/workspaces.rig.test.ts`, places workspaces on the Linux test machine and removes them with the steps of the `handspike-recipes` skill's worked example, which it reads from `references/workspaces.md`. Start a fresh Debian guest with `bun run rig:up --only linux` in the detached session, check `bun run rig:status`, and run the file alone from the repository root. The guest needs access to the Debian mirrors, the mise download, the tool mise installs and the T3 Code release on GitHub.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/workspaces.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

Allow time for downloads, including about 180 MB for T3 Code. The test prints the key lines of its proof, each on a line that starts with `[workspaces]`.

The test sets up the Hub and the guest as the delivery test does, in `~/handspike-workspaces` on the guest, and pairs one Node, `node-a`, by approval. As the operator's preparation, it installs Git and jq with apt if needed, installs the pinned mise release to the Node's `~/.local/bin`, and makes three synthetic bare repositories on the guest. `tool` has a mise configuration that needs trust and asks for `jq`. `site` has none, and already has a clone on another branch, with a local commit, another `origin`, an extra remote and an unsaved file. `extra` has no mise configuration and ignores `*.log`. It installs T3 Code 0.1.16 from the official `linux-arm64` archive, pinned by digest in `src/t3-code.ts`, under the test's home folder, and starts a headless `t3 serve` on loopback with its data there, so no other T3 Code installation or data is involved. The test prepares an owner-only curl file with a ten-minute read-only session for the project list. It adds two projects of the operator's own: `work`, the folder that holds the workspaces, and `work/site`. The Node sets `workspaces.t3: true`.

On the Linux test machine, the test checks that:

1. The `t3` step's check reads the real server's project list, settles `work/site`, reads `work/other`, a folder inside the `work` project, as absent, and settles any folder when the Node has not opted in.
2. The first plan places `clone`, `tools` and `t3` for both entries, with nothing held, and one apply clones `tool`, trusts its mise configuration, installs `jq` and adds `work/tool` as a T3 Code project.
3. The existing `site` clone keeps its branches, checked-out branch, commit, remotes and unsaved file. T3 Code then has exactly the projects `work`, `work/site` and `work/tool`, none archived, and the first two keep their ids and records.
4. The next plan has no operation, and a second apply pushes nothing, leaves both clones as they were and leaves the T3 Code projects unchanged.
5. Withdrawing `site` with `null` plans only operations that stop monitoring its three steps, and leaves the clone and its project as they were.
6. Declaring `tool` absent in the Node's scope, with its values restated, plans the read of its clone first, then the `tools` and `t3` downs, then the `clone` down after both. One apply removes the `work/tool` T3 Code project, the mise trust and the checkout, and leaves `jq` 1.7.1 installed and the other projects as they were.
7. A second apply completes every operation without running a down. The read reports the clone already absent, the `tools` and `t3` steps name the absent clone, and the clone step reports that it already holds. Replacing the absent entry with `null` then plans nothing.
8. Three entries of `extra`, `kept`, `junk` and `busy`, are placed. `kept` gets an unpushed commit, `junk` an ignored `debug.log`, and `busy` a T3 Code thread, started headless with `t3 thread start`. Declaring all three absent fails the `kept` and `junk` clone downs and the `busy` `t3` down, which skips the `busy` clone down. The `tools` downs complete, and so do the `t3` downs of `kept` and `junk`. Each checkout stays with its commit or file, and `busy` keeps its project and thread.

The test stops the T3 Code server and removes `~/handspike-workspaces`, with T3 Code and its data, at the end. It leaves the Git and jq packages installed. Run `bun run rig:down` and close the tmux session afterward.

### Prove one workspace across the fleet

The fleet workspace test, `src/fleet-workspaces.rig.test.ts`, delivers one bootstrapped workspace to a Debian Node and a macOS Node on one Hub and removes it again, with the same worked example of the `handspike-recipes` skill. Start fresh Debian and macOS guests together with `bun run rig:up` in the detached session, check `bun run rig:status`, and run the file alone from the repository root. The guests need the same downloads as the workspace test, plus the `yq` release mise installs.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/fleet-workspaces.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

Each guest downloads its own tools and T3 Code build. The test prints the key lines of its proof, each on a line that starts with `[fleet workspaces]`.

As the operator's bootstrap, one script on the Mac uses Git with no account configuration to create a synthetic repository. The repository asks mise for `yq` 4.44.3 and holds one local record. The script bundles the repository once. The test copies that bundle to `/var/tmp/handspike-fleet-workspace/demo.bundle` on each guest, so one entry names the same remote for both Nodes. On each guest it then prepares Git, jq and curl, the pinned mise and T3 Code as the workspace test does, in `~/handspike-fleet-workspaces`. On Debian it installs Git, jq and curl with apt if needed. The macOS image already has them. The Hub plans from a Fleet configuration that takes the steps and variables from the skill, declares the entry in the `dev` scope, and tags both Nodes `dev` and `t3`. `node-a` is the Debian guest and `node-b` the macOS guest. Each pairs by approval through a relay of its own.

The test checks that:

1. `node plan` gives both Nodes the `clone`, `tools` and `t3` steps, with nothing held, and planning leaves both guests without a clone.
2. With `node-b` reported and its relay then refusing connections, `node apply node-a` completes every operation. `node apply node-b` exits 75, not pushed, and `node list` marks `node-b` behind while it has no clone.
3. Once its relay carries connections again, `node-b` catches up with no further command. `node list` shows both Nodes ready with `behind: false`, and `node-b` with a report newer than the reconnection.
4. Each Node holds the bootstrapped commit, with the bundle as `origin`, a clean tree, the record, a working `yq` 4.44.3 and exactly one T3 Code project, the workspace folder.
5. `node activity` shows each step planned and completed in one run per Node, `node-a`'s from its apply and `node-b`'s from the catch-up, and no step failed or interrupted.
6. The next plan of each Node is empty, and `node apply` has nothing to do.
7. Withdrawing the entry with `null` plans only operations that stop monitoring its three steps. After the apply, each clone and its T3 Code project stay as they were.
8. Declaring the entry absent in the `dev` scope plans, for each Node, the read of the clone, the `tools` and `t3` downs after it, and the `clone` down after both. With `node-b`'s relay refusing connections again, `node apply node-a` removes the clone, the mise trust and the T3 Code project, and leaves `yq` installed. `node apply node-b` exits 75, and its clone stays.
9. Once the relay carries connections again, `node-b` reports and removes its workspace with no further command. On each Node the activity shows the `clone` down completed after the `t3` and `tools` downs.
10. Replacing the absent entry with `null` plans nothing on either Node.

The test stops the T3 Code servers and Agents, and removes the guest folder and the bundle, at the end. It leaves the Debian packages installed. Run `bun run rig:down` and close the tmux session afterward.

### Prove shell startup files and Git settings

The shell and Git test, `src/shell-and-git.rig.test.ts`, applies the `handspike-recipes` skill's worked example, which it reads from `references/shell-and-git.md`, to two real Nodes at once: `node-a` is the Debian guest and `node-b` the macOS guest. Start both guests with `bun run rig:up` in the detached session, check `bun run rig:status`, and run the file alone from the repository root. The Debian guest needs access to the Debian mirrors when it lacks zsh or Git.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/shell-and-git.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

The test prints the key lines of its proof, each on a line that starts with `[shell and git]`. Each Node's account starts with a line of its own in `.zshrc` and a Git configuration that holds a credential helper, and the Debian account with the default `.profile` and `.bashrc`. The test checks on each Node that:

1. One apply settles the whole example, with nothing held, and a second has nothing to do.
2. Login and interactive shells of zsh and bash load the pieces of the base, operating system and tag scopes in that order. Git reads each declared key and still has the credential helper.
3. Lines that a tool adds to the startup files, and a Git key it sets, are not drift, and an apply keeps them.
4. An edit to the fleet's own file, a removed load line and a changed Git key are drift, and one apply corrects the three.
5. After the Node loses the tag, the next apply writes the files without its piece. The Git key the tag declared keeps its value, and a key declared absent is removed.
6. The account's own line in `.zshrc` is in no record of the Agent or the Hub.

The test removes the guest folder, `~/handspike-shell-and-git`, at the end. It leaves the Debian packages installed. Run `bun run rig:down` and close the tmux session afterward.

### Prove agent harnesses

The harness test, `src/harnesses.rig.test.ts`, applies the `handspike-recipes` skill's worked example, which it reads from `references/harnesses.md`, to two real Nodes at once: `node-a` is the Debian guest and `node-b` the macOS guest. Start both guests with `bun run rig:up` in the detached session, check `bun run rig:status`, and run the file alone from the repository root. The guests download the current release of each harness, about 700 MB each, and the Debian guest needs access to the Debian mirrors when it lacks Git. No harness signs in to an account.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/harnesses.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

The test prints the key lines of its proof, each on a line that starts with `[harnesses]`. Each account starts with settings of its own for Claude Code, a comment of its own in the Codex file, and an MCP server of its own in both. The plugin comes from a Git repository on the guest with two commits of one version. The test checks on each Node that:

1. One apply installs Claude Code, Codex, OpenCode, Grok and Antigravity through mise, sets the keys and installs the plugin at the pinned commit. A second has nothing to do.
2. Each of the five programs reports the MCP server, and the account's own settings and servers are still there.
3. A server that someone adds is not drift. A changed server, a changed setting in a JSON and a TOML file and a disabled plugin are, and one apply corrects them.
4. A new server address and a new commit of the same plugin version arrive with one apply. The option and the secret that a person saved for the plugin survive that, and the apply that enables it again.
5. After the declarations go and the plugin is declared absent, the server is gone from all five harnesses, and the plugin and its marketplace from Claude Code. A second apply removes the marketplace file and leaves nothing to do. What the account added stays.

The test removes the guest folder, `~/handspike-harnesses`, at the end. It leaves Git installed on Debian. Run `bun run rig:down` and close the tmux session afterward.

### Prove agent skills and instructions files

The agent skills test, `src/agent-skills.rig.test.ts`, applies the `handspike-recipes` skill's worked example, which it reads from `references/agent-skills.md`, to two real Nodes at once: `node-a` is the Debian guest and `node-b` the macOS guest. Start both guests with `bun run rig:up` in the detached session, check `bun run rig:status`, and run the file alone from the repository root. The guests download the current release of Claude Code, Codex, OpenCode and Grok, and the Debian guest needs access to the Debian mirrors when it lacks Git. No harness signs in to an account.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/agent-skills.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

The test prints the key lines of its proof, each on a line that starts with `[agent skills]`. Each account starts with a skill of its own, and settings of its own for OpenCode and Grok. The outside skills come from a Git repository on the guest with two commits. Claude Code, OpenCode and Grok send their prompts to a server that the test runs on the Mac, and Codex prints its prompt, which names the file of each skill, so the test reads what each program gives its model. Antigravity shows its skills only after a sign-in, so the test only reads its files. The test checks on each Node that:

1. The plan names a folder that someone made where a link belongs, and does not replace it. Once the folder is moved, one apply does everything, and a second has nothing to do.
2. The four programs load the shared skills and rules and the account's own skill. Only Claude Code loads the skill and the rule meant for it.
3. A skill that someone adds, and a file added to the checkout, are not drift. A changed and a deleted file in the checkout, a changed instructions file, a changed nested file and a changed link are, and one apply corrects them.
4. A new commit, a new text for a shared rule and a changed nested file arrive with one apply.
5. Removed skills and withdrawn rules leave every program, and the checkout goes. The account's own skills stay.

The test removes the guest folder, `~/handspike-agent-skills`, at the end. It leaves Git installed on Debian. Run `bun run rig:down` and close the tmux session afterward.

### Prove a procedure across two Nodes

The procedure test, `src/procedures.rig.test.ts`, proves [procedures](../../docs/procedures.md) with the shipped programs on two real Nodes at once: `node-a` is the Debian guest and `node-b` the macOS guest. Start both guests with `bun run rig:up` in the detached session, check `bun run rig:status`, and run the file alone from the repository root. It downloads nothing onto the guests.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/procedures.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

The test prints the key lines of its proof, each on a line that starts with `[procedures]`. The procedure's first stage works on `node-a` and its second on every Node tagged `client`, which is `node-b`. The test checks that:

1. `procedure plan` stops warning once both Nodes are Ready.
2. With the Hub stopped and started again while `node-a` works on the first stage, `node-b` has run nothing. The same run then goes on, runs each step once, and exits 0.
3. `node activity` shows each step of `node-a` planned and completed before anything of `node-b` is recorded, and holds no step output.
4. When a step of the second stage fails, `procedure run` exits 65, the step below it is skipped, and `procedure status` shows the stage as stopped.
5. With the cause fixed, a new plan and run with `--from clients` complete, and `node-a` runs nothing more.
6. A change to what a step did is neither reported nor repaired at a later check-in.

The test removes the guest folder, `~/handspike-procedures`, at the end. Run `bun run rig:down` and close the tmux session afterward.

### Prove a rollout across two Nodes

The rollout test, `src/rollout.rig.test.ts`, proves the [rollout stages](../../docs/procedures.md#roll-out-declarations-in-a-stage) of a procedure with the shipped programs on two real Nodes at once: `node-a` is the Debian guest and `node-b` the macOS guest. Start both guests with `bun run rig:up` in the detached session, check `bun run rig:status`, and run the file alone from the repository root. It downloads nothing onto the guests.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/rollout.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

The test prints the key lines of its proof, each on a line that starts with `[rollout]`. One recipe use places a file and a step on both Nodes. The procedure lists it for `node-a` in its first stage, and for every Node tagged `client`, which is `node-b`, in its last. The test checks that:

1. `node apply node-b` sends an unlisted file, holds the listed ones for their stage, and leaves `node-b` not behind.
2. When an apply is made while the Agent of `node-b` is off, catch-up sends the unlisted edit when it returns, and holds the listed ones.
3. `procedure run` delivers the listed declarations to both Nodes, and nothing else that is pending on `node-a`.
4. An edit to the use reaches neither Node by itself.
5. With the Agent of `node-b` off, `procedure run` exits 0 and names `node-b`. `procedure status` shows it as still to catch up.
6. When the Agent of `node-b` starts again, the Node takes the release with no other command, and applies the step once.

The test removes the guest folder, `~/handspike-rollout`, at the end. Run `bun run rig:down` and close the tmux session afterward.

### Prove a rollback across two Nodes

The rollback test, `src/rollback.rig.test.ts`, proves the [rollback](../../docs/procedures.md#roll-back) of a procedure with the shipped programs on two real Nodes at once: `node-a` is the Debian guest and `node-b` the macOS guest. Start both guests with `bun run rig:up` in the detached session, check `bun run rig:status`, and run the file alone from the repository root. It downloads nothing onto the guests.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/rollback.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

The test prints the key lines of its proof, each on a line that starts with `[rollback]`. The procedure's first stage works on `node-a`, its second rolls out a file to `node-b`, and its last works on both Nodes. The test checks that:

1. When a step of the last stage fails, `procedure run` exits 65 and the downs run in reverse, the last stage on both Nodes before the first. What the applies made is gone, and the rollout stage is named as delivered and not rolled back.
2. When the Agent of `node-b` is killed during an action, the run stops and rolls nothing back. After a rerun with `--from clients`, `procedure rollback` takes back the first stage too.
3. A down that fails stops the rollback with exit 65. A new plan holds only that down, and a second `procedure rollback` finishes without repeating a completed one.
4. With the Hub stopped and started again while a down works, the rollback goes on and runs each down once.

The test removes the guest folder, `~/handspike-rollback`, at the end. Run `bun run rig:down` and close the tmux session afterward.

### Prove the Mimir update across three Nodes

The Mimir update test, `src/mimir-update.rig.test.ts`, proves a [procedure](../../docs/procedures.md) on real software: it updates a [Mimir](https://github.com/dbtlr/mimir) server and its clients from 0.33.0 to 0.34.0 with the files in `fixtures/mimir-update/`. `node-a` runs the server in Docker on the Debian guest, `node-c` is a client on the same guest, and `node-b` is a client on the macOS guest. Start both guests with `bun run rig:up` in the detached session, check `bun run rig:status`, and run the file alone from the repository root.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/mimir-update.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

The guests need access to the Debian archive, GitHub and the GitHub container registry, for Docker, the pinned Codex in `src/toolchains.ts`, both Mimir releases and both server images. The test does the operator's part first: it installs Docker and Codex, starts the server at 0.33.0, and installs and pairs both clients. One guest cannot reach the other, so an SSH forward on the Mac carries `node-b` to the server.

The test prints the key lines of its proof, each on a line that starts with `[mimir update]`. The procedure's first stage updates the server in steps, and its last rolls out the recipe use that holds a client's CLI, skills and Codex MCP entry. The test checks that:

1. With 0.33.0 declared and installed everywhere, the first run completes and does not restart the server.
2. With 0.34.0 declared, both clients hold the change. A table planted in the server's database makes one of the new release's migrations fail. The procedure exits 65 and rolls back: the server answers as 0.33.0, and both clients still run 0.33.0 and read the board through their pairing.
3. The same failure with `--on-failure stop` leaves the server down and its database half migrated. The next run keeps the copy made before that, fails again, and restores it.
4. With the table gone and `node-b` cut off from the Hub and the server, the procedure exits 0 and names `node-b`. The server and `node-c` are on 0.34.0.
5. When its connections return, `node-b` takes the CLI and the skills with no other command. Its MCP entry, which names the CLI by its path, was right already.
6. No client then has anything to plan, and another run does not restart the server.

The test removes its guest folders and the server with its data at the end. Docker and its images stay on the Debian guest. Run `bun run rig:down` and close the tmux session afterward.

`src/mimir-update.test.ts` runs in CI without a rig. It composes the same files, and runs the server's steps against a scripted `docker` and `curl`, stopped or failing at the points where data could be lost.

### Prove mixed-tool recipes

The mixed recipe test, `src/mixed-recipes.rig.test.ts`, proves the [named recipe example](../../docs/fleet-configuration.md#compose-named-recipes) with real Git, uv, rustup and T3 Code, on each test machine. Start both guests with `bun run rig:up` in the detached session, check `bun run rig:status`, and run the file alone from the repository root. To run one guest, add `-t linux` or `-t macos`. The guests need the downloads of the workspace test, plus the pinned uv and rustup in `src/toolchains.ts` and a toolchain from the Rust release server.

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/mixed-recipes.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
)
```

The test prints the key lines of its proof, each on a line that starts with `[mixed recipes`. Two Nodes share each guest, each with its own home folder, state folder, T3 Code server and Agent, which has the Node's tools on its PATH. The operator installs the tools and makes a Python API and a Rust CLI with bare Git remotes on the guest. The recipes in `fixtures/mixed-recipes/` follow the fleet guide, add a `down` to each step, and let `uv-environment` take its environment folder as a `venv` input, which it passes as `UV_PROJECT_ENVIRONMENT`. Its check treats an existing folder as present when the step is absent, and its apply downloads no Python; `python-workstation-project` passes `venv: .venv-api`. The `handspike-recipes` skill teaches the same steps, and `src/mixed-recipes.test.ts` keeps the two the same, so a change to one of these steps needs a new run of this proof. On each test machine the test checks that:

1. One plan places the API's checkout, environment and editor registration, the CLI's checkout and toolchain, and the registration of an existing notes folder. The editor steps wait only for the API checkout, nothing registers the CLI and nothing creates the notes folder.
2. With `node-b` offline, `node-a` applies. A change to the API's environment addition then reaches `node-a` as one more apply. When `node-b` returns, it runs only the current plan, so it has the new environment folder and never the old one. Both Nodes then plan nothing and a second apply does nothing.
3. Declaring only the API's editor addition absent removes that registration. The checkout's `.git`, the environment and `uv.lock` keep their inodes and change times, and the CLI's toolchain is still the active one.
4. Moving the API into a named recipe plans three moves and no other operation. Nothing is reinstalled, the T3 Code project keeps its id, and a deleted environment is reported as drift under the new step name and repaired.
5. With the API absent and a thread in its T3 Code project, the editor down fails, the environment goes, and the engine skips the checkout's down, so the checkout stays. With the CLI absent and an unsaved file in its checkout, the toolchain goes and the clone down refuses until the file is removed.
6. Declaring the notes registration absent removes the project and leaves the folder and its file.

### Prove automatic upgrades while disconnected

Run these cases separately, **each on a fresh guest**. Start the rig as
[above](#run-a-hub-test), adding `--only linux` or `--only macos` to
`rig:up`. Check `bun run rig:status`. Remove your guest and close the tmux
session after each case. Set both variables only on the test command.
These cases change the starting state the ordinary adapter suites expect,
so keep the test name filter.

For the Debian guest run

```sh
(
  cd packages/test-rig || exit 1
  HANDSPIKE_RIG=1 HANDSPIKE_AUTO_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/apt.rig.test.ts -t 'automatic apt' \
    --reporter=verbose --disableConsoleIntercept --silent=false
)
```

On a fresh Debian guest, run the same command with `-t 'apt peer pins'`
to check native name conflicts and pinned dependencies. The local source
offers a client upgrade that would also upgrade a pinned library, then
one that works with the installed library. The Agent must hold the first,
install the second while disconnected and preserve the library's version
and automatic mark. The activity log must show one attempt after replay.
The case then declares the library with a range. Without `autoUpdate: true`
on the library, the Agent must hold a client upgrade that would move it.
With `autoUpdate: true`, both must advance together while disconnected, and a
client upgrade that needs a library outside the range must be held.

For each of the two macOS guests use the same command with
`src/mise.rig.test.ts -t 'macos guest.*automatic mise'` and then
`src/mise.rig.test.ts -t 'macos guest.*automatic Homebrew'`. The two
cases share the mise suite's pairing and relay setup. The Homebrew
case grants group write access to the disposable guest's Homebrew prefix.
Discard that VM afterward.

The relay cuts only the Hub connection. Each Agent uses the applied list
and checks at the first check-in after 15 seconds. The tests read the real
manager on the guest before allowing reconnect. They then check the
activity audit log, a drift snapshot taken after the change and the
next plan. Debian uses the guest-only apt source above to upgrade 18.1
to 18.2, hold preferred 19 and leave an eligible 18.3 alone after opt-out.
The mise case makes the configuration folder writable after disconnecting,
so jq advances inside its range. The Homebrew case advances the image's
older `python@3.14` and withdraws its declaration after reconnecting.

### Prove the encrypted Agent connection

The pairing test above proves the Agent connection and the CLI's verified requests with the shipped programs, including recovery after a cut link and a Hub restart. The connection proof below runs a proof program and a proof Hub instead, and stays for what only it covers on the test machines: a Hub that replaces its listener to renew its serving certificate, and the idle cost of a connection, which it measures.

The connection test needs both disposable machines. This test and the local TLS tests use `openssl` from `PATH`, either macOS LibreSSL or OpenSSL 3 or later. Handspike uses it to make a fresh trust anchor for the Hub, and each serving certificate the anchor signs, with their keys in memory. The proof leaves a guest executable on each disposable machine. Start from the repository root with no other rig in use.

```sh
(
  bun run rig:up || exit $?
  result=0
  (
    cd packages/test-rig || exit 1
    HANDSPIKE_CONNECTION_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
      bun run test src/connection.rig.test.ts --reporter=verbose --disableConsoleIntercept --silent=false
  ) || result=$?
  bun run rig:down || exit $?
  exit "$result"
)
```

The rig copies a compiled test program over its verified SSH setup connection. It passes disposable credentials and the certificate of the Hub's trust anchor on standard input. The guest opens no Agent port and runs no scheduled check-in. It uses the real CLI client to read fixture state, checks refusal of plaintext, a different Hub identity and exchanged caller credentials, then opens the Agent connection. A TCP relay on the Mac forwards encrypted bytes to the proof Hub. It drops the connection once. The test then stops the Hub listener and recreates it and the connection registry with a new serving certificate of the same anchor, as a restarted Hub issues one. The proof Hub reads its trust anchor from the encrypted store of a real Hub database at each start. Last, the test moves the Hub's clock to within 30 days of the certificate's end, and the Hub replaces its own listener. The guest holds only the anchor. Each time, a fresh probe must complete.

One local run on Apple silicon with Bun 1.4.5 gave the following measurements. They describe this rig only.

| Guest | First probe | After link loss | After Hub restart | After certificate renewal | Idle TLS bytes | Guest CPU time | Guest resident memory |
|---|---:|---:|---:|---:|---:|---:|---:|
| Debian 13 | 0.42 ms | 1,015 ms | 1,023 ms | 1,055 ms | 104 | 67.6 ms | 47.6 MiB |
| macOS 15 | 0.37 ms | 1,026 ms | 1,029 ms | 1,076 ms | 104 | 73.5 ms | 14.7 MiB |

The first probe starts on an open connection. Recovery times run from interruption to reply, including retry delay and up to one polling interval (10 ms) to observe reconnection. The 32-second idle sample spans two heartbeats. Bytes count both directions on the same socket, excluding TCP headers and SSH. CPU time and resident memory cover the whole guest test process, including the runtime. These samples do not measure a production Agent or prove recovery of a run.

## Scheduled jobs

Start both disposable guests and run this file alone from the repository root.

```sh
(
  cd packages/test-rig
  HANDSPIKE_RIG=1 HANDSPIKE_RIG_STATE="$PWD/../../.scratch/test-rig" \
    bun --bun vp test --run src/jobs.rig.test.ts --reporter=verbose
)
```

The compiled Agent and CLI pair with a scratch Hub. Each guest installs two
unattended jobs with a reviewed plan. One prints the account name as root,
the other fails as the managed account. The test disconnects the relay,
checks both local logs, reconnects and verifies the Hub's structured results.
A third job then runs until the test ends it. Changing it while it runs fails
and keeps its old schedule, which starts it again. Removing it while it runs
fails and stops later starts, and the Hub shows it as `not-scheduled`. The test
then withdraws the schedules and checks the history. Use fresh guests for a
repeat. The test leaves job logs and installation history on the guests.
