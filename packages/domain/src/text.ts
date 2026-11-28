// Chat text hygiene shared by every command grammar.

/** The longest chat command any grammar here reads; longer text is not a command. */
export const MAX_COMMAND_CHARS = 500;

/**
 * Security scan 2026-11-26 F2/F16-F18: the command grammars have adjacent whitespace quantifiers, which backtrack in
 * cubic time on a long run of spaces followed by a line break. Every parser first caps the length and collapses each
 * whitespace run (newlines included) to one space, so no input can make a pattern backtrack. Null = not a command.
 */
export function commandText(text: string): string | null {
  if (text.length > MAX_COMMAND_CHARS) return null;
  return text.replace(/\s+/g, " ").trim();
}
