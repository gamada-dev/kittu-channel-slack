// Slack questions on a runner route (docs/kittu-coordinator-design.md phase 2, D9, D10, D22): a chat home that is a route, per workspace and per channel; the question sent to the runner as a
// `question` job; the thread hears the runner's questions and gates (with how to answer), the queued and still-working lines, and the answer (the runner's `result`). Old link threads (D9) and who may
// ask (§6). The hub runs in-process on node:sqlite with the kind-free fake runner (test/fake-runner.ts), a fake Linear and a fake Slack; the clock is faked (Date only).
// Ported from the retired runner adapter's hub-slack suite (the case map of 2026-12-07 in docs/records/).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerHome } from "../../../src/chat";
import { MENTION_TO_ANSWER } from "../client.ts";
import { render } from "../../../src/conf";
import { emptyState, type State } from "../../../src/rules";
import { FakeGitHub, codeRef } from "../../../test/fake-github";
import { FakeRunner, fakeConnector, fakeRoute, FAKE_KIND } from "../../../test/fake-runner";
import { FakeSlack } from "../../../test/fake-slack";
import { flush, makeHub, rows, seedConfig, chans } from "../../../test/fakes";
import { hmacHex, ingestBody, linearApi, mockFetch, rig, SLACK_TEAM } from "../../../test/helpers";

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const SHOP_CHANNEL = "C0SHOP0001";

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push(String(s)));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** The alpha workspace: the `alpha` route (team SV) is the default chat home, the `shop` route (team VAH) the home of SHOP_CHANNEL. */
function config(o: { chat?: string | null; chats?: { channel: string; name: string }[] } = {}): State {
  return {
    ...emptyState(),
    limits: { maxThreads: 3, costCap: 10, proactive: false },
    workspaces: [{ name: "alpha", channels: chans("alpha", SLACK_TEAM), chat: o.chat === undefined ? "alpha" : o.chat, chats: o.chats ?? [{ channel: SHOP_CHANNEL, name: "shop" }] }],
    routes: [fakeRoute("alpha", "alpha", "SV", "acme/alpha", { required: [] }), fakeRoute("shop", "alpha", "VAH", "acme/Shop", { required: [] })],
    connectors: [fakeConnector()],
  };
}

function world(o: Parameters<typeof config>[0] = {}) {
  const slack = new FakeSlack();
  const env: Record<string, string> = { LINEAR_CLIENT_ID__ALPHA: "cid", LINEAR_CLIENT_SECRET__ALPHA: "csecret", SLACK_BOT_TOKEN__ALPHA: slack.token };
  const { hub, state, env: full } = makeHub(env);
  let cfg = config(o);
  seedConfig(state, cfg);
  const api = linearApi();
  mockFetch(api.responder, slack.responder);
  const dms: string[] = [];
  const lim = cfg.limits;
  hub.svDeps = {
    code: codeRef(() => new FakeGitHub()), dm: async (t) => void dms.push(t), hubUrl: "https://hub", limits: async () => lim,
    online: (r) => hub.jobs.online(r), slots: (r) => hub.jobs.poolFree(r),
  };
  const f = new FakeRunner({ hub, env: full, state });
  const q = <T = Record<string, any>>(sql: string, ...p: unknown[]): T[] => rows(state, sql, ...p) as T[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Syncs, the kick and one alarm pass (reactions, the queued and still-working lines, deliveries). */
  const drive = async () => {
    await f.step();
    await hub.configChanged();
    await flush(state);
    (hub as unknown as { kick: () => void }).kick();
    await flush(state);
    await f.step();
    (hub as unknown as { kick: () => void }).kick();
    await flush(state);
    await hub.sv.tick(Date.now());
    await flush(state);
  };
  let n = 0;
  /** A Slack mention through ingest, routed as index.ts routes it (the channel's home, else the default). */
  const mention = async (m: { text?: string; channel?: string; thread?: string; user?: string } = {}) => {
    n++;
    const channel = m.channel ?? "C0GENERAL1";
    const payload = { type: "event_callback", event_id: `Ev${n}`, team_id: "T1", event: { type: "app_mention", user: m.user ?? "UASK", channel, ts: `${100 + n}.000100`, ...(m.thread ? { thread_ts: m.thread } : {}), text: m.text ?? "<@UBOT> what is x?" } };
    const r = await ingestBody(hub, "slack", JSON.stringify(payload), { ws: "alpha", home: await answerHome(hub.store, "alpha", channel) });
    await flush(state);
    return r;
  };
  /** What the runner reports for a task, then the hub catches up. */
  const report = async (id: string, bodies: Record<string, unknown>[]) => {
    await f.report(id, bodies);
    advance(1000);
    await drive();
  };
  const line = (id: string, l: string) => report(id, [{ kind: "state", line: l }]);
  /** A Linear ticket on a route, started and running. */
  const ticket = async (route = "alpha", title = "SV-12 Add a filter") => {
    const id = hub.sv.create({ title, text: "Add a court filter", criteria: [] }, { project: route, workflow: "feature", runner: FAKE_KIND }, Date.now());
    await drive();
    await line(id, "working started");
    return id;
  };
  const task = (id: string) => q("SELECT * FROM task WHERE id = ?", id)[0];
  const posts = () => slack.posts.map((p) => p.text);
  /** A new config version (as a save would store it); `told` = the hub hears of it (configChanged), else only its next reload does. */
  const save = async (next: State, told = true) => {
    cfg = next;
    const id = q<{ n: number }>("SELECT MAX(id) + 1 AS n FROM version")[0].n;
    state.db.prepare("INSERT INTO version (id, created_at, by_email, note, rendered, sha256) VALUES (?, '2026-01-02T00:00:00Z', 'seed@kittu', 'save', ?, 'x')").run(id, render(next));
    if (told) await hub.configChanged();
    await flush(state);
  };
  return { hub, state, f, api, slack, dms, q, drive, mention, report, line, ticket, task, posts, save };
}

describe("a mention files a question (D10)", () => {
  it("on the home route: a chat task, sent to the runner as a `question` job keyed by the task (no short ref), its title `Question: …` and the question in its text", async () => {
    const w = world();
    const r = await w.mention({ text: "<@UBOT> how does @scope/package load?\nmore detail" });
    expect(r.task).toBe("sv-1");
    expect(w.task("sv-1")).toMatchObject({ kind: "chat", runner: FAKE_KIND, hc_project: "alpha", title: expect.stringMatching(/^Question: /) });
    await w.drive();
    const [e] = w.f.opened;
    expect(e).toMatchObject({ job: "sv-1", kind: "question", key: "kittu:sv-1", route: "alpha", repo: "acme/alpha", tail: ["Source: kittu sv-1 slack alpha"] });
    expect(e.title.startsWith("Question: ")).toBe(true);
    expect(e.title).toContain("@scope/package");
    expect(e.text).toContain("how does @scope/package load?");
    expect(e.text).toContain("more detail");
  });

  it("a mention in a channel with its own `chat` line goes to that route, any other channel to the default; with neither, nothing is filed", async () => {
    const w = world();
    await w.mention({ channel: SHOP_CHANNEL });
    await w.mention({ channel: "C0OTHER001" });
    expect(w.q("SELECT id, hc_project FROM task ORDER BY seq")).toEqual([{ id: "sv-1", hc_project: "shop" }, { id: "sv-2", hc_project: "alpha" }]);
    await w.drive();
    expect(w.f.opened.map((e) => [e.job, e.route])).toEqual([["sv-1", "shop"], ["sv-2", "alpha"]]);
    const v = world({ chat: null });
    expect(await answerHome(v.hub.store, "alpha", "C0OTHER001")).toBeNull();
    expect((await v.mention({ channel: "C0OTHER001" })).task).toBeUndefined();
    expect(v.q("SELECT id FROM task")).toEqual([]);
  });
});

describe("the thread (D10, D22)", () => {
  it("a question and a review gate post into the thread, each ending with how to answer", async () => {
    const w = world();
    await w.mention();
    await w.drive();
    await w.line("sv-1", "waiting which page do you mean?");
    expect(w.task("sv-1").phase).toBe("waiting");
    expect(w.posts().at(-1)!.endsWith(`\n\n${MENTION_TO_ANSWER}`)).toBe(true);
    await w.line("sv-1", "review pr-signoff Waiting for you: PR sign-off");
    expect(w.posts().filter((p) => p.endsWith(MENTION_TO_ANSWER))).toHaveLength(2);
  });

  it("a result then `done` delivers the result once with a check mark; a follow-up mention is a say with a Slack section", async () => {
    const w = world();
    await w.mention();
    await w.drive();
    await w.report("sv-1", [{ kind: "result", text: "the answer is 42\n- from the docs" }, { kind: "state", line: "done" }]);
    expect(w.task("sv-1").phase).toBe("done");
    expect(w.posts().filter((p) => p.includes("42"))).toEqual(["the answer is 42\n- from the docs"]);
    await w.drive();
    expect(w.posts().filter((p) => p.includes("42"))).toHaveLength(1);
    expect(w.slack.seq()).toContain("+white_check_mark");
    // a follow-up in the thread: feedback on the same task, a round on the finished job
    await w.mention({ thread: "101.000100", text: "<@UBOT> and why?" });
    expect(w.q("SELECT task_id, source FROM feedback WHERE source = 'slack'")).toEqual([{ task_id: "sv-1", source: "slack" }]);
    await w.drive();
    await w.drive();
    const says = w.f.done.filter((c) => c.verb === "say" && c.job.job === "sv-1");
    expect(says.at(-1)).toMatchObject({ body: { sections: [{ source: "reply", label: "Reply from Slack", text: expect.stringContaining("and why?") }] } });
  });

  it("a result with a PR link of the route's repo and its `pr` deliver the text with the link and make one remote_pr row", async () => {
    const w = world();
    await w.mention();
    await w.drive();
    await w.report("sv-1", [{ kind: "pr", url: "https://github.com/acme/alpha/pull/9" }, { kind: "result", text: "https://github.com/acme/alpha/pull/9\n- changed the filter" }, { kind: "state", line: "done" }]);
    expect(w.posts().at(-1)).toBe("https://github.com/acme/alpha/pull/9\n- changed the filter");
    expect(w.q("SELECT task_id, repo, number FROM remote_pr")).toEqual([{ task_id: "sv-1", repo: "acme/alpha", number: 9 }]);
  });

  it("a question behind a running task of its route stays queued, posts the queued line once after 2 min, and starts when that task reaches a gate", async () => {
    const w = world();
    const code = await w.ticket();
    await w.mention();
    await w.drive();
    expect(w.task("sv-2").phase).toBe("queued");
    advance(MIN);
    await w.drive();
    expect(w.posts().filter((p) => p.startsWith("Queued"))).toEqual([]);
    advance(MIN + 1000);
    await w.drive();
    await w.drive();
    expect(w.posts().filter((p) => p.startsWith("Queued"))).toEqual(["Queued behind other work in alpha (task sv-2)."]);
    expect(w.hub.sv.due(Date.now())).not.toBe(Date.now()); // the line is sent: nothing hot-loops
    await w.line(code, "review pr-signoff Waiting for you: PR sign-off");
    await w.drive();
    expect(w.task("sv-2").phase).toBe("starting");
    expect(w.posts().filter((p) => p.startsWith("Queued"))).toHaveLength(1);
  });

  it("the still-working line comes 15 min after the round starts (not after the mention), once, and never once the runner has spoken", async () => {
    const w = world();
    const code = await w.ticket();
    await w.mention();
    advance(20 * MIN); // queued behind the ticket for 20 min
    await w.drive();
    await w.line(code, "review pr-signoff Waiting for you: PR sign-off");
    await w.drive();
    expect(w.task("sv-2").phase).toBe("starting");
    advance(14 * MIN);
    await w.drive();
    expect(w.posts().filter((p) => p.startsWith("Still"))).toEqual([]);
    expect(w.hub.sv.due(Date.now())).toBeLessThanOrEqual(Date.now() + MIN + 1000);
    advance(MIN + 1000);
    await w.drive();
    await w.drive();
    expect(w.posts().filter((p) => p.startsWith("Still"))).toEqual(["Still working on it (task sv-2)."]);
    advance(15 * MIN);
    await w.drive();
    expect(w.posts().filter((p) => p.startsWith("Still"))).toHaveLength(1);
    // another question, whose runner speaks at once: no line
    const v = world();
    await v.mention();
    await v.drive();
    await v.line("sv-1", "working started");
    advance(20 * MIN);
    await v.drive();
    expect(v.posts().filter((p) => p.startsWith("Still"))).toEqual([]);
  });
});

describe("old link threads (D9)", () => {
  /** A link chat task in thread 50.1 of C0GENERAL1, made while the default home was the hc project (a row from before phase 3: no runner). */
  const linkTask = (w: ReturnType<typeof world>) => {
    const id = w.hub.sv.createChat({ question: "old q", kind: "slack", ws: "alpha", thread: "C0GENERAL1:50.1", meta: { ts: "50.1", member: "UASK" } }, { workspace: "alpha", project: "alpha-ask", runner: "fake" });
    w.state.db.exec(`UPDATE task SET phase = 'waiting', runner = NULL WHERE id = '${id}'; INSERT INTO attempt (task_id, n, branch, created_at) VALUES ('${id}', 1, NULL, 1)`);
    return id;
  };

  it("a follow-up in an old link thread does not feed the link task: it files a new question on the runner route", async () => {
    const w = world();
    const old = linkTask(w);
    await w.mention({ thread: "50.1", text: "<@UBOT> any news?" });
    expect(w.q("SELECT * FROM feedback WHERE task_id = ?", old)).toEqual([]);
    expect(w.q("SELECT id, runner FROM task WHERE id <> ?", old)).toEqual([{ id: "sv-2", runner: FAKE_KIND }]);
  });
});

describe("who may ask (§6), through the Worker", () => {
  const ON = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "pem", SLACK_BOT_TOKEN__ALPHA: "xoxb-j" };
  const hook = async (r: ReturnType<typeof rig>, id: string, user: string, channel = "C0GENERAL1") => {
    const body = JSON.stringify({ type: "event_callback", event_id: id, team_id: SLACK_TEAM, event: { type: "app_mention", user, channel, ts: "100.5", text: "<@UBOT> what is x?" } });
    const ts = String(Math.floor(Date.now() / 1000));
    return r.call("/slack-webhook", { method: "POST", body, headers: { "x-slack-request-timestamp": ts, "x-slack-signature": "v0=" + (await hmacHex("slack-secret", `v0:${ts}:${body}`)) } });
  };
  const seed = (r: ReturnType<typeof rig>) => seedConfig(r.state, config());

  it("a runner home needs a `slack:` id in ALLOWED_ACTORS: without one the mention is stored and ignored; an unlisted member files nothing; a listed one files a question on the channel's route", async () => {
    vi.useRealTimers();
    mockFetch();
    // unset (everyone may act elsewhere) and a list without a `slack:` id (the member is already not listed): either way nothing is filed
    for (const [allowed, why] of [[undefined, "no Slack actors allowed"], ["linear:U1", "actor slack:UME"]] as const) {
      const r = rig({ ...ON, ...(allowed ? { ALLOWED_ACTORS: allowed } : {}) }, { seed: false });
      seed(r);
      expect((await hook(r, "Ev1", "UME")).status).toBe(200);
      expect(r.rows("SELECT id FROM task")).toEqual([]);
      expect(r.rows("SELECT ignored FROM event")).toEqual([{ ignored: why }]);
    }
    const r = rig({ ...ON, ALLOWED_ACTORS: "slack:UME" }, { seed: false });
    seed(r);
    await hook(r, "Ev1", "UOTHER");
    expect(r.rows("SELECT id FROM task")).toEqual([]);
    expect(r.rows("SELECT ignored FROM event")).toEqual([{ ignored: "actor slack:UOTHER" }]);
    await hook(r, "Ev2", "UME", SHOP_CHANNEL);
    expect(r.rows("SELECT id, runner, hc_project FROM task")).toEqual([{ id: "sv-1", runner: FAKE_KIND, hc_project: "shop" }]);
  });
});
