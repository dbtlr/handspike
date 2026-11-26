# @handspike/test-rig

The test rig starts throwaway test machines on the development Mac, so that work on the Hub and the Agent is tried on a fresh machine before it touches a real Node. A test machine is a Satellite: nothing manages it until a test makes it a Node.

The rig has two test machines:

- `handspike-rig-linux`: a Debian 13 container that boots systemd, so that it runs services and per-user services as a Linux Node does.
- `handspike-rig-macos`: a macOS virtual machine cloned from a pinned Cirrus Labs base image, with Remote Login on.

Each test machine accepts an SSH password login to an administrator account named `user`, whose `sudo` asks for the same password. That password is the machine's bootstrap credential ([ADR-0033](../../docs/decisions/0033-the-hub-makes-a-machine-a-node-over-ssh.md)). The rig generates it for each test machine when the test machine starts, and keeps it only in the rig's state directory. The repository holds no credential.

## Requirements

- macOS on Apple silicon.
- [OrbStack](https://orbstack.dev) as the Docker engine. The rig reaches the Linux test machine at its container address, which OrbStack routes to the Mac and Docker Desktop does not.
- [Tart](https://tart.run). The first start pulls the macOS base image, about 30 GB.
- OpenSSH 8.4 or later, for `SSH_ASKPASS_REQUIRE`.

macOS runs at most two macOS virtual machines at once. When two already run, the macOS test machine cannot start, and `up` fails with Tart's error.

## Commands

Run these from the repository root.

- `bun run rig:up`: start both test machines, then print how to reach each. Add `--only linux` or `--only macos` to start one.
- `bun run rig:status`: print how to reach the test machines that run.
- `bun run rig:down`: stop and remove every test machine and the rig's state.

`up` refuses to start while any test machine exists, and names `rig:down` as the fix. `down` succeeds when nothing is there. When `up` fails partway, it removes what it started before it reports the failure.

`up` prints a block for each test machine:

```text
handspike-rig-linux (linux)
  address   192.0.2.10:22
  user      user
  password  .scratch/test-rig/handspike-rig-linux.password
  host key  ssh-ed25519 AAAA...
  ssh       SSH_ASKPASS=.scratch/test-rig/handspike-rig-linux.askpass SSH_ASKPASS_REQUIRE=force ssh -o UserKnownHostsFile=.scratch/test-rig/known_hosts -o PubkeyAuthentication=no user@192.0.2.10
```

The host key is read from inside the test machine, not over SSH, so a test can declare it and check that the first contact pins it.

## State

The rig keeps its state in `.scratch/test-rig/` at the repository root, which git ignores. Each file is readable only by its owner.

- `rig.json`: the test machines that run, in the shape `describe` returns.
- `<name>.password`: the bootstrap credential, one line.
- `<name>.askpass`: a script that prints the password, for `SSH_ASKPASS`.
- `known_hosts`: one line per test machine, from its host key.
- `<name>.log`: the output of `tart run` for the macOS test machine.

`down` deletes the directory. It leaves the Linux image and the macOS base image cached, so the next `up` starts in seconds.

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
  hostKey: string; // "<type> <base64>", as in a known_hosts line
};

type Rig = {
  stateDir: string; // absolute path
  knownHostsFile: string; // absolute path
  machines: Machine[];
};

type RigOptions = {
  stateDir?: string; // defaults to .scratch/test-rig at the repository root
  only?: MachineKind[]; // up only; defaults to both
};

function up(options?: RigOptions): Promise<Rig>;
function describe(options?: RigOptions): Promise<Rig | null>; // null when no rig runs
function down(options?: RigOptions): Promise<{ removed: string[] }>; // names of what it removed
```

`up` returns once each test machine accepts TCP connections on port 22. `down` removes every container and virtual machine whose name starts with `handspike-rig-`, whether or not the state directory lists it.

## Why the container is privileged

systemd as the first process needs to manage cgroups and mount file systems, which an unprivileged container cannot do. The Linux test machine runs with `--privileged` and its own cgroup namespace. That gives it root over OrbStack's Linux virtual machine, not over the Mac, and the test machine is thrown away after use.

## Tests

`bun run test` runs the unit tests. The integration test starts a real rig, logs in to each test machine with its password, and removes the rig, twice. It runs only when `HANDSPIKE_RIG=1` is set:

```sh
HANDSPIKE_RIG=1 bun --bun vp test --run src/rig.integration.test.ts
```

CI does not set it, because CI runs on Linux without Tart.
