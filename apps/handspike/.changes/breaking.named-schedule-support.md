- Refuse a schedule that names a Node promptly when its Agent has not announced support, so the Hub can keep working.

### Migration

**Affected surface.** Schedules with `on.nodes` on the schedule itself. A list on the recipe alone needs no change.

**Why.** An older Agent can keep sending heartbeats without answering the task, leaving other work waiting for 30 minutes.

**Before and after.** Even Agents that could already run these schedules must now announce support when they connect. Without that announcement the Hub refuses the run on that Node and records an instruction to update the Agent.

**Steps.**

1. Update and restart the Agents of the named Nodes before updating the Hub.
2. Update the Hub before adding a new schedule with a Node list.

**Validation.** Check the next due run in `handspike history` for each named Node. Updating the Agent does not replay a refused run.
