# Keep packages and dotfiles in sync on a Mac

Use a disposable [macOS test machine](../packages/test-rig/README.md) for this
exercise. One Fleet checkout supplies both [Homebrew packages](packages.md)
and [dotfiles](files-and-links.md). A second apply picks up an edit to that
checkout using the original pairing. An agent with the `handspike-recipes`
skill can write this checkout from a plain description of the Mac. See
[Composing a Node's configuration](fleet-configuration.md).

## Prepare the test machine

Build each program with `bun run build` in its package on the development Mac.
Copy `apps/hub/dist/handspike-hub`, `apps/agent/dist/handspike-agent` and
`apps/handspike/dist/handspike` into `~/pilot/bin` in the VM. Run all three
inside the VM on loopback. This tests local operation only.

Have the operator prepare a standard account with login access, developer
tools and a working Homebrew installation writable by that account. The rig's
default login is an administrator and Homebrew may belong to another account.
Set up access before the exercise. Neither apply needs sudo.

Run the following blocks in order in one Bash session as the standard user
inside the VM. Put Homebrew on PATH first. Start with a fresh home, no
existing Handspike state, and neither formula nor dotfile present. Check that
`admin` is absent from the groups, `brew list` succeeds and the four items
are absent before continuing. Stop if a command fails or the result differs
from the description.

```sh
cd ~/pilot
set -o pipefail
export PATH="$PWD/bin:$PATH"
id -Gn
brew list --formula
ls -la ~
```

## Declare the first revision

Give this Node permission to [apply its own plan](fleet-configuration.md#grant-apply).
Use one base layer for the two files and the formula.

```sh
mkdir -p checkout/fleet/hosts checkout/layers/base/files
cat >checkout/fleet/hosts/node-a.yaml <<'YAML'
name: node-a
os: darwin
access: user
grants: [apply]
YAML

base=checkout/layers/base
cat >"$base/packages.yaml" <<'YAML'
items:
  - {manager: brew, name: hello}
YAML
cat >"$base/files.yaml" <<'YAML'
"~/.vimrc": {mode: "0600"}
"~/.inputrc": {mode: "0644"}
YAML
printf 'set number\n' >"$base/files/.vimrc"
printf 'set editing-mode vi\n' >"$base/files/.inputrc"
```

## Pair once and apply

Start the Hub first so it creates its database and its trust anchor. It
serves HTTPS at `https://127.0.0.1:7420`, with a certificate for the listen
host. Wait until the Hub is listening before pairing. Pair the stopped Agent
as [Pair a Node with the Hub](pairing.md#pair-without-waiting) describes:
send the pairing request, approve the code it prints, and run `pair` again to
finish. Pairing again would need `--replace`.

```sh
handspike-hub serve --fleet "$PWD/checkout" >hub.log 2>&1 &
```

The Agent opens its Agent connection to the Hub, so the Hub needs no route to
the Mac. Keep the Hub serving: `handspike-hub node apply`, `node update` and
`node inventory --refresh` need it, and `node apply` plans from the checkout
that `serve --fleet` names.

```sh
code=$(handspike-agent pair --hub https://127.0.0.1:7420 --node node-a --no-wait |
  sed -n 's/.*"code": *"\([^"]*\)".*/\1/p')
handspike-hub node approve node-a --code "$code"
handspike-agent pair --hub https://127.0.0.1:7420 --node node-a
handspike-agent serve --check-in-interval 10 >agent.log 2>&1 &
```

Wait for the first report. Pairing alone does not establish that the Agent
has reported. Check for successful file and package captures from `node-a`
and a plan to write both dotfiles and install `hello`, with nothing held.
If the Hub is waiting for a current capture, allow the Agent to check in
again and repeat these checks. Stop on a failed capture.

```sh
handspike state
handspike plan
```

```sh
handspike apply --yes
brew list --formula --versions hello
cmp "$base/files/.vimrc" ~/.vimrc
cmp "$base/files/.inputrc" ~/.inputrc
stat -f '%N %Su %Lp' ~/.vimrc ~/.inputrc
handspike plan
```

Check for three completed operations, a version for `hello`, two successful
comparisons and files owned by the managed account with modes 600 and 644
respectively. The next plan should be empty.

## Change the checkout

Keep both services running. Add a formula and change one file.

```sh
printf '  - {manager: brew, name: tree}\n' >>"$base/packages.yaml"
printf 'set expandtab\n' >>"$base/files/.vimrc"
handspike plan
```

The package selection changed. An immediate plan can hold **both** formulas
while the file is ready to write. Wait for a report covering the new selection
and repeat `handspike plan` until it shows just the `.vimrc` update and the
`tree` install, with nothing held. Check `handspike state` if reports stop
arriving or the hold persists.

```sh
handspike apply --yes
brew list --formula --versions hello tree
cmp "$base/files/.vimrc" ~/.vimrc
cmp "$base/files/.inputrc" ~/.inputrc
stat -f '%N %Su %Lp' ~/.vimrc ~/.inputrc
```

Check for two completed operations, versions for both formulas, matching
files and the same owners and modes. After the next check-in, confirm the
Node is current and the plan has no changes, held work or operations it
cannot apply.

```sh
handspike state
handspike plan
```

Remove the disposable VM with `bun run rig:down` from the
development checkout that started the rig.

## Observed result

On macOS 15.7.7 the first apply wrote both files and installed `hello`
2.12.3. After the package capture caught up, the second wrote only
`.vimrc` and installed `tree` 2.3.2. Both comparisons passed after each
apply. Both plans after apply were empty. The recipe needed no custom
script or scheduled job. The example leaves versions unpinned.

## Repeat the pilot with a separate Hub

To try the [operator skill](../.agents/skills/handspike-operator/SKILL.md)
across a network, keep the Fleet checkout and Hub on the development Mac.
Use a scratch database. Give each guest its own exercise with a fresh Hub.
Use the rig's [delivery test](../packages/test-rig/README.md#prove-delivery-over-the-agent-connection)
as a reference for the relay. It forwards encrypted traffic to the Hub
and lets the operator interrupt the route without stopping either program.

1. Serve the checkout with `--fleet`. Give `serve --name` the host in the
   HTTPS origin the guest uses. Put the Agent and CLI on the guest.
   Use the skill's private handoff example, then run the Agent with
   `serve --check-in-interval 10`. Set `checkInInterval: 10` in the Node
   declaration for this exercise.
2. Check for `pending`, then `paired` after approval, then `ready` with a
   first report. Refresh inventory from the Hub. On the Mac guest, apply
   the two revisions above using the reviewed plan digests. Compare the
   guest files with the expected contents, owners and modes on each pass.
   The checkout stays on the Hub, so the local `cmp` paths above do not
   apply. For Debian, declare a user Node with `os: debian`, the apply
   grant and one home file instead of the Mac recipe.
3. Hold the relay closed until the Hub shows `reported`. Edit one declared
   file on the Hub. Review `handspike-hub node plan node-a --fleet "$checkout"`.
   Apply that digest with `handspike-hub node apply node-a --yes --digest "$digest"`.
   Expect `not-pushed` and a behind Node. Check that the guest file has
   not changed.
4. Restore only the route. Run `handspike-hub node list --fleet "$checkout"`
   until the Node shows `ready`, a new `lastReportAt` and `behind: false`.
   The Agent can reconnect while the write is still pending. Once the
   Node catches up, verify the edit, an empty plan and one completed write
   across the runs for this change. Check again after another report.

### Results on disposable guests

On 2026-12-15, Debian 13.7 and macOS 15.7.7 both passed those checks.
The rig used test builds and a separate scratch Hub for each guest.
The operator used the rig's SSH access for setup and commands. The Hub
held no SSH route. The Agents ran in the foreground. This exercise did
not test desktop login, service persistence or cloud provisioning.

The operator prepared the Mac account and writable Homebrew before
pairing. The account had no admin membership. Both applies ran without
sudo. The first completed three operations and the second completed two,
with the same formula versions and file modes as above. The second plan
held both formulas until the new selection had a current capture.

During the outage, both Hub applies exited 75. The Mac added `set ruler`
to `.vimrc` after reconnecting. Debian updated its single file. Each Node
completed one more write without another approval or apply. After another
check-in, the run records showed six completed operations in total on
macOS and two on Debian. Neither Node was behind.

The [pairing test](../packages/test-rig/README.md#prove-pairing-on-the-guests)
exercised replacement separately on both guests. An Agent with a fresh
state folder and new credentials needed explicit approval to replace the
pairing under the same Node name. Restoring connectivity to the same Hub
origin preserved the original pairing during the outage test.
