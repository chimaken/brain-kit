import { decodeString } from "micromark-util-decode-string";

/** A reference an HTML reader still decodes though nothing closes it: `&nbsp`, `&#160`, `&#xa0`. */
const UNCLOSED_REFERENCE =
  /&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31})(?![A-Za-z0-9;])/g;

/**
 * `text` with its HTML character references decoded once: every named
 * reference of the HTML list, decimal and hexadecimal, closed by `;` as
 * CommonMark reads them, and one left unclosed as an HTML reader still
 * decodes it (`&nbspthe` is a no-break space and `the`: the longest name the
 * list knows wins). A Markdown backslash escape of punctuation is decoded
 * too. A name the list does not know stays as written. First-party sharing:
 * the host's Google note rule (#5126) compares a write with mail bodies after
 * decoding both, so a copy spelled in references is still a copy.
 */
export function decodeCharacterReferences(text: string): string {
  return decodeString(text).replace(UNCLOSED_REFERENCE, (raw, reference: string) => {
    if (reference.startsWith("#")) {
      const decoded = decodeString(`&${reference};`);
      return decoded === `&${reference};` ? raw : decoded;
    }
    for (let length = reference.length; length >= 2; length--) {
      const closed = `&${reference.slice(0, length)};`;
      const decoded = decodeString(closed);
      if (decoded !== closed) return decoded + reference.slice(length);
    }
    return raw;
  });
}
