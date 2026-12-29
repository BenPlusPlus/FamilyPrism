# AI chat is checked with the Service before every message

PrismCode's server wraps every AI provider it talks to. Each message to a model goes through that wrapper: a new message, a queued or scheduled one, one added while a reply is running, or an answer to a model's question. The wrapper sends the text to the Service over a local named pipe and waits. The Service checks the AI chat access it saved in the SYSTEM-only Config directory. If AI chat is on, it writes the Chat message to a SYSTEM-only outbox and only then says yes. PrismCode sends the message to the model only after that yes. The outbox uploads to the server in batches, like Visits, and the upload is idempotent per record.

PrismCode fails closed. If the pipe is missing, the Service has never received AI chat access, or the Service can't write the record, the message isn't sent and PrismCode says why. Nothing reaches a model unlogged. The Service pushes every change in AI chat access down the pipe. When AI chat turns off, PrismCode stops any reply in progress. Messages already shown in PrismCode stay readable.

A refused message stays in its thread, and PrismCode may later hand it to a model as history with the next message. PrismCode records it at that point, before sending the history. Titles, branch names, and similar short background requests are only checked against AI chat access, not recorded; the message they come from is recorded when it is sent.

The Service takes the Windows user from the pipe connection itself, by impersonating the caller, so PrismCode can't claim to be another user. PrismCode runs as the signed-in Standard user and installs per machine under Program Files, so that user can't change it. It has no setting that turns the check off and never updates itself from T3 Code's release feed.

The server sends AI chat access in `connected` and `client-state`, with its own time, so the Service can correct for the PC's clock. The Service ends timed changes itself while offline, as ADR 0002 does for DNS overlays. A timed "on" ends at the earlier of the monotonic and UTC deadlines, so setting the clock back doesn't add time. A timed "off" ends at the later of the two, so setting the clock forward doesn't end it early. When the Client reconnects, the server's state replaces the saved one.

## Out of scope

PrismCode can only control itself. A child can still reach AI through other apps, command-line tools such as `claude` or `codex` (including in PrismCode's own terminal), or chat websites. Blocking those is a separate, OS-level problem (app control such as AppLocker). Because of that, PrismCode doesn't defend against attacks that are harder than installing another AI app: running a modified copy of PrismCode's code with its own binary, or creating the pipe first while the Service restarts for an update. Installing per machine, failing closed, and having no off switch are enough to stop casual workarounds. Killing the Service still requires a Windows administrator, the same limit ADR 0002 accepts.

PrismCode can also run its server somewhere else. A WSL backend runs inside WSL, which can't reach the Service's pipe, so AI chat is always refused there. A remote or SSH environment uses another machine's server, which FamilyPrism doesn't guard; reaching one requires that machine, which is no easier than installing another AI app.

## Considered Options

- PrismCode calling prism-api directly (it would need the Client's credential on a disk the child can read, and nothing would end timed changes while offline)
- Enforcing in the Tray (a Standard user can end the Tray)
- Logging after sending (a crash, or the child killing PrismCode between send and log, would lose the message)
- Blocking AI endpoints at the network (PrismCode needs the same endpoints, so it would break too)
