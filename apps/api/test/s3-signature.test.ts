import { describe, expect, it } from 'vitest';
import { STREAMING_PAYLOAD, sha256, signRequest, type S3Request } from '../src/s3-signature';

/*
 * The published examples of AWS, from "Authenticating Requests: Using the Authorization Header" and
 * "Signature Calculations for the Authorization Header: Transferring Payload in Multiple Chunks" in
 * the Amazon S3 API Reference, with the secret of the documentation. The ID of the key is not a part
 * of any signature, so a plain name stands in for it.
 */
const CREDENTIALS = {
  region: 'us-east-1',
  accessKeyId: 'example-key-id',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
};
const NOW = new Date('2013-05-24T00:00:00.000Z');
const BUCKET = 'https://examplebucket.s3.amazonaws.com';

const EXAMPLES: readonly (readonly [
  name: string,
  request: S3Request,
  headers: string,
  signature: string,
])[] = [
  [
    'GET Object with a range',
    {
      method: 'GET',
      url: new URL('/test.txt', BUCKET),
      headers: { range: 'bytes=0-9' },
      payloadHash: sha256(''),
    },
    'host;range;x-amz-content-sha256;x-amz-date',
    'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  ],
  [
    'PUT Object',
    {
      method: 'PUT',
      url: new URL('/test%24file.text', BUCKET),
      headers: {
        date: 'Fri, 24 May 2013 00:00:00 GMT',
        'x-amz-storage-class': 'REDUCED_REDUNDANCY',
      },
      payloadHash: sha256('Welcome to Amazon S3.'),
    },
    'date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class',
    '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd',
  ],
  [
    'GET Bucket Lifecycle',
    { method: 'GET', url: new URL('/?lifecycle', BUCKET), payloadHash: sha256('') },
    'host;x-amz-content-sha256;x-amz-date',
    'fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543',
  ],
  [
    'GET Bucket (List Objects)',
    { method: 'GET', url: new URL('/?max-keys=2&prefix=J', BUCKET), payloadHash: sha256('') },
    'host;x-amz-content-sha256;x-amz-date',
    '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7',
  ],
];

describe('AWS Signature Version 4', () => {
  it.each(EXAMPLES)('signs the example "%s"', (_name, request, signedHeaders, signature) => {
    const { headers } = signRequest(request, CREDENTIALS, NOW);
    expect(headers['authorization']).toBe(
      `AWS4-HMAC-SHA256 Credential=example-key-id/20130524/us-east-1/s3/aws4_request,SignedHeaders=${signedHeaders},Signature=${signature}`,
    );
    expect(headers['x-amz-date']).toBe('20130524T000000Z');
    expect(headers['x-amz-content-sha256']).toBe(request.payloadHash);
  });

  it('signs the example of a body in several chunks', () => {
    const { headers, signChunk } = signRequest(
      {
        method: 'PUT',
        url: new URL('https://s3.amazonaws.com/examplebucket/chunkObject.txt'),
        headers: {
          'content-encoding': 'aws-chunked',
          'content-length': '66824',
          'x-amz-decoded-content-length': '66560',
          'x-amz-storage-class': 'REDUCED_REDUNDANCY',
        },
        payloadHash: STREAMING_PAYLOAD,
      },
      CREDENTIALS,
      NOW,
    );
    expect(headers['authorization']).toMatch(
      /Signature=4f232c4386841ef735655705268965c44a0e4690baa4adea153f7db9fa80a0a9$/,
    );
    const chunks = [Buffer.alloc(65_536, 'a'), Buffer.alloc(1_024, 'a'), Buffer.alloc(0)];
    expect(chunks.map(signChunk)).toEqual([
      'ad80c730a21e5b8d04586a2213dd63b9a0e99e0e2307b0ade35a65485a288648',
      '0055627c9e194cb4542bae2aa5492e3c1575bbb81b612b7d234b86a503ef5497',
      'b6c6ea8a5354eaf15b3cb7646744f4275b71ea724fed81ceb9323e279d449df9',
    ]);
  });
});
