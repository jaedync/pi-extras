/**
 * The local browser's only way out: a small HTTP proxy on loopback that
 * resolves each name itself and refuses private, loopback, link-local and
 * reserved addresses. A public page can redirect the browser, or load a
 * script, from any address; without this check a planted link could make the
 * browser read a router or a metadata service and return it as the page.
 * The proxy connects to the address it checked, so a second DNS answer
 * cannot swap in a private one. It restricts forwarded ports to 80 and 443,
 * enforces per-instance ephemeral proxy auth, and tears down pending sockets
 * when clients disconnect or the guard closes.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { isPrivateHost } from "./url.ts";

export type Lookup = (host: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;
/** The address to connect to for a host, or a rejection when the host is refused. */
export type Resolve = (host: string) => Promise<string>;

export const DEFAULT_ALLOWED_PORTS: ReadonlySet<number> = new Set([80, 443]);
const CONNECT_TIMEOUT_MS = 30_000;
const MAX_PENDING_HEAD_BYTES = 64 * 1024;
const AUTH_USERNAME = "pi-guard";

const systemLookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/**
 * An address of a public host, IPv4 first because many hosts have no IPv6
 * route. Every address must be public, or a later connection could reach a
 * private one.
 */
export async function publicAddress(host: string, lookup: Lookup = systemLookup): Promise<string> {
	const name = host.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
	if (isPrivateHost(name)) throw new Error(`Refusing a private or local address: ${name}`);
	const addresses = await lookup(name);
	const refused = addresses.find((entry) => isPrivateHost(entry.address));
	if (refused) throw new Error(`Refusing ${name}: it resolves to the private address ${refused.address}`);
	const first = [...addresses].sort((a, b) => a.family - b.family)[0];
	if (!first) throw new Error(`${name} has no address`);
	return first.address;
}

export interface GuardOptions {
	/** Ports the proxy allows for CONNECT and plain HTTP (default 80 and 443). */
	readonly allowedPorts?: ReadonlySet<number>;
	/** Require per-instance ephemeral Basic Proxy-Authorization (default true). */
	readonly requireAuth?: boolean;
	/** Optional kernel-verified peer check for headless Chromium --dump-dom when no Proxy-Authorization header is sent. */
	readonly allowPeer?: (socket: Socket) => boolean;
}

export interface Guard {
	readonly port: number;
	readonly username: string;
	readonly password: string;
	readonly authHeader: string;
	close(): Promise<void>;
}

const REFUSED = "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
const AUTH_REQUIRED = 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="browser-guard"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';

function sha256(text: string): Buffer {
	return createHash("sha256").update(text).digest();
}

function validProxyAuth(header: string | string[] | undefined, expectedDigest: Buffer): boolean {
	if (typeof header !== "string" || !header) return false;
	return timingSafeEqual(sha256(header), expectedDigest);
}

function target(authority: string, defaultPort: number): { host: string; port: number } {
	const url = new URL(`http://${authority}`);
	const port = Number(url.port) || defaultPort;
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid port");
	return { host: url.hostname, port };
}

interface GuardRuntime {
	readonly resolve: Resolve;
	readonly allowedPorts: ReadonlySet<number>;
	readonly requireAuth: boolean;
	readonly expectedDigest: Buffer;
	readonly allowPeer?: (socket: Socket) => boolean;
	readonly sockets: Set<Socket | Duplex>;
	readonly requests: Set<ClientRequest>;
	readonly isClosed: () => boolean;
}

function isAuthorized(runtime: GuardRuntime, req: IncomingMessage): boolean {
	const provided = req.headers["proxy-authorization"];
	if (provided !== undefined) return validProxyAuth(provided, runtime.expectedDigest);
	if (!runtime.requireAuth) return true;
	return runtime.allowPeer ? runtime.allowPeer(req.socket) : false;
}

function tunnel(runtime: GuardRuntime, req: IncomingMessage, client: Duplex, head: Buffer): void {
	let clientGone = false;
	let upstream: Socket | undefined;
	const early: Buffer[] = head.length ? [head] : [];
	let earlyBytes = head.length;
	const cleanupClient = () => {
		clientGone = true;
		client.off("data", onEarlyData);
		upstream?.destroy();
	};
	// Keep the socket readable while DNS resolves so a client FIN/RST fires end/close instead of waiting paused.
	const onEarlyData = (chunk: Buffer | string) => {
		const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		earlyBytes += buf.length;
		if (earlyBytes > MAX_PENDING_HEAD_BYTES) {
			cleanupClient();
			client.destroy();
			return;
		}
		early.push(buf);
	};
	client.once("end", cleanupClient);
	client.once("close", cleanupClient);
	client.on("error", () => {
		cleanupClient();
		client.destroy();
	});
	if (!isAuthorized(runtime, req)) {
		client.end(AUTH_REQUIRED);
		return;
	}
	let to: { host: string; port: number };
	try {
		to = target(req.url ?? "", 443);
	} catch {
		client.end(REFUSED);
		return;
	}
	if (!runtime.allowedPorts.has(to.port)) {
		client.end(REFUSED);
		return;
	}
	client.on("data", onEarlyData);
	runtime.resolve(to.host).then((address) => {
		if (runtime.isClosed() || clientGone || client.destroyed) {
			client.off("data", onEarlyData);
			return;
		}
		const socket = connect(to.port, address, () => {
			client.off("data", onEarlyData);
			if (runtime.isClosed() || clientGone || client.destroyed) {
				socket.destroy();
				return;
			}
			client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			for (const chunk of early) socket.write(chunk);
			early.length = 0;
			socket.pipe(client);
			client.pipe(socket);
		});
		upstream = socket;
		runtime.sockets.add(socket);
		socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy());
		socket.on("error", () => {
			client.off("data", onEarlyData);
			socket.destroy();
			if (!client.destroyed) client.destroy();
		});
		socket.once("close", () => {
			runtime.sockets.delete(socket);
			client.off("data", onEarlyData);
			if (!client.destroyed) client.destroy();
		});
	}, () => {
		client.off("data", onEarlyData);
		if (!clientGone && !client.destroyed) client.end(REFUSED);
	});
}

function withoutProxyHeaders(headers: IncomingMessage["headers"]): IncomingMessage["headers"] {
	return Object.fromEntries(Object.entries(headers).filter(([key]) => !/^proxy-/i.test(key)));
}

function relay(runtime: GuardRuntime, req: IncomingMessage, res: ServerResponse): void {
	let clientGone = false;
	let upstream: ClientRequest | undefined;
	const cleanup = () => {
		clientGone = true;
		upstream?.destroy();
	};
	req.once("aborted", cleanup);
	req.on("error", cleanup);
	req.socket.once("end", cleanup);
	req.socket.once("close", cleanup);
	res.once("close", () => {
		if (!res.writableFinished) cleanup();
	});
	if (!isAuthorized(runtime, req)) {
		res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="browser-guard"', Connection: "close" }).end();
		return;
	}
	let url: URL;
	try {
		url = new URL(req.url ?? "");
		if (url.protocol !== "http:") throw new Error("not http");
	} catch {
		res.writeHead(403).end();
		return;
	}
	const port = Number(url.port) || 80;
	if (!runtime.allowedPorts.has(port)) {
		res.writeHead(403).end();
		return;
	}
	runtime.resolve(url.hostname).then((address) => {
		if (runtime.isClosed() || clientGone || res.destroyed || res.writableEnded) return;
		const outgoing = httpRequest(
			{ host: address, port, method: req.method, path: url.pathname + url.search, headers: withoutProxyHeaders(req.headers), setHost: false, agent: false },
			(answer) => {
				if (runtime.isClosed() || clientGone || res.destroyed) {
					answer.destroy();
					return;
				}
				res.writeHead(answer.statusCode ?? 502, answer.headers);
				answer.on("error", () => {
					if (!res.destroyed) res.destroy();
				});
				res.once("close", () => answer.destroy());
				answer.pipe(res);
			},
		);
		upstream = outgoing;
		runtime.requests.add(outgoing);
		outgoing.setTimeout(CONNECT_TIMEOUT_MS, () => outgoing.destroy());
		outgoing.on("error", () => {
			outgoing.destroy();
			if (!res.destroyed) res.destroy();
		});
		outgoing.once("close", () => runtime.requests.delete(outgoing));
		req.pipe(outgoing);
	}, () => {
		if (!clientGone && !res.destroyed && !res.writableEnded) res.writeHead(403).end();
	});
}

/** Starts the guard on a free loopback port. */
export async function startGuard(resolve: Resolve = (host) => publicAddress(host), options: GuardOptions = {}): Promise<Guard> {
	const password = randomBytes(16).toString("hex");
	const authHeader = `Basic ${Buffer.from(`${AUTH_USERNAME}:${password}`).toString("base64")}`;
	const sockets = new Set<Socket | Duplex>();
	const requests = new Set<ClientRequest>();
	let closed = false;
	const runtime: GuardRuntime = {
		resolve,
		allowedPorts: options.allowedPorts ?? DEFAULT_ALLOWED_PORTS,
		requireAuth: options.requireAuth !== false,
		expectedDigest: sha256(authHeader),
		allowPeer: options.allowPeer,
		sockets,
		requests,
		isClosed: () => closed,
	};
	const server = createServer((req, res) => relay(runtime, req, res));
	server.on("connect", (req: IncomingMessage, client: Duplex, head: Buffer) => {
		sockets.add(client);
		client.once("close", () => sockets.delete(client));
		tunnel(runtime, req, client, head);
	});
	server.on("connection", (socket: Socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	await new Promise<void>((done, fail) => {
		server.once("error", fail);
		server.listen(0, "127.0.0.1", done);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("The browser guard did not get a port");
	return {
		port: address.port,
		username: AUTH_USERNAME,
		password,
		authHeader,
		close: () => new Promise<void>((done) => {
			closed = true;
			for (const outgoing of requests) outgoing.destroy();
			requests.clear();
			for (const socket of sockets) socket.destroy();
			sockets.clear();
			server.close(() => done());
		}),
	};
}
