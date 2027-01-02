# Extension development

Build with current stable Node and npm. The npm lockfile records the exact
tested packages; `.npmrc` uses nested installs so typed ESLint resolves its
supported TypeScript JavaScript API. TypeScript 7 is the sole build/type-check
compiler. The private `tooling/eslint` workspace supplies TypeScript 6 only to
ESLint until that tool supports TypeScript 7's new API. Do not use
`--legacy-peer-deps`.

```sh
npm ci
npm run package
npm run test:unit
npm run lint
npm run audit:security
npx vsce package --no-dependencies
```

The extension targets the API embedded in current Kiro as well as current VS
Code. Latest VS Code typings remain locked for compilation. Optional chat/model
registration is capability guarded; absence must leave Contexts and supported
panels working. Run the synthetic optional-API regressions and real editor-host
tests when changing compatibility.

## Isolated Mac editor launches

Run installed apps only from `/Applications`. Managed hosts may require approval
for copied apps, so never relocate an editor for testing.

```sh
npm run dev:editor -- --editor vscode --state-dir /tmp/xcsh-editor-test
npm run dev:editor -- --editor kiro --state-dir /tmp/xcsh-editor-test
```

The helper uses separate user-data and extension directories, inspection ports
9330/9331, and one shared `$XDG_CONFIG_HOME` under the state directory. A state
path must be short enough for macOS IPC sockets. Use a private directory or a
short alias to one. For installed-artifact acceptance, add
`--vsix /absolute/file.vsix`. Without that option it loads the source worktree
in an extension development host. Development builds include source maps;
packaging uses hidden source maps.

Copy authorized canonical profiles into the task store privately before launch.
Never commit that store, editor logs, screenshots, credentials, or profile
names. Preserve original profiles and active pointers. A reloaded editor
verifies the last workspace selection before enabling XC operations. Use
separate user-data directories to exercise isolated selections against the
shared profiles.

For editor-host tests, set `VSCODE_TEST_EXECUTABLE` to the installed executable
(`/Applications/Visual Studio Code.app/Contents/MacOS/Code` or
`/Applications/Kiro.app/Contents/MacOS/Kiro`), and set short private
`VSCODE_TEST_USER_DATA_DIR`, `VSCODE_TEST_EXTENSIONS_DIR`, and `XDG_CONFIG_HOME`
paths before `npm run test:integration`. `XCSH_EDITOR_API_RECEIPT` optionally
writes a private capability receipt. Native UI acceptance is a separate gate:
bind the window and process to the task state, source commit, and artifact hash
before interaction. Do not operate a pre-existing user window as a task window.

## Login profile activation acceptance

The discovery decision follows the xcsh `/login` and `/tenant` workflow.
[xcsh login profile and namespace flow](https://f5-sales-demo.github.io/xcsh/en/f5-distributed-cloud/login-profiles-namespaces/)

| Entry point                                       | Behavior before discovery parity                                                                                        | Expected behavior and acceptance check                                                                                                                                                                       |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Create F5 Login Profile**                       | The standard command used a separate picker. The prototypes saved and applied the operating tenant.                     | Save the verified connection before discovery. Exercise plain and delegated creation, duplicate credentials, and Escape after save. The saved profile remains available in **F5 Login Profiles**.            |
| **F5 Login Profiles** dropdown                    | A row opened a separate destination review, and active delegated contexts could look like duplicate operating rows.     | A plain connection applies after verification. A delegated connection prompts for a tenant, then applies the verified choice. Cancel a choice and confirm the dropdown restores the active profile.          |
| **Apply F5 Login Profile** in the Command Palette | Saved rows opened a separate destination review.                                                                        | Select a saved connection and confirm the same discovery and automatic apply behavior as the dropdown.                                                                                                       |
| Quick Input and editor prototypes                 | Both surfaces prompted the user to apply the chosen destination again.                                                  | Search by name or ID and load a continuation page. In Quick Input, a managed search match gets initial focus. With review explicitly enabled, **Change tenant** only appears when there is a choice.         |
| **Switch Tenant**                                 | The command required the saved Delegated Access flag before opening the prompt.                                         | Discover against the active saved profile. Check newly granted and revoked access, retry on failure, and Escape while a request is pending.                                                                  |
| Recent scopes and workspace reload                | Recent scopes could review the current profile revision. Reload could accept a renamed route or fall back to `default`. | Verify the recorded profile revision and immutable tenant ID and route. Reassign a route and confirm that fresh selection is required. Remove the saved namespace and choose a replacement in **Resources**. |

For newly discovered access, check that review discloses the profile update and
SCIM retirement. Apply and verify against the updated revision. In the packaged
VSIX, exercise the authorized operating connections and both managed routes.
Activate a namespace from **Resources** on each route using read-only XC
requests, and capture the plain and delegated flows at normal and narrow widths.

## Kiro chat

In Kiro, xcsh opens the native Kiro sidebar through `kiroAgent.focusChatInput`.
Kiro retains its existing sign-in and model selection. xcsh neither reads Kiro
credentials nor selects a separate model for that sidebar. New conversations and
resource context drafts use the same native command; resource drafts are not
submitted automatically. The custom xcsh webview and language model provider
remain available in VS Code. If native chat is unavailable, F5 Login Profiles
and resource views remain functional and the chat command reports that Kiro must
be reopened.
