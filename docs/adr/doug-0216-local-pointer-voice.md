# Local navigation during a Pointer call

On Linux X11, the desktop can run Parakeet on the user's own computer. Start
`deploy/speech/desktop.sh` as that user with Docker available. Alternatively, with the pinned Python dependencies installed, pass the path to the model directory as its only argument. The launcher checks the four Parakeet files against the pinned hashes. The private
socket lives under `~/.dougbot-runner/voice`. The process keeps the model
warm across calls and runs without network access. Other installations
continue to use the normal approval flow.

In automatic mode the user can authorize navigation in the pinned app for
this call in a native dialog. The relay acknowledges the pin before the
desktop accepts samples. Only one route receives microphone audio at a time.
The personal runner listens for corrections and checks the current window,
button identity, app permission and cursor arrival before a click. Only
explicit navigation commands on the allowlist can run locally. A new pin,
mute, stop, permission loss or broken stream invalidates the authorization.

The relay receives action results and conversational text. Qwen may comment
on a result or answer a question through the existing metered call. Its tool
requests cannot trigger another action during local control. Commands outside
the local vocabulary need the regular Pointer flow.
