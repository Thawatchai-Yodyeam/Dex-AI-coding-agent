import { describe, expect, it } from 'vitest';
import { ThinkTagParser, type ThinkStreamDelta, type ThinkTagParserOptions } from './thinkStream';

/**
 * Helper that simulates a streaming caller consuming `ThinkTagParser` chunks,
 * including retroactive reasoning migration when `retroactiveReasoning` is set.
 */
function collectStream(
  chunks: string[],
  options?: ThinkTagParserOptions,
  onChunk?: (index: number, parser: ThinkTagParser, delta: ThinkStreamDelta) => void,
) {
  const parser = new ThinkTagParser(options);
  let text = '';
  let reasoning = '';
  let retroactiveCount = 0;
  const deltas: ThinkStreamDelta[] = [];

  const applyDelta = (delta: ThinkStreamDelta) => {
    deltas.push(delta);
    if (delta.retroactiveReasoning) {
      retroactiveCount++;
      reasoning += text + delta.reasoning;
      text = delta.text;
    } else {
      reasoning += delta.reasoning;
      text += delta.text;
    }
  };

  for (let i = 0; i < chunks.length; i++) {
    const delta = parser.push(chunks[i]);
    applyDelta(delta);
    onChunk?.(i, parser, delta);
  }

  applyDelta(parser.flush());
  return { text, reasoning, retroactiveCount, deltas, parser };
}

describe('ThinkTagParser', () => {
  it('parses basic <think>...</think> followed by blank lines and answer', () => {
    const parser = new ThinkTagParser();
    expect(parser.inThink).toBe(false);

    const delta = parser.push('<think>Let me check the types.</think>\n\nThe answer is 42.');
    expect(delta).toEqual({
      text: 'The answer is 42.',
      reasoning: 'Let me check the types.',
    });
    expect(parser.inThink).toBe(false);
    expect(parser.flush()).toEqual({ text: '', reasoning: '' });
  });

  it('handles 1-character-at-a-time streaming for open and close tags', () => {
    const input = '<think>\nStep 1: inspect\nStep 2: solve\n</think>\n\nFinal response.';
    const single = collectStream([input]);
    const charByChar = collectStream(Array.from(input));

    expect(charByChar.reasoning).toBe('Step 1: inspect\nStep 2: solve\n');
    expect(charByChar.text).toBe('Final response.');
    expect(charByChar.reasoning).toBe(single.reasoning);
    expect(charByChar.text).toBe(single.text);
    expect(charByChar.retroactiveCount).toBe(0);
  });

  it('handles arbitrary mid-tag splits across chunks', () => {
    const result = collectStream([
      '<th',
      'ink>',
      'First thought',
      '</thi',
      'nk>',
      '\r',
      '\n\n',
      'Visible answer',
    ]);

    expect(result.reasoning).toBe('First thought');
    expect(result.text).toBe('Visible answer');
    expect(result.retroactiveCount).toBe(0);
  });

  it('tracks inThink getter accurately across chunks', () => {
    const parser = new ThinkTagParser();
    expect(parser.inThink).toBe(false);

    parser.push('<thi');
    expect(parser.inThink).toBe(false);

    parser.push('nk>thinking...');
    expect(parser.inThink).toBe(true);

    parser.push('</thi');
    expect(parser.inThink).toBe(true);

    parser.push('nk>\n\nDone');
    expect(parser.inThink).toBe(false);
  });

  it('suppresses empty and whitespace-only think blocks (Qwen3 enable_thinking: false)', () => {
    const single = collectStream(['<think>\n\n</think>\n\nAnswer']);
    expect(single.reasoning).toBe('');
    expect(single.text).toBe('Answer');

    const streamed = collectStream(['<think>', '  ', '\r\n\t\n', '</think>', '\r\n', '\n', 'Answer']);
    expect(streamed.reasoning).toBe('');
    expect(streamed.text).toBe('Answer');
  });

  it('strips leading whitespace in reasoning but preserves internal whitespace and post-close indentation', () => {
    const input = '<think>  \n\n  Line 1\n\n  Line 2\n</think>\n\n  Indented answer';
    const result = collectStream(Array.from(input));

    expect(result.reasoning).toBe('Line 1\n\n  Line 2\n');
    expect(result.text).toBe('  Indented answer');
  });

  it('flushes false alarms on < cleanly without losing or duplicating characters', () => {
    const samples = [
      'a < b and c > d',
      '<div>hello</div>',
      '<thinking>not a think tag</thinking>',
      '<thought>also not a tag</thought>',
      '<THOUGHT>Preserves Case</THOUGHT>',
      'x < y < z',
    ];

    for (const sample of samples) {
      const whole = collectStream([sample]);
      const chars = collectStream(Array.from(sample));
      expect(whole.text).toBe(sample);
      expect(whole.reasoning).toBe('');
      expect(chars.text).toBe(sample);
      expect(chars.reasoning).toBe('');
    }
  });

  it('handles overlapping < characters immediately before real tags', () => {
    const outside = collectStream(['<<<think>real thought</think>\n\nHi']);
    expect(outside.text).toBe('<<\n\nHi');
    expect(outside.reasoning).toBe('real thought');

    const partialPrefix = collectStream(Array.from('<t<think>inner</think>out'));
    expect(partialPrefix.text).toBe('<tout');
    expect(partialPrefix.reasoning).toBe('inner');

    const inside = collectStream(Array.from('<think>a < b and </thinking> and </th</think>ok'));
    expect(inside.reasoning).toBe('a < b and </thinking> and </th');
    expect(inside.text).toBe('ok');
  });

  it('does not trigger think mode for <think> or </think> inside fenced code blocks', () => {
    const backtickFence = 'Example:\n```xml\n<think>demo</think>\n```\nDone.';
    const res1 = collectStream([backtickFence]);
    const res1Chars = collectStream(Array.from(backtickFence));
    expect(res1.text).toBe(backtickFence);
    expect(res1.reasoning).toBe('');
    expect(res1.retroactiveCount).toBe(0);
    expect(res1Chars.text).toBe(backtickFence);
    expect(res1Chars.reasoning).toBe('');

    const tildeFence = '~~~\n<think>demo</think>\n</think>\n~~~\n<think>real</think>\n\nAfter';
    const res2 = collectStream(Array.from(tildeFence));
    expect(res2.text).toBe('~~~\n<think>demo</think>\n</think>\n~~~\nAfter');
    expect(res2.reasoning).toBe('real');
    expect(res2.retroactiveCount).toBe(0);

    const fourBackticks = '````md\n```\n<think>nested</think>\n```\n````\n<think>real2</think>Ok';
    const res3 = collectStream(Array.from(fourBackticks));
    expect(res3.text).toBe('````md\n```\n<think>nested</think>\n```\n````\nOk');
    expect(res3.reasoning).toBe('real2');
  });

  it('enforces CommonMark §4.5 fence indentation (0-3 spaces only, never tabs or 4+ spaces)', () => {
    const fourSpaceClosing = '```md\n    ```\n<think>still inside</think>\n```\nDone.';
    const res4Spaces = collectStream(Array.from(fourSpaceClosing));
    expect(res4Spaces.text).toBe(fourSpaceClosing);
    expect(res4Spaces.reasoning).toBe('');

    const tabClosing = '```md\n\t```\n<think>still inside</think>\n```\nDone.';
    const resTab = collectStream(Array.from(tabClosing));
    expect(resTab.text).toBe(tabClosing);
    expect(resTab.reasoning).toBe('');

    // 3 spaces is valid CommonMark fence indentation for both opening and closing
    const threeSpaceFence = '   ```xml\n<think>literal</think>\n   ```\n<think>real</think>\n\nAfter';
    const res3Spaces = collectStream(Array.from(threeSpaceFence));
    expect(res3Spaces.text).toBe('   ```xml\n<think>literal</think>\n   ```\nAfter');
    expect(res3Spaces.reasoning).toBe('real');

    // 4-space or tab-indented delimiters must not open a fenced code block across blank lines
    const fourSpaceOpen = '    ```\n\n<think>real</think>\n\nAfter';
    const resOpen4 = collectStream(Array.from(fourSpaceOpen));
    expect(resOpen4.reasoning).toBe('real');
    expect(resOpen4.text).toBe('    ```\n\nAfter');

    const tabOpenTilde = '\t~~~\n<think>real</think>\n\nAfter';
    const resOpenTab = collectStream(Array.from(tabOpenTilde));
    expect(resOpenTab.reasoning).toBe('real');
    expect(resOpenTab.text).toBe('\t~~~\nAfter');

    // Escaped backticks outside code, blank-line recovery for stray backticks, and CRLF fences
    const escapedTick = '\\`<think>real</think>\n\nAfter';
    const resEscaped = collectStream(Array.from(escapedTick));
    expect(resEscaped.reasoning).toBe('real');
    expect(resEscaped.text).toBe('\\`\n\nAfter');

    const blankRecovery = '`stray backtick\n\n<think>real</think>\n\nAfter';
    const resRecovery = collectStream(Array.from(blankRecovery));
    expect(resRecovery.reasoning).toBe('real');
    expect(resRecovery.text).toBe('`stray backtick\n\nAfter');

    const crlfFence = '```xml\r\n<think>literal</think>\r\n```\r\n<think>real</think>\r\n\r\nDone';
    const resCrlf = collectStream(Array.from(crlfFence));
    expect(resCrlf.reasoning).toBe('real');
    expect(resCrlf.text).toBe('```xml\r\n<think>literal</think>\r\n```\r\nDone');
  });

  it('does not trigger think mode for <think> or </think> inside inline code spans', () => {
    const inline = 'Use `<think>` and `</think>` tags in prose.';
    const res1 = collectStream([inline]);
    const res1Chars = collectStream(Array.from(inline));
    expect(res1.text).toBe(inline);
    expect(res1.reasoning).toBe('');
    expect(res1.retroactiveCount).toBe(0);
    expect(res1Chars.text).toBe(inline);
    expect(res1Chars.reasoning).toBe('');

    const doubleTicks = 'Wrapped `` `<think>` `` and then <think>secret</think>\n\nVisible';
    const res2 = collectStream(Array.from(doubleTicks));
    expect(res2.text).toBe('Wrapped `` `<think>` `` and then \n\nVisible');
    expect(res2.reasoning).toBe('secret');

    const immediateAfterInline = '`<think>`<think>real</think>Done';
    const res3 = collectStream(Array.from(immediateAfterInline));
    expect(res3.text).toBe('`<think>`Done');
    expect(res3.reasoning).toBe('real');

    const singleLineTripleTick = '```<think>```<think>real</think>End';
    const res4 = collectStream(Array.from(singleLineTripleTick));
    expect(res4.text).toBe('```<think>```End');
    expect(res4.reasoning).toBe('real');
  });

  it('recognizes a fenced code block starting directly after </think>\\n\\n', () => {
    const input = '<think>plan</think>\n\n```xml\n<think>literal</think>\n```';
    const res = collectStream(Array.from(input));
    expect(res.reasoning).toBe('plan');
    expect(res.text).toBe('```xml\n<think>literal</think>\n```');
  });

  it('preserves mid-response newlines after </think> and keeps code tracker synced', () => {
    const midPara = collectStream(Array.from('Part 1.<think>check</think>\n\nPart 2.'));
    expect(midPara.reasoning).toBe('check');
    expect(midPara.text).toBe('Part 1.\n\nPart 2.');

    const afterNewline = collectStream(Array.from('Part 1.\n<think>check</think>\n\nPart 2.'));
    expect(afterNewline.reasoning).toBe('check');
    expect(afterNewline.text).toBe('Part 1.\nPart 2.');

    const beforeFence = collectStream(
      Array.from('Part 1<think>check</think>\n```xml\n<think>fake</think>\n```')
    );
    expect(beforeFence.reasoning).toBe('check');
    expect(beforeFence.text).toBe('Part 1\n```xml\n<think>fake</think>\n```');
  });

  it('always closes </think> inside think mode even when reasoning mentions backticks or fences', () => {
    const input = '<think>Consider `foo` and\n```ts\nconst x = 1;\n</think>\n\nFinal answer.';
    const res = collectStream(Array.from(input));
    expect(res.reasoning).toBe('Consider `foo` and\n```ts\nconst x = 1;\n');
    expect(res.text).toBe('Final answer.');
  });

  it('handles implicit-open </think> in a single chunk', () => {
    const parser = new ThinkTagParser();
    const delta = parser.push('reasoning text</think>\n\nAnswer');
    expect(delta).toEqual({
      text: 'Answer',
      reasoning: 'reasoning text',
      retroactiveReasoning: true,
    });
    expect(parser.inThink).toBe(false);
  });

  it('handles implicit-open </think> across multiple chunks and mid-tag split', () => {
    const parser = new ThinkTagParser();

    const d1 = parser.push('First part of thought. ');
    expect(d1).toEqual({ text: 'First part of thought. ', reasoning: '' });

    const d2 = parser.push('Second part.</th');
    expect(d2).toEqual({ text: 'Second part.', reasoning: '' });

    const d3 = parser.push('ink>\n\nVisible answer');
    expect(d3).toEqual({
      text: 'Visible answer',
      reasoning: '',
      retroactiveReasoning: true,
    });

    // Also verify when chunk containing </think> has text both before and after </think>
    const result = collectStream(['Step 1. ', 'Step 2.</think>\n\nAnswer']);
    expect(result.retroactiveCount).toBe(1);
    expect(result.reasoning).toBe('Step 1. Step 2.');
    expect(result.text).toBe('Answer');
  });

  it('only applies implicit-open once and leaves later stray </think> as literal text', () => {
    const afterImplicit = collectStream(['part1</think>\n\npart2</think>part3']);
    expect(afterImplicit.retroactiveCount).toBe(1);
    expect(afterImplicit.reasoning).toBe('part1');
    expect(afterImplicit.text).toBe('part2</think>part3');

    const afterExplicit = collectStream(['<think>r</think>\n\nhello</think>world']);
    expect(afterExplicit.retroactiveCount).toBe(0);
    expect(afterExplicit.reasoning).toBe('r');
    expect(afterExplicit.text).toBe('hello</think>world');
  });

  it('ignores stray </think> when disableImplicitOpen() is called or allowImplicitOpen is false', () => {
    const parser = new ThinkTagParser();
    parser.disableImplicitOpen();
    expect(parser.push('reasoning text</think>\n\nAnswer')).toEqual({
      text: 'reasoning text</think>\n\nAnswer',
      reasoning: '',
    });

    const optOff = collectStream(['reasoning text</think>\n\nAnswer'], {
      allowImplicitOpen: false,
    });
    expect(optOff.retroactiveCount).toBe(0);
    expect(optOff.reasoning).toBe('');
    expect(optOff.text).toBe('reasoning text</think>\n\nAnswer');

    // Even if </th was already buffered before disableImplicitOpen() is called
    const midStream = new ThinkTagParser();
    expect(midStream.push('abc</th')).toEqual({ text: 'abc', reasoning: '' });
    midStream.disableImplicitOpen();
    expect(midStream.push('ink>def')).toEqual({ text: '</think>def', reasoning: '' });
  });

  it('supports multiple <think>...</think> blocks in one response separated by blank lines', () => {
    const input =
      '<think>First thought</think>\n\nPart 1. <think>\n\n</think><think> Second thought</think>\n\nPart 2.';
    const res = collectStream(Array.from(input));
    expect(res.reasoning).toBe('First thought\n\nSecond thought');
    expect(res.text).toBe('Part 1. \n\nPart 2.');
    expect(res.retroactiveCount).toBe(0);

    const twoBlocks = collectStream(
      Array.from('<think>First</think>\n\nPart 1. <think>Second</think>\n\nPart 2.')
    );
    expect(twoBlocks.reasoning).toBe('First\n\nSecond');
    expect(twoBlocks.text).toBe('Part 1. \n\nPart 2.');
  });

  it('flushes unclosed <think> and partial trailing tags cleanly at EOF', () => {
    const unclosed = new ThinkTagParser();
    expect(unclosed.push('<think>still thinking</th')).toEqual({
      text: '',
      reasoning: 'still thinking',
    });
    expect(unclosed.inThink).toBe(true);
    expect(unclosed.flush()).toEqual({ text: '', reasoning: '</th' });
    expect(unclosed.flush()).toEqual({ text: '', reasoning: '' });

    const partialOutside = new ThinkTagParser();
    expect(partialOutside.push('hello <th')).toEqual({
      text: 'hello ',
      reasoning: '',
    });
    expect(partialOutside.inThink).toBe(false);
    expect(partialOutside.flush()).toEqual({ text: '<th', reasoning: '' });
    expect(partialOutside.flush()).toEqual({ text: '', reasoning: '' });

    // Empty push is a no-op
    expect(partialOutside.push('')).toEqual({ text: '', reasoning: '' });
  });

  it('matches tags case-insensitively', () => {
    const res1 = collectStream(Array.from('<THINK>Upper case</THINK>\n\nAnswer'));
    expect(res1.reasoning).toBe('Upper case');
    expect(res1.text).toBe('Answer');

    const res2 = collectStream(Array.from('<ThInK>Mixed</tHiNk>\n\nDone'));
    expect(res2.reasoning).toBe('Mixed');
    expect(res2.text).toBe('Done');

    const res3 = collectStream(['implicit</THINK>\n\nOk']);
    expect(res3.retroactiveCount).toBe(1);
    expect(res3.reasoning).toBe('implicit');
    expect(res3.text).toBe('Ok');
  });
});
