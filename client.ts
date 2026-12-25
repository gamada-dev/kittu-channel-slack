// The Slack channel's client: the chat tasks' lines and reactions, and the owner DMs. One `slackCall` helper (the fetch and log shape: the outcome only, never the token or a body) and the methods
// the outbound uses. The bot token of a workspace is SLACK_BOT_TOKEN__<SFX> (scopes: chat:write, reactions:write). The DMs (the
// signature-failure alert and the core's task DMs) go from each workspace's own bot to that workspace's member (SLACK_BOT_TOKEN__<SFX> + ALERT_SLACK_MEMBER__<SFX>); off unless a target has both
// set. Nothing a sandbox wrote reaches Slack except through slackText (plain text) and slackBlock (the Markdown block).
import type { Env, Notice } from "./channel-contract.ts";

/** A configured value: a non-empty string that is not a `REPLACE...` placeholder of the secrets template. */
const ok = (v: unknown): v is string => typeof v === "string" && v !== "" && !v.startsWith("REPLACE");
/** The secret-name suffix of a workspace name: upper-cased, '-' as '_'. */
export const suffixOf = (name: string): string => name.toUpperCase().replace(/-/g, "_");

/** What the outbound needs of Slack, per workspace. */
export interface SlackLike {
  /** True when Slack accepted the message. `text` and `markdown` are already sanitised by the caller; with `markdown`, `text` is what a notification shows. */
  post(channel: string, thread: string, text: string, markdown?: string): Promise<boolean>;
  react(channel: string, ts: string, name: string, add: boolean): Promise<void>;
}

const API = "https://slack.com/api/";
const TIMEOUT_MS = 10_000;
/** A refusal that names blocks or markdown (`invalid_blocks`, `msg_blocks_too_long`, ...): the same post is refused every time, unlike a rate limit or an auth error. */
const BAD_BLOCK = /block|markdown/;

/** The workspace's own bot token, or null. The unsuffixed SLACK_BOT_TOKEN is not used: it may belong to another workspace. */
export const botToken = (env: Env, ws: string): string | null => {
  const v = (env as Record<string, string | undefined>)[`SLACK_BOT_TOKEN__${suffixOf(ws)}`];
  return ok(v) ? v : null;
};

export type SlackReply = { ok: boolean; error?: string; [k: string]: unknown };

/** One Slack Web API call (a JSON body). Never throws; ok false on any failure. */
export async function slackCall(token: string, method: string, body: Record<string, unknown>, fetchFn: typeof fetch = fetch): Promise<SlackReply> {
  try {
    const res = await fetchFn(API + method, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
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
    async post(channel, thread, text, markdown) {
      // parse "none": Slack makes no mention or link of anything in the fallback text; in the block only the links the core vouched render as links (slackBlock); unfurling is off
      const body = { channel, thread_ts: thread, text, parse: "none", unfurl_links: false, unfurl_media: false };
      const send = (b: Record<string, unknown>) => slackCall(token, "chat.postMessage", b, fetchFn);
      let r = await send(markdown ? { ...body, blocks: [{ type: "markdown", text: markdown }] } : body);
      // a refused block would be refused on every retry: the text alone still arrives
      if (markdown && !r.ok && BAD_BLOCK.test(r.error ?? "")) r = await send(body);
      return r.ok;
    },
    async react(channel, ts, name, add) {
      await slackCall(token, add ? "reactions.add" : "reactions.remove", { channel, timestamp: ts, name }, fetchFn);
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

/** Markdown as Slack writes it: bold in single asterisks, a heading as a bold line, `•` for a list. Code is left as it is
 * (taken out first, put back last). */
export function slackMarkdown(text: string): string {
  const code: string[] = [];
  return text
    .replaceAll("\0", "")
    .replace(/```[\s\S]*?(?:```|$)|`[^`\n]+`/g, (c) => `\0${code.push(c) - 1}\0`)
    .replace(/^#{1,6}[ \t]+(.+)$/gm, (_, h: string) => `**${h.replaceAll("**", "").trim()}**`)
    .replace(/(?<![\w/*])\*\*(?=\S)(.+?)\*\*(?![\w/*])/g, "*$1*") // not the ** of a path such as src/**/x
    .replace(/^([ \t]*)[-*][ \t]+/gm, "$1• ")
    .replace(/\0(\d+)\0/g, (_, n: string) => code[Number(n)]!);
}

type Link = NonNullable<Notice["links"]>[number];

/** The core's links that have the contract's shape; any other pair is ignored. */
const vouched = (links: Link[]): Link[] => links.filter((l) => /^[^\[\]()\n\r]+$/.test(l.label) && /^https:\/\/[^\s|<>()\[\]]+$/.test(l.url));
/** The exact text that renders as a link: matched whole, so the label is always the core's. */
const literal = (l: Link): string => `[${l.label}](${l.url})`;
/** A vouched link as posted: no `@` in its label mentions, and no `_` at a word's edge (`__init__.py`) reads as emphasis. */
const posted = (l: Link): string => literal({ label: l.label.replace(/@/g, "@\u200d").replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, "\\_"), url: l.url });

/** A notice's text for notifications: each vouched link as its label, then as slackText sends it. */
export function fallbackText(s: string, max = ANSWER_MAX, links: Link[] = []): string {
  return slackText(slackMarkdown(vouched(links).reduce((t, l) => t.replaceAll(literal(l), () => l.label), s)), max);
}

/** The only model Markdown that reaches Slack's markdown block. The vouched links are set aside; in the rest every mention is removed, what is left of `<`, `@` and a character entity is
 * broken with a zero-width character, and no image, link or reference definition survives. Then the links go back and the text is cut to `max` at a word boundary, never inside a link. */
export function slackBlock(s: string, max = ANSWER_MAX, links: Link[] = []): string {
  const kept = vouched(links);
  // clean() left no NUL, so no text can forge a placeholder
  const held = kept.reduce((t, l, i) => t.replaceAll(literal(l), `\0${i}\0`), clean(s));
  const safe = held
    .replace(/<![^>]*>/g, "")
    .replace(/<@[^>]*>/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\(([^)\s]*)[^)]*\)/g, "$1 ($2)")
    .replace(/!\[/g, "!\u200b[")
    .replace(/^([ \t>*+\-\d.)]*)(\[(?:\\[\s\S]|[^\]\\])+\]:)/gm, "$1\u200b$2") // also inside a quote or list item, and with `\]` in its label
    .replace(/\]\(/g, "]\u200b(")
    // last, since a pass above can join `<` to `!channel`; also over a backslash, which Markdown drops
    .replace(/<(?=\\*[A-Za-z!@#/])/g, "<\u200b")
    .replace(/&(?=\\*(?:#|[A-Za-z0-9]+\\*;))/g, "&\u200b")
    .replace(/@/g, "@\u200d")
    .trim();
  let t = "";
  const spans: [number, number][] = [];
  safe.split(/\0(\d+)\0/).forEach((part, i) => {
    if (i % 2 === 0) return void (t += part);
    const l = kept[Number(part)]!;
    if (t.endsWith("!")) t += "\u200b"; // never an image
    const from = t.length;
    t += posted(l);
    spans.push([from, t.length]);
  });
  if (t.length <= max) return t;
  let cut = max - 1;
  const space = Math.max(t.lastIndexOf(" ", cut - 1), t.lastIndexOf("\n", cut - 1));
  if (space > Math.max(0, max - 200)) cut = space;
  cut = spans.find(([from, to]) => from < cut && cut < to)?.[0] ?? cut;
  return `${t.slice(0, cut).trimEnd()}…`;
}
