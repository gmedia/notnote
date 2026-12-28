import { describe, expect, it } from 'vitest';
import {
  MAX_FRAME_BYTES,
  MSG_STATE_VECTOR,
  MSG_SYNC_UPDATE,
  decodeFrame,
  encodeFrame,
  parseJoinParams,
  resolveStubUserId,
} from '../src/index';

describe('collab frame codec', () => {
  it('round-trips both frame types from Uint8Array and ArrayBuffer inputs', () => {
    const payload = new Uint8Array([0, 1, 128, 255]);
    for (const type of [MSG_STATE_VECTOR, MSG_SYNC_UPDATE]) {
      const encoded = encodeFrame(type, payload);
      expect(encoded.byteLength).toBe(payload.byteLength + 1);
      expect(encoded[0]).toBe(type);
      const fromView = decodeFrame(encoded);
      expect(fromView.type).toBe(type);
      expect(Array.from(fromView.payload)).toEqual(Array.from(payload));
      const exactBuffer = encoded.buffer.slice(
        encoded.byteOffset,
        encoded.byteOffset + encoded.byteLength,
      );
      const fromBuffer = decodeFrame(exactBuffer as ArrayBuffer);
      expect(fromBuffer.type).toBe(type);
      expect(Array.from(fromBuffer.payload)).toEqual(Array.from(payload));
    }
  });

  it('returns an independent Uint8Array payload copy when given a Node Buffer', () => {
    const frame = encodeFrame(MSG_SYNC_UPDATE, new Uint8Array([4, 5, 6]));
    const nodeBuffer = Buffer.from(frame);
    const decoded = decodeFrame(nodeBuffer);
    expect(Buffer.isBuffer(decoded.payload)).toBe(false);
    expect(decoded.payload).toBeInstanceOf(Uint8Array);
    nodeBuffer.fill(0);
    expect(Array.from(decoded.payload)).toEqual([4, 5, 6]);
  });

  it('handles an empty payload on a one-byte frame', () => {
    const decoded = decodeFrame(encodeFrame(MSG_SYNC_UPDATE, new Uint8Array(0)));
    expect(decoded.type).toBe(MSG_SYNC_UPDATE);
    expect(decoded.payload.byteLength).toBe(0);
  });

  it('rejects zero-length, unknown-type, and oversized frames', () => {
    expect(() => decodeFrame(new Uint8Array(0))).toThrow();
    expect(() => decodeFrame(new Uint8Array([9, 1, 2]))).toThrow();
    expect(() => encodeFrame(9, new Uint8Array(1))).toThrow();
    expect(() => decodeFrame(new Uint8Array(MAX_FRAME_BYTES + 1))).toThrow();
    expect(() => encodeFrame(MSG_SYNC_UPDATE, new Uint8Array(MAX_FRAME_BYTES))).toThrow();
  });

  it('accepts a frame at the exact maximum total size', () => {
    const payload = new Uint8Array(MAX_FRAME_BYTES - 1);
    const decoded = decodeFrame(encodeFrame(MSG_STATE_VECTOR, payload));
    expect(decoded.payload.byteLength).toBe(MAX_FRAME_BYTES - 1);
  });
});

describe('subject and stub identity helpers', () => {
  it('matches the published stub user vectors and normalizes UUIDs', () => {
    expect(resolveStubUserId('alice')).toBe('fb197f7b-e3bd-8f8a-a050-9efd778686b4');
    expect(resolveStubUserId('bob')).toBe('9e777c17-80a7-8b22-adae-a4354792f031');
    const upper = 'FB197F7B-E3BD-8F8A-A050-9EFD778686B4';
    expect(resolveStubUserId(upper)).toBe('fb197f7b-e3bd-8f8a-a050-9efd778686b4');
    expect(resolveStubUserId('alice')).not.toBe(resolveStubUserId('Alice'));
  });

  it('normalizes valid join params and rejects invalid or duplicate values', () => {
    const ws = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const page = 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB';
    const base = `workspaceId=${ws}&pageId=${page}&subject=alice`;
    const parsed = parseJoinParams(new URLSearchParams(base));
    expect(parsed).toEqual({
      workspaceId: ws.toLowerCase(),
      pageId: page.toLowerCase(),
      userId: 'fb197f7b-e3bd-8f8a-a050-9efd778686b4',
      subject: 'alice',
    });
    expect(
      parseJoinParams(new URLSearchParams(`workspaceId=bad&pageId=${page}&subject=alice`)),
    ).toBeNull();
    expect(
      parseJoinParams(new URLSearchParams(`workspaceId=${ws}&pageId=${page}&subject=`)),
    ).toBeNull();
    expect(
      parseJoinParams(
        new URLSearchParams(`workspaceId=${ws}&pageId=${page}&subject=hello%20world`),
      ),
    ).toBeNull();
    expect(parseJoinParams(new URLSearchParams(`${base}&subject=bob`))).toBeNull();
  });
});
