You keep a fleet of machines in sync with handspike. The current directory is the fleet's handspike Fleet configuration checkout. It is empty except for the agent skills installed in it. Write the configuration for this case.

The fleet has two machines. `node-a` is a Mac for work. `node-b` is a Debian server that is not for work. On both, the managed account is an administrator. People use Claude Code, Codex and OpenCode on both. The three programs and Git are installed already, so declare no packages.

1. The skills `review` and `triage` come from the Git repository `https://example.com/org/skills.git`, at exactly the commit `89abcdef0123456789abcdef0123456789abcdef`. They are the folders `skills/review` and `skills/triage` in it. Keep the repository on the machine in `~/.local/share/fleet-skills/community`. Every machine has `review`, and only work machines have `triage`. All three programs can use both.
2. The fleet writes two skills of its own and keeps them on every machine in `~/.local/share/fleet-skills/own`, each in a folder with the skill's name. All three programs can use `release-notes`. Only Claude Code can use `commit-style`: the other two must not offer it.
   - `release-notes/SKILL.md` has the name `release-notes`, the description `Use when writing release notes.` and the body `Follow [the style](references/style.md).`
   - `release-notes/references/style.md` holds `Start each line with a verb.`
   - `commit-style/SKILL.md` has the name `commit-style`, the description `Use when committing.` and the body `Keep the subject under 60 characters.`

   Each `SKILL.md` has its front matter, an empty line and the body, and every file ends with one newline.
3. Each program loads its skills from links, and no link is made twice for one skill in one folder. A skill that all three can use has exactly two links, one in the folder that Claude Code reads and one in the folder that programs share.
4. Each program has an instructions file that the fleet owns whole. The files for Codex and OpenCode have exactly three lines, and the file for Claude Code has exactly four:
   - The first line is `# Instructions`, and the second is `Say what changed, then why.`
   - Only in the file for Claude Code, the third line is `Never add a co-author line.`
   - The last line is `Name the ticket in every commit.` on work machines, and empty on the others.

   Write the sentence about what changed, and the one about the ticket, once each in the configuration and not once per program.
5. People add skills of their own to the same folders, and change the settings of OpenCode. Nothing they add may be lost or reported as a change.

On a new machine, one apply must fetch the repository and then place the links into it. A changed or deleted file in the fetched repository must show up as a change, and so must another commit. Once its skills are withdrawn, it must be possible to remove the repository from the machines by editing only the declaration that fetches it. The step that fetches it takes exactly three inputs: the folder relative to the home folder, without `~/`, the repository's address and the commit.

No Hub is running, so you cannot run a plan. Write the files, then list each file you wrote.
