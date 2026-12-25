import { describe, expect, it } from 'vitest';
import { matchReportCommand, reportBrief } from './report';

describe('matchReportCommand', () => {
  it('matches /report with or without a request', () => {
    expect(matchReportCommand('/report')).toBe('');
    expect(matchReportCommand('  /report  ')).toBe('');
    expect(matchReportCommand('/report for the CS362 final')).toBe('for the CS362 final');
    expect(matchReportCommand('/report\nเน้นบทที่ 4')).toBe('เน้นบทที่ 4');
  });

  it('matches /report case-insensitively while preserving request casing', () => {
    expect(matchReportCommand('/REPORT')).toBe('');
    expect(matchReportCommand('  /Report  ')).toBe('');
    expect(matchReportCommand('/Report CS362 Final')).toBe('CS362 Final');
    expect(matchReportCommand('/REPORT\r\nเน้นบทที่ 4')).toBe('เน้นบทที่ 4');
    expect(matchReportCommand('/report\twith tab')).toBe('with tab');
  });

  it('leaves other messages and commands alone', () => {
    expect(matchReportCommand('/reports')).toBeNull();
    expect(matchReportCommand('/REPORTS')).toBeNull();
    expect(matchReportCommand('/report-card')).toBeNull();
    expect(matchReportCommand('write a /report')).toBeNull();
    expect(matchReportCommand('/plan')).toBeNull();
  });
});

describe('reportBrief', () => {
  it('asks for a Thai report with the Thai chapters and caption labels', () => {
    const brief = reportBrief('th', '');
    expect(brief).toMatch(/^\[Report request from the app/);
    expect(brief.endsWith(']')).toBe(true);
    expect(brief).toContain('Write the report in Thai');
    expect(brief).toContain('บทที่ 1 บทนำ');
    expect(brief).toContain('insert_caption {label: "ภาพที่"}');
    expect(brief).toContain('template: "report"');
    expect(brief).not.toContain('Extra request');
  });

  it('uses English chapters and labels for English, and passes the extra request on', () => {
    const brief = reportBrief('en', 'two authors: Ann and Bo');
    expect(brief).toContain('Chapter 1 Introduction');
    expect(brief).toContain('insert_caption {label: "Figure"}');
    expect(brief).toContain('Extra request from the user: two authors: Ann and Bo');
  });

  it('takes screenshots before creating the document, and never invents results', () => {
    const brief = reportBrief('en', '');
    expect(brief.indexOf('save_as')).toBeLessThan(brief.indexOf('docx create'));
    expect(brief).toMatch(/Never invent results/);
  });
});
