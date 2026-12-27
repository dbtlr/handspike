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
- **Task** — a named recipe operation that changes or inspects items already on a Node, without changing which are managed.
- **Schedule** — a fleet-configured set of due times that runs one task or an ordered list.
- **Run** — one operator request or due time carried out on its Nodes under a single ID.
- **Finding** — a dated problem that a task's check reported about one subject.
- **Installation** — one use of a recipe on a Node, currently configured or still holding managed items, even offline.
- **Revision** — the identity of the recipe bundle and the inputs for one installation. A plan revision also covers the verified managed items and all configured group inputs for that recipe. A run revision covers those group inputs, the recipe settings, the task and its input.
- **Plan** — a dated preview of one installation's steps bound to its plan revision and observed state.
- **Adoption** — accepting management of an existing item without installing it again.
- **Handback** — explicitly ending management while leaving an item in place.
