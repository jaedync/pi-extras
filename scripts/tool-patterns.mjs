#!/usr/bin/env node
/**
 * Local CLI for clustering pi-extras tool feedback and failure/slow/retry traces.
 *
 * Usage:
 *   node scripts/tool-patterns.mjs [--days N] [--tool NAME] [--limit N] [--format md|json]
 *                                  [--feedback FILE] [--traces FILE]
 */
import { parseArgs } from "node:util";
import { analyzePatterns, formatPatternsMarkdown } from "../lib/tool-feedback/patterns.ts";

const USAGE = "Usage: node scripts/tool-patterns.mjs [--days N] [--tool NAME] [--limit N] [--format md|json] [--feedback FILE] [--traces FILE]";

function parseCli(argv) {
	const { values, positionals } = parseArgs({
		args: argv,
		strict: true,
		allowPositionals: false,
		options: {
			help: { type: "boolean", short: "h" },
			days: { type: "string" },
			limit: { type: "string" },
			tool: { type: "string" },
			format: { type: "string", default: "md" },
			feedback: { type: "string" },
			traces: { type: "string" },
		},
	});
	if (positionals.length > 0) throw new Error(`Unexpected positional argument: ${positionals[0]}`);
	if (values.help) return { help: true };

	const format = values.format ?? "md";
	if (format !== "md" && format !== "json") throw new Error("--format must be md or json");

	const opts = { format };
	if (values.days !== undefined) {
		const days = Number(values.days);
		if (!Number.isFinite(days) || days <= 0) throw new Error("--days must be a positive number");
		opts.days = days;
	}
	if (values.limit !== undefined) {
		const limit = Number(values.limit);
		if (!Number.isInteger(limit) || limit <= 0) throw new Error("--limit must be a positive integer");
		opts.limit = limit;
	}
	if (values.tool !== undefined) {
		if (!values.tool.trim()) throw new Error("--tool must not be empty");
		opts.tool = values.tool.trim();
	}
	if (values.feedback !== undefined) opts.feedbackFile = values.feedback;
	if (values.traces !== undefined) opts.traceFile = values.traces;
	return opts;
}

try {
	const opts = parseCli(process.argv.slice(2));
	if (opts.help) {
		console.log(USAGE);
		process.exit(0);
	}
	const report = analyzePatterns(opts);
	if (opts.format === "json") {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(formatPatternsMarkdown(report));
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
}
