import { describe, expect, it } from 'vitest';
import type { ToolCallRecord } from '../../types/agent';
import { LEARN_MODE_NOTE, LEARN_MODE_OFF_NOTE, LEARN_TODO_MARKER, learnModeNote, leftLearnTodos } from './learnMode';

const call = (name: string, args: Record<string, unknown>, status: ToolCallRecord['status'] = 'completed'): ToolCallRecord => ({
  id: name,
  name,
  args,
  status,
});

describe('learnModeNote', () => {
  it('sends the Learn mode note every turn while it is on', () => {
    expect(learnModeNote(true, false)).toBe(LEARN_MODE_NOTE);
    expect(learnModeNote(true, true)).toBe(LEARN_MODE_NOTE);
  });

  it('says once that Learn mode is off after a Learn mode answer', () => {
    expect(learnModeNote(false, true)).toBe(LEARN_MODE_OFF_NOTE);
    expect(learnModeNote(false, false)).toBeNull();
  });

  it('tells the agent the exact marker to leave', () => {
    expect(LEARN_MODE_NOTE).toContain(`${LEARN_TODO_MARKER}:`);
  });
});

describe('leftLearnTodos', () => {
  it('finds the marker in the reply', () => {
    expect(leftLearnTodos({ content: `Your turn: src/a.ts:12 ${LEARN_TODO_MARKER} sum the list` })).toBe(true);
  });

  it('finds the marker in a file the agent wrote or edited', () => {
    expect(leftLearnTodos({ content: 'Done.', toolCalls: [call('write_file', { content: `// ${LEARN_TODO_MARKER}: return the total` })] })).toBe(true);
    expect(
      leftLearnTodos({
        content: 'Done.',
        toolCalls: [call('multi_edit_file', { edits: [{ replacement_content: `# ${LEARN_TODO_MARKER}: parse the line` }] })],
      })
    ).toBe(true);
  });

  it('ignores reads, failed edits and answers without the marker', () => {
    expect(leftLearnTodos({ content: 'All done.' })).toBe(false);
    expect(leftLearnTodos({ content: '', toolCalls: [call('read_file', { path: LEARN_TODO_MARKER })] })).toBe(false);
    expect(leftLearnTodos({ content: '', toolCalls: [call('write_file', { content: LEARN_TODO_MARKER }, 'rejected')] })).toBe(false);
  });
});
