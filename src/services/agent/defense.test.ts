import { describe, expect, it } from 'vitest';
import type { ChatMessage, DefenseTurn } from '../../types/agent';
import {
  DEFAULT_DEFENSE_QUESTIONS,
  DEFENSE_ENDED_NOTE,
  DEFENSE_OFF_NOTE,
  MAX_DEFENSE_QUESTIONS,
  MIN_DEFENSE_QUESTIONS,
  currentDefense,
  defenseBrief,
  defenseQuestionNumber,
  parseDefenseCommand,
  planDefenseTurn,
  questionCount,
} from './defense';

let seq = 0;
const answer = (defense?: DefenseTurn, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `asst-${++seq}`,
  role: 'assistant',
  content: 'answer',
  timestamp: seq,
  ...(defense ? { defense } : {}),
  ...extra,
});
const user = (content: string): ChatMessage => ({ id: `user-${++seq}`, role: 'user', content, timestamp: seq });

describe('parseDefenseCommand', () => {
  it('starts a rehearsal with the default number of questions', () => {
    expect(parseDefenseCommand('/defense')).toEqual({ kind: 'start', request: '', questions: DEFAULT_DEFENSE_QUESTIONS });
    expect(parseDefenseCommand('  /defense  ')).toEqual({ kind: 'start', request: '', questions: DEFAULT_DEFENSE_QUESTIONS });
  });

  it('passes on the details and reads the number of questions from them', () => {
    expect(parseDefenseCommand('/defense 10 ข้อ เน้น backend')).toEqual({ kind: 'start', request: '10 ข้อ เน้น backend', questions: 10 });
    expect(parseDefenseCommand('/defense for CS362, 5 questions')).toEqual({ kind: 'start', request: 'for CS362, 5 questions', questions: 5 });
  });

  it('stops with stop words in English and Thai', () => {
    for (const word of ['stop', 'STOP', 'end', 'finish', 'หยุด', 'จบ']) {
      expect(parseDefenseCommand(`/defense ${word}`)).toEqual({ kind: 'stop' });
    }
  });

  it('matches /defense and /defense stop case-insensitively with any whitespace', () => {
    expect(parseDefenseCommand('/Defense')).toEqual({ kind: 'start', request: '', questions: DEFAULT_DEFENSE_QUESTIONS });
    expect(parseDefenseCommand('/DEFENSE 6 questions on Auth')).toEqual({
      kind: 'start',
      request: '6 questions on Auth',
      questions: 6,
    });
    expect(parseDefenseCommand('/DEFENSE STOP')).toEqual({ kind: 'stop' });
    expect(parseDefenseCommand('/defense   stop')).toEqual({ kind: 'stop' });
    expect(parseDefenseCommand('/Defense\tEND')).toEqual({ kind: 'stop' });
    expect(parseDefenseCommand('/DEFENSE\r\nหยุด')).toEqual({ kind: 'stop' });
  });

  it('ignores other prompts and commands that only start the same way', () => {
    expect(parseDefenseCommand('defense my code')).toBeNull();
    expect(parseDefenseCommand('/defenses')).toBeNull();
    expect(parseDefenseCommand('/DEFENSES')).toBeNull();
    expect(parseDefenseCommand('/report')).toBeNull();
  });
});

describe('questionCount', () => {
  it('reads Thai and English counts', () => {
    expect(questionCount('คำถาม 12 ข้อ')).toBe(12);
    expect(questionCount('ถาม 6 คำถาม')).toBe(6);
    expect(questionCount('7 q please')).toBe(7);
    expect(questionCount('1 question')).toBe(MIN_DEFENSE_QUESTIONS);
  });

  it('clamps the count and falls back to the default', () => {
    expect(questionCount('100 questions')).toBe(MAX_DEFENSE_QUESTIONS);
    expect(questionCount('1000 questions')).toBe(MAX_DEFENSE_QUESTIONS);
    expect(questionCount('1000 ข้อ')).toBe(MAX_DEFENSE_QUESTIONS);
    expect(questionCount('for CS362')).toBe(DEFAULT_DEFENSE_QUESTIONS);
    expect(questionCount('version 2 of the app')).toBe(DEFAULT_DEFENSE_QUESTIONS);
  });
});

describe('currentDefense', () => {
  it('is the state on the latest answer while it has not ended', () => {
    expect(currentDefense([user('/defense'), answer({ total: 8, answered: 0 })])).toEqual({ total: 8, answered: 0 });
    expect(currentDefense([answer({ total: 8, answered: 8, ended: true })])).toBeNull();
    expect(currentDefense([answer({ total: 8, answered: 2 }), user('hi'), answer()])).toBeNull();
    expect(currentDefense([])).toBeNull();
  });

  it('skips app notes such as /help output', () => {
    const note: ChatMessage = { id: 'note-1', role: 'assistant', content: 'help', timestamp: 0 };
    expect(currentDefense([answer({ total: 5, answered: 1 }), note])).toEqual({ total: 5, answered: 1 });
  });
});

describe('defenseQuestionNumber', () => {
  it('is the next question, never past the last one', () => {
    expect(defenseQuestionNumber({ total: 8, answered: 0 })).toBe(1);
    expect(defenseQuestionNumber({ total: 8, answered: 7 })).toBe(8);
    expect(defenseQuestionNumber({ total: 8, answered: 8 })).toBe(8);
  });
});

describe('planDefenseTurn', () => {
  it('starts with the brief and no answers yet', () => {
    const plan = planDefenseTurn({ kind: 'start', request: 'CS362', questions: 5 }, [], 'th');
    expect(plan.state).toEqual({ total: 5, answered: 0 });
    expect(plan.note).toBe(defenseBrief('th', 'CS362', 5));
  });

  it('restarts when a rehearsal is already running', () => {
    const plan = planDefenseTurn({ kind: 'start', request: '', questions: 8 }, [answer({ total: 5, answered: 3 })], 'en');
    expect(plan.state).toEqual({ total: 8, answered: 0 });
  });

  it('counts each reply as an answer and asks the next question', () => {
    const plan = planDefenseTurn(null, [answer({ total: 5, answered: 2 })], 'th');
    expect(plan.state).toEqual({ total: 5, answered: 3 });
    expect(plan.note).toContain('answer 3 of 5');
    expect(plan.note).toContain('ask question 4');
  });

  it('asks for the scorecard after the last answer', () => {
    const plan = planDefenseTurn(null, [answer({ total: 5, answered: 4 })], 'th');
    expect(plan.state).toEqual({ total: 5, answered: 5, ended: true });
    expect(plan.note).toContain('last answer (5 of 5)');
    expect(plan.note).toContain('scorecard');
  });

  it('ends early on stop, keeping the answers so far', () => {
    const plan = planDefenseTurn({ kind: 'stop' }, [answer({ total: 8, answered: 3 })], 'th');
    expect(plan.state).toEqual({ total: 8, answered: 3, ended: true, stopped: true });
    expect(plan.note).toContain('after answering 3 of 8');
    expect(plan.note).toContain('scorecard');
  });

  it('skips the scores when stopped before any answer', () => {
    const plan = planDefenseTurn({ kind: 'stop' }, [answer({ total: 8, answered: 0 })], 'th');
    expect(plan.note).toContain('skip the scores');
  });

  it('does nothing for a stop with no rehearsal running', () => {
    expect(planDefenseTurn({ kind: 'stop' }, [answer()], 'th')).toEqual({ state: null, note: null });
  });

  it('tells the agent once that the rehearsal is over', () => {
    expect(planDefenseTurn(null, [answer({ total: 5, answered: 5, ended: true })], 'th')).toEqual({ state: null, note: DEFENSE_OFF_NOTE });
    expect(planDefenseTurn(null, [answer({ total: 5, answered: 5, ended: true }), user('thanks'), answer()], 'th')).toEqual({
      state: null,
      note: null,
    });
    expect(DEFENSE_ENDED_NOTE).not.toContain('may change files');
  });
});

describe('defenseBrief', () => {
  it('asks one question at a time, read-only, in the UI language', () => {
    const th = defenseBrief('th', '', 8);
    expect(th).toContain('8 questions');
    expect(th).toContain('ONE question per turn');
    expect(th).toContain('Speak Thai');
    expect(th).toContain('docs/report/');
    expect(th).not.toContain('Extra request');
    expect(th.endsWith(']')).toBe(true);
    expect(defenseBrief('en', 'focus on the API', 6)).toContain('Extra request from the user (course, focus, and so on): focus on the API');
  });
});
