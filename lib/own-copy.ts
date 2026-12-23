/**
 * A string of its own. V8 keeps a slice as a view of the string that it came
 * from, so 2,000 kept characters hold a prompt of megabytes in memory. For the
 * short piece of a long text that outlives it.
 */
export const ownCopy = (text: string): string => Buffer.from(text, "utf16le").toString("utf16le");
