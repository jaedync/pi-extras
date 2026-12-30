/** One `message` tool: the team's names go to the team, and the rest goes to the extension that knows other places. */
import assert from "node:assert/strict";
import test from "node:test";
import { createEventBus, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { HOST_EVENT, hostMessages, messageRoute, type MessageRoute, ROUTE_EVENT, routeMessages } from "../lib/message-route.ts";
import { blockedTools, childMessageTool, mainMessageTool, type ToolContext } from "../lib/subagents/tools.ts";

type Sent = { to: string | string[]; text: string; extra?: readonly string[] };

function fakeRoute(sent: Sent[] = []): MessageRoute {
	return {
		name: "postbox",
		to: 'another session ("mira")',
		async send({ to, text }, { extra }) {
			if ([to].flat().includes("scot")) throw Object.assign(new Error(`No agent has the name "scot". Near it: ${extra.filter((name) => name.startsWith("sc")).join("; ")}.`), { code: "unknown_name" });
			sent.push({ to, text, extra });
			return { text: `Sent to ${[to].flat().join(" and ")}.`, details: { kind: "session" } };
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

test("a list reaches both, and a wrong name in it sends nothing", async () => {
	calls.length = 0;
	const sent: Sent[] = [];
	const tool = routeMessages(mainMessageTool(tc), fakeRoute(sent), { names, answers: true });
	const both = await run(tool, { to: ["#infra", "scout", "mira", "scout"], text: "Hi." });
	assert.match(both.said, /^Sent to #infra and mira\.\nscout: Delivered/);
	assert.deepEqual(calls.map((call) => call.to), ["scout"]);
	calls.length = 0;
	await assert.rejects(run(tool, { to: ["scot", "scout"], text: "Hi." }), /Near it: scout\./);
	assert.deepEqual(calls, []);
	await assert.rejects(run(tool, { to: ["mira", "all"], text: "Hi." }), /^Error: Sent to mira\.\nNot sent to all: No agent named all\.$/, "says what went out");
	await assert.rejects(run(tool, { to: "mira", text: "Hi.", check: "npm test" }), /A check is for one of your subagents/);
});

test("the texts name the other places, and a child is not promised an answer", () => {
	const route = fakeRoute();
	const to = (tool: ToolDefinition) => (tool.parameters as unknown as { properties: { to: { description: string; anyOf: unknown[] } } }).properties.to;
	const main = routeMessages(mainMessageTool(tc), route, { names, answers: true });
	assert.match(main.description, /It also takes another session, a channel or a thread\. An answer from there comes back to you as a message/);
	assert.equal(to(main).description, 'An agent\'s name, "all", another session ("mira").');
	assert.equal(to(main).anyOf.length, 2);
	assert.deepEqual(Object.keys((main.parameters as unknown as { properties: object }).properties), ["to", "text", "expectReply", "check", "fixUntilPass", "checkTimeoutMinutes"]);
	const child = routeMessages(childMessageTool(tc, "impl", { canSetCheck: false }), route, { names, answers: false });
	assert.doesNotMatch(child.description, /comes back to you as a message, also/);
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
	assert.equal(messageRoute(bus), undefined);
	assert.equal(messageRoute(undefined), undefined);
	const route = fakeRoute();
	bus.on(ROUTE_EVENT, (asked) => { (asked as { routes: unknown[] }).routes.push(null, { name: "half" }, route); });
	assert.equal(messageRoute(bus), route);
	let hosts = false;
	hostMessages(bus, () => hosts);
	const ask = () => { const asked = { host: null }; bus.emit(HOST_EVENT, asked); return asked.host; };
	assert.equal(ask(), null, "another extension has the tool");
	hosts = true;
	assert.equal(ask(), "pi-extras");
});
