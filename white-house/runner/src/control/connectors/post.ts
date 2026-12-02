import { ControlError } from "../errors.js";

/**
 * Print and post: an outside service that prints a PDF and posts it. AN INTERFACE AND A STUB ONLY. No provider
 * has been chosen, no account exists and nothing here can post a letter. A real provider is a new file that
 * implements `PostProvider`, with its own tests against that provider's documentation.
 *
 * Not verified, because there is no provider yet: what a letter costs, whether the provider reports delivery,
 * and whether a letter can be cancelled before it is printed.
 */

export interface LetterToPost {
  /** The PDF that was approved, byte for byte. */
  pdf: Buffer;
  recipientName: string;
  /** The address, one line per entry, as the title gives it. */
  recipientAddress: string[];
  /** Unique to this letter: a provider that accepts one must not post the same letter twice. */
  idempotencyKey: string;
}

export interface PostedLetter {
  /** The provider's own reference for the letter. */
  reference: string;
  /** What the provider charged, in pence. */
  costPence: number;
}

export interface PostProvider {
  /** For the record: which provider posted it. */
  readonly name: string;
  /** What one letter costs to post, in pence, as the provider states it. Needed before a letter can go without asking. */
  readonly quotePence?: number;
  post(letter: LetterToPost): Promise<PostedLetter>;
  /** Does the provider hold a letter with this reference? The read back check. Leave out where it cannot say. */
  holds?(reference: string): Promise<boolean>;
}

/**
 * A provider for tests: it keeps what it is handed in memory and posts nothing. `costPence` is whatever the test
 * says a letter costs; it is not a real price.
 */
export function createStubPostProvider(options: { costPence: number; failWith?: string }): PostProvider & { posted: LetterToPost[] } {
  const posted: LetterToPost[] = [];
  return {
    name: "stub",
    quotePence: options.costPence,
    posted,
    async post(letter) {
      if (options.failWith) throw new ControlError(options.failWith, "the stub post provider was told to fail");
      posted.push(letter);
      return { reference: `stub-letter-${posted.length}`, costPence: options.costPence };
    },
    async holds(reference) {
      return posted.some((_, i) => `stub-letter-${i + 1}` === reference);
    },
  };
}
