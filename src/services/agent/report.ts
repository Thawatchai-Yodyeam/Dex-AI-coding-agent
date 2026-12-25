/**
 * `/report [request]`: the agent writes a project report as a Word document from the workspace, using the Thai report
 * template of the docx tool, screenshots it saves from the browser pane, and the project's own code and test results.
 * The chat shows what the user typed; the brief below goes to the model with it.
 */

export const REPORT_COMMAND = '/report';

/** The extra request after `/report` ('' when there is none), or null when the prompt is not this command */
export function matchReportCommand(prompt: string): string | null {
  const text = prompt.trim();
  const lower = text.toLowerCase();
  if (lower === REPORT_COMMAND) return '';
  if (lower.startsWith(REPORT_COMMAND) && /\s/.test(text[REPORT_COMMAND.length])) {
    return text.slice(REPORT_COMMAND.length).trim();
  }
  return null;
}

interface ReportWords {
  language: string;
  placeholders: string;
  figure: string;
  table: string;
  outline: string[];
}

const WORDS: Record<'th' | 'en', ReportWords> = {
  th: {
    language: 'Write the report in Thai, in formal academic language (ภาษาทางการ). Keep code, commands and names of technologies as they are.',
    placeholders: '[ชื่อผู้จัดทำ], [รหัสนักศึกษา], [ชื่ออาจารย์ที่ปรึกษา], [ชื่อวิชา], [ชื่อสถาบัน]',
    figure: 'ภาพที่',
    table: 'ตารางที่',
    outline: [
      'Cover: Title (project name), Subtitle, then Normal paragraphs for the authors, course, institution and academic year; then insert_page_break',
      'บทคัดย่อ (heading 1) with Body Text',
      'insert_toc, then insert_toc {label: "ภาพที่"} if there are figures and insert_toc {label: "ตารางที่"} if there are tables',
      'บทที่ 1 บทนำ: 1.1 ที่มาและความสำคัญ, 1.2 วัตถุประสงค์, 1.3 ขอบเขตของโครงงาน, 1.4 ประโยชน์ที่คาดว่าจะได้รับ',
      'บทที่ 2 ทฤษฎีและเทคโนโลยีที่เกี่ยวข้อง',
      'บทที่ 3 การออกแบบและวิธีการดำเนินงาน: architecture, data model, main flows and diagrams',
      'บทที่ 4 ผลการพัฒนาและการทดสอบ: the main screens with captions, and the test results',
      'บทที่ 5 สรุปผลและข้อเสนอแนะ: what was achieved, problems met, and future work',
      'บรรณานุกรม: only sources you actually used, such as the documentation of the libraries the project depends on',
      'ภาคผนวก: how to install and run the project, and key code',
    ],
  },
  en: {
    language: 'Write the report in English, in a formal academic style.',
    placeholders: '[Author name], [Student ID], [Advisor], [Course], [Institution]',
    figure: 'Figure',
    table: 'Table',
    outline: [
      'Cover: Title (project name), Subtitle, then Normal paragraphs for the authors, course, institution and date; then insert_page_break',
      'Abstract (heading 1) with Body Text',
      'insert_toc {title: "Table of Contents"}, then insert_toc {label: "Figure", title: "List of Figures"} if there are figures and insert_toc {label: "Table", title: "List of Tables"} if there are tables',
      'Chapter 1 Introduction: 1.1 Background and Motivation, 1.2 Objectives, 1.3 Scope, 1.4 Expected Benefits',
      'Chapter 2 Background and Related Technologies',
      'Chapter 3 Design and Methodology: architecture, data model, main flows and diagrams',
      'Chapter 4 Implementation and Testing: the main screens with captions, and the test results',
      'Chapter 5 Conclusion and Future Work',
      'References: only sources you actually used, such as the documentation of the libraries the project depends on',
      'Appendix: how to install and run the project, and key code',
    ],
  },
};

/** What the model receives with `/report` */
export function reportBrief(language: 'th' | 'en', request: string): string {
  const w = WORDS[language];
  return [
    '[Report request from the app: the user typed /report. Write a project report about this workspace as a Word document and save it in the workspace.',
    w.language,
    'Steps:',
    '1. Understand the project: read the README and the code, and map its purpose, features, architecture, tech stack, data model, and how it is built, run and tested. Use subagents for broad reading. Run the tests when practical and keep the real results.',
    `2. Ask the user only when something essential is missing. Otherwise write placeholders in square brackets, such as ${w.placeholders}, for the user to fill in later.`,
    '3. Pictures come before the document, because the document is shown in the browser pane and navigating the pane away closes it. ' +
      'If the project has a UI, start it with run_shell_command {run_in_background: true}, open its main screens with the browser tool, and save each with browser screenshot {save_as: "docs/report/images/<name>.png"}. ' +
      'Diagrams (architecture, flow, data model) can be drawn as a page with the design tool and saved the same way.',
    '4. Create the document with docx create {path: "docs/report/<project>-report.docx", template: "report"} and read the styles it returns. Write it with docx edit in batches of about 20 to 40 ops, in this order:',
    ...w.outline.map((line) => `   - ${line}`),
    `   Use heading 1 for chapter titles, heading 2 and heading 3 for sections, Body Text for paragraphs, and Code for short code listings (one paragraph per line). ` +
      `Add each picture with insert_image followed by insert_caption {label: "${w.figure}"}, and put insert_caption {label: "${w.table}"} above each table.`,
    '5. Write only what the code, the tests and the screenshots support. Never invent results, numbers, users or references.',
    '6. Read the document back to check it, then save it. Tell the user where it is, and list the placeholders they still need to fill in.',
    request ? `Extra request from the user: ${request}` : '',
  ]
    .filter(Boolean)
    .join('\n')
    .concat(']');
}
