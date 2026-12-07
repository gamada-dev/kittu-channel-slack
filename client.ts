// The Slack channel's client: the chat tasks' lines and reactions, and the owner DMs. One `slackCall` helper (the fetch and log shape: the outcome only, never the token or a body) and the methods
// the outbound uses. The bot token of a workspace is SLACK_BOT_TOKEN__<SFX> (scopes: chat:write, reactions:write, and channels:history / groups:history to read a thread). The DMs (the
// signature-failure alert and the core's task DMs) go from each workspace's own bot to that workspace's member (SLACK_BOT_TOKEN__<SFX> + ALERT_SLACK_MEMBER__<SFX>); off unless a target has both
// set. Nothing a sandbox wrote reaches Slack except through slackText.
import type { Env } from "./channel-contract.ts";

/** A configured value: a non-empty string that is not a `REPLACE...` placeholder of the secrets template. */
const ok = (v: unknown): v is string => typeof v === "string" && v !== "" && !v.startsWith("REPLACE");
/** The secret-name suffix of a workspace name: upper-cased, '-' as '_'. */
export const suffixOf = (name: string): string => name.toUpperCase().replace(/-/g, "_");

/** What the outbound needs of Slack, per workspace. */
export interface SlackLike {
  /** The messages of a thread, oldest first, or null when the read failed. At most `max` newest. */
  replies(channel: string, thread: string, max: number): Promise<{ user: string | null; text: string }[] | null>;
  /** True when Slack accepted the message. `text` is already sanitised by the caller. */
  post(channel: string, thread: string, text: string): Promise<boolean>;
  react(channel: string, ts: string, name: string, add: boolean): Promise<void>;
}

const API = "https://slack.com/api/";
const TIMEOUT_MS = 10_000;

/** The workspace's own bot token, or null. The unsuffixed SLACK_BOT_TOKEN is not used: it may belong to another workspace. */
export const botToken = (env: Env, ws: string): string | null => {
  const v = (env as Record<string, string | undefined>)[`SLACK_BOT_TOKEN__${suffixOf(ws)}`];
  return ok(v) ? v : null;
};

export type SlackReply = { ok: boolean; error?: string; [k: string]: unknown };

/** One Slack Web API call. `form` for the read methods (conversations.replies does not take a JSON body). Never throws; ok false on any failure. */
export async function slackCall(token: string, method: string, body: Record<string, unknown>, form = false, fetchFn: typeof fetch = fetch): Promise<SlackReply> {
  try {
    const res = await fetchFn(API + method, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8" },
      body: form ? new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])) : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const j = (await res.json().catch(() => null)) as SlackReply | null;
    const good = res.ok && j?.ok === true;
    console.log(JSON.stringify({ slack: method, ok: good, status: res.status, ...(good || typeof j?.error !== "string" ? {} : { error: j.error.slice(0, 40) }) }));
    return good ? j! : { ok: false, error: typeof j?.error === "string" ? j.error : String(res.status) };
  } catch {
    console.log(JSON.stringify({ slack: method, ok: false, status: 0 }));
    return { ok: false, error: "network" };
  }
}

export function slackClient(token: string, fetchFn: typeof fetch = fetch): SlackLike {
  return {
    async replies(channel, thread, max) {
      const all: { user: string | null; text: string }[] = [];
      let cursor = "";
      for (let page = 0; page < 5; page++) {
        const r = await slackCall(token, "conversations.replies", { channel, ts: thread, limit: 200, ...(cursor ? { cursor } : {}) }, true, fetchFn);
        if (!r.ok || !Array.isArray(r.messages)) return null;
        for (const m of r.messages as { user?: unknown; text?: unknown }[]) all.push({ user: typeof m.user === "string" ? m.user : null, text: typeof m.text === "string" ? m.text : "" });
        cursor = String((r.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor ?? "");
        if (!cursor) break;
      }
      return all.slice(-max);
    },
    async post(channel, thread, text) {
      // parse "none": Slack makes no mention or link of anything in the text; unfurling is off as well
      return (await slackCall(token, "chat.postMessage", { channel, thread_ts: thread, text, parse: "none", unfurl_links: false, unfurl_media: false }, false, fetchFn)).ok;
    },
    async react(channel, ts, name, add) {
      await slackCall(token, add ? "reactions.add" : "reactions.remove", { channel, timestamp: ts, name }, false, fetchFn);
    },
  };
}


export type AlertTarget = { sfx: string; token: string; member: string };

/** Every suffix with both SLACK_BOT_TOKEN__<SFX> and ALERT_SLACK_MEMBER__<SFX> set. */
export function alertTargets(env: Env): AlertTarget[] {
  const all = env as Record<string, string | undefined>;
  const out: AlertTarget[] = [];
  for (const k of Object.keys(all)) {
    const sfx = k.startsWith("SLACK_BOT_TOKEN__") ? k.slice("SLACK_BOT_TOKEN__".length) : "";
    const token = all[k];
    const member = all[`ALERT_SLACK_MEMBER__${sfx}`];
    if (sfx && token && member) out.push({ sfx, token, member });
  }
  return out;
}

/** Who hears of a message about a workspace: the workspace's own pair when it is a target, else every target. */
export function sigTargets(env: Env, workspace: string | undefined): AlertTarget[] {
  const all = alertTargets(env);
  const own = workspace ? all.filter((t) => t.sfx === suffixOf(workspace)) : [];
  return own.length > 0 ? own : all;
}

/** chat.postMessage with the member id as channel (opens a DM via the bot). Logs the outcome, and Slack's error code when it refuses: never the token, never the response body. */
export async function postDm(token: string, member: string, text: string, fetchFn: typeof fetch = fetch): Promise<void> {
  try {
    const res = await fetchFn(API + "chat.postMessage", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: member, text }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: unknown } | null;
    if (res.ok && body?.ok === true) console.log(JSON.stringify({ alert: "sent", status: res.status }));
    else {
      // Slack's error codes are fixed words (invalid_auth, channel_not_found); anything else is not logged
      const error = typeof body?.error === "string" && /^[a-z_]+$/.test(body.error.slice(0, 40)) ? body.error.slice(0, 40) : undefined;
      console.log(JSON.stringify({ alert: "refused", status: res.status, ...(error ? { error } : {}) }));
    }
  } catch {
    console.log(JSON.stringify({ alert: "error" }));
  }
}

/** The owner message: one DM per target of the workspace (see sigTargets). */
export const ownerDm = (env: Env) => async (text: string, workspace?: string): Promise<void> =>
  void (await Promise.all(sigTargets(env, workspace).map((t) => postDm(t.token, t.member, text))));

// ---- text going to Slack ----

export const ANSWER_MAX = 3500;
/** A question or gate's text, before its answer line. */
export const ASK_MAX = 3400;
/** The fixed last line of every question or gate posted to a Slack thread: only a mention reaches Kittu (an `app_mention`), whatever the lead's text says. */
export const MENTION_TO_ANSWER = "Mention @Kittu in this thread to answer.";

const CTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const clean = (s: string): string => s.replace(CTRL, "").replace(/\r\n?/g, "\n");

/** The only model text that reaches Slack. Every `<!...>` (channel, here, everyone, user groups, dates) and `<@...>` is removed, `<url|label>` becomes the bare url, `&`, `<` and `>` are
 * escaped (so nothing the model wrote is read as Slack markup), then the text is cut to `max` at a word boundary. */
export function slackText(s: string, max = ANSWER_MAX): string {
  let t = clean(s)
    .replace(/<![^>]*>/g, "")
    .replace(/<@[^>]*>/g, "")
    .replace(/<(https?:\/\/[^|>\s]+)(?:\|[^>]*)?>/g, "$1");
  t = t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").trim();
  if (t.length > max) {
    let cut = t.slice(0, max - 1);
    const space = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf("\n"));
    if (space > max - 200) cut = cut.slice(0, space);
    t = `${cut.replace(/&[a-z]*$/, "").trimEnd()}…`;
  }
  return t;
}
