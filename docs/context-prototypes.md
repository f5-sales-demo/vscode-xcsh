# Create Profile and Apply Context prototypes

In an isolated VS Code window, install the prototype VSIX and set
`xcsh.contextPrototype.surface` to `quickInput` or `editor`. The Command Palette
and Profiles view expose **Create Profile** and **Apply Context**. Choose
`released` to use the released Profiles picker.

The default `automatic` mode applies the verified destination after selection.
Set `xcsh.contextPrototype.review` to `always` to demonstrate review on every
apply. This setting applies to the prototypes in the Command Palette. The
Contexts dropdown applies the verified selection directly. With `exactRecent`, a
recent row can apply directly when it includes the tenant and namespace, was
committed in the past 24 hours, and belongs to the same profile revision. The
extension checks the exact destination against the API when the row is
activated. Older history and newly chosen destinations go through review.

## Comparison

The baseline was the published v10.0.1-261220185827 VSIX, and all windows used
VS Code 1.151.1 and the same HTTPS fixture endpoint and scopes.
[Released VSIX](https://github.com/f5-sales-demo/vscode-xcsh/releases/tag/v10.0.1-261220185827)

Each cell records mouse clicks, key actions, and elapsed milliseconds after
opening the command. Key actions include inserted character counts. The
prototype reruns used the same credential permissions and a fixture token with
four additional characters so the creation test could run again in each window.
Times include harness timing and UI polling.

| Surface and review        | Create and apply | Reapply exact recent | Switch to a new managed namespace |
| ------------------------- | ---------------- | -------------------- | --------------------------------- |
| Released                  | 3 / 46 / 938     | 1 / 0 / 59           | 3 / 19 / 256                      |
| Quick Input, always       | 0 / 51 / 167     | 0 / 2 / 112          | 0 / 24 / 697                      |
| Quick Input, exact recent | 0 / 51 / 133     | 0 / 1 / 69           | 0 / 24 / 1,109                    |
| Editor tab, always        | 2 / 49 / 343     | 2 / 0 / 212          | 5 / 15 / 862                      |
| Editor tab, exact recent  | 2 / 49 / 419     | 1 / 0 / 86           | 5 / 15 / 903                      |

The prototype showed the endpoint, tenant, and namespace before the first apply.
The recent-scope list showed the same destination before either review or direct
apply. The editor tab kept the destination visible while choosing a namespace.
The fixture runs checked what each surface displayed. They did not measure a
person's recognition or decision time.

## Recovery and live verification

- Invalid credentials returned to the masked token step with the endpoint
  retained. In the editor variant, the token was entered in native Quick Input
  and stayed in the extension host.
- When managed namespace inventory failed, the prototype accepted an exact name
  for independent verification. It rejected a namespace removed after review and
  offered a freshly verified `default` for a separate selection. The released
  picker automatically changed the workspace to `default` when its recent
  namespace disappeared. That run failed the no-unintended-scope-change
  criterion.
- Cancelling the creation draft left the fixture profile store untouched. After
  a successful save and failed apply, Retry Apply reused the same profile.
  Entering duplicate credentials offered that existing profile.
- An authorized delegated demo scope reached the editor, Homebrew xcsh 26.23.3
  RPC worker, and integrated terminal with the same namespace and immutable
  tenant identifier in the handoff. Exact reapply preserved the worker PID.
- Kiro runtime qualification is deferred under managed-device enforcement.

## Recommendation

**Create Profile** should use Quick Input. It puts review and activation on a
single keyboard path and keeps the token in the native masked control.

**Apply Context** should use Quick Input with review by default and offer exact
recent apply as an opt-in. The editor tab is better suited to delegated changes
where the user wants the destination visible throughout tenant and namespace
selection.

Prototype VSIX SHA-256
`01a96cf1ed7dca5c317695da677200d61634c380e9690a77d4613e3923e479c3`.
