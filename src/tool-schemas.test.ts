import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
    GetInboxWithThreadsSchema,
    ReadEmailSchema,
    SendEmailSchema,
    toMcpTools,
    toolDefinitions,
} from './tools.js';

const tools = toMcpTools(toolDefinitions);

/** Return the advertised input schema for an existing tool. */
function inputSchema(name: string) {
    const tool = tools.find(candidate => candidate.name === name);
    expect(tool).toBeDefined();
    return tool!.inputSchema;
}

describe('MCP tool input schemas', () => {
    it.each(toolDefinitions)('preserves the object contract for $name', definition => {
        const tool = tools.find(candidate => candidate.name === definition.name);
        expect(tool).toMatchObject({
            name: definition.name,
            description: definition.description,
            annotations: definition.annotations,
            inputSchema: {
                $schema: 'http://json-schema.org/draft-07/schema#',
                type: 'object',
                additionalProperties: false,
            },
        });
        expect(tool!.inputSchema).toHaveProperty('properties');
    });

    it.each([
        ['send_email', 'mimeType', 'text/plain', ['to', 'subject', 'body']],
        ['batch_delete_emails', 'batchSize', 50, ['messageIds']],
        ['get_thread', 'format', 'full', ['threadId']],
    ] as const)('keeps the defaulted %s input %s optional', (name, field, defaultValue, required) => {
        const schema = inputSchema(name);
        expect(schema).toHaveProperty(`properties.${field}.default`, defaultValue);
        expect(schema).toHaveProperty('required', required);
    });

    it('retains optional inbox inputs and runtime defaults', () => {
        expect(inputSchema('get_inbox_with_threads')).toMatchObject({
            properties: {
                query: { default: 'in:inbox' },
                maxResults: { default: 50 },
                expandThreads: { default: true },
            },
        });
        expect(Object.hasOwn(inputSchema('get_inbox_with_threads'), 'required')).toBe(false);
        expect(GetInboxWithThreadsSchema.parse({})).toEqual({
            query: 'in:inbox',
            maxResults: 50,
            expandThreads: true,
        });
    });

    it('preserves closed nested object schemas', () => {
        expect(inputSchema('send_email')).toHaveProperty(
            'properties.inlineImages.items.additionalProperties', false,
        );
        expect(inputSchema('create_filter')).toHaveProperty(
            'properties.criteria.additionalProperties', false,
        );
        expect(inputSchema('create_filter')).toHaveProperty(
            'properties.action.additionalProperties', false,
        );
    });

    it('preserves runtime stripping and mail defaults', () => {
        expect(ReadEmailSchema.parse({ messageId: 'fixture-message', extra: true })).toEqual({
            messageId: 'fixture-message',
        });
        expect(SendEmailSchema.parse({
            to: ['recipient@example.invalid'], subject: 'Fixture', body: 'Fixture body',
        })).toEqual({
            to: ['recipient@example.invalid'], subject: 'Fixture', body: 'Fixture body', mimeType: 'text/plain',
        });
    });

    it('lists the same schemas through the actual in-memory MCP protocol', async () => {
        const server = new Server(
            { name: 'schema-test-server', version: '0.0.0' },
            { capabilities: { tools: {} } },
        );
        const client = new Client({ name: 'schema-test-client', version: '0.0.0' });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
        const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();

        // Discovery exercises the protocol without opening a listener or dispatching Gmail calls.
        try {
            await server.connect(serverTransport);
            await client.connect(clientTransport);
            const listed = await client.listTools();
            expect(listed.tools).toEqual(tools);
            expect(listed.tools.map(tool => tool.name)).toEqual(toolDefinitions.map(tool => tool.name));
        } finally {
            await client.close();
            await server.close();
        }
    });
});
