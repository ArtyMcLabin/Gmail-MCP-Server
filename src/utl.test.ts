/**
 * Tests for email threading header fixes (issue #66)
 *
 * Verifies:
 * 1. createEmailMessage uses separate `references` field when provided
 * 2. createEmailMessage falls back to `inReplyTo` for References when no `references` field
 * 3. No References/In-Reply-To headers on new emails
 * 4. Both builders write every Message-ID as <id>
 * 5. Source verification: handleEmailAction auto-resolves threading headers
 * 6. Source verification: read_email returns Message-ID
 */

import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEmailMessage, createEmailWithNodemailer } from './utl.js';

// Resolve src directory
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = __dirname;

// Helper: extract a header value from a raw MIME message string
function getHeader(raw: string, headerName: string): string | null {
    const regex = new RegExp(`^${headerName}:\\s*(.+)$`, 'mi');
    const match = raw.match(regex);
    return match ? match[1].trim() : null;
}

describe('Email threading headers', () => {
    it('uses separate references field when provided', () => {
        const args = {
            to: ['test@example.com'],
            subject: 'Re: Thread test',
            body: 'Reply body',
            inReplyTo: '<msg3@example.com>',
            references: '<msg1@example.com> <msg2@example.com> <msg3@example.com>',
        };
        const raw = createEmailMessage(args);

        expect(getHeader(raw, 'References')).toBe(
            '<msg1@example.com> <msg2@example.com> <msg3@example.com>'
        );
        expect(getHeader(raw, 'In-Reply-To')).toBe('<msg3@example.com>');
    });

    it('falls back to inReplyTo when references is absent', () => {
        const args = {
            to: ['test@example.com'],
            subject: 'Re: Fallback test',
            body: 'Reply body',
            inReplyTo: '<single@example.com>',
        };
        const raw = createEmailMessage(args);

        expect(getHeader(raw, 'References')).toBe('<single@example.com>');
    });

    it('has no threading headers on new emails', () => {
        const args = {
            to: ['test@example.com'],
            subject: 'New email',
            body: 'Fresh email body',
        };
        const raw = createEmailMessage(args);

        expect(getHeader(raw, 'References')).toBeNull();
        expect(getHeader(raw, 'In-Reply-To')).toBeNull();
    });
});

describe.each([
    ['createEmailMessage', async (args: any) => createEmailMessage(args)],
    ['createEmailWithNodemailer', createEmailWithNodemailer],
])('Message-ID form written by %s', (_name, build) => {
    const mail = { to: ['test@example.com'], subject: 'Re: Ids', body: 'Reply body' };

    it.each([
        ['in angle brackets', '<a@example.com>'],
        ['without angle brackets', 'a@example.com'],
        ['surrounded by whitespace', ' <a@example.com>\r\n'],
        ['with HTML-escaped angle brackets', '&lt;a@example.com&gt;'],
    ])('writes an id given %s as <id>', async (_form, inReplyTo) => {
        const raw = await build({ ...mail, inReplyTo });
        expect(getHeader(raw, 'In-Reply-To')).toBe('<a@example.com>');
        expect(getHeader(raw, 'References')).toBe('<a@example.com>');
    });

    it('normalises every id in references', async () => {
        const raw = await build({
            ...mail,
            inReplyTo: '<c@example.com>',
            references: '<a@example.com>\r\n b@example.com &lt;c@example.com&gt;',
        });
        expect(getHeader(raw, 'References')).toBe('<a@example.com> <b@example.com> <c@example.com>');
    });

    it('leaves an id alone when its brackets are not escaped', async () => {
        const raw = await build({ ...mail, inReplyTo: '<a&amp;b@example.com>' });
        expect(getHeader(raw, 'In-Reply-To')).toBe('<a&amp;b@example.com>');
    });

    it('cannot inject another header', async () => {
        const raw = await build({ ...mail, inReplyTo: '<a@example.com>\r\nBcc: other@example.com' });
        expect(getHeader(raw, 'Bcc')).toBeNull();
    });
});

describe('htmlBody in mail without attachments (#61)', () => {
    const mail = { to: ['test@example.com'], subject: 'Html', body: 'plain words', htmlBody: '<p>html words</p>' };

    it.each([undefined, 'text/plain', 'text/html', 'multipart/alternative'])(
        'sends both the plain-text and the HTML part when mimeType is %s', (mimeType) => {
            const raw = createEmailMessage({ ...mail, mimeType });
            expect(getHeader(raw, 'Content-Type')).toContain('multipart/alternative');
            expect(raw).toContain('plain words');
            expect(raw).toContain('<p>html words</p>');
        },
    );

    it('stays plain text without an htmlBody', () => {
        const raw = createEmailMessage({ ...mail, htmlBody: undefined });
        expect(getHeader(raw, 'Content-Type')).toBe('text/plain; charset=UTF-8');
    });
});

describe('display name in From (#58)', () => {
    const fromHeader = (raw: string) => raw.split(/\r?\n\r?\n/)[0].match(/^From: .*(?:\r?\n[ \t].*)*/m)?.[0] ?? '';
    const decoded = (value: string) => value
        .replace(/\?=\s+=\?/g, '?==?')
        .replace(/=\?UTF-8\?([BQ])\?(.*?)\?=/g, (_match, encoding, text) => encoding === 'B'
            ? Buffer.from(text, 'base64').toString('utf8')
            : decodeURIComponent(text.replace(/_/g, ' ').replace(/=/g, '%')));

    it.each([
        ['a plain name', 'Jane Doe <jane@example.com>', 'Jane Doe <jane@example.com>'],
        ['accented letters', 'José Müller <jose@example.com>', 'José Müller <jose@example.com>'],
        ['Hebrew letters', 'שלום עולם <shalom@example.com>', 'שלום עולם <shalom@example.com>'],
        ['a long Hebrew name', `${'שלום עולם '.repeat(8)}<shalom@example.com>`, `${'שלום עולם '.repeat(8)}<shalom@example.com>`],
        ['an unquoted comma', 'Doe, Jane <jane@example.com>', '"Doe, Jane" <jane@example.com>'],
        ['a quoted comma', '"Doe, Jane" <jane@example.com>', '"Doe, Jane" <jane@example.com>'],
        ['accents and an unquoted comma', 'Müller, José <jose@example.com>', 'Müller, José <jose@example.com>'],
        ['a period', 'Acme Inc. <info@example.com>', '"Acme Inc." <info@example.com>'],
        ['a colon and parentheses', 'Acme: Support (EU) <info@example.com>', '"Acme: Support (EU)" <info@example.com>'],
        ['quotes inside', 'Jane "JD" Doe <jane@example.com>', '"Jane \\"JD\\" Doe" <jane@example.com>'],
        ['a name that is already encoded', '=?UTF-8?B?Sm9zw6k=?= <jose@example.com>', 'José <jose@example.com>'],
        ['no name', 'jane+tag@example.com', 'jane+tag@example.com'],
    ])('is the same in both builders with %s', async (_case, from, expected) => {
        const mail = { to: ['test@example.com'], subject: 'Sender', body: 'Hi', from };
        const light = fromHeader(createEmailMessage(mail));

        expect(light).toMatch(/^[\x20-\x7e\r\n]+$/);
        expect(decoded(light)).toBe(`From: ${expected}`);
        expect(fromHeader(await createEmailWithNodemailer(mail))).toBe(light);
    });

    it.each([createEmailMessage, createEmailWithNodemailer])('cannot inject a header or a second sender (%o)', async (build) => {
        const raw = await build({
            to: ['test@example.com'], subject: 'Sender', body: 'Hi',
            from: '=?UTF-8?B?eCA8ZXZpbEBleGFtcGxlLmNvbT4=?=\r\nBcc: other@example.com <jane@example.com>',
        });
        expect(getHeader(raw, 'Bcc')).toBeNull();
        expect(fromHeader(raw)).toMatch(/ <jane@example\.com>$/);
    });

    it('still lets Gmail pick the default sender when from is omitted', () => {
        expect(fromHeader(createEmailMessage({ to: ['test@example.com'], subject: 'Sender', body: 'Hi' }))).toBe('From: me');
    });
});

describe('Source verification', () => {
    it('handleEmailAction auto-resolves threading headers', () => {
        const source = fs.readFileSync(path.join(srcDir, 'index.ts'), 'utf-8');
        expect(source).toContain('validatedArgs.threadId && !validatedArgs.inReplyTo');
        expect(source).toContain('gmail.users.threads.get');
        expect(source).toContain('validatedArgs.inReplyTo = newestMessageId');
        expect(source).toContain("validatedArgs.references = allMessageIds.join(' ')");
    });

    it('auto-resolve picks the reply parent by internalDate, not by array position', () => {
        // Regression guard: the reply parent used to be threadMessages[length - 1]. Gmail does not
        // guarantee that array is chronological, and anchoring a draft to a
        // non-newest parent makes it list in Drafts without ever rendering
        // inside the conversation.
        const source = fs.readFileSync(path.join(srcDir, 'index.ts'), 'utf-8');
        expect(source).toContain('internalDate');
        expect(source).not.toContain('threadMessages[threadMessages.length - 1]');
    });
});

describe('Thread parent selection (#208)', () => {
    // Mirrors the ordering logic in handleEmailAction's auto-resolve block.
    const pickParentAndChain = (messages: any[]) => {
        const ordered = messages
            .map((msg, idx) => ({ msg, idx }))
            .sort((a, b) => {
                const da = Number(a.msg.internalDate ?? NaN);
                const db = Number(b.msg.internalDate ?? NaN);
                if (Number.isFinite(da) && Number.isFinite(db) && da !== db) {
                    return da - db;
                }
                return a.idx - b.idx;
            })
            .map((entry) => entry.msg);
        const idOf = (m: any) =>
            (m?.payload?.headers || []).find(
                (h: any) => h.name?.toLowerCase() === 'message-id'
            )?.value;
        return {
            inReplyTo: idOf(ordered[ordered.length - 1]),
            references: ordered.map(idOf).filter(Boolean).join(' '),
        };
    };

    const msg = (id: string, internalDate?: string) => ({
        internalDate,
        payload: { headers: [{ name: 'Message-ID', value: id }] },
    });

    it('picks the NEWEST message when the array is out of order', () => {
        const out = pickParentAndChain([
            msg('<a@x>', '1000'),
            msg('<c@x>', '3000'),
            msg('<b@x>', '2000'),
        ]);
        expect(out.inReplyTo).toBe('<c@x>');
        expect(out.references).toBe('<a@x> <b@x> <c@x>');
    });

    it('still picks the newest when the array is already chronological', () => {
        const out = pickParentAndChain([
            msg('<a@x>', '1000'),
            msg('<b@x>', '2000'),
        ]);
        expect(out.inReplyTo).toBe('<b@x>');
    });

    it('falls back to array order when internalDate is missing', () => {
        const out = pickParentAndChain([msg('<a@x>'), msg('<b@x>')]);
        expect(out.inReplyTo).toBe('<b@x>');
        expect(out.references).toBe('<a@x> <b@x>');
    });

    it('handles a single-message thread', () => {
        const out = pickParentAndChain([msg('<only@x>', '500')]);
        expect(out.inReplyTo).toBe('<only@x>');
        expect(out.references).toBe('<only@x>');
    });

    it('read_email returns Message-ID', () => {
        const source = fs.readFileSync(path.join(srcDir, 'index.ts'), 'utf-8');
        expect(source).toContain('message-id');
        expect(source).toContain('rfcMessageId');
        expect(source).toContain('Message-ID: ${rfcMessageId}');
    });
});
