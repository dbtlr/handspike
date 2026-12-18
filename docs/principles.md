# What belongs in Handspike

Handspike lets a person or an AI describe how one Node or a fleet should be
set up, inspect the work each Node needs, and find out what actually happened,
even if a Node was asleep when the work started.

1. **The fleet chooses the outcome.** An operator should be able to change
   which tools a fleet uses, when they advance and how they fit together by
   editing a recipe. A fleet can choose its firewall. Handspike still has to
   check that the operator can get back in after a firewall change.

2. **Build the machinery a recipe would otherwise have to reinvent.**
   Start with a recipe built from primitives and lanes. If the difficulty
   is combining existing steps, improve composition. If every fleet would
   have to track the same facts across runs and native tools, consider a
   lane with tested adapters. Registering a checkout with a particular editor
   belongs in a fleet’s recipe. Tracking installed packages, available upgrades
   and drift across managers earns a lane.

3. **Respect the Node as it is.** Use a working native installation in place.
   Let the tool decide what it supports within the fleet’s declared bounds.
   A setting can match a declaration before Handspike ever touches it.
   Cleanup of shared state needs evidence of ownership.

4. **Make each change explainable.** Show what would change, what actually
   ran, what remains held and what is unknown. A newer package,
   a change on the Node and permission to upgrade are three different facts.
   Keep the evidence needed to explain Handspike’s work. General monitoring
   and alerting belong to the fleet’s monitoring tools.
