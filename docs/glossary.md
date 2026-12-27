# Handspike terms

- **Node** — a machine registered under one name on a Hub.
- **Hub** — the service that owns the Node directory and records contact.
- **Agent** — the process on a Node that connects to its Hub.
- **Operator** — a person or program administering the Hub.
- **CLI** — the operator’s command-line client, `handspike`.
- **Pairing** — the operator’s association of a Node name with a credential for that Hub.
- **Last seen** — the Hub’s UTC time of the latest authenticated Agent heartbeat it recorded.
- **Recipe** — a fleet-authored module that exposes a capability.
- **Inventory task** — a named read that turns selected group inputs into typed public observations.
- **Installation** — one use of a recipe on a Node, currently configured or still holding managed items, even offline.
- **Revision** — the identity of the recipe bundle and the inputs for one installation. A plan revision also covers the verified managed items and all configured group inputs for that recipe.
- **Plan** — a dated preview of steps for one Node, bound to the state they were worked out from. A recipe's plan covers one installation and its plan revision. An access plan covers the Node's login accounts.
- **Adoption** — accepting management of an existing item without installing it again.
- **Handback** — explicitly ending management while leaving an item in place.
- **Device** — something that connects with its own key, known by one name and one public key, and approved for login accounts on Nodes.
- **Starting login** — the account on a Node that the operator can already log in to, from which access to its other accounts is changed.
- **Default login** — the account an interactive login to a Node uses when none is named.
- **Managed key** — a device's public key on one account that Handspike installed or took over, and may therefore offer to remove.
