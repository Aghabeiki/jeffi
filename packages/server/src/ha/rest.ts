/** REST helpers of the Home Assistant client: size limits, the timeout and the capped body reader. */

export const REST_TIMEOUT_MS = 15_000;
export const REST_JSON_MAX_BYTES = 16 * 1024 * 1024, REST_BYTES_MAX_BYTES = 10 * 1024 * 1024;

export async function readCapped(res: Response, maxBytes: number, what = "Home Assistant response"): Promise<Buffer> {
	const tooLarge = () => new Error(`${what} is larger than ${maxBytes} bytes`);
	const declared = Number(res.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
	if (res.body === null) return Buffer.alloc(0);
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = res.body.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel();
			throw tooLarge();
		}
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}
