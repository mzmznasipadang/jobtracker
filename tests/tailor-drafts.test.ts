import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createAccountFixture } from './helpers/accounts';
import { getAiConfig } from '@/lib/ai-settings';
import { createSkill, selectSkills } from '@/lib/cv-skills';
import { getAccountDb } from '@/lib/db';
import { saveMasterCv } from '@/lib/cv/parse';
import { generateDraft, saveDraft, finalizeDraft, getDraft } from '@/lib/tailor/drafts';
import { askJson } from '@/lib/ai';
import { htmlToPdf } from '@/lib/tailor/pdf';
import { saveSettings } from '@/lib/settings';
import { getTailored } from '@/lib/tailor/tailor';
vi.mock('@/lib/ai', async (orig) => ({ ...await orig<typeof import('@/lib/ai')>(), askJson: vi.fn() }));
vi.mock('@/lib/tailor/pdf', () => ({ htmlToPdf: vi.fn(async () => Buffer.from('%PDF test')) }));
let f: ReturnType<typeof createAccountFixture>;
beforeEach(() => { f = createAccountFixture(); getAccountDb(f.member).prepare("INSERT INTO jobs(url,source,company,title,description) VALUES ('u','other','Acme','Role','Posting')").run(); saveMasterCv(f.member, { basics: { name: 'A', email: '', phone: '', location: '', links: [] }, summary: 'Real', experience: [], projects: [], education: [], skills: [], certifications: [], languages: [] }); vi.mocked(askJson).mockResolvedValue({ summary: 'Draft', experience: [], projects: [], skillIds: [], coverLetter: 'Letter', answers: [] }); vi.mocked(htmlToPdf).mockClear(); });
afterEach(() => f.cleanup());
it('sends shared STAR guidance when generating a draft with a custom primary skill', async () => {
    const skill = createSkill(f.owner, { filename: 'custom.md', body: 'Use plain language.' });
    selectSkills(f.owner, { primarySkillId: skill.id, additionalSkillId: null, revision: getAiConfig().revision });

    await generateDraft(f.member, 1, [], null);

    expect(vi.mocked(askJson).mock.lastCall?.[1].system).toMatch(/STAR \(Situation, Task, Action, Result\)[\s\S]*Primary skill: custom\.md/);
});
it('saves and finalizes an existing portfolio draft without rejecting its approved links', async () => {
    saveSettings(f.member, { profile: { portfolioUrl: 'https://portfolio.example', links: ['https://github.com/example'] } });
    const d = await generateDraft(f.member, 1, [], null);
    expect(d.master.basics.links).toEqual([]);
    expect(d.cv.basics.links).toEqual(['https://github.com/example', 'https://portfolio.example']);
    const edit = { cv: { ...d.cv, summary: 'Reviewed summary' }, coverLetter: d.coverLetter, answers: d.answers };
    // Later settings changes must not silently change or invalidate this saved draft.
    saveSettings(f.member, { profile: { portfolioUrl: 'https://next.example' } });
    const saved = saveDraft(f.member, 1, d.revision, edit);
    expect(saved.revision).toBe(2);
    expect(await finalizeDraft(f.member, 1, saved.revision, edit, true)).toEqual({ version: 1 });
    expect(getTailored(f.member, 1)[0].cv.basics.links).toEqual(['https://github.com/example', 'https://portfolio.example']);
    const next = { ...edit, coverLetter: 'Updated letter' };
    expect(await finalizeDraft(f.member, 1, saved.revision, next, true)).toEqual({ version: 2 });
    expect(getDraft(f.member, 1)?.revision).toBe(3);
    expect(() => saveDraft(f.member, 1, 3, { ...next, cv: { ...next.cv, basics: { ...next.cv.basics, links: ['https://unapproved.example'] } } })).toThrow(/source/);
    expect(() => saveDraft(f.member, 1, 3, { ...next, cv: { ...next.cv, basics: { ...next.cv.basics, name: 'Fake' } } })).toThrow(/source/);
});
it('creates no PDF until reviewed, saves wording, rejects conflicts and finalizes idempotently', async () => {
    const d = await generateDraft(f.member, 1, [], null);
    expect(htmlToPdf).not.toHaveBeenCalled();
    const edit = { cv: { ...d.cv, summary: 'My reviewed wording' }, coverLetter: d.coverLetter, answers: d.answers };
    const saved = saveDraft(f.member, 1, d.revision, edit);
    expect(saved.cv.summary).toBe('My reviewed wording');
    expect(() => saveDraft(f.member, 1, d.revision, { ...edit, coverLetter: 'conflict' })).toThrow(/changed/);
    await expect(finalizeDraft(f.member, 1, saved.revision, edit, false)).rejects.toThrow(/review/);
    expect(await finalizeDraft(f.member, 1, saved.revision, edit, true)).toEqual({ version: 1 });
    expect(await finalizeDraft(f.member, 1, saved.revision, edit, true)).toEqual({ version: 1 });
    expect(htmlToPdf).toHaveBeenCalledTimes(1);
    expect(() => saveDraft(f.member, 1, saved.revision, { ...edit, cv: { ...edit.cv, basics: { ...edit.cv.basics, name: 'Fake' } } })).toThrow(/source/);
    expect(getAccountDb(f.owner).prepare('SELECT count(*) n FROM tailor_drafts').get()).toEqual({ n: 0 });
});
it('retains a draft when replacement or rendering fails', async () => {
    const d = await generateDraft(f.member, 1, [], null);
    vi.mocked(askJson).mockRejectedValueOnce(new Error('provider failed'));
    await expect(generateDraft(f.member, 1, [], d.revision)).rejects.toThrow('provider failed');
    vi.mocked(htmlToPdf).mockRejectedValueOnce(new Error('render failed'));
    await expect(finalizeDraft(f.member, 1, d.revision, { cv: d.cv, coverLetter: d.coverLetter, answers: d.answers }, true)).rejects.toThrow('render failed');
    expect(getAccountDb(f.member).prepare('SELECT count(*) n FROM tailor_drafts').get()).toEqual({ n: 1 });
});
