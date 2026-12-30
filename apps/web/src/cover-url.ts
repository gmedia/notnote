const MAX_COVER_LENGTH = 2_000;

/**
 * Why the API would refuse an address for a cover, or `null`. These are the rules of the API, so
 * that the field can explain them before anything is sent.
 */
export function coverUrlProblem(value: string): string | null {
  if (value === '') return 'Enter the address of an image.';
  if (value.length > MAX_COVER_LENGTH) return 'The address is longer than 2,000 characters.';
  if (/["'<>\\\s\p{Cc}\p{Cs}]/u.test(value)) {
    return 'The address has spaces, quotes or other characters that must be percent-encoded.';
  }
  if (!/^https?:\/\//i.test(value)) return 'Use an address that starts with http:// or https://.';
  if (/^https?:\/\/[^/?#]*@/i.test(value)) {
    return 'An address with a user name or password is not allowed.';
  }
  if (!/^https?:\/\/[^/?#]/i.test(value) || !URL.canParse(value)) {
    return 'This is not a complete address.';
  }
  return null;
}
