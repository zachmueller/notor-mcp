# Spike 10: startup detection

**Question.** Before any tool is called, can the server tell "Obsidian is not running"
from "the CLI is switched off" from "the vault is known but not open"?

**Answer.** Yes, and more simply than expected. One `connect` to the CLI's socket plus
one `vault info=name` call is enough, because Obsidian answers for itself in every state
in which it is running. Three things were not as predicted:

- **With the CLI switched off, Obsidian still answers.** The socket stays, and every
  command returns `Command line interface is not enabled. …` on stdout.
- **"Known but not open" does not exist as an answer.** A call that names a closed vault
  makes Obsidian open it.
- **A vault that is still loading answers `Error: Command "vault" not found.`** That
  happens for about a second after Obsidian starts, and right after a call has opened a
  closed vault.

## How it was tested

- `run.mjs simulate` (6 of 6 checks): the CLI client against a missing, stale, silent
  and rude socket under a temp `HOME`. Nothing here touches the real Obsidian.
- `run.mjs watch`: a recorder that only observes, while a person switched the CLI off
  and on, quit Obsidian, started it again, and closed the scratch vault's window. The
  recorded answers are replayed through the check in `simulate`, so the classification
  can be re-run without a person.
- `run.mjs probe`: the check once, in the current state.

## How the CLI client works

`obsidian-cli` is a 135 KB native program, not a copy of the app. Its imported functions
are `socket`, `connect`, `read`, `write`, `close`, `shutdown`, `getenv`, `getcwd`,
`isatty`, a few terminal and thread calls, and nothing else. It links only the system
library.

- It connects to the unix socket **`$HOME/.obsidian-cli.sock`**, which the running app
  listens on, and sends one JSON object: `{"argv":[…],"tty":false,"cwd":"…"}`. Whatever
  comes back is printed.
- **It cannot start Obsidian.** There is no `exec`, `spawn`, `fork` or `system` among its
  imports. Three calls made while Obsidian was quit left it quit.
- It installs a signal handler and reads on a second thread, which fits the hang that
  spike 01 found.

## What was recorded in each state

| State | Process | Socket file | `connect` | `vault=<name> vault info=name` |
|-------|---------|-------------|-----------|--------------------------------|
| Running, CLI on, vault open | yes | present | ok | the vault's name |
| **CLI switched off** | yes | **still present** | **ok** | `Command line interface is not enabled. Please turn it on in Settings > General > Advanced.` on **stdout**, exit code 0 |
| CLI switched on again | yes | present | ok | the vault's name, at once, no restart |
| **Obsidian quit** | no | **removed** | `ENOENT` | `The CLI is unable to find Obsidian. Please make sure Obsidian is running and try again.` on **stderr**, exit code **1** |
| Obsidian starting, first 0.9 s | yes | not there yet | `ENOENT` | (same as quit) |
| Obsidian starting, next 0.3 s | yes | present | ok | `Error: Command "vault" not found. Did you mean: daily?` |
| Obsidian started, 1.2 s after its process appeared | yes | present | ok | the vault's name |
| **Vault known, window closed** | yes | present | ok | `Error: Command "vault" not found. Did you mean: daily?` after 286 ms, **and Obsidian opens the vault**. Two seconds later: the vault's name |
| A vault name Obsidian has never seen | yes | present | ok | `Vault not found.` |

Notes on the table:

- **`Command "…" not found` means "this vault is still loading".** The command exists;
  the vault's part of the CLI is not registered yet. Spike 01 saw this once on the first
  call of a session and could not reproduce it. This is what it was.
- **`vaults` lists every vault Obsidian knows,** open or not. It does not tell whether a
  vault is open.
- **`obsidian.json` does tell,** as far as it goes. In Obsidian's application-support
  folder it holds one entry per vault with an `open` flag, which flipped the moment the
  window was closed and again when the call reopened it. Its `cli` key is `true` while
  the CLI is on and is absent while it is off. After a quit the flags keep their last
  values. The file is not a documented interface, and the check below does not need it.

## What the client does when the socket is not as expected

From `simulate`:

| Socket | Client's behaviour |
|--------|--------------------|
| No socket file | The "unable to find Obsidian" message on stderr, exit code 1, in 6 ms |
| Stale socket file, nobody listening | The same message and exit code |
| A listener that accepts and never answers | No output. The client waits for ever, until the runner kills it |
| A listener that hangs up at once | **No output, exit code 0**, in 11 ms |

## The check

1. `connect` to `~/.obsidian-cli.sock` with a short timeout.
   - It fails and Obsidian's process is not in the process table → **Obsidian is not
     running**.
   - It fails and the process is there → **Obsidian is starting**. Try again shortly.
2. `vault=<name> vault info=name`, bounded.
   - The vault's name → **ready**.
   - `Command line interface is not enabled…` → **the CLI is not enabled**.
   - `Vault not found.` → **Obsidian does not know this vault**.
   - `Error: Command "…" not found…` → **the vault is loading**. Try again for a few
     seconds.
   - Anything else, including nothing at all → report it as unexpected.

`classify` in `run.mjs` is this check. Step 1 can be left out: without it, the client's
stderr message and exit code 1 stand for "not running or starting".

## What this changes

1. **"Cannot reach Obsidian" is the one CLI failure that is not in-band:** stderr and
   exit code 1. The runner has to keep both for this case.
2. **"CLI not enabled" is in-band,** and is one more sentence that does not start with
   `Error:`. Any command can return it at any time, not only at startup, because the
   setting can be switched off while the server runs.
3. **`Error: Command "…" not found` is retryable** for a command the backend knows
   exists. It appears during the first second after Obsidian starts and after a call
   has opened a closed vault. Nothing was applied, so a retry is safe.
4. **A call that names a closed vault opens it.** There is no "vault not open" refusal
   to rely on. For a single pinned vault that is acceptable: the first call opens the
   window and a short retry covers the loading. Whether the server should instead
   refuse, based on the `open` flag in `obsidian.json`, is a choice.
5. **The check needs its own short timeout,** and **an empty answer with exit code 0 is
   a failure** for a command that always prints something.
6. **The CLI can be called while Obsidian is closed.** It cannot launch the app.

## Not covered

- **Other platforms.** The socket path and the process name are the macOS ones.
- **A vault that takes long to load.** The scratch vault is tiny and was ready within
  1.2 s. How long `Command "…" not found` lasts for a vault of several thousand notes
  was not measured, because the real vault is never probed while it loads.
- **Obsidian quitting or the CLI being switched off in the middle of a call.** The rude
  socket in `simulate` suggests an empty answer; it was not seen for real.
- **Two Obsidian installations, or a second user** on the same machine.

## Running it

```sh
node spikes/10-startup-detection/run.mjs simulate
NOTOR_SPIKE_VAULT=<scratch> node spikes/10-startup-detection/run.mjs probe --expect ready
NOTOR_SPIKE_VAULT=<scratch> node spikes/10-startup-detection/run.mjs watch --minutes 60
```

`watch` only observes. While it runs, a person switches the CLI off and on, quits and
starts Obsidian, and closes the scratch vault's window. It prints each change of the
signals and the verdict of the check, and stops by itself once it has seen all of that.
The script never quits, starts, or reconfigures Obsidian. Probing a vault that is known
but closed makes Obsidian open it.
