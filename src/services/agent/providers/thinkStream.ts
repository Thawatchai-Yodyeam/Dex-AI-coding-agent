export interface ThinkStreamDelta {
  /** Visible assistant text extracted from this chunk */
  text: string;
  /** Reasoning text extracted from inside <think>...</think> */
  reasoning: string;
  /**
   * True when a top-level `</think>` arrives with no prior `<think>` (e.g. llama-server
   * chat templates that pre-inject `<think>\n` into the assistant prompt prefix).
   * Only fires when no prior think block was seen and implicit-open is allowed.
   * Callers move any text emitted earlier in the current step into reasoning,
   * append `reasoning`, then start fresh visible text with `text`.
   */
  retroactiveReasoning?: boolean;
}

export interface ThinkTagParserOptions {
  /** Allow treating a first top-level `</think>` without opening `<think>` as retroactive reasoning. Default: true */
  allowImplicitOpen?: boolean;
}

const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';

type CodeMode =
  | 'normal'
  | 'backtick_run'
  | 'tilde_run'
  | 'inline'
  | 'tentative_fence'
  | 'fence';

type FenceLine = 'opening' | 'start' | 'closing_run' | 'closing_trail' | 'body';

/**
 * Lightweight streaming Markdown code-context tracker used outside `<think>` mode
 * so literal `<think>` / `</think>` examples inside fenced code blocks or inline
 * code spans never trigger reasoning mode.
 *
 * Follows CommonMark §4.5 for fenced code blocks: opening and closing fences allow
 * at most 3 leading spaces (`0..3`) and never leading tabs (`\t`).
 */
class MarkdownCodeTracker {
  private mode: CodeMode = 'normal';
  /** Leading space count (`0..3`) at line start in normal mode; `-1` once mid-line, tab, or 4+ spaces. */
  private lineIndent = 0;
  private escaped = false;

  // Pending opening delimiter run (`backtick_run` / `tilde_run`)
  private runLen = 0;
  private runCanFence = false;

  // Inline code span state
  private inlineTicks = 0;
  private closingTicks = 0;
  private inlineSawNewline = false;

  // Fenced code block state
  private fenceChar: '`' | '~' = '`';
  private fenceLen = 0;
  private fenceLine: FenceLine = 'start';
  private fenceIndent = 0;
  private fenceCloseRun = 0;

  reset(): void {
    this.enterNormal(0);
  }

  isInCode(): boolean {
    return (
      this.mode === 'inline' ||
      this.mode === 'tentative_fence' ||
      this.mode === 'fence'
    );
  }

  /**
   * Called when `<` arrives (never a backtick, tilde, or newline) to settle any
   * pending opening or closing delimiter run before checking `isInCode()`.
   */
  finalizeBeforeNonDelimiter(): void {
    switch (this.mode) {
      case 'normal':
        this.escaped = false;
        break;
      case 'backtick_run':
        this.settleBacktickRun();
        break;
      case 'tilde_run':
        this.settleTildeRun();
        break;
      case 'inline':
        if (this.closingTicks > 0) this.settleInlineClosing();
        break;
      case 'tentative_fence':
        if (this.closingTicks > 0) this.settleTentativeClosing();
        break;
      case 'fence':
        break;
    }
  }

  /** Keep line-start state synced when the parser strips a newline at start-of-output or after a newline. */
  onStrippedNewline(): void {
    if (this.mode === 'normal') {
      this.enterNormal(0);
    }
  }

  feedText(text: string): void {
    for (let i = 0; i < text.length; i++) {
      this.feedChar(text[i]);
    }
  }

  feedChar(ch: string): void {
    switch (this.mode) {
      case 'normal':
        this.feedNormal(ch);
        break;
      case 'backtick_run':
        if (ch === '`') {
          this.runLen++;
        } else {
          this.settleBacktickRun();
          this.feedChar(ch);
        }
        break;
      case 'tilde_run':
        if (ch === '~') {
          this.runLen++;
        } else {
          this.settleTildeRun();
          this.feedChar(ch);
        }
        break;
      case 'inline':
        this.feedInline(ch);
        break;
      case 'tentative_fence':
        this.feedTentativeFence(ch);
        break;
      case 'fence':
        this.feedFence(ch);
        break;
    }
  }

  private enterNormal(lineIndent: number): void {
    this.mode = 'normal';
    this.lineIndent = lineIndent;
    this.escaped = false;
    this.runLen = 0;
    this.runCanFence = false;
    this.inlineTicks = 0;
    this.closingTicks = 0;
    this.inlineSawNewline = false;
    this.fenceLen = 0;
    this.fenceLine = 'start';
    this.fenceIndent = 0;
    this.fenceCloseRun = 0;
  }

  private enterInline(ticks: number): void {
    this.mode = 'inline';
    this.inlineTicks = ticks;
    this.closingTicks = 0;
    this.inlineSawNewline = false;
    this.runLen = 0;
    this.runCanFence = false;
    this.fenceLen = 0;
  }

  private settleBacktickRun(): void {
    if (this.runCanFence && this.runLen >= 3) {
      this.mode = 'tentative_fence';
      this.fenceLen = this.runLen;
      this.closingTicks = 0;
      this.runLen = 0;
      this.runCanFence = false;
    } else {
      this.enterInline(this.runLen);
    }
  }

  private settleTildeRun(): void {
    if (this.runLen >= 3) {
      this.mode = 'fence';
      this.fenceChar = '~';
      this.fenceLen = this.runLen;
      this.fenceLine = 'opening';
      this.fenceIndent = 0;
      this.fenceCloseRun = 0;
      this.runLen = 0;
    } else {
      this.enterNormal(-1);
    }
  }

  private settleInlineClosing(): boolean {
    if (this.closingTicks === this.inlineTicks) {
      this.enterNormal(-1);
      return true;
    }
    this.closingTicks = 0;
    return false;
  }

  private settleTentativeClosing(): 'normal' | 'inline' | 'stay' {
    if (this.closingTicks === this.fenceLen) {
      // Same-line matching backtick run: inline code span, now closed
      this.enterNormal(-1);
      return 'normal';
    }
    if (this.closingTicks > 0) {
      // CommonMark §4.5: backtick fence info strings cannot contain backticks
      this.enterInline(this.fenceLen);
      return 'inline';
    }
    return 'stay';
  }

  private feedNormal(ch: string): void {
    if (this.escaped) {
      this.escaped = false;
      this.lineIndent = ch === '\n' ? 0 : -1;
      return;
    }
    if (ch === '\\') {
      this.escaped = true;
      this.lineIndent = -1;
      return;
    }
    if (ch === '\n') {
      this.lineIndent = 0;
      return;
    }
    if (ch === '\r') return;

    if (this.lineIndent >= 0) {
      if (ch === ' ') {
        this.lineIndent = this.lineIndent < 3 ? this.lineIndent + 1 : -1;
        return;
      }
      if (ch === '`') {
        this.mode = 'backtick_run';
        this.runLen = 1;
        this.runCanFence = true;
        this.lineIndent = -1;
        return;
      }
      if (ch === '~') {
        this.mode = 'tilde_run';
        this.runLen = 1;
        this.lineIndent = -1;
        return;
      }
      // Tab or any non-space character disqualifies a fenced code block
      this.lineIndent = -1;
      return;
    }

    if (ch === '`') {
      this.mode = 'backtick_run';
      this.runLen = 1;
      this.runCanFence = false;
    }
  }

  private feedInline(ch: string): void {
    if (ch === '`') {
      this.closingTicks++;
      this.inlineSawNewline = false;
      return;
    }
    if (this.closingTicks > 0 && this.settleInlineClosing()) {
      this.feedNormal(ch);
      return;
    }
    if (ch === '\n') {
      if (this.inlineSawNewline) {
        // CommonMark inline code spans cannot cross blank lines; recover from stray backticks
        this.enterNormal(0);
      } else {
        this.inlineSawNewline = true;
      }
    } else if (ch !== '\r' && ch !== ' ' && ch !== '\t') {
      this.inlineSawNewline = false;
    }
  }

  private feedTentativeFence(ch: string): void {
    if (ch === '`') {
      this.closingTicks++;
      return;
    }
    if (this.closingTicks > 0) {
      const next = this.settleTentativeClosing();
      if (next === 'normal') {
        this.feedNormal(ch);
        return;
      }
      if (next === 'inline') {
        this.feedInline(ch);
        return;
      }
    }
    if (ch === '\n') {
      this.mode = 'fence';
      this.fenceChar = '`';
      this.fenceLine = 'start';
      this.fenceIndent = 0;
      this.fenceCloseRun = 0;
    }
  }

  private feedFence(ch: string): void {
    switch (this.fenceLine) {
      case 'opening':
        if (ch === '\n') {
          this.fenceLine = 'start';
          this.fenceIndent = 0;
        }
        break;
      case 'start':
        if (ch === this.fenceChar) {
          this.fenceLine = 'closing_run';
          this.fenceCloseRun = 1;
        } else if (ch === ' ') {
          if (this.fenceIndent < 3) this.fenceIndent++;
          else this.fenceLine = 'body';
        } else if (ch === '\n') {
          this.fenceIndent = 0;
        } else if (ch !== '\r') {
          // Tab or any non-space character disqualifies a closing fence
          this.fenceLine = 'body';
        }
        break;
      case 'closing_run':
        if (ch === this.fenceChar) {
          this.fenceCloseRun++;
        } else if (ch === '\n') {
          if (this.fenceCloseRun >= this.fenceLen) {
            this.enterNormal(0);
          } else {
            this.fenceLine = 'start';
            this.fenceIndent = 0;
            this.fenceCloseRun = 0;
          }
        } else if (ch === ' ' || ch === '\t' || ch === '\r') {
          this.fenceLine = this.fenceCloseRun >= this.fenceLen ? 'closing_trail' : 'body';
        } else {
          this.fenceLine = 'body';
        }
        break;
      case 'closing_trail':
        if (ch === '\n') {
          this.enterNormal(0);
        } else if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
          this.fenceLine = 'body';
        }
        break;
      case 'body':
        if (ch === '\n') {
          this.fenceLine = 'start';
          this.fenceIndent = 0;
        }
        break;
    }
  }
}

export class ThinkTagParser {
  private readonly allowImplicitOpenOption: boolean;
  private implicitOpenDisabled = false;
  private inThinkState = false;
  private seenThinkBlock = false;
  private seenBlockReasoning = false;
  private hasEmittedReasoning = false;
  private hasVisibleText = false;
  private hasNonWhitespaceVisibleText = false;
  private lastVisibleCharWasNewline = true;
  private stripLeadingNewlines = false;
  private pendingTag = '';
  private readonly codeTracker = new MarkdownCodeTracker();

  constructor(options?: ThinkTagParserOptions) {
    this.allowImplicitOpenOption = options?.allowImplicitOpen ?? true;
  }

  /** Disable implicit-open detection (call if server already sends native delta.reasoning_content) */
  disableImplicitOpen(): void {
    this.implicitOpenDisabled = true;
  }

  /** Whether the parser is currently inside an open <think> block */
  get inThink(): boolean {
    return this.inThinkState;
  }

  private isImplicitOpenEligible(): boolean {
    return (
      this.allowImplicitOpenOption &&
      !this.implicitOpenDisabled &&
      !this.seenThinkBlock
    );
  }

  private formatReasoning(str: string): string {
    if (!str) return '';
    if (this.seenBlockReasoning) return str;
    const trimmed = str.replace(/^\s+/, '');
    if (!trimmed) return '';
    this.seenBlockReasoning = true;
    const prefix = this.hasEmittedReasoning ? '\n\n' : '';
    this.hasEmittedReasoning = true;
    return prefix + trimmed;
  }

  /** Feed the next streamed delta.content chunk */
  push(chunk: string): ThinkStreamDelta {
    if (!chunk) return { text: '', reasoning: '' };

    let text = '';
    let reasoning = '';
    let retroactiveReasoning = false;

    const emitVisible = (str: string): void => {
      if (!str) return;
      this.stripLeadingNewlines = false;
      this.codeTracker.feedText(str);
      text += str;
      this.hasVisibleText = true;
      if (!this.hasNonWhitespaceVisibleText && /\S/.test(str)) {
        this.hasNonWhitespaceVisibleText = true;
      }
      this.lastVisibleCharWasNewline = str.endsWith('\n');
    };

    const processChar = (ch: string): void => {
      if (this.inThinkState) {
        if (this.pendingTag) {
          const candidate = this.pendingTag + ch;
          const lower = candidate.toLowerCase();
          if (lower === CLOSE_TAG) {
            this.pendingTag = '';
            this.inThinkState = false;
            this.stripLeadingNewlines = !this.hasVisibleText || this.lastVisibleCharWasNewline;
            return;
          }
          if (CLOSE_TAG.startsWith(lower)) {
            this.pendingTag = candidate;
            return;
          }
          const flushed = this.pendingTag;
          this.pendingTag = '';
          reasoning += this.formatReasoning(flushed);
          if (ch === '<') {
            this.pendingTag = '<';
          } else {
            reasoning += this.formatReasoning(ch);
          }
          return;
        }

        if (ch === '<') {
          this.pendingTag = '<';
        } else {
          reasoning += this.formatReasoning(ch);
        }
        return;
      }

      // Outside `<think>` mode
      if (this.pendingTag) {
        const candidate = this.pendingTag + ch;
        const lower = candidate.toLowerCase();
        const implicitEligible = this.isImplicitOpenEligible();

        if (lower === OPEN_TAG) {
          this.pendingTag = '';
          this.inThinkState = true;
          this.seenThinkBlock = true;
          this.seenBlockReasoning = false;
          this.stripLeadingNewlines = false;
          return;
        }

        if (implicitEligible && lower === CLOSE_TAG) {
          this.pendingTag = '';
          this.seenThinkBlock = true;
          if (text) {
            reasoning += text;
            text = '';
          }
          if (this.hasNonWhitespaceVisibleText) {
            this.hasEmittedReasoning = true;
          }
          this.hasVisibleText = false;
          this.hasNonWhitespaceVisibleText = false;
          this.lastVisibleCharWasNewline = true;
          this.stripLeadingNewlines = true;
          this.codeTracker.reset();
          retroactiveReasoning = true;
          return;
        }

        if (
          OPEN_TAG.startsWith(lower) ||
          (implicitEligible && CLOSE_TAG.startsWith(lower))
        ) {
          this.pendingTag = candidate;
          return;
        }

        // False alarm: flush pending buffer as visible text, then re-process `ch`
        const flushed = this.pendingTag;
        this.pendingTag = '';
        emitVisible(flushed);
        processChar(ch);
        return;
      }

      if (ch === '<') {
        this.codeTracker.finalizeBeforeNonDelimiter();
        if (this.codeTracker.isInCode()) {
          emitVisible(ch);
        } else {
          this.pendingTag = '<';
        }
        return;
      }

      if (this.stripLeadingNewlines && (ch === '\r' || ch === '\n')) {
        if (ch === '\n') this.codeTracker.onStrippedNewline();
        return;
      }

      emitVisible(ch);
    };

    for (let i = 0; i < chunk.length; i++) {
      processChar(chunk[i]);
    }

    return retroactiveReasoning
      ? { text, reasoning, retroactiveReasoning: true }
      : { text, reasoning };
  }

  /** Flush any buffered partial tag text at end-of-stream */
  flush(): ThinkStreamDelta {
    if (!this.pendingTag) return { text: '', reasoning: '' };

    const flushed = this.pendingTag;
    this.pendingTag = '';

    if (this.inThinkState) {
      return { text: '', reasoning: this.formatReasoning(flushed) };
    }

    this.stripLeadingNewlines = false;
    this.codeTracker.feedText(flushed);
    this.hasVisibleText = true;
    this.hasNonWhitespaceVisibleText = true;
    this.lastVisibleCharWasNewline = false;
    return { text: flushed, reasoning: '' };
  }
}
