/** One `message` tool: the team's names go to the team, and the rest goes to the extension that knows other places. */
import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus, type Theme, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { HOST_EVENT, hostMessages, messageRoute, type MessageRoute, ROUTE_EVENT, routeMessages } from "../lib/message-route.ts";
import { messageCallRow, messageResultRow } from "../lib/subagents/render.ts";
import { blockedTools, childMessageTool, mainMessageTool, type ToolContext } from "../lib/subagents/tools.ts";

type Sent = { to: string | string[]; text: string; extra?: readonly string[] };

function fakeRoute(sent: Sent[] = []): MessageRoute {
	return {
		name: "postbox",
		to: 'another session ("mira")',
		async send({ to, text }, { extra }) {
			if ([to].flat().includes("scot")) throw Object.assign(new Error(`No agent has the name "scot". Near it: ${extra.filter((name) => name.startsWith("sc")).join("; ")}.`), { code: "unknown_name" });
			sent.push({ to, text, extra });
			const away = [to].flat().filter((name) => name.startsWith("nobody"));
			return { text: `Sent to ${[to].flat().join(" and ")}.`, details: { kind: "session", ...(away.length ? { warning: `waits for ${away.join(", ")}` } : {}) } };
		},
	};
}

const calls: Array<{ to: string; text: string }> = [];
const team = {
	list: () => [{ name: "scout", task: "t", state: "running", model: "m", parent: "main", usage: {} }],
	async send(_from: string, to: string, text: string) {
		calls.push({ to, text });
		return to === "scout" ? { ok: true, delivered: "steered" } : { ok: false, error: `No agent named ${to}.` };
	},
};
const tc = { team, replyTimeoutMs: 60_000, now: Date.now } as unknown as ToolContext;
const names = () => ["main", "all", "scout"];
const run = async (tool: ToolDefinition, params: object) => {
	const result = await tool.execute("id", params as never, undefined, undefined, {} as never);
	return { said: (result.content[0] as { text: string }).text, details: result.details as Record<string, unknown> };
};

test("a name of the team stays in the team, and another name goes to the route", async () => {
	const sent: Sent[] = [];
	const tool = routeMessages(mainMessageTool(tc), fakeRoute(sent), { names, answers: true });
	assert.equal(tool.name, "message");
	assert.match((await run(tool, { to: "scout", text: "Hurry." })).said, /^Delivered; it reads it after its current tool call\.\n\nTeam now: scout/, "as without a route");
	assert.deepEqual(sent, []);
	const other = await run(tool, { to: "mira", text: "Hi." });
	assert.equal(other.said, "Sent to mira.");
	assert.deepEqual(other.details, { to: ["mira"], delivered: "sent", route: "postbox", sent: { kind: "session" } });
	assert.deepEqual(sent, [{ to: "mira", text: "Hi.", extra: ["main", "all", "scout"] }]);
	assert.deepEqual(calls.map((call) => call.to), ["scout"]);
});

test("the closed row says who has no message yet, in place of sent", async () => {
	const tool = routeMessages(mainMessageTool(tc), fakeRoute(), { names, answers: true });
	const paint = { fg: (color: string, text: string) => `<${color}>${text}</>`, bg: (_: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
	const rowOf = async (to: string | string[]) => {
		const context = { state: {}, isPartial: false, executionStarted: true, expanded: false };
		const args = { to, text: "Hello" };
		const call = messageCallRow(args, paint, context, () => false);
		call.render(80); // Pi draws the call before its result.
		const result = messageResultRow(await tool.execute("id", args as never, undefined, undefined, {} as never), paint, context);
		return [...call.render(80), ...result.render(80)].join("\n");
	};
	assert.match(await rowOf("mira"), /<dim>\s*sent\s*</);
	const many = Array.from({ length: 9 }, (_, i) => `session-${i}@desk`);
	const waits = await rowOf([...many, "nobody@desk"]);
	assert.match(waits, /<warning>\s*waits for nobody@desk\s*<.*session-0@desk/, "before the names, so a long list does not hide it");
	assert.doesNotMatch(waits, />\s*sent\s*</);
});

test("the closed row of an error says how far the message came, before the names", () => {
	const paint = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
	for (const [text, word] of [
		["Nothing was sent: no agent has the name.", "not delivered"],
		["The message to mira@desk has no receipt, so it can be there already.", "not confirmed"],
		["Sent to sally@desk. An answer comes to you as a message.\nmira@desk: The message was not sent.", "not sent to all"],
	]) {
		const context = { state: {}, isPartial: false, executionStarted: true, expanded: false, isError: true };
		const call = messageCallRow({ to: ["sally@desk", "mira@desk"], text: "Hello" }, paint, context, () => false);
		call.render(100);
		messageResultRow({ content: [{ type: "text", text }] }, paint, context).render(100);
		assert.match(call.render(100)[0]!, new RegExp(`^\\s*${word}\\s+→ sally@desk, mira@desk`));
	}
});

test("a name of a subagent and a session sends nothing, and the error has both exact names", async () => {
	calls.length = 0;
	const sent: Sent[] = [];
	const asked: string[] = [];
	const find = async (name: string) => { asked.push(name); return name === "scout" ? ["scout@desk"] : []; };
	const tool = routeMessages(mainMessageTool(tc), { ...fakeRoute(sent), find }, { names, answers: true });
	for (const to of ["scout", " scout ", ["scout"], ["scout", "#infra"]]) {
		await assert.rejects(run(tool, { to, text: "Hi." }), /^Error: Nothing was sent: "scout" is an agent of your team and also the session scout@desk\. Write "team:scout" for the agent of your team, or "scout@desk" for the session\.$/, String(to));
	}
	assert.deepEqual([calls, sent], [[], []]);
	assert.match((await run(tool, { to: "team:scout", text: "Hi." })).said, /^Delivered/);
	assert.equal((await run(tool, { to: " scout@desk", text: "Hi." })).said, "Sent to scout@desk.");
	assert.deepEqual([calls.map(({ to }) => to), sent.map(({ to }) => to)], [["scout"], ["scout@desk"]]);
	asked.length = 0;
	await assert.rejects(run(tool, { to: ["team:scout", "#infra"], text: "Hi." }), /a name of your own team/);
	await assert.rejects(run(tool, { to: "team:scot", text: "Hi." }), /No agent named scot\./);
	await assert.rejects(run(tool, { to: "all", text: "Hi." }), /No agent named all\./);
	assert.deepEqual(asked, [], "an exact name and a word of the tool need no look");
});

test("a name counts one time, without the spaces around it", async () => {
	calls.length = 0;
	const sent: Sent[] = [];
	const tool = routeMessages(mainMessageTool(tc), fakeRoute(sent), { names, answers: true });
	assert.match((await run(tool, { to: ["scout ", " scout"], text: "Hi." })).said, /^Delivered/);
	await run(tool, { to: ["mira", " mira "], text: "Hi." });
	assert.deepEqual([calls.map(({ to }) => to), sent.map(({ to }) => to)], [["scout"], ["mira"]]);
	await assert.rejects(run(tool, { to: ["mira", " "], text: "Hi." }), /^Error: Nothing was sent: a name in "to" is empty\.$/);
	const down = routeMessages(mainMessageTool(tc), { ...fakeRoute(sent), find: async () => { throw new Error("no hub"); } }, { names, answers: true });
	assert.match((await run(down, { to: "scout", text: "Hi." })).said, /^Delivered/, "without the other side, the name is of the team");
});

test("a name of the team goes alone, and a list with one sends nothing", async () => {
	calls.length = 0;
	const sent: Sent[] = [];
	const tool = routeMessages(mainMessageTool(tc), fakeRoute(sent), { names, answers: true });
	for (const to of [["all", "scout"], ["mira", "main"], ["mira", "all"], ["#infra", "scout"]]) {
		await assert.rejects(run(tool, { to, text: "Hi.", expectReply: true }), /^Error: Nothing was sent: "(all|main|scout)" is a name of your own team, and it needs a message of its own\./, String(to));
	}
	assert.deepEqual([calls, sent], [[], []]);
	assert.match((await run(tool, { to: ["scout", "scout"], text: "Hi." })).said, /^Delivered/);
	assert.equal((await run(tool, { to: ["#infra", "mira", "mira"], text: "Hi." })).said, "Sent to #infra and mira.");
	assert.deepEqual([calls.map(({ to }) => to), sent.map(({ to }) => to)], [["scout"], [["#infra", "mira"]]]);
	await assert.rejects(run(tool, { to: "mira", text: "Hi.", check: "npm test" }), /a check is for one of your subagents/);
	await assert.rejects(run(tool, { to: "scot", text: "Hi." }), /Near it: scout\./);
});

test("the answer to a question of another session goes there, also when a subagent has the name of the asker", async () => {
	calls.length = 0;
	const sent: Sent[] = [];
	const tool = routeMessages(mainMessageTool(tc), fakeRoute(sent), { names, answers: true });
	await run(tool, { to: "ask:01a28000-0000-7000-8000-000000000001", text: "42" });
	assert.deepEqual([calls, sent.map(({ to, text }) => [to, text])], [[], [["ask:01a28000-0000-7000-8000-000000000001", "42"]]]);
});

test("the texts name the other places, and a child is not promised an answer", async () => {
	const route = fakeRoute();
	const to = (tool: ToolDefinition) => (tool.parameters as unknown as { properties: { to: { description: string; anyOf: unknown[] } } }).properties.to;
	const main = routeMessages(mainMessageTool(tc), route, { names, answers: true });
	assert.match(main.description, /It also takes another session, a channel or a thread\. An answer from there comes back to you as a message/);
	assert.equal(to(main).description, 'An agent\'s name, "all", another session ("mira").');
	assert.equal(to(main).anyOf.length, 2);
	assert.deepEqual(Object.keys((main.parameters as unknown as { properties: object }).properties), ["to", "text", "expectReply", "check", "fixUntilPass", "checkTimeoutMinutes"]);
	const child = routeMessages(childMessageTool(tc, "impl", { canSetCheck: false }), route, { names, answers: false });
	assert.match(child.description, /It also takes a channel or a thread\. No answer from there can reach this run\.$/);
	await assert.rejects(run(child, { to: "mira", text: "Which port?", expectReply: true }), /^Error: Nothing was sent: no answer from there can reach this run\. Send it without expectReply\.$/);
	const plain = mainMessageTool(tc);
	assert.equal(routeMessages(plain, undefined, { names, answers: true }), plain, "no other extension: the tool as it was");
});

test("a session that can't open its subagents still reaches the other places", async () => {
	const why = "Another Pi owns them.";
	const blocked = blockedTools(() => why).find((tool) => tool.name === "message")!;
	const tool = routeMessages(blocked, fakeRoute(), { names: () => ["all"], answers: true, blocked: () => why });
	assert.equal((await run(tool, { to: "mira", text: "Hi." })).said, "Sent to mira.");
	await assert.rejects(run(tool, { to: "scot", text: "Hi." }), /Near it: \. Another Pi owns them\.$/);
	await assert.rejects(run(tool, { to: "all", text: "Hi." }), /Another Pi owns them/);
});

test("the two events: the host answers, and only a real route counts", () => {
	const bus = createEventBus();
	assert.equal(messageRoute(bus, true), undefined);
	assert.equal(messageRoute(undefined, true), undefined);
	const route = fakeRoute();
	const asked: unknown[] = [];
	bus.on(ROUTE_EVENT, (request) => {
		const { routes, listening } = request as { routes: unknown[]; listening: boolean };
		asked.push(listening);
		routes.push(null, { name: "half" }, route);
	});
	assert.equal(messageRoute(bus, true), route);
	assert.equal(messageRoute(bus, false), route);
	assert.deepEqual(asked, [true, false]);
	let hosts = false;
	hostMessages(bus, () => hosts);
	const ask = () => { const asked = { host: null }; bus.emit(HOST_EVENT, asked); return asked.host; };
	assert.equal(ask(), null, "another extension has the tool");
	hosts = true;
	assert.equal(ask(), "pi-extras");
});
