// The Slack channel on its own: the signature check, the handshake, normalize, the chat home check, the posted text, the Web API client and the owner DM (./index.ts, ./client.ts). The host suite
// (hub-slack.test.ts) runs it on Kittu's hub.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../index.ts";
import { ANSWER_MAX, fallbackText, MENTION_TO_ANSWER, postDm, slackBlock, slackClient, slackMarkdown, slackText } from "../client.ts";
import type { ChannelEvent, Env, Host, Json, Notice } from "../channel-contract.ts";

// The signature below is a literal computed with `openssl dgst -sha256 -hmac`.
const SLACK_BODY = '{"type":"event_callback","event_id":"Ev1"}';
const SLACK_SIG = "v0=27133f8b99d64a75e7b4452f7c8d1dc43d57c592d298a299666f0a307d32abe4";
const T0 = 1_700_000_000_000;
const bytes = (s: string) => new TextEncoder().encode(s);
const verify = (body: string, headers: Record<string, string | null>, secret: string, now: number) => {
  const h = new Headers();
  for (const [k, v] of Object.entries(headers)) if (v !== null) h.set(k, v);
  return plugin.edge.verify(h, bytes(body), now, [secret]);
};
const normalize = (j: Json, headers: Record<string, string> = {}): Promise<ChannelEvent> => Promise.resolve(plugin.normalize(headers, JSON.stringify(j), j));
const verifySlack = (body: string, sig: string, ts: string, secret: string, now: number) => verify(body, { "x-slack-signature": sig, "x-slack-request-timestamp": ts }, secret, now);

afterEach(() => vi.restoreAllMocks());

describe("Slack verify", () => {
  it("accepts v0:<ts>:<body> within 5 min", async () => {
    expect(await verifySlack(SLACK_BODY, SLACK_SIG, "1700000000", "slack-secret", T0 + 299_000)).toBe("ok");
  });
  it("rejects old timestamps, a swapped timestamp, a missing v0= prefix and a wrong secret", async () => {
    expect(await verifySlack(SLACK_BODY, SLACK_SIG, "1700000000", "slack-secret", T0 + 301_000)).toBe("stale");
    expect(await verifySlack(SLACK_BODY, SLACK_SIG, "1700000001", "slack-secret", T0)).toBe("bad-sig");
    expect(await verifySlack(SLACK_BODY, SLACK_SIG.slice(3), "1700000000", "slack-secret", T0)).toBe("bad-sig");
    expect(await verifySlack(SLACK_BODY, SLACK_SIG, "1700000000", "nope", T0)).toBe("bad-sig");
  });
});

describe("the handshake (url_verification)", () => {
  const challenge = (j: unknown) => plugin.edge.challenge!(bytes(JSON.stringify(j)), new Headers(), T0);
  it("echoes the challenge as plain text; a body that is not one is not answered; an over-long challenge is a 400", async () => {
    const r = challenge({ type: "url_verification", challenge: "abc" })!;
    expect([r.status, await r.text(), r.headers.get("content-type")]).toEqual([200, "abc", "text/plain"]);
    expect(challenge({ type: "event_callback", event_id: "Ev1" })).toBeUndefined();
    expect(plugin.edge.challenge!(bytes("url_verification=1&x"), new Headers(), T0)).toBeUndefined();
    expect(challenge({ type: "url_verification", challenge: "x".repeat(201) })!.status).toBe(400);
  });
});

describe("normalize", () => {
  it("makes a mention a question for its channel's home; any other event is stored only", async () => {
    const sl = await normalize({ event_id: "Ev1", team_id: "T1", event: { type: "app_mention", channel: "C1", user: "U1", ts: "1.1", thread_ts: "1.0" } });
    expect(sl).toMatchObject({ id: "Ev1", tenant: "T1", type: "ask", shape: "question", homeKey: "C1", origin: { thread: "C1:1.0" } });
    expect(await normalize({ event_id: "Ev2", team_id: "T1", event: { type: "reaction_added", user: "U1" } })).toMatchObject({ id: "Ev2", type: "other" });
    expect(() => plugin.normalize({}, "{}", {})).toThrow("bad-event");
  });
});

describe("the chat home check (homeCheck)", () => {
  it("a home is a channel id; anything else says what it must be", () => {
    for (const k of ["C0123ABCD", "G0123ABCDEF"]) expect(plugin.homeCheck!(k), k).toBeNull();
    for (const k of ["c0123abcd", "C01", "#general", "U0123ABCD", ""]) expect(plugin.homeCheck!(k), k).toBe("must be a Slack channel id (like C0123ABCD)");
  });
});

describe("the posted text", () => {
  it("removes every mention, rewrites links to the bare url and escapes the rest", () => {
    const cases: [string, string][] = [
      ["<!channel> <!here> <!everyone> hi", "hi"],
      ["x <!subteam^S123|@team> y <!date^1700000000^{date}|d> z", "x  y  z"],
      ["<@U123> and <@U123|bob>", "and"],
      ["see <https://a.io/p|label> or <https://b.io>", "see https://a.io/p or https://b.io"],
      ["a & b < c > d", "a &amp; b &lt; c &gt; d"],
      ["<mailto:x@y.z|mail> <#C123|general> <javascript:alert(1)>", "&lt;mailto:x@y.z|mail&gt; &lt;#C123|general&gt; &lt;javascript:alert(1)&gt;"],
      ["<<!channel>!channel>", "&lt;!channel&gt;"], // removal can not build a new token: everything left is escaped
      ["a\u0000b\u0007c\r\nd", "abc\nd"],
      ["&lt;!channel&gt; stays text", "&amp;lt;!channel&amp;gt; stays text"],
    ];
    for (const [input, out] of cases) expect(slackText(input), input).toBe(out);
    expect(slackText("<!channel>")).toBe("");
  });

  it("is clipped at a word boundary to 3500 characters, never inside an entity", () => {
    const long = `${"word ".repeat(1000)}`;
    const out = slackText(long);
    expect(out.length).toBeLessThanOrEqual(ANSWER_MAX);
    expect(out.endsWith("word…")).toBe(true);
    expect(slackText("x".repeat(5000)).length).toBe(ANSWER_MAX);
    const amp = slackText(`${"a".repeat(ANSWER_MAX - 3)}&&&&&&`);
    expect(amp).not.toMatch(/&[a-z]*…$/);
    expect(slackText("short")).toBe("short");
  });
});

const URL_A = "https://github.com/o/r/blob/abc/src/a.ts#L1";
const A = { label: "src/a.ts:1", url: URL_A };
const LINK = `[${A.label}](${A.url})`;
const block = (s: string, links = [A], max?: number) => slackBlock(s, max, links);

describe("the markdown block", () => {
  it("renders a vouched link; any other link is text and an image its alt text", () => {
    expect(block(`## H\n- one (${LINK})`)).toBe(`## H\n- one (${LINK})`);
    expect(block("[click](https://evil/x) ![a cat](https://evil/c.png)")).toBe("click (https://evil/x) a cat");
    expect(block(`[click here](${URL_A})`)).toBe(`click here (${URL_A})`);
    expect(block(LINK, [])).toBe(`${A.label} (${URL_A})`);
  });
  it("a model's label cannot ride on a vouched link", () => {
    expect(block(`[evil ${LINK}`)).toBe(`[evil ${LINK}`);
    expect(block(`[evil ${LINK}](https://evil)`)).toBe(`evil ${LINK} (https://evil)`);
    expect(block(`![alt ${LINK}](x)`)).toBe(`alt ${LINK}`);
  });
  it("a forged placeholder is not a link", () => {
    expect(block("a \u00000\u0000 b")).toBe("a 0 b");
  });
  it("neutralises mentions, entities, autolinks and reference definitions", () => {
    const cases: [string, string][] = [
      ["<!channel> <@U1> hi", "hi"],
      ["@here", "@\u200dhere"],
      ["&lt;!channel&gt; &#64;here a & b", "&\u200blt;!channel&\u200bgt; &\u200b#64;here a & b"],
      ["<https://x|y> <b> </b> <#C1> a < b", "<\u200bhttps://x|y> <\u200bb> <\u200b/b> <\u200b#C1> a < b"],
      ["> [r]: https://evil\n- [a\\]]: https://evil", "> \u200b[r]: https://evil\n- \u200b[a\\]]: https://evil"],
      ["![alt][r]", "!\u200b[alt][r]"],
      // a backslash, which Markdown drops, and a flattened link, which joins its label to what is before it
      ["<\\!channel> <\\#C1> &lt\\;!here> &\\#64;here", "<\u200b\\!channel> <\u200b\\#C1> &\u200blt\\;!here> &\u200b\\#64;here"],
      ["<[!channel>](x) <[#C1>](x) &[lt;!here>](x)", "<\u200b!channel> (x) <\u200b#C1> (x) &\u200blt;!here> (x)"],
      ["https://x.io/?a=1&b=2 a <= b", "https://x.io/?a=1&b=2 a <= b"],
    ];
    for (const [input, out] of cases) expect(block(input), input).toBe(out);
  });
  it("ignores a pair whose label or URL breaks the shape", () => {
    for (const l of [{ label: "a(b)", url: URL_A }, { label: "a\nb", url: URL_A }, { label: "a", url: "http://x.io/a" }, { label: "a", url: "https://x.io/a|b" }]) {
      expect(block(`[${l.label}](${l.url})`, [l]), JSON.stringify(l)).not.toContain(`](${l.url})`);
    }
  });
  it("escapes an underscore at a word's edge in a vouched link's label, so it is not emphasis", () => {
    const l = { label: "a_b/__init__.py:5", url: "https://x.io/a_b/__init__.py" };
    expect(block(`[${l.label}](${l.url})`, [l])).toBe(`[a_b/\\_\\_init\\_\\_.py:5](${l.url})`);
  });
  it("is never an image: `!` before a vouched link is broken off", () => {
    expect(block(`!${LINK}`)).toBe(`!\u200b${LINK}`);
  });
  it("cuts at a word boundary and never inside a link", () => {
    const spaced = { label: "my file.ts:1", url: URL_A };
    const lit = `[${spaced.label}](${URL_A})`;
    for (const [link, l] of [[A, LINK], [spaced, lit]] as const) {
      for (let max = 6; max < 4 + l.length + 6; max++) {
        const out = block(`abc ${l} tail`, [link], max);
        expect(out.length).toBeLessThanOrEqual(max);
        expect(out.includes(l) || !out.includes("["), out).toBe(true);
      }
    }
    expect(block("word ".repeat(1000)).endsWith("word…")).toBe(true);
    expect(block("x".repeat(50), [], 10)).toBe(`${"x".repeat(9)}…`);
  });
  it("shows a vouched link in the fallback text as its label alone", () => {
    expect(fallbackText(`## H\n- x (${LINK})`, ANSWER_MAX, [A])).toBe("*H*\n• x (src/a.ts:1)");
  });
});

describe("slackMarkdown", () => {
  it("writes Slack's bold, headings and lists, and leaves code and paths alone", () => {
    expect(slackMarkdown("## Head\n**x** and `**raw**`\n- one\n```\n# - **no**\n```")).toBe("*Head*\n*x* and `**raw**`\n• one\n```\n# - **no**\n```");
    expect(slackMarkdown("src/**/*.ts and test/**/*.ts")).toBe("src/**/*.ts and test/**/*.ts");
    expect(slackMarkdown("a \u00000\u0000 `b`")).toBe("a 0 `b`");
  });
});

describe("notify", () => {
  const origin = { thread: "C1:1.0", meta: null };
  const notify = async (n: Partial<Notice>) => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const posts: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_u: unknown, init: RequestInit) => (posts.push(JSON.parse(String(init.body))), Response.json({ ok: true })));
    const env = { SLACK_BOT_TOKEN__WS: "xoxb-1" } as unknown as Env;
    const sent = await plugin.outbound({} as Host, env).notify!("ws", origin as never, { id: "k", mode: "final", text: "", finished: true, task: null, ...n });
    vi.unstubAllGlobals();
    return { sent, posts };
  };

  it("posts the text as a fallback and one markdown block", async () => {
    const { sent, posts } = await notify({ text: `## H\n${LINK}`, links: [A] });
    expect(sent).toBe(true);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ text: "*H*\nsrc/a.ts:1", blocks: [{ type: "markdown", text: `## H\n${LINK}` }] });
    expect(posts[0]!.blocks).toHaveLength(1);
  });
  it("uses the fallback when the text is only markup; posts nothing when both are empty, but an ask keeps its answer line", async () => {
    expect((await notify({ text: "<!channel>", fallback: "**done**" })).posts[0]).toMatchObject({ text: "*done*", blocks: [{ type: "markdown", text: "**done**" }] });
    expect(await notify({ text: "<!channel>" })).toEqual({ sent: false, posts: [] });
    expect((await notify({ text: "<!channel>", mode: "ask" })).posts[0]).toMatchObject({ text: MENTION_TO_ANSWER, blocks: [{ type: "markdown", text: MENTION_TO_ANSWER }] });
    expect((await notify({ text: "ok?", mode: "ask" })).posts[0]).toMatchObject({ text: `ok?\n\n${MENTION_TO_ANSWER}`, blocks: [{ type: "markdown", text: `ok?\n\n${MENTION_TO_ANSWER}` }] });
  });
});

describe("the Slack client", () => {
  let logs: string[];
  beforeEach(() => {
    logs = [];
    vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push(String(s)));
  });
  function fake(reply: (method: string, body: string) => unknown) {
    const seen: { method: string; headers: Headers; body: string }[] = [];
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(input).replace("https://slack.com/api/", "");
      const body = String(init?.body);
      seen.push({ method, headers: new Headers(init?.headers), body });
      return Response.json(reply(method, body));
    }) as typeof fetch;
    return { seen, f };
  }

  it("posts into the thread with no mention parsing and no unfurling; reactions add and remove", async () => {
    const { seen, f } = fake(() => ({ ok: true }));
    const c = slackClient("xoxb-secret", f);
    expect(await c.post("C1", "100.5", "hi")).toBe(true);
    await c.react("C1", "100.5", "eyes", true);
    await c.react("C1", "100.5", "eyes", false);
    expect(seen.map((s) => s.method)).toEqual(["chat.postMessage", "reactions.add", "reactions.remove"]);
    expect(JSON.parse(seen[0].body)).toEqual({ channel: "C1", thread_ts: "100.5", text: "hi", parse: "none", unfurl_links: false, unfurl_media: false });
    expect(JSON.parse(seen[1].body)).toEqual({ channel: "C1", timestamp: "100.5", name: "eyes" });
    expect(seen[0].headers.get("authorization")).toBe("Bearer xoxb-secret");
    expect(logs.join("\n")).not.toContain("xoxb-secret");
  });

  it("posts Markdown as one block beside the text; a refused block is posted again as text alone", async () => {
    for (const error of ["invalid_blocks", "invalid_blocks_format", "msg_blocks_too_long", "invalid_markdown_block"]) {
      const { seen, f } = fake((_m, body) => (body.includes("blocks") ? { ok: false, error } : { ok: true }));
      expect(await slackClient("t", f).post("C1", "1.1", "hi", "## hi")).toBe(true);
      const [first, second] = seen.map((s) => JSON.parse(s.body));
      expect(first).toMatchObject({ text: "hi", blocks: [{ type: "markdown", text: "## hi" }] });
      expect(second).toEqual({ channel: "C1", thread_ts: "1.1", text: "hi", parse: "none", unfurl_links: false, unfurl_media: false });
    }
  });

  it("any other refusal is a plain failure: one post", async () => {
    for (const error of ["ratelimited", "invalid_auth", "not_in_channel"]) {
      const { seen, f } = fake(() => ({ ok: false, error }));
      expect(await slackClient("t", f).post("C1", "1.1", "hi", "## hi")).toBe(false);
      expect(seen).toHaveLength(1);
    }
  });

  it("any failure is false, never a throw", async () => {
    const bad = fake(() => ({ ok: false, error: "not_in_channel" }));
    expect(await slackClient("t", bad.f).post("C1", "1.1", "x")).toBe(false);
    const down = (async () => {
      throw new TypeError("network");
    }) as typeof fetch;
    expect(await slackClient("t", down).post("C1", "1.1", "x")).toBe(false);
  });
});


// postDm logs the outcome and Slack's error code (a fixed word), never the body or the token.
const logged = async (answer: unknown, status = 200) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const f = (async () => new Response(typeof answer === "string" ? answer : JSON.stringify(answer), { status })) as typeof fetch;
  await postDm("xoxb-secret", "U1", "hi", f);
  const out = log.mock.calls.map((c) => String(c[0]));
  log.mockRestore();
  return out;
};

describe("postDm", () => {
  it("logs sent on ok", async () => {
    expect(await logged({ ok: true })).toEqual(['{"alert":"sent","status":200}']);
  });
  it("logs Slack's error code when it refuses", async () => {
    expect(await logged({ ok: false, error: "channel_not_found" })).toEqual(['{"alert":"refused","status":200,"error":"channel_not_found"}']);
  });
  it("cuts the code to 40 characters", async () => {
    const out = await logged({ ok: false, error: "a".repeat(60) });
    expect(JSON.parse(out[0]!).error).toBe("a".repeat(40));
  });
  it("logs no error for a code that is not a plain word, a missing code or a body that is not JSON", async () => {
    for (const answer of [{ ok: false, error: "Bad Token xoxb-1" }, { ok: false, error: 5 }, { ok: false }, "<html>"]) {
      expect(await logged(answer)).toEqual(['{"alert":"refused","status":200}']);
    }
  });
});
