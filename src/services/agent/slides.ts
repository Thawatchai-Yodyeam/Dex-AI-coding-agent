import { SLIDES_GUIDELINES } from '../design/slides';

/**
 * `/slides [request]`: the agent builds a presentation about the workspace as a 16:9 slide deck in Dex Design, with
 * real screenshots of the app, and exports it as a PDF. The chat shows what the user typed; the brief below goes to the
 * model with it.
 */

export const SLIDES_COMMAND = '/slides';

/** The extra request after `/slides` ('' when there is none), or null when the prompt is not this command */
export function matchSlidesCommand(prompt: string): string | null {
  const text = prompt.trim();
  const lower = text.toLowerCase();
  if (lower === SLIDES_COMMAND) return '';
  if (lower.startsWith(SLIDES_COMMAND) && /\s/.test(text[SLIDES_COMMAND.length])) {
    return text.slice(SLIDES_COMMAND.length).trim();
  }
  return null;
}

interface SlidesWords {
  language: string;
  placeholders: string;
  outline: string[];
}

const WORDS: Record<'th' | 'en', SlidesWords> = {
  th: {
    language: 'Write the slides in Thai: short phrases rather than full sentences. Keep code, commands and names of technologies as they are.',
    placeholders: '[ชื่อผู้นำเสนอ], [รหัสนักศึกษา], [ชื่ออาจารย์ที่ปรึกษา], [ชื่อวิชา], [ชื่อสถาบัน]',
    outline: [
      'ชื่อโครงงาน: project name, presenters, course, advisor and institution',
      'ที่มาและความสำคัญ: the problem and who has it',
      'วัตถุประสงค์',
      'ขอบเขตของโครงงาน',
      'เทคโนโลยีที่ใช้',
      'การออกแบบระบบ: architecture diagram, then data model or main flow (one or two slides)',
      'การสาธิต / หน้าจอของระบบ: one main screen per slide with a one-line caption (two to four slides)',
      'ผลการทดสอบ: the real test results',
      'ปัญหาและแนวทางแก้ไข',
      'สรุปและงานในอนาคต',
      'ถาม-ตอบ (Q&A)',
    ],
  },
  en: {
    language: 'Write the slides in English: short phrases rather than full sentences.',
    placeholders: '[Presenter names], [Student IDs], [Advisor], [Course], [Institution]',
    outline: [
      'Title: project name, presenters, course, advisor and institution',
      'Background and Motivation: the problem and who has it',
      'Objectives',
      'Scope',
      'Technologies',
      'System Design: architecture diagram, then data model or main flow (one or two slides)',
      'Demo / Screens: one main screen per slide with a one-line caption (two to four slides)',
      'Test Results: the real test results',
      'Problems and Solutions',
      'Conclusion and Future Work',
      'Q&A',
    ],
  },
};

/** What the model receives with `/slides` */
export function slidesBrief(language: 'th' | 'en', request: string): string {
  const w = WORDS[language];
  return [
    '[Slides request from the app: the user typed /slides. Make a presentation about this workspace as a 16:9 slide deck in Dex Design and export it as a PDF in the workspace.',
    w.language,
    'Steps:',
    '1. Understand the project: read the README and the code, and map its purpose, features, architecture and tech stack. Use subagents for broad reading. ' +
      'If there is a project report (docs/report/*.docx), read it with docx read and follow it, so the talk and the report agree. Run the tests when practical and keep the real results.',
    `2. Ask the user only when something essential is missing. Otherwise write placeholders in square brackets, such as ${w.placeholders}, for the user to fill in later.`,
    '3. Create the deck with design create {title, slides: true} and read the slide format it returns.',
    '4. Pictures come next, before writing the slides. If the project has a UI, start it with run_shell_command {run_in_background: true}, open its main screens with the browser tool, and save each with ' +
      'browser screenshot {save_as: ".dex/designs/<project>/images/<name>.png"}, so the deck can show them. Screenshots that already exist (for example in docs/report/images/) can be copied into that folder with run_shell_command.',
    '5. Write the deck with design write as one index.html of about 10 to 14 slides, in this order:',
    ...w.outline.map((line) => `   - ${line}`),
    '6. Write only what the code, the tests and the screenshots support. Never invent results, numbers, users or references.',
    '7. Check the slides on the canvas with the browser tool and fix what you find. Then export with design export_pdf {project, path: "docs/slides/<project>.pdf"}, fix any slide it reports as cut off, and export again.',
    '8. Tell the user where the PDF is, that they can change the slides by asking in the chat or with comments on the canvas, and list the placeholders they still need to fill in.',
    SLIDES_GUIDELINES,
    request ? `Extra request from the user: ${request}` : '',
  ]
    .filter(Boolean)
    .join('\n')
    .concat(']');
}
