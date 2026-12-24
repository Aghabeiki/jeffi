/**
 * VNC authentication's response (RFB 3.8, security type 2): the 16-byte challenge encrypted with DES-ECB under the
 * password (first 8 bytes, NUL-padded), each key byte's bits reversed (a quirk of the original implementation).
 *
 * Node 24's OpenSSL refuses single DES ("des-ecb" is legacy) but keeps three-key Triple DES: EDE with K1 = K2 = K3 is
 * exactly single DES (encrypt, decrypt, encrypt under the same key), so `des-ede3-ecb` with the key repeated is used.
 */
import { createCipheriv } from "node:crypto";

function reverseBits(byte: number): number {
	let out = 0;
	for (let i = 0; i < 8; i++) out |= ((byte >> i) & 1) << (7 - i);
	return out;
}

/** The VNC key for a password: 8 bytes, bit-reversed. */
export function vncKey(password: string): Buffer {
	const key = Buffer.alloc(8);
	Buffer.from(password, "latin1").copy(key, 0, 0, 8);
	for (let i = 0; i < 8; i++) key[i] = reverseBits(key[i]!);
	return key;
}

/** DES-ECB encryption of `data` (a multiple of 8 bytes) under an 8-byte key. */
export function desEncrypt(key: Buffer, data: Buffer): Buffer {
	const cipher = createCipheriv("des-ede3-ecb", Buffer.concat([key, key, key]), null);
	cipher.setAutoPadding(false);
	return Buffer.concat([cipher.update(data), cipher.final()]);
}

export function vncAuthResponse(password: string, challenge: Buffer): Buffer {
	if (challenge.length !== 16) throw new Error("a VNC challenge is 16 bytes");
	return desEncrypt(vncKey(password), challenge);
}
