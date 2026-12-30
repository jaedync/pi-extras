/** What Postbox does, small: a tool of its own, a route for messages, and the `message` tool when the session has none. */
export default function (pi) {
	const log = (globalThis.__messageRoute ??= []);
	pi.registerTool({ name: "publish", label: "publish", description: "Synthetic.", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }], details: {} }; } });
	let mode = "none";
	pi.events.on("message:route", (asked) => asked.routes.push({
		name: "postbox", to: 'another session ("mira")',
		async send({ to, text }, { extra }) { log.push({ mode, to, text, extra }); return { text: `Sent to ${[to].flat().join(", ")}.` }; },
	}));
	pi.on("session_start", (_event, ctx) => {
		mode = ctx.mode;
		const asked = { host: null };
		pi.events.emit("message:host", asked);
		log.push({ host: asked.host });
	});
}
