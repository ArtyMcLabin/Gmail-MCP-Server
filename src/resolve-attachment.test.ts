import { describe, it, expect } from 'vitest';
import { listAttachments, resolveAttachment } from './email-export.js';

const att = (id: string, filename: string) => ({ id, filename, mimeType: 'application/pdf', size: 1024 });
const attachments = [att('ID-1', 'report.pdf'), att('ID-2', 'Photo.JPG'), att('ID-3'.repeat(120), 'notes.txt')];

describe('resolveAttachment', () => {
    it('resolves by id, including 400+ character ids', () => {
        expect(resolveAttachment(attachments, 'ID-1')).toBe(attachments[0]);
        expect(resolveAttachment(attachments, 'ID-3'.repeat(120))).toBe(attachments[2]);
    });

    it('resolves by filename, ignoring case', () => {
        expect(resolveAttachment(attachments, 'report.pdf')).toBe(attachments[0]);
        expect(resolveAttachment(attachments, 'photo.jpg')).toBe(attachments[1]);
    });

    it('resolves by 1-based position', () => {
        expect(resolveAttachment(attachments, '1')).toBe(attachments[0]);
        expect(resolveAttachment(attachments, '3')).toBe(attachments[2]);
    });

    it.each(['0', '4', 'missing.zip', ''])('returns undefined for %j, which matches nothing', (ref) => {
        expect(resolveAttachment(attachments, ref)).toBeUndefined();
        expect(resolveAttachment([], ref)).toBeUndefined();
    });

    it('prefers an id over a filename', () => {
        const list = [att('b', 'a'), att('a', 'b')];
        expect(resolveAttachment(list, 'a')).toBe(list[1]);
    });

    it('prefers the exact-case filename when two differ only in case', () => {
        const list = [att('1st', 'Scan.pdf'), att('2nd', 'scan.pdf')];
        expect(resolveAttachment(list, 'scan.pdf')).toBe(list[1]);
        expect(() => resolveAttachment(list, 'SCAN.PDF')).toThrow(/position/);
    });

    it('rejects a filename that several attachments share', () => {
        const list = [att('1st', 'scan.pdf'), att('2nd', 'other.pdf'), att('3rd', 'scan.pdf')];
        expect(() => resolveAttachment(list, 'scan.pdf')).toThrow(/1: scan\.pdf.*3: scan\.pdf/s);
    });

    it('rejects a number that is one attachment\'s position and another\'s filename', () => {
        const list = [att('1st', '2'), att('2nd', 'other.pdf')];
        expect(() => resolveAttachment(list, '2')).toThrow(/several attachments/);
    });
});

describe('listAttachments', () => {
    it('numbers the attachments and does not print the id of an unnamed one', () => {
        const unnamed = att('ID-X', 'attachment-ID-X');
        expect(listAttachments([attachments[0], unnamed])).toBe('1: report.pdf, 2: (unnamed application/pdf)');
        expect(listAttachments([])).toBe('none');
    });
});
