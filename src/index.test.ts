/**
 * Runs the real server (src/index.ts) over an in-memory MCP transport against a
 * fake Gmail client. No network, no real credentials: the OAuth paths and the
 * working directory all point into a throwaway temp directory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { toolDefinitions } from './tools.js';
import { DEFAULT_SCOPES, hasScope } from './scopes.js';

const fake = vi.hoisted(() => ({
    transport: undefined as unknown,
    gmail: {
        users: {
            messages: { get: vi.fn(), send: vi.fn(), attachments: { get: vi.fn() } },
            threads: { get: vi.fn() },
            drafts: { create: vi.fn(), update: vi.fn() },
            getProfile: vi.fn(),
        },
    },
}));

vi.mock('googleapis', () => ({ google: { gmail: () => fake.gmail } }));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
    StdioServerTransport: class {
        constructor() {
            return fake.transport as object;
        }
    },
}));

const users = fake.gmail.users;
const realArgv = process.argv;
let tmp: string;
let client: Client;

async function startServer({ keys = true } = {}): Promise<void> {
    const keysPath = path.join(tmp, 'keys.json');
    if (keys) {
        fs.writeFileSync(keysPath, JSON.stringify({ installed: { client_id: 'id', client_secret: 'secret' } }));
    }
    vi.stubEnv('GMAIL_OAUTH_PATH', keysPath);
    vi.stubEnv('GMAIL_CREDENTIALS_PATH', path.join(tmp, 'credentials.json'));
    process.argv = ['node', 'index.js'];

    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    fake.transport = serverSide;
    vi.resetModules();
    await import('./index.js');
    client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(clientSide);
}

async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
    const result = await client.callTool({ name, arguments: args }) as {
        content: { text: string }[];
        isError?: boolean;
    };
    return { text: result.content[0].text, isError: result.isError };
}

beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gmail-mcp-test-'));
    vi.spyOn(process, 'cwd').mockReturnValue(tmp);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
    await client?.close();
    process.argv = realArgv;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
});

describe('starting without OAuth keys', () => {
    it('lists the tools and names the keys path it looked at', async () => {
        await startServer({ keys: false });

        const { tools } = await client.listTools();
        const expected = toolDefinitions.filter(tool => hasScope(DEFAULT_SCOPES, tool.scopes));
        expect(tools.map(tool => tool.name)).toEqual(expected.map(tool => tool.name));
        expect(vi.mocked(console.error).mock.calls.flat().join(' ')).toContain(path.join(tmp, 'keys.json'));
    });

    it('answers a tool call with an error that says how to fix it, without calling Gmail', async () => {
        await startServer({ keys: false });

        const result = await call('read_email', { messageId: 'm1' });
        expect(result.isError).toBe(true);
        expect(result.text).toContain(path.join(tmp, 'keys.json'));
        expect(result.text).toContain('gmail-mcp auth');
        expect(result.text).toContain('restart');
        expect(users.messages.get).not.toHaveBeenCalled();
    });
});

/** Decoded MIME source of the message handed to a fake Gmail write call. */
function sentRaw(write: ReturnType<typeof vi.fn>): string {
    const { requestBody } = write.mock.calls[0][0];
    return Buffer.from((requestBody.message ?? requestBody).raw, 'base64url').toString('utf8');
}

function header(raw: string, name: string): string | undefined {
    // Unfold first: a long References header is wrapped over several lines.
    const head = raw.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, ' ');
    return head.match(new RegExp(`^${name}: (.*)$`, 'mi'))?.[1].trim();
}

describe('reply threading (#63)', () => {
    const message = (id: string, internalDate: string, labelIds: string[]) => ({
        internalDate,
        labelIds,
        payload: { headers: [{ name: 'Message-ID', value: id }] },
    });
    const thread = {
        data: {
            messages: [
                message('<first@example.com>', '1000', ['INBOX']),
                message('<newest@example.com>', '2000', ['INBOX']),
                message('<draft@example.com>', '3000', ['DRAFT']),
            ],
        },
    };
    const mail = { to: ['jane@example.com'], subject: 'Re: Plan', body: 'Hi', threadId: 'thread1' };

    beforeEach(async () => {
        await startServer();
        users.threads.get.mockResolvedValue(thread);
        users.drafts.create.mockResolvedValue({ data: { id: 'r1' } });
        users.drafts.update.mockResolvedValue({ data: { id: 'r1' } });
    });

    it('draft_email replies to the newest real message, not to a draft in the thread', async () => {
        await call('draft_email', mail);

        const raw = sentRaw(users.drafts.create);
        expect(header(raw, 'In-Reply-To')).toBe('<newest@example.com>');
        expect(header(raw, 'References')).toBe('<first@example.com> <newest@example.com>');
        expect(users.drafts.create.mock.calls[0][0].requestBody.message.threadId).toBe('thread1');
    });

    it('update_draft keeps the threading headers draft_email would set', async () => {
        await call('update_draft', { ...mail, draftId: 'r1' });

        const raw = sentRaw(users.drafts.update);
        expect(header(raw, 'In-Reply-To')).toBe('<newest@example.com>');
        expect(header(raw, 'References')).toBe('<first@example.com> <newest@example.com>');
    });

    it.each(['send_email', 'draft_email', 'update_draft'])(
        "%s refuses Gmail's internal message id as inReplyTo and writes nothing", async (tool) => {
            for (const inReplyTo of ['19abcdef01234567', '<19abcdef01234567>']) {
                const { text } = await call(tool, { ...mail, draftId: 'r1', inReplyTo });
                expect(text).toContain('Message-ID header');
                expect(text).toContain('threadId');
            }
            expect(users.messages.send).not.toHaveBeenCalled();
            expect(users.drafts.create).not.toHaveBeenCalled();
            expect(users.drafts.update).not.toHaveBeenCalled();
        },
    );

    it('uses an explicit Message-ID instead of looking the thread up', async () => {
        await call('draft_email', { ...mail, inReplyTo: '<first@example.com>' });

        expect(header(sentRaw(users.drafts.create), 'In-Reply-To')).toBe('<first@example.com>');
        expect(users.threads.get).not.toHaveBeenCalled();
    });
});

describe('htmlBody without mimeType (#61)', () => {
    it.each([['send_email', users.messages.send], ['draft_email', users.drafts.create]] as const)(
        '%s keeps the HTML part', async (tool, write) => {
            await startServer();
            write.mockResolvedValue({ data: { id: 'x1' } });

            await call(tool, { to: ['jane@example.com'], subject: 'Hi', body: 'plain words', htmlBody: '<p>html words</p>' });

            expect(header(sentRaw(write), 'Content-Type')).toContain('multipart/alternative');
            expect(sentRaw(write)).toContain('<p>html words</p>');
        },
    );
});

describe('download_attachment references (#65)', () => {
    const file = (filename: string, attachmentId: string, size: number) => ({
        filename, mimeType: 'application/pdf', body: { attachmentId, size },
    });
    const bytes = (text: string) => ({ data: { data: Buffer.from(text).toString('base64url') } });
    const download = (args: Record<string, unknown>) =>
        call('download_attachment', { messageId: 'm1', savePath: tmp, ...args });
    const requestedId = () => users.messages.attachments.get.mock.calls[0][0].id;

    beforeEach(async () => {
        await startServer();
        users.messages.get.mockResolvedValue({
            data: { payload: { parts: [file('report.pdf', 'FRESH-1', 5), file('Photo.JPG', 'FRESH-2', 9)] } },
        });
        users.messages.attachments.get.mockResolvedValue(bytes('photo-raw'));
    });

    it.each([['filename', 'photo.jpg'], ['position', '2']])('downloads by %s', async (_kind, attachmentId) => {
        await download({ attachmentId });

        expect(requestedId()).toBe('FRESH-2');
        expect(fs.readFileSync(path.join(tmp, 'Photo.JPG'), 'utf8')).toBe('photo-raw');
    });

    it('passes an id that is not in the fresh list through to Gmail', async () => {
        await download({ attachmentId: 'ID-FROM-AN-EARLIER-READ' });

        expect(requestedId()).toBe('ID-FROM-AN-EARLIER-READ');
        expect(fs.existsSync(path.join(tmp, 'Photo.JPG'))).toBe(true);
    });

    it('lists the available attachments when Gmail rejects an unmatched reference', async () => {
        users.messages.attachments.get.mockRejectedValue(new Error('Invalid attachment token'));

        const { text } = await download({ attachmentId: 'missing.zip' });
        expect(text).toContain('Invalid attachment token');
        expect(text).toContain('1: report.pdf');
        expect(text).toContain('2: Photo.JPG');
    });

    it('refuses a filename shared by several attachments without downloading one', async () => {
        users.messages.get.mockResolvedValue({
            data: { payload: { parts: [file('scan.pdf', 'FRESH-1', 5), file('scan.pdf', 'FRESH-2', 9)] } },
        });

        const { text } = await download({ attachmentId: 'scan.pdf' });
        expect(text).toContain('1: scan.pdf');
        expect(text).toContain('2: scan.pdf');
        expect(users.messages.attachments.get).not.toHaveBeenCalled();
    });

    it('keeps a downloaded name inside savePath', async () => {
        users.messages.get.mockResolvedValue({ data: { payload: { parts: [file('../../escape.pdf', 'FRESH-1', 9)] } } });

        await download({ attachmentId: '1' });
        expect(fs.readdirSync(tmp)).toContain('escape.pdf');
    });
});
