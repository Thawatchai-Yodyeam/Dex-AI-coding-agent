import type { ChatMessage } from '../../types/agent';

/**
 * Learn mode: the agent teaches while it works. It explains its changes at the user's level and leaves a few small,
 * meaningful pieces for the user to write, marked with LEARN_TODO_MARKER, then reviews what the user wrote.
 * Like Plan mode it is a note on each user message, not a change to the system prompt or the tool list, so turning it
 * on or off mid-chat keeps Claude's prompt cache.
 */

/** Marks a piece of code the agent left for the user to write. Kept in English so it is easy to search for. */
export const LEARN_TODO_MARKER = 'TODO(you)';

/** Attached to the user's message on every turn while Learn mode is on */
export const LEARN_MODE_NOTE =
  '[Note from the app: Learn mode is on. The user wants to learn while you work, not only get the result. ' +
  "Teach at the user's level: assume they know basic programming unless the conversation shows otherwise, and explain any term they may not know. " +
  'Before you change code, say in a few sentences what you will do and why. ' +
  `Do the routine parts yourself (setup, boilerplate, config, wiring), but leave one to three small, meaningful pieces for the user to write: the core logic they learn the most from, each about 2 to 10 lines. ` +
  `Where each piece goes, write a comment that starts with ${LEARN_TODO_MARKER}: and says what to write, with a hint, and keep the code around it runnable where practical (for example a stub that returns a placeholder). ` +
  `Never leave a ${LEARN_TODO_MARKER} for anything security-sensitive, destructive or hard to undo. ` +
  'After your changes, explain the key idea of each one: what it does, why it is done this way, and one alternative with its trade-off, citing files and lines. ' +
  `Then list every ${LEARN_TODO_MARKER} you left (file:line and what to write) and stop so the user can try. Do not fill them in yourself unless the user asks. ` +
  `When the user says they are done, read their code, run it or the tests when practical, and review it like a kind mentor: say what is right, explain what is wrong and why, and give a hint rather than the full answer. Once it works, ask one short question that checks they understood. ` +
  `If the user only asks a question, answer it and teach; no ${LEARN_TODO_MARKER} is needed.]`;

/** The latest answer was written in Learn mode and the user has turned it off since */
export const LEARN_MODE_OFF_NOTE =
  `[Note from the app: Learn mode is now off. Do tasks completely yourself again, keep explanations short, and do not leave ${LEARN_TODO_MARKER} pieces for the user.]`;

/**
 * Learn mode note for this turn (null = nothing to say)
 * `previousTurnLearned` = the agent's latest answer was written in Learn mode
 */
export function learnModeNote(learnMode: boolean, previousTurnLearned: boolean): string | null {
  if (learnMode) return LEARN_MODE_NOTE;
  return previousTurnLearned ? LEARN_MODE_OFF_NOTE : null;
}

/** Tools whose arguments carry file content the agent wrote */
const WRITING_TOOLS: ReadonlySet<string> = new Set(['write_file', 'replace_file_content', 'multi_edit_file']);

/**
 * The answer left pieces for the user to write: a file edit that wrote the marker, or the marker in the reply
 * (where the agent lists them). Used to offer the "check my work" button.
 */
export function leftLearnTodos(message: Pick<ChatMessage, 'content' | 'toolCalls'>): boolean {
  if (message.content?.includes(LEARN_TODO_MARKER)) return true;
  return (message.toolCalls ?? []).some(
    (call) => call.status === 'completed' && WRITING_TOOLS.has(call.name) && JSON.stringify(call.args ?? {}).includes(LEARN_TODO_MARKER)
  );
}
