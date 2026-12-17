- Require reviewed network changes for selected VPN and firewall packages on apt and Homebrew, even without a recipe marker.

### Migration

**Affected surface.** Package recipes and unattended upgrades for the names listed in `docs/packages.md`.

**Why.** An install, upgrade or removal can interrupt the Agent’s connection to the Hub.

**Before and after.** An item such as `{manager: apt, name: ufw, version: latest, autoUpdate: true}` becomes `{manager: apt, name: ufw, version: latest}`.

**Steps.**

1. Remove `autoUpdate: true` for the listed packages. Deliver the new policy to older Agents or update the Agents.
2. Review the plan and pass its digest with `--digest` when applying a network change.

**Validation.** Check that the plan shows fresh connection checks for a listed package change and that the Node is current after approval and verification.
