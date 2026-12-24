You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has two machines. `node-a` is a Mac for work. `node-b` is a Debian server that is not for work. On both, the managed account is an administrator. The people who use these machines change the settings of their coding agents, and so do the agents. Nothing they add may be lost or reported as a change.

1. Every machine has the newest Claude Code and Codex, and every work machine also has the newest OpenCode. mise installs all three, and its usual delay for new releases stays. An agent must not update itself.
2. Claude Code may not read `./.env` on any machine, and on work machines it may not read anything under `./secrets/` either. People add rules of their own to the same list.
3. Each of the three agents that a machine has can use the MCP server `docs` at `https://docs.example.com/mcp`, which needs no login. Write that address once. When someone changes the server's entry on a machine, the next apply puts it back.
4. Claude Code on work machines has the plugin `review` from the Git repository `https://example.com/org/review.git`, at exactly the commit `89abcdef0123456789abcdef0123456789abcdef`. It comes from a marketplace of the fleet's own, named `fleet-review`, in the folder `~/.local/share/fleet-plugins/review`. Its marketplace file has exactly this text, with a newline at the end:

   ```json
   {
     "name": "fleet-review",
     "owner": {"name": "fleet"},
     "plugins": [
       {
         "name": "review",
         "source": {"source": "url", "url": "https://example.com/org/review.git", "sha": "89abcdef0123456789abcdef0123456789abcdef"}
       }
     ]
   }
   ```

On a new work machine, one apply must install Claude Code, write the marketplace file and then install the plugin. A plugin that someone disables, removes or installs at another commit must show up as a change. It must be possible to remove the plugin from the machines later by editing only the declaration that installs it. The step that installs it takes exactly three inputs: the program's name `claude`, the plugin's name and the commit.

No Hub is running, so you cannot run a plan. Write the files, then list each file you wrote.
