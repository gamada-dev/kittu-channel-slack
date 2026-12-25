# kittu-channel-slack

A channel plugin for Kittu: Slack mentions in, answers out. A mention of the bot in a channel becomes a question for that channel's chat home (a `chat NAME CHANNEL-ID` line, else the workspace's default `chat NAME`); the plugin checks the signature (`v0`, within 5 min), answers Slack's `url_verification` handshake only after a signature passed, and posts the task's lines in the thread (sanitised; a question adds how to answer). It marks the mention with reactions (eyes while working, a check mark when answered).

It also offers Kittu's core:

- **the owner DM**: messages from the core (the signature-failure alert, a task waiting) go from each workspace's bot to that workspace's member;
- **the chat home check**: a `chat NAME HOME` line's HOME must be a Slack channel id.

Nothing here logs a body, a token or a secret.

## Files

| File | What |
| --- | --- |
| `index.ts` | the plugin module (`export default`: kind `slack`, verify, challenge, tenant, normalize, admit, outbound with `mark`, the owner DM, `homeCheck`) |
| `client.ts` | the Web API client (`chat.postMessage`, reactions), `slackText` (plain text: escapes and strips every mention), `slackBlock` (the Markdown block: only links the core built render), `slackMarkdown`, the DM |
| `channel-contract.ts` | a byte copy of Kittu's channel contract; the only thing the plugin imports from Kittu |
| `test/index.test.ts` | unit tests (verify, the handshake, normalize, the home check, the posted text, the client, the DM) |
| `test/hub-slack.test.ts` | the host suite: questions on Kittu's hub (the thread, the timing lines, who may ask) |

## Secrets and vars

`<WS>` is the Kittu workspace's name upper-cased, with `-` as `_`.

| Name | Kind | What |
| --- | --- | --- |
| `SLACK_SIGNING_SECRET_JOBS__<WS>` | secret | the app's signing secret in that workspace |
| `SLACK_BOT_TOKEN__<WS>` | secret | the bot token (`xoxb-...`); without it the workspace's questions are stored and not acted on |
| `ALERT_SLACK_MEMBER__<WS>` | var | the member id that gets the owner DMs of that workspace (optional) |
| `ALLOWED_ACTORS` | var (core) | `slack:<member id>` entries; empty = everyone. A question whose home runs on a runner needs a `slack:` entry |

The workspace's line in Kittu's config is `slack <team id>`.

## Slack app setup

1. api.slack.com/apps: a new app. Bot scopes: `app_mentions:read`, `chat:write`, `reactions:write`, `im:write` (the DM; also turn on the app home's messages tab).
2. Event Subscriptions: the request URL `https://<your Worker>/slack-webhook` (set the signing secret on the Worker first: Slack checks the URL when you save), the bot event `app_mention`; turn on Delayed Events so a failed delivery is retried.
3. Install the app in the workspace, then invite the bot to the channels it should serve.

## Add it to a Kittu instance

1. **Lock line.** In the Kittu repo, add to `hub/channels.lock` (a reviewed core change: the plugin runs in the Worker beside every secret):
   ```
   slack https://github.com/<owner>/kittu-channel-slack.git <40-hex commit sha>
   ```
   The line's order matters: the first installed channel that offers a capability (code host, tracker, owner DM, chat home check) is the one the core uses.
2. **Install.** `bash scripts/plugins.sh --lock hub/channels.lock --dir hub/channels --registry` installs it at that commit into `hub/channels/slack/` and regenerates `hub/channels/registry.gen.ts`. `bash scripts/ci.sh` and the Worker's deploy script do this themselves; a deploy installs pinned commits only.
3. **Secrets and vars** (above) on the Worker, and the webhook URL `https://<your Worker>/slack-webhook` in the Slack app's settings.
4. **Before the commit is pushed**, Kittu's gate can take it from a local clone: `KITTU_PLUGIN_SRC=slack=<path of this clone> bash scripts/ci.sh`.

## Develop

`npm ci`, then `npm test` and `npm run typecheck` run the unit tests (`test/*.test.ts`). The host suites (`test/hub-*.test.ts`) run the plugin on Kittu's in-process hub: they import `../../../src` and `../../../test`, so they run only inside a Kittu checkout, where Kittu's hub suite runs every test of this repo.

`channel-contract.ts` is a byte copy of Kittu's `hub/src/channel-contract.ts` (Kittu's `hub/test/channels.test.ts` fails when they differ). Change it in Kittu first, then copy it here.
