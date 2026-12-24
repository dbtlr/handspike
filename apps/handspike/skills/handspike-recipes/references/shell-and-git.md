# Shell startup files and Git settings

Read this when several scopes add to what zsh or bash loads, when you set keys in the account's own Git configuration, or when one file must be built from pieces that several scopes supply.

Installers, `git`, `gh` and people write to `~/.zshrc`, `~/.profile` and `~/.gitconfig`. A whole file under `files/` would undo their lines at every apply. So the fleet owns files of its own, adds one line that loads them, and sets Git keys one by one.

## Build one file from several scopes

A file that a narrower scope supplies replaces the wider one whole. To let scopes add pieces instead, make the file a template in the base scope with one variable per piece. The base scope fixes the order and gives each variable an empty default. Another scope fills it.

`layers/base/files.yaml`:
```yaml
"~/.config/fleet-shell/login.sh": {template: true}
"~/.config/fleet-shell/zshrc": {template: true}
"~/.config/fleet-shell/bashrc": {template: true}
```

`layers/base/files/.config/fleet-shell/login.sh`:
```text
export EDITOR=vi
${shell.login.os}
${shell.login.work}
```

`layers/base/files/.config/fleet-shell/zshrc`:
```text
HISTSIZE=50000
alias ll='ls -l'
${shell.interactive.os}
${shell.interactive.work}
```

`layers/base/files/.config/fleet-shell/bashrc`:
```text
HISTSIZE=50000
alias ll='ls -l'
${shell.interactive.os}
${shell.interactive.work}
```

`layers/base/variables.yaml`:
```yaml
shell:
  login: {os: "", work: ""}
  interactive: {os: "", work: ""}
```

`layers/os-darwin/variables.yaml`:
```yaml
shell:
  login:
    os: |-
      if [ -x /opt/homebrew/bin/brew ]; then
        eval "$(/opt/homebrew/bin/brew shellenv)"
      fi
  interactive:
    os: alias ls='ls -G'
```

`layers/os-debian/variables.yaml`:
```yaml
shell:
  interactive:
    os: alias ls='ls --color=auto'
```

`layers/tag-work/variables.yaml`:
```yaml
shell:
  login:
    work: export PATH="$HOME/.work/bin:$PATH"
  interactive:
    work: alias gs='git status'
```

- **Add a piece** in three places: the variable in each template, its empty default in the base scope, and its text in the scope that supplies it. Without the default, the plan of every Node that lacks the piece fails.
- **Withdraw a piece** by deleting its variable from the scope that supplies it, with any parent key that leaves empty. The next apply writes the file without it. A Node that loses the tag loses the piece the same way.
- **Give each tag its own variable.** Two tags that fill one variable with different text fail the plan.
- **Escape `${NAME}` in the template only**, as `$${NAME}`. In a variable's text it stays as written, and `$NAME` never needs an escape.
- **Put a long piece in its own file** under the scope's `files/`, and make the variable's text the line that loads it. When the piece is withdrawn, that file stays but nothing loads it.

Both login shells load `login.sh`, and `sh` can read it too, so keep it to POSIX syntax. Pieces for zsh alone go in `zshrc`, and for bash alone in `bashrc`.

## Load the files and set Git keys

`layers/base/repeats.yaml`:
```yaml
shell-file:
  inputs: [main, load]
  steps:
    line:
      inputs:
        MAIN: {entry: main}
        LOAD: {entry: load}
      check: |
        # The shell reads the first of these files that exists.
        for name in $MAIN; do main="$HOME/$name"; test -e "$main" && break; done
        test -f "$main" || exit 1
        grep -Fxq -- "[ ! -f ~/$LOAD ] || . ~/$LOAD" "$main"
        case $? in 0) exit 0 ;; 1) exit 1 ;; *) exit 3 ;; esac
      apply: |
        for name in $MAIN; do main="$HOME/$name"; test -e "$main" && break; done
        # A last line without a newline would swallow the new one.
        if test -s "$main" && test -n "$(tail -c 1 "$main")"; then echo >> "$main" || exit 1; fi
        printf '%s\n' "[ ! -f ~/$LOAD ] || . ~/$LOAD" >> "$main"
  entries:
    zsh-login: {main: .zprofile, load: .config/fleet-shell/login.sh}
    zsh: {main: .zshrc, load: .config/fleet-shell/zshrc}
    bash-login: {main: .bash_profile .bash_login .profile, load: .config/fleet-shell/login.sh}
    bash: {main: .bashrc, load: .config/fleet-shell/bashrc}
git-config:
  inputs: [key, value]
  steps:
    set:
      needsFacts: [git]
      inputs:
        KEY: {entry: key}
        VALUE: {entry: value}
      check: |
        current=$(git config --global --get "$KEY")
        case $? in
          0) test "$current" = "$VALUE" || exit 2 ;;
          1) exit 1 ;;
          *) exit 3 ;;
        esac
      apply: |
        git config --global --replace-all "$KEY" "$VALUE"
      down: |
        git config --global --unset-all "$KEY"
  entries:
    default-branch: {key: init.defaultBranch, value: main}
    pull-rebase: {key: pull.rebase, value: "false"}
```

`layers/os-darwin/repeats.yaml`:
```yaml
shell-file:
  entries:
    bash-login-interactive:
      main: .bash_profile .bash_login .profile
      load: .config/fleet-shell/bashrc
```

`layers/tag-work/repeats.yaml`:
```yaml
git-config:
  entries:
    email: {key: user.email, value: user@example.com}
```

### Shell files

- **What drifts.** A changed fleet file and a missing load line are drift. Nothing else in the main file is: lines that a tool or a person adds stay, are never reported, and are the place for anything private, such as a token.
- **Order.** The line goes at the end of the main file. A line that someone adds below it runs later and can override the fleet's, and the check cannot see that. It also cannot see a line above that returns early.
- **Bash login file.** Bash reads only the first of `.bash_profile`, `.bash_login` and `.profile` that exists. The step uses the same one, and never creates a file that would hide another. When a tool creates an earlier one, the check fails and the next apply adds the line there. On Debian that new file can cut login bash off from `.profile`, and so from `bashrc`, which no check sees. Give such a Node the `bash-login-interactive` entry in its own scope.
- **Zsh folder.** The zsh entries assume that `ZDOTDIR` is unset. Where an account sets it, zsh never reads `~/.zshrc`, and the check cannot tell. Restate `zsh` and `zsh-login` in that Node's scope with `main` in that folder, such as `.config/zsh/.zshrc`.
- **Interactive login bash.** Debian's default `.profile` loads `.bashrc`, before the `login.sh` line at its end. So an interactive piece must not depend on what a login piece sets: when it needs a folder on `PATH`, it adds the folder itself. macOS has no such default and its terminals open login shells, so the `os-darwin` entry loads `bashrc` from the login file. A shell can then load `bashrc` twice, so write pieces that can run again.
- **Withdraw.** Deleting an entry leaves the line, which goes on loading the fleet's file. To stop the loading, declare that file `state: absent` in `files.yaml` and drop its content. The line does nothing without it. That stops every shell whose entry loads the file. To stop one shell alone, delete its entry, and its line on the Node by hand.

### Git keys

- **Add a key** with one entry. Quote a value such as `"false"`, because an entry takes text only. Compose values by scope as for any repeat: a narrower scope replaces an entry as a whole.
- **Only declared keys change.** Everything else that `git config --global` and `gh` write stays. The step compares text, so it rewrites `yes` where the entry says `true`.
- **One value per key.** The apply replaces every value of the key. Leave a key that holds several, such as `credential.helper`, to the tool that writes it.
- **Withdraw or remove.** Deleting an entry, setting it to `null` or taking its tag from a Node leaves the value. `state: absent` removes the key, whatever its value is by then, from the file that `git config --global` uses. When `~/.gitconfig` exists, a value in `~/.config/git/config` stays in effect, and the check does not see it.
