// The Slack channel on its own: the signature check, the handshake, normalize, the chat home check, the posted text, the Web API client and the owner DM (./index.ts, ./client.ts). The host suite
// (hub-slack.test.ts) runs it on Kittu's hub.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../index.ts";
import { ANSWER_MAX, postDm, slackClient, slackText } from "../client.ts";
import type { ChannelEvent, Json } from "../channel-contract.ts";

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
      const body = String(init?.body instanceof URLSearchParams ? init.body.toString() : init?.body);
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

  it("reads a thread page by page and returns the newest messages; any failure is null / false, never a throw", async () => {
    const pages = [
      { ok: true, messages: Array.from({ length: 3 }, (_, i) => ({ user: "U1", text: `a${i}` })), response_metadata: { next_cursor: "c2" } },
      { ok: true, messages: [{ text: "b0" }, { user: "U2", text: "b1" }] },
    ];
    const { seen, f } = fake((_m, body) => (body.includes("cursor=c2") ? pages[1] : pages[0]));
    expect(await slackClient("t", f).replies("C1", "100.5", 3)).toEqual([{ user: "U1", text: "a2" }, { user: null, text: "b0" }, { user: "U2", text: "b1" }]);
    expect(seen.map((s) => s.method)).toEqual(["conversations.replies", "conversations.replies"]);
    expect(seen[0].body).toBe("channel=C1&ts=100.5&limit=200");
    const bad = fake(() => ({ ok: false, error: "not_in_channel" }));
    expect(await slackClient("t", bad.f).replies("C1", "1.1", 30)).toBeNull();
    expect(await slackClient("t", bad.f).post("C1", "1.1", "x")).toBe(false);
    const down = (async () => {
      throw new TypeError("network");
    }) as typeof fetch;
    expect(await slackClient("t", down).post("C1", "1.1", "x")).toBe(false);
    expect(await slackClient("t", down).replies("C1", "1.1", 3)).toBeNull();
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
