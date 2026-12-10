// Byte helpers that work with and without Node's Buffer: under Node they
// produce Buffers (node-firebird binds a Buffer as OCTETS), in a browser
// plain Uint8Arrays.

interface BufferConstructorLike {
	from(data: ArrayBufferLike, byteOffset: number, length: number): Uint8Array;
	from(data: any): Uint8Array;
	isBuffer(value: unknown): boolean;
}
const NodeBuffer = (globalThis as { Buffer?: BufferConstructorLike }).Buffer;

/** Wrap bytes as a Buffer when Buffer exists (no copy), else return them as they are. */
export function toBytes(value: Uint8Array): Uint8Array {
	if (!NodeBuffer || NodeBuffer.isBuffer(value)) return value;
	return NodeBuffer.from(value.buffer, value.byteOffset, value.byteLength);
}

/** Any driver value as bytes: `Buffer.from(value)` under Node (strings as UTF-8). */
export function valueToBytes(value: unknown): Uint8Array {
	if (value instanceof Uint8Array) return toBytes(value);
	if (NodeBuffer) return NodeBuffer.from(value);
	if (typeof value === 'string') return new TextEncoder().encode(value);
	return Uint8Array.from(value as ArrayLike<number>);
}

export function isBytes(value: unknown): value is Uint8Array {
	return value instanceof Uint8Array;
}

export function bytesToHex(bytes: Uint8Array): string {
	let hex = '';
	for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
	return hex;
}

export function hexToBytes(hex: string): Uint8Array {
	const bytes = new Uint8Array(hex.length >> 1);
	for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
	return toBytes(bytes);
}

/** Bytes of a string read as latin1 (one byte per char), as node-firebird gives OCTETS text. */
export function latin1ToBytes(text: string): Uint8Array {
	const bytes = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
	return bytes;
}
