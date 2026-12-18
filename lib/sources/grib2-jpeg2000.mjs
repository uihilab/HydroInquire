// Convert one GRIB2 JPEG2000 field to simple packing for HydroSlice.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let codecPromise;
function codec() {
  return codecPromise ??= Promise.resolve().then(() =>
    /* OpenJPEG prints three [INFO] lines per decode to stdout; a month of RAP
       is ~700 messages. Errors still arrive through printErr. */
    require('@cornerstonejs/codec-openjpeg/decodewasmjs')({ print: () => {} }));
}

export async function transcodeJpeg2000(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sections = [];
  for (let at = 16; at < bytes.length - 4;) {
    if (at + 5 > bytes.length - 4) throw new Error('GRIB2 section header is truncated');
    const length = view.getUint32(at);
    if (length < 5 || at + length > bytes.length - 4)
      throw new Error('GRIB2 section length is invalid');
    sections.push({ number: bytes[at + 4], bytes: bytes.subarray(at, at + length) });
    at += length;
  }
  const data = sections.find((section) => section.number === 5);
  if (!data) throw new Error('GRIB2 section 5 is missing');
  const s5 = data.bytes;
  if (s5.length < 11) throw new Error('GRIB2 section 5 is truncated');
  const s5view = new DataView(s5.buffer, s5.byteOffset, s5.byteLength);
  if (s5view.getUint16(9) !== 40) return bytes;
  if (s5.length < 21) throw new Error('GRIB2 template 5.40 is truncated');

  const count = s5view.getUint32(5);
  const nbits = s5[19];
  if (nbits > 32) throw new Error(`GRIB2 template 5.40 uses unsupported ${nbits}-bit values`);
  const old7 = sections.find((section) => section.number === 7)?.bytes;
  if (!old7) throw new Error('GRIB2 section 7 is missing');
  const packed = new Uint8Array(5 + Math.ceil(count * nbits / 8));
  new DataView(packed.buffer).setUint32(0, packed.length);
  packed[4] = 7;

  if (nbits !== 0) {
    const codestream = old7.subarray(5);
    const module = await codec();
    const decoder = new module.J2KDecoder();
    decoder.getEncodedBuffer(codestream.length).set(codestream);
    decoder.decode();
    const frame = decoder.getFrameInfo();
    if (frame.width * frame.height !== count ||
        frame.componentCount !== 1)
      throw new Error(`GRIB2 JPEG2000 decoded ${frame.width * frame.height} values, expected ${count}`);
    if (frame.isSigned) throw new Error('GRIB2 JPEG2000 signed samples cannot use template 5.0');
    const raw = decoder.getDecodedBuffer();
    const sampleBytes = frame.bitsPerSample <= 8 ? 1 : frame.bitsPerSample <= 16 ? 2 : 4;
    if (raw.length !== count * sampleBytes)
      throw new Error(`GRIB2 JPEG2000 decoded ${raw.length} bytes for ${count} values`);
    const samples = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const max = 2 ** nbits - 1;
    let bit = 0;
    for (let i = 0; i < count; i++) {
      const x = sampleBytes === 1 ? samples.getUint8(i)
        : sampleBytes === 2 ? samples.getUint16(i * 2, true)
          : samples.getUint32(i * 4, true);
      if (x > max) throw new Error(`GRIB2 JPEG2000 value ${x} exceeds ${nbits} bits`);
      for (let shift = nbits - 1; shift >= 0; shift--, bit++)
        packed[5 + (bit >> 3)] |= ((x >>> shift) & 1) << (7 - (bit & 7));
    }
  }

  const simple = new Uint8Array(21);
  const simpleView = new DataView(simple.buffer);
  simpleView.setUint32(0, 21);
  simple[4] = 5;
  simple.set(s5.subarray(5, 9), 5);
  simple.set(s5.subarray(11, 21), 11);
  const parts = sections.map((section) => section.number === 5 ? simple
    : section.number === 7 ? packed : section.bytes);
  const total = 16 + parts.reduce((length, part) => length + part.length, 0) + 4;
  const output = new Uint8Array(total);
  output.set(bytes.subarray(0, 16));
  new DataView(output.buffer).setBigUint64(8, BigInt(total));
  let at = 16;
  for (const part of parts) { output.set(part, at); at += part.length; }
  output.set(bytes.subarray(bytes.length - 4), at);
  return output;
}
