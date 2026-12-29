/**
 * Reads the answer of a small JSON endpoint with a limit on its bytes.
 * `response.json()` has none: a host that is broken or taken over could send
 * data until the timeout and fill the memory of every Pi session that polls it.
 */

/** Far above any answer the polled endpoints give: the largest, OpenCode Go's model list, has about 60 KB. */
export const MAX_JSON_BYTES = 2 * 1024 * 1024;

/** The answer went past the limit, and the rest of it was not read. */
export class ResponseTooLarge extends Error {
	constructor(maxBytes: number) {
		super(`the response is larger than ${maxBytes} bytes`);
		this.name = "ResponseTooLarge";
	}
}

async function readBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
	if (!response.body) return new Uint8Array();
	const chunks: Uint8Array[] = [];
	let received = 0;
	// Counted as it arrives, since Content-Length can be absent or wrong. The throw ends the loop, which cancels the stream.
	for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
		received += chunk.length;
		if (received > maxBytes) throw new ResponseTooLarge(maxBytes);
		chunks.push(chunk);
	}
	return Buffer.concat(chunks, received);
}

/** `response.json()` that rejects with ResponseTooLarge once the body has more than `maxBytes` bytes. */
export async function readJson(response: Response, maxBytes = MAX_JSON_BYTES): Promise<unknown> {
	return JSON.parse(new TextDecoder().decode(await readBytes(response, maxBytes)));
}
