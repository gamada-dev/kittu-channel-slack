// The Slack channel. Slack's Events API: the signature, the url_verification handshake, and a mention as a question for its chat home; the lines of its chat
// tasks in their threads (sanitised, a question with the fixed answer line), the reactions on the mention, and the owner DMs. Nothing here logs
// a body, a token or a secret.
import type { ChannelEvent, ChannelModule, Env, Origin } from "./channel-contract.ts";
import { ANSWER_MAX, ASK_MAX, botToken, fallbackText, MENTION_TO_ANSWER, ownerDm, slackBlock, slackClient } from "./client.ts";

/** A delivery whose timestamp is further off than this is stale. */
const SKEW_S = 5 * 60;
/** The longest handshake challenge echoed back (Slack's are short): a longer one is a 400. */
const MAX_CHALLENGE = 200;
const ID_RE = /^[A-Za-z0-9]{1,30}$/;
const TS_RE = /^[0-9]{1,12}\.[0-9]{1,9}$/;
/** A channel id, the home key of a mention's question (`chat NAME HOME`). */
const CHANNEL_RE = /^[CG][A-Z0-9]{8,}$/;

const enc = new TextEncoder();
const str = (v: unknown): string | null => (typeof v === "string" || typeof v === "number" ? String(v) : null);
/** `v` when it has the shape Slack sends, else null. */
const shaped = (v: unknown, re: RegExp): string | null => (str(v) !== null && re.test(String(str(v))) ? String(str(v)) : null);

async function hmacOk(secret: string, data: Uint8Array, hexSig: string): Promise<boolean> {
  if (!/^([0-9a-f]{2})+$/i.test(hexSig)) return false;
  const sig = Uint8Array.from(hexSig.match(/../g)!, (h) => parseInt(h, 16));
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  return crypto.subtle.verify("HMAC", key, sig, data); // constant time
}

/** A chat task's thread (`<channel>:<thread ts>`) and the mention's own ts (meta `ts`, for the reactions). */
function place(o: Origin): { channel: string; thread: string; ts: string } | null {
  const i = o.thread.indexOf(":");
  if (i <= 0) return null;
  const ts = (o.meta as { ts?: unknown } | null)?.ts;
  return { channel: o.thread.slice(0, i), thread: o.thread.slice(i + 1), ts: typeof ts === "string" ? ts : "" };
}

const REACTION = { seen: ["eyes", true], unseen: ["eyes", false], done: ["white_check_mark", true] } as const;

const client = (env: Env, ws: string) => {
  const token = botToken(env, ws);
  return token ? slackClient(token) : null;
};

const slack: ChannelModule = {
  kind: "slack",
  contract: 1,
  label: "Slack",
  webhookSecret: { name: "SLACK_SIGNING_SECRET_JOBS", perWorkspace: true },
  secrets: ["SLACK_SIGNING_SECRET_JOBS__<WS>", "SLACK_BOT_TOKEN__<WS>"],
  vars: ["ALERT_SLACK_MEMBER__<WS>"],
  ready: () => true, // everything it needs is per workspace
  edge: {
    signatureHeaders: ["x-slack-signature", "x-slack-request-timestamp"],
    forward: ["x-slack-signature", "x-slack-request-timestamp", "x-slack-retry-num"],
    /** x-slack-signature = v0=hex HMAC-SHA256 of "v0:<x-slack-request-timestamp>:<body>"; the timestamp within 5 min. */
    async verify(h, body, now, secrets) {
      const timestamp = h.get("x-slack-request-timestamp");
      const sig = h.get("x-slack-signature");
      const ts = Number(timestamp);
      if (!timestamp || !Number.isFinite(ts) || !sig?.startsWith("v0=")) return "bad-sig";
      const head = enc.encode(`v0:${timestamp}:`);
      const data = new Uint8Array(head.length + body.length);
      data.set(head);
      data.set(body, head.length);
      let match = false;
      for (const s of secrets) if ((match = await hmacOk(s, data, sig.slice(3)))) break;
      if (!match) return "bad-sig";
      return Math.abs(now / 1000 - ts) <= SKEW_S ? "ok" : "stale";
    },
    /** Slack's url_verification names no team: it is answered once any workspace's secret has passed. Only a body that mentions it is parsed. */
    challenge(body) {
      const text = new TextDecoder().decode(body);
      if (!text.includes("url_verification")) return undefined;
      let j: { type?: unknown; challenge?: unknown } | null;
      try {
        j = JSON.parse(text);
      } catch {
        return undefined; // not JSON (a slash command or an interaction)
      }
      if (j?.type !== "url_verification") return undefined;
      if (typeof j.challenge !== "string" || j.challenge.length > MAX_CHALLENGE) return new Response("bad request", { status: 400 });
      return new Response(j.challenge, { headers: { "content-type": "text/plain", "x-content-type-options": "nosniff" } });
    },
  },
  tenant: (j) => String(j.team_id ?? "").slice(0, 64),
  normalize(_h, _body, j): ChannelEvent {
    const eventId = str(j.event_id);
    if (!eventId) throw new Error("bad-event");
    const ev = j.event ?? {};
    const base = { id: eventId, deliveryId: eventId, name: `slack.${str(ev.type) ?? str(j.type) ?? "unknown"}`, tenant: str(j.team_id) ?? "", actor: str(ev.user) };
    if (ev.type !== "app_mention") return { ...base, type: "other" };
    const [channel, ts, thread, member] = [shaped(ev.channel, ID_RE), shaped(ev.ts, TS_RE), shaped(ev.thread_ts ?? ev.ts, TS_RE), shaped(ev.user, ID_RE)];
    if (!channel || !ts || !thread || !member) return { ...base, type: "other" }; // not a shape Slack sends: stored only
    return {
      ...base,
      type: "ask",
      shape: "question",
      origin: { thread: `${channel}:${thread}`, meta: { ts, member } },
      homeKey: channel,
      actor: member,
      text: typeof ev.text === "string" ? ev.text.slice(0, 20_000) : "",
    };
  },
  /** A question in a workspace whose bot cannot answer (no bot token) is stored and never acted on. */
  async admit(_host, env, ws, e) {
    return e.shape === "question" && !botToken(env, ws) ? { ...e, ignored: "no chat home" } : e;
  },
  outbound: (_host, env) => ({
    /** Every mode posts in the thread: a Markdown block (slackBlock) with a plain fallback text; a question adds the answer line to both. Nothing is posted for a line that sanitises to nothing. */
    async notify(ws, o, n) {
      const at = place(o);
      const c = client(env, ws);
      if (!at || !c) return false;
      const ask = n.mode === "ask";
      const max = ask ? ASK_MAX : ANSWER_MAX;
      let source = n.text;
      let md = slackBlock(source, max, n.links);
      if (!md) {
        source = n.fallback ?? "";
        md = slackBlock(source, max, n.links);
      }
      if (!md && !ask) return false;
      const line = (m: string) => (ask ? [m, MENTION_TO_ANSWER].filter(Boolean).join("\n\n") : m);
      return c.post(at.channel, at.thread, line(fallbackText(source, max, n.links)), line(md));
    },
    async mark(ws, o, m) {
      const at = place(o);
      const c = client(env, ws);
      if (!at?.ts || !c) return;
      const [name, add] = REACTION[m];
      await c.react(at.channel, at.ts, name, add).catch(() => {});
    },
  }),
  ownerDm,
  /** A chat home is a channel: a mention in it goes to that line's route. */
  homeCheck: (key) => (CHANNEL_RE.test(key) ? null : "must be a Slack channel id (like C0123ABCD)"),
};

export default slack;
