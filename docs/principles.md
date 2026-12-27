# What belongs in Handspike

1. **Earn each capability with a real use.** The first useful question is whether a Node has reached its Hub and when the Hub last heard from it. Keep the answer available to a headless operator.
2. **Keep machine identity independent of account layout.** One managed machine is one Node. Its name says nothing about login names, privileges, software or purpose.
3. **Report evidence.** Separate a configured pairing from a live connection. Keep the time of the last authenticated contact visible through disconnection. Never infer an observation from the lack of one.
4. **Let the fleet choose what to run.** The core supplies the connection and evidence. A particular package manager or service belongs outside this boundary. Build a shared abstraction when it eliminates work in a concrete use.
