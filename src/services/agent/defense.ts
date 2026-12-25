import type { ChatMessage, DefenseTurn } from '../../types/agent';

/**
 * `/defense [details]`: a project defense rehearsal. The agent plays a project committee (กรรมการสอบ), reads the
 * project without changing anything, then asks one question per turn about the user's own code and judges each answer.
 * It ends with a scorecard when the question budget is used up or the user types `/defense stop`.
 *
 * The rehearsal belongs to one chat: its state is stored on the assistant messages (ChatMessage.defense), so it
 * survives switching chats and reopening the app. Like Plan and Learn mode, the instructions travel as a note on the
 * user's message (prompt caching is kept), and tools that would change files are blocked during it (see UserInput.readOnly).
 */

export const DEFENSE_COMMAND = '/defense';
export const DEFAULT_DEFENSE_QUESTIONS = 8;
export const MIN_DEFENSE_QUESTIONS = 3;
export const MAX_DEFENSE_QUESTIONS = 20;

/** Words after `/defense` that end the rehearsal */
const STOP_WORDS: ReadonlySet<string> = new Set(['stop', 'end', 'finish', 'หยุด', 'จบ']);

export type DefenseCommand = { kind: 'start'; request: string; questions: number } | { kind: 'stop' };

/** `/defense …` typed by the user, or null when the prompt is not this command */
export function parseDefenseCommand(prompt: string): DefenseCommand | null {
  const text = prompt.trim();
  const lower = text.toLowerCase();
  let rest: string;
  if (lower === DEFENSE_COMMAND) {
    rest = '';
  } else if (lower.startsWith(DEFENSE_COMMAND) && /\s/.test(text[DEFENSE_COMMAND.length])) {
    rest = text.slice(DEFENSE_COMMAND.length).trim();
  } else {
    return null;
  }
  if (STOP_WORDS.has(rest.toLowerCase())) return { kind: 'stop' };
  return { kind: 'start', request: rest, questions: questionCount(rest) };
}

/** The number of questions asked for in the details ("10 questions", "10 ข้อ"), clamped; the default when none */
export function questionCount(request: string): number {
  const match = /(\d+)\s*(?:questions?|qs?\b|ข้อ|คำถาม)/i.exec(request);
  if (!match) return DEFAULT_DEFENSE_QUESTIONS;
  return Math.min(MAX_DEFENSE_QUESTIONS, Math.max(MIN_DEFENSE_QUESTIONS, Number(match[1])));
}

/** The agent's latest answer (app notes such as /help output are not answers) */
function latestAnswer(messages: readonly ChatMessage[]): ChatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'assistant' && m.id.startsWith('asst-')) return m;
  }
  return undefined;
}

/** The rehearsal running in this chat, or null */
export function currentDefense(messages: readonly ChatMessage[]): DefenseTurn | null {
  const defense = latestAnswer(messages)?.defense;
  return defense && !defense.ended ? defense : null;
}

/** The question the committee is on, for display (1-based, never past the last one) */
export function defenseQuestionNumber(defense: DefenseTurn): number {
  return Math.min(defense.total, defense.answered + 1);
}

const LANGUAGE: Record<'th' | 'en', string> = {
  th:
    'Speak Thai, in the polite but direct tone of a Thai project committee (กรรมการสอบ). Technical terms, code and names may stay in English. ' +
    'If the user answers in English, switch to English.',
  en: 'Speak English, in the polite but direct tone of a project committee. If the user answers in another language, switch to it.',
};

const CATEGORIES =
  'design rationale (why this architecture, these technologies, this data model), code walkthrough (ask the user to explain a specific function or flow, citing file:line), ' +
  'edge cases and testing (what happens on bad input or failure, how it was tested), limitations and future work, and security or performance where they matter for this project';

const SCORECARD =
  'Then end the rehearsal with a scorecard in markdown: a table of the categories you covered with a score out of 10 and one line each, ' +
  'the strengths, the weak spots, a list of files and topics to review before the real defense (with file paths), and one line on how ready the user seems. ' +
  'Base it only on the answers in this rehearsal, and say the scores are a practice estimate. Do not ask another question.';

/** What the model receives with `/defense` */
export function defenseBrief(language: 'th' | 'en', request: string, total: number): string {
  return [
    `[Defense rehearsal from the app: the user typed ${DEFENSE_COMMAND}. Act as the committee at the user's project defense and quiz them on their own project, ${total} questions in all.`,
    LANGUAGE[language],
    'Rules for the whole rehearsal:',
    '1. In this turn, first study the project without changing anything: the README, the structure, the key source files and the tests. ' +
      'If there is a report in docs/report/ (*.docx), read it with docx read too. Use subagents for broad reading. Tools that change files are blocked during the rehearsal.',
    '2. Then introduce yourself in one or two sentences as the committee, say how many questions there will be, and ask question 1. Stop there and wait for the answer.',
    `3. Ask exactly ONE question per turn, about this project specifically, never generic textbook questions. Spread the questions over: ${CATEGORIES}. Start easier and get harder.`,
    '4. After each answer: give a short verdict (good, partly, or missing the point), say what a strong answer would add, then ask the next question. ' +
      'When an answer is vague or wrong, ask a follow-up on the same point instead of moving on, as a real committee would; a follow-up counts as a question.',
    '5. Never give the full model answer before the user has tried. If the user says they do not know, give a hint and one more chance, then explain briefly and move on.',
    '6. Each turn the app tells you which answer this is. When it says the last answer has come, judge it and give the scorecard.',
    request ? `Extra request from the user (course, focus, and so on): ${request}` : '',
  ]
    .filter(Boolean)
    .join('\n')
    .concat(']');
}

/** The user answered question `answered` and more questions remain */
export function defenseAnswerNote(answered: number, total: number): string {
  return (
    `[Note from the app: Defense rehearsal, answer ${answered} of ${total} is below. Do not change any files. ` +
    `Judge it briefly (verdict, and what a strong answer would add), then ask question ${answered + 1} and stop.]`
  );
}

/** The user answered the last question */
export function defenseFinalNote(total: number): string {
  return `[Note from the app: Defense rehearsal, this is the last answer (${total} of ${total}). Do not change any files. Judge it briefly. ${SCORECARD}]`;
}

/** The user ended the rehearsal early with `/defense stop` */
export function defenseStopNote(answered: number, total: number): string {
  return (
    `[Note from the app: The user ended the defense rehearsal early, after answering ${answered} of ${total} questions. Do not change any files. ` +
    (answered === 0 ? 'No question was answered, so say so in one or two sentences and skip the scores.]' : `${SCORECARD}]`)
  );
}

/** The rehearsal ended in the latest answer, so the agent is a normal coding assistant again */
export const DEFENSE_OFF_NOTE =
  '[Note from the app: The defense rehearsal is over. Act as the normal coding assistant again: you may change files and run commands when the user asks.]';

/** Same as DEFENSE_OFF_NOTE when Plan mode is on — ends the committee role without contradicting Plan mode */
export const DEFENSE_ENDED_NOTE =
  '[Note from the app: The defense rehearsal is over. Act as the normal coding assistant again.]';

export interface DefenseTurnPlan {
  /** Stored on this turn's answer; null = the turn is not part of a rehearsal */
  state: DefenseTurn | null;
  /** Sent to the model with the user's message */
  note: string | null;
}

/**
 * What this turn is in the rehearsal. `command` is the parsed prompt; `messages` is the chat before this turn.
 * A stop with no rehearsal running returns nothing (the caller tells the user).
 */
export function planDefenseTurn(command: DefenseCommand | null, messages: readonly ChatMessage[], language: 'th' | 'en'): DefenseTurnPlan {
  if (command?.kind === 'start') {
    return { state: { total: command.questions, answered: 0 }, note: defenseBrief(language, command.request, command.questions) };
  }
  const active = currentDefense(messages);
  if (command?.kind === 'stop') {
    if (!active) return { state: null, note: null };
    return { state: { ...active, ended: true, stopped: true }, note: defenseStopNote(active.answered, active.total) };
  }
  if (active) {
    const answered = active.answered + 1;
    const ended = answered >= active.total;
    return {
      state: { total: active.total, answered, ...(ended ? { ended: true } : {}) },
      note: ended ? defenseFinalNote(active.total) : defenseAnswerNote(answered, active.total),
    };
  }
  return { state: null, note: latestAnswer(messages)?.defense?.ended ? DEFENSE_OFF_NOTE : null };
}
