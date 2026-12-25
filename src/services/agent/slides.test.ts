import { describe, expect, it } from 'vitest';
import { matchSlidesCommand, slidesBrief } from './slides';

describe('/slides', () => {
  it('matches the command with or without a request (case-insensitive)', () => {
    expect(matchSlidesCommand('/slides')).toBe('');
    expect(matchSlidesCommand('  /slides  ')).toBe('');
    expect(matchSlidesCommand('/SLIDES')).toBe('');
    expect(matchSlidesCommand('/Slides 10 min')).toBe('10 min');
    expect(matchSlidesCommand('/slides 10 นาที ผู้นำเสนอ 2 คน')).toBe('10 นาที ผู้นำเสนอ 2 คน');
    expect(matchSlidesCommand('/SLIDES\nfor the final')).toBe('for the final');
    expect(matchSlidesCommand('/SLIDES\r\nfor the final')).toBe('for the final');
    expect(matchSlidesCommand('/slideshow')).toBeNull();
    expect(matchSlidesCommand('/SLIDESHOW')).toBeNull();
    expect(matchSlidesCommand('make /slides')).toBeNull();
  });

  it('gives a Thai outline and the steps to build and export the deck', () => {
    const brief = slidesBrief('th', '');
    expect(brief.startsWith('[Slides request from the app')).toBe(true);
    expect(brief.endsWith(']')).toBe(true);
    expect(brief).toContain('ที่มาและความสำคัญ');
    expect(brief).toContain('ผลการทดสอบ');
    expect(brief).toContain('[ชื่อผู้นำเสนอ]');
    expect(brief).toContain('design create {title, slides: true}');
    expect(brief).toContain('browser screenshot {save_as: ".dex/designs/<project>/images/<name>.png"}');
    expect(brief).toContain('design export_pdf {project, path: "docs/slides/<project>.pdf"}');
    expect(brief).toContain('docx read');
    expect(brief).toContain('Never invent results');
    expect(brief).toContain('<section class="slide">');
    expect(brief).not.toContain('Extra request');
  });

  it('switches the outline to English and passes the request on', () => {
    const brief = slidesBrief('en', 'two presenters, 10 minutes');
    expect(brief).toContain('Background and Motivation');
    expect(brief).toContain('[Presenter names]');
    expect(brief).not.toContain('ที่มาและความสำคัญ');
    expect(brief).toContain('Extra request from the user: two presenters, 10 minutes');
  });
});
