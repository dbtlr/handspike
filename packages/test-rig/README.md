# @handspike/test-rig

The test rig starts throwaway test machines on the development Mac, so that work on the Hub and the Agent is tried on a fresh machine before it touches a real Node.

The rig has three test machines, all [Tart](https://tart.run) virtual machines on arm64. The first two start by default:

- `handspike-rig-linux-<owner>`: Debian 13, booting systemd. Cloned from a Cirrus Labs base image pinned by digest.
- `handspike-rig-macos-<owner>`: macOS 15, with Remote Login on. Cloned from a Cirrus Labs base image pinned by digest.
- `handspike-rig-ubuntu-<owner>`: Ubuntu 26.04 LTS, started with `--only ubuntu`. Made from Ubuntu's own cloud image, as [The Ubuntu image](#the-ubuntu-image) describes.

`<owner>` is eight hexadecimal digits, a hash of the path of the state directory that the rig was started with. The name of a test machine therefore tells which state directory it belongs to, and which checkout when that is the checkout's default state directory.

The rig mounts no Mac folder into a test machine, and starts it with `--no-graphics --no-clipboard`, so a command that goes wrong as root has no mounted path to the Mac's files. A test machine does have network access through the Mac, which is how the Mac reaches it. So the Mac's own listening services, such as Remote Login when it is on, are reachable from a test machine, and a command that acts on the network, such as one that joins a tailnet, can reach beyond it.

Each test machine accepts an SSH password login to an administrator account named `user`, whose `sudo` asks for the same password. That password is the test machine's bootstrap credential. The rig generates it when the test machine starts and keeps it only in the rig's state directory, so the repository holds no credential. It reaches the test machine on the standard input of `tart exec`, never in a command's arguments or environment on the Mac.

The Cirrus Labs base images come with an account named `admin` whose password is publicly known. Before `up` returns, the rig configures each test machine to refuse SSH logins to it. Until then, from boot, that login is open on the test machine's address on the Mac's private network. The rig keeps using `admin` only through `tart exec`, which acts as the machine's console. The Ubuntu test machine has no such account: `user` is its only account with a password, and `tart exec` acts as root.

Each start generates new SSH host keys, so every test machine has an identity of its own.

On macOS, SSH access does not imply a desktop session. Run the Agent in the foreground for a headless check.

## Requirements

- macOS on Apple silicon, with Tart 2.42 or later. The first start pulls the base images: about 2 GB for Debian and 30 GB for macOS. The first Ubuntu start downloads 0.9 GB.
- OpenSSH 8.4 or later, for `SSH_ASKPASS_REQUIRE`.

macOS runs at most two macOS virtual machines at once, and other projects on the Mac may hold one of them. When none is free, the macOS test machine cannot start, and `up` fails with Tart's error. The Debian and Ubuntu test machines do not count against that limit.

## Commands

Run these from the repository root.

- `bun run rig:up`: start the Debian and macOS test machines, then print how to reach each. Add `--only linux`, `--only macos` or `--only ubuntu` to start one. Repeat `--only` to start several, such as `--only linux --only ubuntu`.
- `bun run rig:status`: print how to reach this checkout's test machines, or `No test rig runs.` when no test machine exists on the Mac. It exits with status 1 when this checkout's state and its virtual machines disagree, and names `rig:down`. It also exits with status 1 when only another rig exists, and names that rig's owner.
- `bun run rig:down`: stop and remove this checkout's test machines and the rig's state. It never removes a test machine that another checkout started. When only those exist and this checkout has no state to clear, it removes nothing, names their owner, and exits with status 1.
- `bun run rig:down --guest <name>`: remove one test machine, whoever started it. Read [Remove an abandoned test machine](#remove-an-abandoned-test-machine) first.

There is one rig on the Mac at a time. `up` refuses to start while any test machine exists, or while the state directory holds a `rig.json`. So `up --only macos` after `up --only linux` is refused too. The refusal names `rig:down` only when the rig is this checkout's own. For any other rig it names the owner and says to wait.

`down` succeeds when no test machine exists, and when it only clears state that an earlier rig of this checkout left behind. It needs no `rig.json`, so it also removes the test machines of an interrupted `up`. It keeps the state and exits with status 1 when `rig.json` names a test machine that still exists but whose `<owner>` is not this checkout's. That happens when the checkout was moved while its rig ran, or when an older version of the rig, which gave names no `<owner>`, started it. [Remove an abandoned test machine](#remove-an-abandoned-test-machine) says what to do.

When `up` fails partway, it removes the virtual machines it cloned and its own state files before it reports the failure. If a virtual machine's `tart run` ends while `up` waits on it, `up` stops waiting on that machine and fails with Tart's log, once the other test machines have finished starting. When a failed `up` leaves a test machine of its own behind, its error names it and `rig:down`; when removing them fails too, the error gives both failures and `rig:down`.

Once the base images are cached, `up` starts the default test machines in about 30 seconds, and `down` removes them in under a second.

### The Ubuntu image

Cirrus Labs publishes no image for Ubuntu 26.04, so the rig starts from the cloud image that Canonical publishes. `src/machines.ts` pins the image and the package of Tart's guest agent by SHA-256. The first start downloads and checks both, then keeps two files in `~/Library/Caches/handspike-test-rig/`, which every checkout shares:

- The image as a raw disk, because Tart cannot run the published qcow2 format. The disk has never booted, and each test machine starts from its own copy.
- A cloud-init seed disc, which the test machine can only read. It installs the guest agent at the first boot and creates no account. It holds no secret.

A changed pin makes a new folder there. Delete the old one by hand when no Ubuntu test machine runs, because a running one still has its seed disc attached.

To move to a newer image, or when the pinned one is no longer published, take a dated folder from <https://cloud-images.ubuntu.com/releases/resolute/>, check the signature of its `SHA256SUMS` against the key that `src/machines.ts` names, and change the URL and the checksum together. Then run the integration test.

### Wait for a busy rig

When another checkout has the rig, wait until no test machine exists, then start:

```sh
while tart list --source local --quiet | grep -q '^handspike-rig-'; do sleep 15; done
bun run rig:up && echo 'The rig is yours.'
```

If `up` refuses, run nothing that needs the rig. When the refusal names another rig, another checkout started first, so wait again. When it names `rig:down`, this checkout has a rig or its state, so clear that first. In a script, stop when `up` fails.

The rig takes no lock. Two `up` commands that overlap can both find no test machine and both start. With separate state directories, neither removes the other's test machines, but together they can exceed the limit on macOS virtual machines, and the later one then fails with Tart's error. With the same state directory they interfere: the slower one can remove the state that the other recorded.

### Remove an abandoned test machine

A refusal says `owner unknown` when no checkout in `git worktree list` has the default state directory that the name stands for, or when git cannot list the checkouts. If `git worktree list` fails, any checkout can be the owner. Otherwise the test machine belongs to one of these:

- A rig integration test that runs now. Those tests keep their state in a directory of their own.
- A checkout that was moved or removed while its rig ran, or a test that was stopped partway. Its test machines are abandoned.
- Another clone of the repository, or a checkout whose version of the rig gives test machines no `<owner>`.

Remove a test machine only when you know that nobody uses it. First make sure that no rig integration test runs and that no session in another checkout or clone uses the rig. If you cannot tell, ask or wait. Then name the test machine in full:

```sh
bun run rig:down --guest handspike-rig-linux-1a2b3c4d
```

The command removes that virtual machine alone. The state that its rig recorded stays. When the owner is a checkout, its next `rig:down` clears that state. The state of a rig integration test stays in a folder under `.scratch/tests/` of the checkout that ran it, until someone deletes the folder.

### Reach the test machines

`up` prints a block for each test machine:

```text
handspike-rig-linux-1a2b3c4d (linux)
  address   192.0.2.10:22
  user      user
  password  .scratch/test-rig/handspike-rig-linux-1a2b3c4d.password
  host keys ssh-ed25519 AAAA...
            ecdsa-sha2-nistp256 AAAA...
  ssh       SSH_ASKPASS=.scratch/test-rig/handspike-rig-linux-1a2b3c4d.askpass SSH_ASKPASS_REQUIRE=force ssh -F none -o 'UserKnownHostsFile=".scratch/test-rig/known_hosts"' -o GlobalKnownHostsFile=none -o StrictHostKeyChecking=yes -o PubkeyAuthentication=no -o PreferredAuthentications=password -o NumberOfPasswordPrompts=1 -o ConnectTimeout=5 -p 22 user@192.0.2.10
```

The rig reads host keys inside the test machine so its own `known_hosts` trusts them before the first login. The `ssh` line is the command the rig itself logs in with: it trusts only the rig's `known_hosts`, not the Mac's own SSH configuration or known hosts, and never offers a key.

To run a script as root on a Linux test machine by hand, pipe it in:

```sh
tart exec -i handspike-rig-linux-1a2b3c4d sudo bash -s < script.sh
```

- Do not redirect the standard input of the script inside the script. `bash -s` reads its next line from there, so the script ends at once.
- Stop every background process before the script ends. One that is left keeps the pipe open, and the command hangs.
- Write long output to a file on the test machine, and read that file afterwards.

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
type MachineKind = 'linux' | 'macos' | 'ubuntu';

type Machine = {
  name: string; // handspike-rig-<kind>-<owner>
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
  only?: MachineKind[]; // defaults to linux and macos
};

type DownOptions = RigOptions & {
  guest?: string; // the full name of one test machine to remove, whoever started it
};

function up(options?: UpOptions): Promise<Rig>;
function status(options?: RigOptions): Promise<Rig | null>;
function down(options?: DownOptions): Promise<{ removed: string[] }>; // names of the test machines it removed
```

`up` returns once each test machine is ready: a password login as `user` succeeds, and `sudo` accepts the password.

`status` returns null when no test machine exists and the state directory holds no `rig.json`. It returns the rig when `rig.json` names exactly the test machines of this state directory, all of them running, at the addresses they have, with the host keys it recorded. Each start makes new host keys, so a test machine from a later start does not pass, even at the same address. When the record and those test machines disagree, it throws an error that names `rig:down`. When the state directory has no rig but another rig exists, it throws an error that names the other rig's owner. The commands use the default state directory; a caller that passed its own `stateDir` clears it with `down` and the same `stateDir`.

`down` removes the test machines whose names carry the `<owner>` of the state directory, whether or not `rig.json` lists them, and the rig's files. When it finds neither and another rig exists, it throws an error that names the other rig's owner. When `rig.json` names a test machine that exists with another `<owner>` or none, `down` keeps the files and throws an error that names the test machine.

With `guest`, `down` removes the test machine with exactly that name and touches no state directory. It throws when the name does not start with `handspike-rig-` or no such test machine exists.

## Tests

Leave `HANDSPIKE_RIG` unset for `bun run verify`. Only run the real integration test on an idle rig host. No other checkout can use the rig during this test. Do not run package test suites beside a rig test: they compete for the same Mac, and either can run out of time. Work that you did not start here counts too. A push to an open pull request can start a verify run on the same Mac, and a reviewer in another checkout can run tests there. So run the rig tests before you open the pull request, or wait until that work has ended.

Keep the whole output of each rig run in a file until you have judged the run. A failure that does not repeat cannot be explained from its last lines:

```sh
HANDSPIKE_RIG=1 bun --bun vp test --run src/privileged.rig.test.ts > ../../.scratch/privileged-rig.log 2>&1
```

When you add or change a rig test, break the part it covers once and see the test fail. Otherwise it can pass because something else produced the expected result.

`bun run test` runs the unit tests. With no rig running, run the integration test from `packages/test-rig`. It starts a real rig of all three test machines, logs in to each with its password, and removes the rig, twice:

```sh
HANDSPIKE_RIG=1 bun --bun vp test --run src/rig.integration.test.ts
```

The device access test starts its own rig too, and proves `handspike access` against real SSH and sudo. Run it from `apps/handspike`, also on an idle rig host:

```sh
HANDSPIKE_RIG=1 bun --bun vp test --run src/access/access.rig.test.ts
```

The privileged change test starts its own rig of Debian and Ubuntu, and follows `docs/privileged.md` there with real systemd, sudo and root. It takes about a minute. Run it from `apps/agent`, also on an idle rig host:

```sh
HANDSPIKE_RIG=1 bun --bun vp test --run src/privileged.rig.test.ts
```

The apt change test starts the same rig and lets the shipped recipe adopt, install, upgrade, uninstall and hand back packages made for the test, with real apt and dpkg. It takes five to six minutes. Run it from `apps/agent`, also on an idle rig host:

```sh
HANDSPIKE_RIG=1 bun --bun vp test --run src/apt.rig.test.ts
```

The apt source test publishes a signed repository on loopback in each guest. It checks source review, key rotation, interrupted refresh and recovery, then verifies a separate package install. It also checks the retirement of a source that no group declares any more. It needs network access to install GnuPG in a guest that lacks it. Run it from `apps/agent` on an idle rig host.

```sh
HANDSPIKE_RIG=1 bun --bun vp test --run src/apt-sources.rig.test.ts
```

The apt update test starts the same rig and lets the task `update` of the shipped recipe upgrade packages made for the test, beside a reviewed apply and the automatic updates of the system. It takes about three minutes. Run it from `apps/agent`, also on an idle rig host:

```sh
HANDSPIKE_RIG=1 bun --bun vp test --run src/apt-update.rig.test.ts
```

The apt schedule test starts the same rig and pairs both guests with one Hub, whose clock it moves. The schedule of the shipped recipe names one of them, and then the other. It checks which Node upgrades, missed and owed runs, restarts, a Node that the schedule stops naming while it is away, a managed repository and the automatic updates of the system. It takes about three minutes, and needs network access to install GnuPG in a guest that lacks it. Run it from `apps/agent`, also on an idle rig host:

```sh
HANDSPIKE_RIG=1 bun --bun vp test --run src/apt-schedule.rig.test.ts
```

CI leaves `HANDSPIKE_RIG` unset because it runs on Linux without Tart.
