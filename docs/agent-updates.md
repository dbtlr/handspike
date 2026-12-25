# Check an update and recover an Agent

A serving Hub brings each paired Node's Agent and CLI to its own version. It
first sends the update call over the Agent connection. If that fails and the
Hub holds an SSH route to the machine, it reinstalls both programs over SSH.
You start nothing: upgrading the Hub starts the updates.

The update call restarts the Agent, so the Hub waits while the Agent works on
a run, including a stage of a procedure. The update starts after the Agent
reports the run's end. For the same reason, `node update` refuses while the
Agent is connected and works on a run.

## Read where an update stands

On the Hub, run `handspike-hub node list --fleet "$checkout"`. A Node whose
update has not finished has an `update` with a `state` and a `detail`.
`handspike state` on the Node shows the same detail.

| `state` | Meaning | What to do |
| --- | --- | --- |
| `step-1`, `step-2` | The update call or the reinstall over SSH is under way. | Wait. |
| `offline` | The Hub reached neither the Agent nor the machine. The Hub heard no acceptance of an update; if the answer was lost, the Agent may have accepted it. | The Hub tries again when the Agent connects and every 10 minutes. If the machine is up and the Node stays `offline`, check the Agent's service. |
| `operator` | An update failed. The Hub does not try this version again by itself. The Hub's log has a warning. | Read `detail`, then recover the Node. |

`update` is `null` when the Node is at the Hub's version, or when the Hub has
not started an update for it. After a new pairing through `pair`, the Hub waits
for the Agent's first report before it starts one.

An update that waits for a run to end is not shown: `update` is `null` or
keeps its last state. `handspike-hub node activity node-a` shows the run. If
the Agent died during the run, the Hub starts neither step by itself. While
the Node is disconnected, `handspike-hub node update node-a` starts them.

## Tell a sleeping machine from a build that does not start

An Agent that accepts an update restarts into the new build. If no report
arrives within 15 minutes, or the bound that `serve --update-call-bound`
names, the Hub reinstalls over SSH when it holds an SSH route to the machine.
Without a route, or when the reinstall fails too, it marks the Node `operator`.
The Hub replaces no program and does not touch the Agent on a machine that does
not prove the Node's current pairing, as when the route still leads to
[a machine that was replaced](pairing.md#when-an-adopted-node-becomes-a-new-machine).
The `detail` then says so.
The Hub cannot see the reason. A
laptop that went to sleep just after it accepted the update looks the same as
a build that does not start.

Check the machine first:

- If it was asleep, off or without a route to the Hub, wake or reconnect it.
  When the new build connects and reports, the Hub clears the state by itself.
  If the Hub was upgraded meanwhile, it then sends the Agent its own version.
- On a Mac whose Agent runs in the login session, log in to the desktop. The
  Agent starts only then.
- If the machine is awake and connected, check the service with
  `handspike-agent service status --check` as the managed account. The command
  fails unless the service stays up for three seconds, and says why. If the
  service is not loaded or is inactive, start it and check again. If the command
  itself does not run, or the service exits or keeps stopping, even when one
  check passes, the build does not work. Put a working Agent back.

## Put a working Agent back by hand

Use the machine's console or your own SSH access. The Hub needs neither.

1. Get an Agent build that starts on this machine. Use the version the Node ran
   before, or a corrected build of the Hub's version. Copy it to the machine.
2. As the managed account, in the folder that holds the build, check that it
   starts. Then replace the installed Agent:

   ```sh
   ./handspike-agent --version
   install -m 755 handspike-agent "$HOME/.local/bin/handspike-agent"
   ```

   **Keep the Agent's state folder**, by default
   `~/.local/state/handspike-agent/state`. It holds the pairing and the record
   of past runs. Do not pair again.
3. Restart the service:

   ```sh
   "$HOME/.local/bin/handspike-agent" service restart
   ```

   For a LaunchDaemon on macOS, run this command as root with the full path of
   the binary in the managed account's home.
4. On the Hub, run `handspike-hub node list --fleet "$checkout"` until the Node
   is `ready`.
5. If you put back the Hub's version and the CLI is at that version too, the Hub
   clears the state by itself. If you put back an older version, the Node stays
   `operator`, so that the Hub does not send the same build again. A Hub
   upgraded since the Agent accepted the update sends its own version instead,
   once the Agent reports. Otherwise, replace the build in the Hub's builds
   folder, or upgrade the Hub to a version that starts. After you replace the
   build, run:

   ```sh
   handspike-hub node update node-a
   ```

A Node with a network recovery hold has more limits on updates. Follow
[Network changes and recovery](network-recovery.md) for it.
