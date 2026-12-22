/** The network, other hosts, services and processes. */
import { addressOf, brief, placeOf, tidy, type Deed } from "./deed.ts";
import { always, apart, deed, NONE, once, option, pastOptions, plain, small, THEM, type Call, type Reader, type Table } from "./words.ts";

// ── Requests ──

/** Options of `curl` and `wget` whose value is no address, and can be a secret. */
const CURL_VALUED = "-A -b -c -C -d -D -e -E -F -H -K -m -o -P -Q -r -t -T -u -U -w -x -X -y -Y -z --header --data --data-raw --data-binary --data-ascii --data-urlencode --json --request --output --output-dir --write-out --user --user-agent --max-time --connect-timeout --retry --retry-delay --retry-max-time --limit-rate --form --form-string --cookie --cookie-jar --upload-file --range --referer --proxy --preproxy --proxy-user --proxy-header --oauth2-bearer --cert --key --pass --cacert --capath --resolve --connect-to --interface --config --max-redirs --max-filesize --unix-socket --aws-sigv4 --doh-url --netrc-file --dump-header --url";
const WGET_VALUED = "-O -o -a -P -U -t -T -w -Q -e -i -A -R -D -l --output-document --output-file --directory-prefix --user-agent --tries --timeout --wait --header --user --password --post-data --post-file --body-data --body-file --method --http-user --http-password --proxy-user --proxy-password --limit-rate --load-cookies --save-cookies --input-file --referer --certificate --private-key --ca-certificate";
/** Options without a value, after which an address with no `://` can follow. */
const CURL_FLAGS = /^(?:-[a-zA-Z#0-9]+|--(?:silent|show-error|location|fail|fail-with-body|compressed|insecure|verbose|include|head|get|globoff|http1\.1|http2|http3|remote-name|remote-header-name|no-buffer|parallel|ipv4|ipv6|quiet|continue|spider|no-verbose|no-check-certificate|create-dirs))$/;

/** The address a request goes to. A word that may be the value of an option this file does not know is not taken for one. */
function urlOf(args: readonly string[], valued: string): string | undefined {
	const given = option(args, "--url");
	if (given) return given;
	const words = plain(args, valued);
	const whole = words.find((word) => /^\w+:\/\//.test(word));
	if (whole) return whole;
	return words.find((word) => {
		const before = args[args.indexOf(word) - 1];
		return /[./:]/.test(word) && (before === undefined || !before.startsWith("-") || CURL_FLAGS.test(before));
	});
}

const DATA = /^(?:-d|--data(?:-\w+)?|--json|--post-data|--post-file|--body-data|--body-file)(?:=|$)/;
/** The files a request takes along: `-T file`, `-F name=@file`, `-d @file`. */
function filesSent(args: readonly string[]): readonly string[] {
	return args.flatMap((arg, at) => {
		const next = args[at + 1] ?? "";
		if (arg === "-T" || arg === "--upload-file") return [next];
		const [, file] = arg === "-F" || arg === "--form" ? /^[^=]*=[@<]([^;]+)/.exec(next) ?? [] : DATA.test(arg) ? /^@(.+)/s.exec(next) ?? [] : [];
		return file && file !== "-" ? [file] : [];
	});
}
const request = (valued: string): Reader => (call) => {
	const { program } = call;
	const args = apart(call.args, valued);
	const url = urlOf(args, valued);
	const to = url && `to ${addressOf(url)}`;
	const method = option(args, "-X", "--request", "--method")?.toUpperCase() ?? "";
	const sent = program === "curl" ? filesSent(args) : [];
	const data = !args.some((arg) => arg === "-G" || arg === "--get") && args.some((arg) => (DATA.test(arg) && (arg !== "-d" || program === "curl")) || (program === "curl" && /^(?:-F$|--form)/.test(arg)));
	if (sent.length > 0) return once(call, deed("upload", sent.map(placeOf), to));
	if (/^(?!GET$|HEAD$|OPTIONS$|POST$|PUT$|PATCH$)[A-Z]{1,10}$/.test(method)) return once(call, deed("send", [method], to));
	if (data) return once(call, deed("send data", [], to));
	if (/^(?:POST|PUT|PATCH)$/.test(method)) return once(call, deed("send", [method], to));
	return once(call, url ? deed("fetch", [addressOf(url)]) : call.fed ? deed("fetch", [THEM]) : deed("fetch a page"));
};

/** `gh api` reads unless it is told to send, or is given fields. */
const gh: Reader = (call) => {
	const at = call.args.findIndex((arg) => !/^[\w@~][\w@~.:/+-]{0,39}$/.test(arg));
	const words = call.args.slice(0, Math.min(3, at < 0 ? call.args.length : at)).map((word) => brief(word.includes("/") ? word.split("/").at(-1) ?? "" : word));
	const fields = call.args.some((arg) => /^(?:-[fF]|--(?:raw-)?field|--input)(?:=|$)/.test(arg));
	const method = call.args[0] === "api" ? option(call.args, "-X", "--method")?.toUpperCase() ?? (fields ? "POST" : undefined) : undefined;
	if (method && /^[A-Z]{1,10}$/.test(method) && method !== "GET") return once(call, deed("run", ["gh api"], `with ${method}`));
	return deed("run", [brief(["gh", ...words].join(" "), 60)]);
};

// ── Other hosts ──

const SSH_VALUED = "-b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w";
const ssh: Reader = (call) => {
	const [target, ...after] = pastOptions(call.args, SSH_VALUED);
	if (!target) return NONE;
	const words = pastOptions(after, SSH_VALUED);
	const host = brief(target.replace(/^.*@/s, ""));
	const remote = words.join(" ");
	const deeds = remote ? tidy(call.inside(remote)) : call.from.doc ? deed("run a shell script") : call.from.piped ? deed("run it as a shell script") : NONE;
	if (deeds.length > 0) return deeds.map((one) => ({ ...one, host: one.host ?? host }));
	return once(call, remote ? [{ verb: "run a command", host }] : deed("connect", [], `to ${host}`));
};

// ── Services and processes ──

const UNIT_VERBS = new Set(["restart", "start", "stop", "enable", "disable", "reload", "mask", "unmask", "kill"]);
const systemctl: Reader = (call) => {
	const [action, ...units] = plain(call.args, "-p -t -n -H -M -s --property --type --signal");
	if (!action) return NONE;
	const named = units.map((unit) => brief(unit));
	if (UNIT_VERBS.has(action) && named.length > 0) return deed(action === "kill" ? "stop" : action, named);
	return /^(?:status|is-active|is-enabled|is-failed|show|cat)$/.test(action) && named.length > 0 ? deed("check", named) : deed("run", [`systemctl ${brief(action)}`]);
};
const journal: Reader = (call) => {
	const unit = option(call.args, "-u", "--unit", "--user-unit");
	return unit ? deed("read the log of", [brief(unit)]) : once(call, deed("read", ["the system log"]));
};
const wait: Reader = ({ args }) => {
	const [, count, unit = "s"] = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(args[0] ?? "") ?? [];
	const words: Readonly<Record<string, string>> = { m: "min", h: "h", d: "days" };
	return count ? deed("wait", [`${count} ${words[unit] ?? "s"}`]) : args.length > 0 ? deed("wait") : NONE;
};
/** `kill 123`, `xargs kill`; `kill -0` only looks whether it is there. */
const kill: Reader = (call: Call) => {
	const ids = plain(call.args, "-s -n --signal");
	const things = ids.length > 0 ? ids.map((id) => (/^\d+$/.test(id) ? `process ${brief(id)}` : "a process")) : call.fed ? [THEM] : [];
	return things.length > 0 ? deed(call.args[0] === "-0" ? "check" : "stop", [...new Set(things)]) : NONE;
};
const killByName: Reader = (call) => {
	const [name] = plain(call.args, "-u -s -g -P -t --signal --user");
	return name ? once(call, deed("stop", [brief(name)])) : NONE;
};
const processes = always("check", "processes");

const requests: { readonly curl: Reader; readonly wget: Reader } = { curl: request(CURL_VALUED), wget: request(WGET_VALUED) };
export const SYSTEM: Table = {
	...requests, gh, ssh, systemctl, journalctl: journal, sleep: wait, kill, pkill: killByName, killall: killByName,
	df: small(1, "check", "disk space"), free: small(1, "check", "memory"), uptime: small(1, "check", "the load"),
	ps: processes, pgrep: processes, top: processes,
	date: small(2, "check", "the time"), pwd: small(2, "check", "the folder"), echo: small(2, "print a line"), printf: small(2, "print a line"),
};
/** The deeds that only show something: in a pipe after another command they are not worth a word. */
const SHOWS = new Set(["read", "search for", "find", "find files", "list", "count lines in", "measure", "compare", "check", "look for", "read the log of", "check the time"]);
export const shows = (one: Deed): boolean => one.small !== undefined || SHOWS.has(one.verb);
export const onlyShows = (one: Deed): boolean => one.host === undefined && shows(one);
