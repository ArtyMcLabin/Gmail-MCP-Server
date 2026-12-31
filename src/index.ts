#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import http from 'http';
import open from 'open';
import os from 'os';
import {createEmailMessage, createEmailWithNodemailer, needsRawBuilder} from "./utl.js";
import { createLabel, updateLabel, deleteLabel, listLabels, findLabelByName, getOrCreateLabel, GmailLabel } from "./label-manager.js";
import { createFilter, listFilters, getFilter, deleteFilter, filterTemplates, GmailFilterCriteria, GmailFilterAction } from "./filter-manager.js";
import { parseEmailAddresses, filterOutEmail, addRePrefix, buildReferencesHeader, buildReplyAllRecipients } from "./reply-all-helpers.js";
import { addFwdPrefix, collectForwardAttachments, assertForwardAttachmentsWithinLimit, buildForwardedTextBody, buildForwardedHtmlBody } from "./forward-helpers.js";
import { DEFAULT_SCOPES, scopeNamesToUrls, parseScopes, validateScopes, hasScope, getAvailableScopeNames } from "./scopes.js";
import { toolDefinitions, toMcpTools, getToolByName, SendEmailSchema, ReadEmailSchema, SearchEmailsSchema, ModifyEmailSchema, DeleteEmailSchema, BatchModifyEmailsSchema, ReportPhishingSchema, BatchReportPhishingSchema, BatchDeleteEmailsSchema, CreateLabelSchema, UpdateLabelSchema, DeleteLabelSchema, GetOrCreateLabelSchema, CreateFilterSchema, GetFilterSchema, DeleteFilterSchema, CreateFilterFromTemplateSchema, DownloadAttachmentSchema, ReplyAllSchema, GetThreadSchema, ListInboxThreadsSchema, GetInboxWithThreadsSchema, DownloadEmailSchema, ModifyThreadSchema, SendDraftSchema, DeleteDraftSchema, UpdateDraftSchema, ForwardEmailSchema, ListDraftsSchema } from "./tools.js";
import { gmailMessageToJson, emailToTxt, emailToHtml, EmailAttachment, listAttachments, resolveAttachment } from "./email-export.js";
import { resolveToolPrefix } from "./tool-prefix.js";
import { resolveAttachmentFilename } from "./attachment-filename.js";
import { RESTART_ADVICE, runDoctorCli } from "./auth-doctor.js";
import { listenLoopback, isPrimaryBindMissing, portOwnerHint } from "./auth-listener.js";
import { ReloadingOAuth2Client } from "./credential-reload.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Configuration paths
const CONFIG_DIR = path.join(os.homedir(), '.gmail-mcp');
const OAUTH_PATH = process.env.GMAIL_OAUTH_PATH || path.join(CONFIG_DIR, 'gcp-oauth.keys.json');
const CREDENTIALS_PATH = process.env.GMAIL_CREDENTIALS_PATH || path.join(CONFIG_DIR, 'credentials.json');

// Optional tool-name prefix — lets multiple instances of this server run side-by-side
// without their tool names colliding in clients that disambiguate by base name.
// Precedence: --tool-prefix=<value> / --tool-prefix <value> CLI flag, then
// GMAIL_MCP_TOOL_PREFIX env var, then empty (no prefix → backward compatible).
// Does not affect the `auth` subcommand, which is detected via process.argv[2] === 'auth'
// and exits before the server starts — run `auth` without --tool-prefix.
const TOOL_PREFIX = resolveToolPrefix(process.argv.slice(2), process.env);

// Type definitions for Gmail API responses
interface GmailMessagePart {
    partId?: string;
    mimeType?: string;
    filename?: string;
    headers?: Array<{
        name: string;
        value: string;
    }>;
    body?: {
        attachmentId?: string;
        size?: number;
        data?: string;
    };
    parts?: GmailMessagePart[];
}

interface EmailContent {
    text: string;
    html: string;
}

// OAuth2 configuration
let oauth2Client: OAuth2Client;
let authorizedScopes: string[] = DEFAULT_SCOPES;
let callbackUrl: URL;
/** Set when the server started without OAuth keys: it lists its tools, and every call returns this. */
let missingKeysError: string | undefined;

/**
 * Recursively extract email body content from MIME message parts
 * Handles complex email structures with nested parts
 */
function extractEmailContent(messagePart: GmailMessagePart): EmailContent {
    // Initialize containers for different content types
    let textContent = '';
    let htmlContent = '';

    // If the part has a body with data, process it based on MIME type
    if (messagePart.body && messagePart.body.data) {
        const content = Buffer.from(messagePart.body.data, 'base64').toString('utf8');

        // Store content based on its MIME type
        if (messagePart.mimeType === 'text/plain') {
            textContent = content;
        } else if (messagePart.mimeType === 'text/html') {
            htmlContent = content;
        }
    }

    // If the part has nested parts, recursively process them
    if (messagePart.parts && messagePart.parts.length > 0) {
        for (const part of messagePart.parts) {
            const { text, html } = extractEmailContent(part);
            if (text) textContent += text;
            if (html) htmlContent += html;
        }
    }

    // Return both plain text and HTML content
    return { text: textContent, html: htmlContent };
}

/**
 * Extract common headers from Gmail message payload
 */
function extractHeaders(payload: any): { subject: string; from: string; to: string; cc: string; bcc: string; date: string; rfcMessageId: string } {
    const headers = payload?.headers || [];
    const getHeader = (name: string) =>
        headers.find((h: any) => h.name?.toLowerCase() === name.toLowerCase())?.value || "";
    return {
        subject: getHeader("subject"),
        from: getHeader("from"),
        to: getHeader("to"),
        cc: getHeader("cc"),
        bcc: getHeader("bcc"),
        date: getHeader("date"),
        rfcMessageId: getHeader("message-id"),
    };
}

// Most filesystems cap filenames at 255 bytes. Gmail attachment IDs for larger
// attachments can be ~500 chars, so a fallback name like `attachment-<id>`
// would exceed that and fail with ENAMETOOLONG on write.
const MAX_FILENAME_LENGTH = 200;

function sanitizeFilename(filename: string): string {
    let name = path.basename(filename);
    if (Buffer.byteLength(name) <= MAX_FILENAME_LENGTH) {
        return name;
    }
    const ext = path.extname(name);
    const stem = name.slice(0, MAX_FILENAME_LENGTH - Buffer.byteLength(ext));
    return stem + ext;
}

function fallbackAttachmentName(attachmentId: string): string {
    return sanitizeFilename(`attachment-${attachmentId.slice(0, 16)}`);
}

/**
 * Extract attachments from Gmail message payload
 */
function extractAttachments(payload: GmailMessagePart): EmailAttachment[] {
    const attachments: EmailAttachment[] = [];

    function processAttachmentParts(part: GmailMessagePart) {
        if (part.body && part.body.attachmentId) {
            attachments.push({
                id: part.body.attachmentId,
                filename: part.filename || `attachment-${part.body.attachmentId}`,
                mimeType: part.mimeType || "application/octet-stream",
                size: part.body.size || 0,
            });
        }
        if (part.parts) {
            part.parts.forEach((subpart: GmailMessagePart) => processAttachmentParts(subpart));
        }
    }

    processAttachmentParts(payload);
    return attachments;
}

async function loadCredentials() {
    try {
        // Create config directory if it doesn't exist
        if (!process.env.GMAIL_OAUTH_PATH && !process.env.GMAIL_CREDENTIALS_PATH && !fs.existsSync(CONFIG_DIR)) {
            fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
        }

        // Check for OAuth keys in current directory first, then in config directory
        const localOAuthPath = path.join(process.cwd(), 'gcp-oauth.keys.json');
        let oauthPath = OAUTH_PATH;

        if (fs.existsSync(localOAuthPath)) {
            // If found in current directory, copy to config directory
            fs.copyFileSync(localOAuthPath, OAUTH_PATH);
            console.log('OAuth keys found in current directory, copied to global config.');
        }

        if (!fs.existsSync(OAUTH_PATH)) {
            if (process.argv[2] === 'auth') {
                console.error(`Error: OAuth keys file not found at ${OAUTH_PATH}. Save it there, or as gcp-oauth.keys.json in the current directory.`);
                process.exit(1);
            }
            // Serve tools/list without credentials so clients and directories
            // (e.g. Glama) can introspect the server. Tool calls answer with
            // missingKeysError until the keys are placed and `auth` has been run.
            missingKeysError = `Gmail is not connected: OAuth keys file not found at ${OAUTH_PATH}. ` +
                'Save your Google OAuth client keys there, run `npx @artymclabin/gmail-mcp auth` ' +
                '(with the same GMAIL_* environment variables as this server, if you set any), then restart this MCP server.';
            console.error(`Warning: ${missingKeysError}`);
            oauth2Client = new OAuth2Client();
            return;
        }

        const keysContent = JSON.parse(fs.readFileSync(OAUTH_PATH, 'utf8'));
        const keys = keysContent.installed || keysContent.web;

        if (!keys) {
            console.error('Error: Invalid OAuth keys file format. File should contain either "installed" or "web" credentials.');
            process.exit(1);
        }

        // Parse callback URL from args (must be a URL, not a flag)
        // Supports: node index.js auth https://example.com/callback
        // Or: node index.js auth --scopes=gmail.readonly (uses default callback)
        const callbackArg = process.argv.find(arg =>
            arg.startsWith('http://') || arg.startsWith('https://')
        );
        const callback = callbackArg || "http://localhost:3000/oauth2callback";
        callbackUrl = new URL(callback);

        // The built-in listener is plain HTTP. An https:// callback is only valid
        // in the documented reverse-proxy setup (README "Cloud Server Authentication"),
        // where TLS terminates at the proxy and traffic is forwarded to the local
        // listener on port 3000. Direct browser->listener https would hang.
        if (callbackUrl.protocol === 'https:') {
            console.log('https callback URL detected: assuming a reverse proxy terminates TLS and forwards to the local listener on port 3000 (see README "Cloud Server Authentication").');
        }

        // Reloads the credentials file when Google rejects the in-memory refresh
        // token, so a re-auth reaches servers that were already running.
        oauth2Client = new ReloadingOAuth2Client(
            keys.client_id,
            keys.client_secret,
            callback,
            CREDENTIALS_PATH
        );

        if (fs.existsSync(CREDENTIALS_PATH)) {
            const credentials = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));

            // Credentials file structure (v1.2.0+):
            //   { "tokens": { access_token, refresh_token, ... }, "scopes": ["gmail.readonly", ...] }
            //
            // Legacy structure (pre-v1.2.0):
            //   { access_token, refresh_token, ... }
            //
            // We support both formats for backwards compatibility. Users with legacy
            // credentials will get DEFAULT_SCOPES (full access) until they re-authenticate.
            const tokens = credentials.tokens || credentials;
            oauth2Client.setCredentials(tokens);

            if (credentials.scopes) {
                authorizedScopes = credentials.scopes;
            }

            // Persist refreshed tokens so refresh_token survives access_token rotation.
            // Without this, google-auth-library's silent refresh updates only the
            // in-memory client; on next process start we'd re-read a stale token.
            oauth2Client.on('tokens', (newTokens) => {
                try {
                    const onDisk = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8'));
                    const currentTokens = onDisk.tokens || onDisk;
                    const mergedTokens = newTokens.refresh_token
                        ? { ...currentTokens, ...newTokens }
                        : { ...currentTokens, access_token: newTokens.access_token, expiry_date: newTokens.expiry_date };
                    const updated = onDisk.tokens
                        ? { ...onDisk, tokens: mergedTokens }
                        : mergedTokens;
                    fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(updated, null, 2), { mode: 0o600 });
                } catch (err) {
                    console.error('Failed to persist refreshed tokens:', err);
                }
            });
        }
    } catch (error) {
        console.error('Error loading credentials:', error);
        process.exit(1);
    }
}

async function authenticate(scopes: string[]) {
    // Port derivation:
    // - explicit port in the callback URL -> use it
    // - portless http -> protocol default 80 (NOT 3000 — that fallback caused
    //   the silent-hang bug this derivation exists to fix)
    // - https -> reverse-proxy setup; the proxy forwards to the local listener
    //   on 3000 (documented default in README "Cloud Server Authentication")
    const port = callbackUrl.port
        ? Number(callbackUrl.port)
        : (callbackUrl.protocol === 'https:' ? 3000 : 80);

    // Convert shorthand scope names (e.g., "gmail.readonly") to full Google API URLs
    const scopeUrls = scopeNamesToUrls(scopes);

    // Executor form, not Promise.withResolvers: the package supports
    // node >=14 and withResolvers landed in Node 22.
    let callbackDone!: () => void;
    let callbackFailed!: (error: Error) => void;
    const callbackHandled = new Promise<void>((resolve, reject) => {
        callbackDone = resolve;
        callbackFailed = reject;
    });
    const onRequest: http.RequestListener = async (req, res) => {
        if (!req.url?.startsWith(callbackUrl.pathname)) return;

        const url = new URL(req.url, callbackUrl.origin);
        const code = url.searchParams.get('code');

        if (!code) {
            res.writeHead(400);
            res.end('No code provided');
            callbackFailed(new Error('No code provided'));
            return;
        }

        try {
            const { tokens } = await oauth2Client.getToken(code);
            oauth2Client.setCredentials(tokens);

            // Store both tokens and authorized scopes for runtime filtering
            const credentials = { tokens, scopes };
            fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(credentials, null, 2), { mode: 0o600 });

            res.writeHead(200);
            res.end('Authentication successful! You can close this window.');
            console.log('Credentials written to:', CREDENTIALS_PATH);
            console.log('Scopes granted:', scopes.join(', '));
            console.log(`Note: ${RESTART_ADVICE}`);
            callbackDone();
        } catch (error) {
            res.writeHead(500);
            res.end('Authentication failed');
            callbackFailed(error as Error);
        }
    };

    // Bind every loopback stack the consent URL can land on. `localhost`
    // resolves to IPv6 `::1` in most browsers, so a 127.0.0.1-only listener
    // silently loses the callback whenever another process owns [::1]:port.
    const listener = await listenLoopback(port, onRequest);
    const fatalFailures = listener.failures.filter(({ host }) => host === '127.0.0.1');
    if (isPrimaryBindMissing(listener)) {
        const busy = fatalFailures.map(({ host, error }) => `${host}: ${error.code ?? error.message}`).join('; ');
        console.error(`Error: cannot listen on 127.0.0.1:${port} (${busy}).`);
        console.error(`Find and stop the process holding the port:  ${portOwnerHint(port)}`);
        process.exit(1);
    }
    for (const { host, error } of listener.failures) {
        console.error(`WARNING: could not bind ${host}:${port} (${error.code ?? error.message}).`);
        console.error(`If the consent redirect goes to ${host}, another process will receive the OAuth code instead of this listener.`);
        console.error(`Check:  ${portOwnerHint(port)}`);
    }
    console.log(`Listening for the OAuth callback on ${listener.bound.map((host) => `${host}:${port}`).join(' and ')}`);

    return new Promise<void>((resolve, reject) => {
        const authUrl = oauth2Client.generateAuthUrl({
            access_type: 'offline',
            prompt: 'consent',
            scope: scopeUrls,
        });

        console.log('Requesting scopes:', scopes.join(', '));
        console.log('Please visit this URL to authenticate:', authUrl);
        open(authUrl);

        callbackHandled
            .then(async () => {
                await listener.close();
                resolve();
            })
            .catch(async (error: unknown) => {
                await listener.close();
                reject(error instanceof Error ? error : new Error(String(error)));
            });
    });
}

// Main function
async function main() {
    if (process.argv[2] === 'doctor') {
        process.exit(await runDoctorCli(process.env));
    }

    await loadCredentials();

    if (process.argv[2] === 'auth') {
        // Parse --scopes flag from CLI arguments
        // Usage: node dist/index.js auth --scopes=<scope1,scope2,...>
        // Example: node dist/index.js auth --scopes=gmail.readonly
        // Example: node dist/index.js auth --scopes=gmail.readonly,gmail.settings.basic
        const scopesArg = process.argv.find(arg => arg.startsWith('--scopes='));
        let scopes = DEFAULT_SCOPES;

        if (scopesArg) {
            const scopesValue = scopesArg.slice('--scopes='.length);
            scopes = parseScopes(scopesValue);
            const validation = validateScopes(scopes);

            if (!validation.valid) {
                console.error('Error: Invalid scope(s):', validation.invalid.join(', '));
                console.error('Available scopes:', getAvailableScopeNames().join(', '));
                process.exit(1);
            }
        } else {
            console.log('No --scopes flag specified, using defaults:', DEFAULT_SCOPES.join(', '));
            console.log('Tip: Use --scopes=gmail.readonly for read-only access');
            console.log('Available scopes:', getAvailableScopeNames().join(', '));
        }

        await authenticate(scopes);
        console.log('Authentication completed successfully');
        process.exit(0);
    }

    // Initialize Gmail API
    const gmail = google.gmail({ version: 'v1', auth: oauth2Client });

    // users.threads.list with a query silently omits threads that contain
    // messages sent by the user (Gmail API quirk), so any thread you replied
    // to disappears from query-based thread listings. Work around it by
    // searching messages instead and collecting unique thread IDs in order.
    async function resolveThreadIdsFromQuery(
        gmailClient: typeof gmail,
        query: string,
        maxResults: number,
    ): Promise<string[]> {
        const threadIds: string[] = [];
        const seen = new Set<string>();
        let pageToken: string | undefined;

        while (threadIds.length < maxResults) {
            const response = await gmailClient.users.messages.list({
                userId: 'me',
                q: query,
                maxResults: Math.min(500, Math.max(50, maxResults * 2)),
                pageToken,
            });

            for (const message of response.data.messages || []) {
                const threadId = message.threadId;
                if (threadId && !seen.has(threadId)) {
                    seen.add(threadId);
                    threadIds.push(threadId);
                    if (threadIds.length >= maxResults) break;
                }
            }

            pageToken = response.data.nextPageToken || undefined;
            if (!pageToken) break;
        }

        return threadIds;
    }

    // Server implementation
    const server = new Server(
        {
            name: "gmail",
            version: "1.0.0",
        },
        {
            capabilities: {
                tools: {},
            },
        },
    );

    // Tool handlers
    // Filter available tools based on authorized scopes
    server.setRequestHandler(ListToolsRequestSchema, async () => {
        const availableTools = toolDefinitions.filter(tool =>
            hasScope(authorizedScopes, tool.scopes)
        );
        const mcpTools = toMcpTools(availableTools);
        // Apply optional TOOL_PREFIX so multiple server instances can coexist
        // in clients that dedupe tool entries by base name.
        return { tools: mcpTools.map(t => ({ ...t, name: TOOL_PREFIX + t.name })) };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const { name: rawName, arguments: args } = request.params;

        // Strip TOOL_PREFIX only if the result is a known base tool name.
        // Guards against accidental over-stripping when the prefix overlaps a tool name's start
        // (e.g. prefix="send_" + rawName="send_email" → "email", which is not a tool).
        const stripped = TOOL_PREFIX && rawName.startsWith(TOOL_PREFIX)
            ? rawName.slice(TOOL_PREFIX.length)
            : rawName;
        const name = getToolByName(stripped) ? stripped : rawName;

        // Verify the tool is authorized for the current scopes
        // This guards against direct tool calls that bypass ListTools
        const toolDef = getToolByName(name);
        if (!toolDef || !hasScope(authorizedScopes, toolDef.scopes)) {
            return {
                content: [{
                    type: "text",
                    text: `Error: Tool "${name}" is not available. You may need to re-authenticate with additional scopes.`,
                }],
            };
        }

        if (missingKeysError) {
            return { isError: true, content: [{ type: "text", text: `Error: ${missingKeysError}` }] };
        }

        /**
         * Fill in-place the In-Reply-To / References a message needs to land in
         * `threadId`, when the caller gave no inReplyTo. Used by every tool that
         * writes a message into a thread, so a draft update keeps its threading.
         */
        async function resolveThreadingHeaders(validatedArgs: any): Promise<void> {
            if (validatedArgs.threadId && !validatedArgs.inReplyTo) {
                try {
                    const threadResponse = await gmail.users.threads.get({
                        userId: 'me',
                        id: validatedArgs.threadId,
                        format: 'metadata',
                        metadataHeaders: ['Message-ID'],
                    });

                    // threads.get also returns unsent drafts. A reply anchored to one
                    // has a parent nobody ever received, so leave them out.
                    const threadMessages = (threadResponse.data.messages || [])
                        .filter((msg) => !msg.labelIds?.includes('DRAFT'));
                    if (threadMessages.length > 0) {
                        // Order by internalDate, NOT by array position.
                        //
                        // The array Gmail returns is not reliably chronological, and the
                        // previous code took threadMessages[length - 1] as the reply
                        // parent. On a real thread that picked one of our OWN earlier
                        // sent messages, and a draft anchored to a non-tail parent lists
                        // in the Drafts panel but never renders inside the conversation.
                        // That is the recurring "I see it in drafts, I click it, the
                        // thread has no draft" symptom.
                        //
                        // Messages missing internalDate keep their original relative
                        // position, so this degrades to the old behaviour rather than
                        // shuffling anything unpredictably.
                        const ordered = threadMessages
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

                        const messageIdOf = (msg: any): string | undefined =>
                            (msg?.payload?.headers || []).find(
                                (h: any) => h.name?.toLowerCase() === 'message-id'
                            )?.value ?? undefined;

                        // References chain in chronological order
                        const allMessageIds: string[] = [];
                        for (const msg of ordered) {
                            const id = messageIdOf(msg);
                            if (id) {
                                allMessageIds.push(id);
                            }
                        }

                        // Newest message's Message-ID becomes In-Reply-To
                        const newestMessageId = messageIdOf(ordered[ordered.length - 1]);

                        if (newestMessageId) {
                            validatedArgs.inReplyTo = newestMessageId;
                        }
                        if (allMessageIds.length > 0) {
                            validatedArgs.references = allMessageIds.join(' ');
                        }
                    }
                } catch (threadError: any) {
                    console.warn(`Warning: Could not fetch thread ${validatedArgs.threadId} for header resolution: ${threadError.message}`);
                    // Continue without threading headers - degraded but not broken
                }
            }
        }

        async function handleEmailAction(action: "send" | "draft", validatedArgs: any) {
            let message: string;

            try {
                await resolveThreadingHeaders(validatedArgs);

                // Route attachment- or inline-image-bearing mail through the raw MIME builder
                if (needsRawBuilder(validatedArgs)) {
                    // Use Nodemailer to create properly formatted RFC822 message
                    message = await createEmailWithNodemailer(validatedArgs);
                    
                    if (action === "send") {
                        const encodedMessage = Buffer.from(message).toString('base64')
                            .replace(/\+/g, '-')
                            .replace(/\//g, '_')
                            .replace(/=+$/, '');

                        const result = await gmail.users.messages.send({
                            userId: 'me',
                            requestBody: {
                                raw: encodedMessage,
                                ...(validatedArgs.threadId && { threadId: validatedArgs.threadId })
                            }
                        });
                        
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `Email sent successfully with ID: ${result.data.id}`,
                                },
                            ],
                        };
                    } else {
                        // For drafts with attachments, use the raw message
                        const encodedMessage = Buffer.from(message).toString('base64')
                            .replace(/\+/g, '-')
                            .replace(/\//g, '_')
                            .replace(/=+$/, '');
                        
                        const messageRequest = {
                            raw: encodedMessage,
                            ...(validatedArgs.threadId && { threadId: validatedArgs.threadId })
                        };
                        
                        const response = await gmail.users.drafts.create({
                            userId: 'me',
                            requestBody: {
                                message: messageRequest,
                            },
                        });
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `Email draft created successfully with ID: ${response.data.id}`,
                                },
                            ],
                        };
                    }
                } else {
                    // For plain / simple-HTML mail with no attachments or inline images
                    message = createEmailMessage(validatedArgs);
                    
                    const encodedMessage = Buffer.from(message).toString('base64')
                        .replace(/\+/g, '-')
                        .replace(/\//g, '_')
                        .replace(/=+$/, '');

                    // Define the type for messageRequest
                    interface GmailMessageRequest {
                        raw: string;
                        threadId?: string;
                    }

                    const messageRequest: GmailMessageRequest = {
                        raw: encodedMessage,
                    };

                    // Add threadId if specified
                    if (validatedArgs.threadId) {
                        messageRequest.threadId = validatedArgs.threadId;
                    }

                    if (action === "send") {
                        const response = await gmail.users.messages.send({
                            userId: 'me',
                            requestBody: messageRequest,
                        });
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `Email sent successfully with ID: ${response.data.id}`,
                                },
                            ],
                        };
                    } else {
                        const response = await gmail.users.drafts.create({
                            userId: 'me',
                            requestBody: {
                                message: messageRequest,
                        },
                        });
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `Email draft created successfully with ID: ${response.data.id}`,
                                },
                            ],
                        };
                    }
                }
            } catch (error: any) {
                // Log attachment / inline-image errors for debugging
                if (needsRawBuilder(validatedArgs)) {
                    const nAtt = validatedArgs.attachments?.length || 0;
                    const nImg = validatedArgs.inlineImages?.length || 0;
                    console.error(`Failed to send email with ${nAtt} attachment(s) and ${nImg} inline image(s):`, error.message);
                }
                throw error;
            }
        }

        // Helper function to process operations in batches
        async function processBatches<T, U>(
            items: T[],
            batchSize: number,
            processFn: (batch: T[]) => Promise<U[]>
        ): Promise<{ successes: U[], failures: { item: T, error: Error }[] }> {
            const successes: U[] = [];
            const failures: { item: T, error: Error }[] = [];
            
            // Process in batches
            for (let i = 0; i < items.length; i += batchSize) {
                const batch = items.slice(i, i + batchSize);
                try {
                    const results = await processFn(batch);
                    successes.push(...results);
                } catch (error) {
                    // If batch fails, try individual items
                    for (const item of batch) {
                        try {
                            const result = await processFn([item]);
                            successes.push(...result);
                        } catch (itemError) {
                            failures.push({ item, error: itemError as Error });
                        }
                    }
                }
            }
            
            return { successes, failures };
        }

        try {
            switch (name) {
                case "send_email":
                case "draft_email": {
                    const validatedArgs = SendEmailSchema.parse(args);
                    const action = name === "send_email" ? "send" : "draft";
                    return await handleEmailAction(action, validatedArgs);
                }

                case "read_email": {
                    const validatedArgs = ReadEmailSchema.parse(args);
                    const response = await gmail.users.messages.get({
                        userId: 'me',
                        id: validatedArgs.messageId,
                        format: 'full',
                    });

                    const { subject, from, to, cc, bcc, date, rfcMessageId } = extractHeaders(response.data.payload);
                    const threadId = response.data.threadId || '';
                    const { text, html } = extractEmailContent(response.data.payload as GmailMessagePart || {});
                    const attachments = extractAttachments(response.data.payload as GmailMessagePart);

                    // Use plain text content if available, otherwise use HTML content
                    const body = text || html || '';
                    const contentTypeNote = !text && html ?
                        '[Note: This email is HTML-formatted. Plain text version not available.]\n\n' : '';

                    // Add attachment info to output if any are present
                    const attachmentInfo = attachments.length > 0 ?
                        `\n\nAttachments (${attachments.length}):\n` +
                        attachments.map(a => `- ${a.filename} (${a.mimeType}, ${Math.round(a.size/1024)} KB, ID: ${a.id})`).join('\n') : '';

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Thread ID: ${threadId}\nMessage-ID: ${rfcMessageId}\nSubject: ${subject}\nFrom: ${from}\nTo: ${to}${cc ? `\nCC: ${cc}` : ''}${bcc ? `\nBCC: ${bcc}` : ''}\nDate: ${date}\n\n${contentTypeNote}${body}${attachmentInfo}`,
                            },
                        ],
                    };
                }

                case "search_emails": {
                    const validatedArgs = SearchEmailsSchema.parse(args);
                    const response = await gmail.users.messages.list({
                        userId: 'me',
                        q: validatedArgs.query,
                        maxResults: validatedArgs.maxResults || 10,
                    });

                    const messages = response.data.messages || [];
                    const results = await Promise.all(
                        messages.map(async (msg) => {
                            const detail = await gmail.users.messages.get({
                                userId: 'me',
                                id: msg.id!,
                                format: 'metadata',
                                metadataHeaders: ['Subject', 'From', 'Date'],
                            });
                            const headers = detail.data.payload?.headers || [];
                            return {
                                id: msg.id,
                                subject: headers.find(h => h.name === 'Subject')?.value || '',
                                from: headers.find(h => h.name === 'From')?.value || '',
                                date: headers.find(h => h.name === 'Date')?.value || '',
                            };
                        })
                    );

                    return {
                        content: [
                            {
                                type: "text",
                                text: results.map(r =>
                                    `ID: ${r.id}\nSubject: ${r.subject}\nFrom: ${r.from}\nDate: ${r.date}\n`
                                ).join('\n'),
                            },
                        ],
                    };
                }

                case "download_email": {
                    const validatedArgs = DownloadEmailSchema.parse(args);
                    const { messageId, savePath, format } = validatedArgs;

                    try {
                        // Ensure save directory exists
                        if (!fs.existsSync(savePath)) {
                            fs.mkdirSync(savePath, { recursive: true });
                        }

                        // Always fetch full message for metadata (needed for attachments list)
                        const fullResponse = await gmail.users.messages.get({
                            userId: "me",
                            id: messageId,
                            format: "full",
                        });

                        const { subject, from, date } = extractHeaders(fullResponse.data.payload);
                        const attachments = extractAttachments(fullResponse.data.payload as GmailMessagePart);

                        let content: string;

                        if (format === "eml") {
                            // For EML format, fetch raw RFC822 message
                            const rawResponse = await gmail.users.messages.get({
                                userId: "me",
                                id: messageId,
                                format: "raw",
                            });
                            content = Buffer.from(rawResponse.data.raw || "", "base64url").toString("utf-8");
                        } else {
                            // Extract email content for json/txt/html
                            const emailContent = extractEmailContent(fullResponse.data.payload as GmailMessagePart || {});

                            if (format === "json") {
                                const jsonData = gmailMessageToJson(fullResponse.data, emailContent, attachments);
                                content = JSON.stringify(jsonData, null, 2);
                            } else if (format === "txt") {
                                content = emailToTxt(fullResponse.data, emailContent, attachments);
                            } else {
                                // html - just return the raw HTML content
                                content = emailToHtml(emailContent);
                            }
                        }

                        // Write file
                        const filename = `${messageId}.${format}`;
                        const fullPath = path.join(savePath, filename);
                        fs.writeFileSync(fullPath, content, "utf-8");
                        const stats = fs.statSync(fullPath);

                        // Return metadata with attachments
                        const result = {
                            status: "saved",
                            path: fullPath,
                            size: stats.size,
                            messageId,
                            subject,
                            from,
                            date,
                            attachments,
                        };

                        return {
                            content: [
                                {
                                    type: "text",
                                    text: JSON.stringify(result, null, 2),
                                },
                            ],
                        };
                    } catch (error: any) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `Failed to download email: ${error.message}`,
                                },
                            ],
                        };
                    }
                }

                // Updated implementation for the modify_email handler
                case "modify_email": {
                    const validatedArgs = ModifyEmailSchema.parse(args);
                    
                    // Prepare request body
                    const requestBody: any = {};
                    
                    if (validatedArgs.labelIds) {
                        requestBody.addLabelIds = validatedArgs.labelIds;
                    }
                    
                    if (validatedArgs.addLabelIds) {
                        requestBody.addLabelIds = validatedArgs.addLabelIds;
                    }
                    
                    if (validatedArgs.removeLabelIds) {
                        requestBody.removeLabelIds = validatedArgs.removeLabelIds;
                    }
                    
                    await gmail.users.messages.modify({
                        userId: 'me',
                        id: validatedArgs.messageId,
                        requestBody: requestBody,
                    });

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Email ${validatedArgs.messageId} labels updated successfully`,
                            },
                        ],
                    };
                }

                case "delete_email": {
                    const validatedArgs = DeleteEmailSchema.parse(args);
                    await gmail.users.messages.delete({
                        userId: 'me',
                        id: validatedArgs.messageId,
                    });

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Email ${validatedArgs.messageId} deleted successfully`,
                            },
                        ],
                    };
                }

                case "send_draft": {
                    const validatedArgs = SendDraftSchema.parse(args);
                    const response = await gmail.users.drafts.send({
                        userId: 'me',
                        requestBody: { id: validatedArgs.draftId },
                    });
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Draft ${validatedArgs.draftId} sent successfully as message ID: ${response.data.id}. The draft has been removed from Drafts.`,
                            },
                        ],
                    };
                }

                case "delete_draft": {
                    const validatedArgs = DeleteDraftSchema.parse(args);
                    await gmail.users.drafts.delete({
                        userId: 'me',
                        id: validatedArgs.draftId,
                    });
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Draft ${validatedArgs.draftId} deleted successfully.`,
                            },
                        ],
                    };
                }

                case "list_drafts": {
                    const validatedArgs = ListDraftsSchema.parse(args);
                    const draftsResponse = await gmail.users.drafts.list({
                        userId: 'me',
                        maxResults: validatedArgs.maxResults || 50,
                        q: validatedArgs.query,
                    });

                    const drafts = draftsResponse.data.drafts || [];

                    // drafts.list only returns draft id + message {id, threadId}; fetch
                    // metadata per draft so each entry is identifiable by subject/To/snippet.
                    const draftDetails = await Promise.all(
                        drafts.map(async (draft) => {
                            const detail = await gmail.users.drafts.get({
                                userId: 'me',
                                id: draft.id!,
                                format: 'metadata',
                            });

                            const message = detail.data.message;
                            const headers = message?.payload?.headers || [];

                            return {
                                draftId: draft.id || '',
                                messageId: message?.id || '',
                                threadId: message?.threadId || '',
                                subject: headers.find(h => h.name === 'Subject')?.value || '',
                                to: headers.find(h => h.name === 'To')?.value || '',
                                snippet: message?.snippet || '',
                            };
                        })
                    );

                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify({
                                    resultCount: draftDetails.length,
                                    drafts: draftDetails,
                                }, null, 2),
                            },
                        ],
                    };
                }

                case "update_draft": {
                    const validatedArgs = UpdateDraftSchema.parse(args);
                    const { draftId, ...messageArgs } = validatedArgs;

                    await resolveThreadingHeaders(messageArgs);

                    // Build the new MIME message using the same helpers as draft_email/send_email
                    let message: string;
                    if (needsRawBuilder(messageArgs)) {
                        message = await createEmailWithNodemailer(messageArgs);
                    } else {
                        message = createEmailMessage(messageArgs);
                    }

                    const encodedMessage = Buffer.from(message).toString('base64')
                        .replace(/\+/g, '-')
                        .replace(/\//g, '_')
                        .replace(/=+$/, '');

                    const messageRequest: any = { raw: encodedMessage };
                    if (messageArgs.threadId) messageRequest.threadId = messageArgs.threadId;

                    const response = await gmail.users.drafts.update({
                        userId: 'me',
                        id: draftId,
                        requestBody: { message: messageRequest },
                    });

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Draft ${draftId} updated successfully (draft ID unchanged, content replaced).`,
                            },
                        ],
                    };
                }

                case "list_email_labels": {
                    const labelResults = await listLabels(gmail);
                    const systemLabels = labelResults.system;
                    const userLabels = labelResults.user;

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Found ${labelResults.count.total} labels (${labelResults.count.system} system, ${labelResults.count.user} user):\n\n` +
                                    "System Labels:\n" +
                                    systemLabels.map((l: GmailLabel) => `ID: ${l.id}\nName: ${l.name}\n`).join('\n') +
                                    "\nUser Labels:\n" +
                                    userLabels.map((l: GmailLabel) => `ID: ${l.id}\nName: ${l.name}\n`).join('\n')
                            },
                        ],
                    };
                }

                case "batch_modify_emails": {
                    const validatedArgs = BatchModifyEmailsSchema.parse(args);
                    const messageIds = validatedArgs.messageIds;
                    const batchSize = validatedArgs.batchSize || 50;
                    
                    // Prepare request body
                    const requestBody: any = {};
                    
                    if (validatedArgs.addLabelIds) {
                        requestBody.addLabelIds = validatedArgs.addLabelIds;
                    }
                    
                    if (validatedArgs.removeLabelIds) {
                        requestBody.removeLabelIds = validatedArgs.removeLabelIds;
                    }

                    // Process messages in batches
                    const { successes, failures } = await processBatches(
                        messageIds,
                        batchSize,
                        async (batch) => {
                            const results = await Promise.all(
                                batch.map(async (messageId) => {
                                    const result = await gmail.users.messages.modify({
                                        userId: 'me',
                                        id: messageId,
                                        requestBody: requestBody,
                                    });
                                    return { messageId, success: true };
                                })
                            );
                            return results;
                        }
                    );

                    // Generate summary of the operation
                    const successCount = successes.length;
                    const failureCount = failures.length;
                    
                    let resultText = `Batch label modification complete.\n`;
                    resultText += `Successfully processed: ${successCount} messages\n`;
                    
                    if (failureCount > 0) {
                        resultText += `Failed to process: ${failureCount} messages\n\n`;
                        resultText += `Failed message IDs:\n`;
                        resultText += failures.map(f => `- ${(f.item as string).substring(0, 16)}... (${f.error.message})`).join('\n');
                    }

                    return {
                        content: [
                            {
                                type: "text",
                                text: resultText,
                            },
                        ],
                    };
                }

                case "report_phishing": {
                    const validatedArgs = ReportPhishingSchema.parse(args);

                    await gmail.users.messages.modify({
                        userId: 'me',
                        id: validatedArgs.messageId,
                        requestBody: {
                            addLabelIds: ['SPAM'],
                        },
                    });

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Email ${validatedArgs.messageId} was updated with the SPAM label as the closest public Gmail API approximation of reporting phishing. Note: the Gmail API does not expose the full native Report phishing workflow.`,
                            },
                        ],
                    };
                }

                case "batch_report_phishing": {
                    const validatedArgs = BatchReportPhishingSchema.parse(args);
                    const messageIds = validatedArgs.messageIds;
                    const batchSize = validatedArgs.batchSize || 50;

                    const { successes, failures } = await processBatches(
                        messageIds,
                        batchSize,
                        async (batch) => {
                            await gmail.users.messages.batchModify({
                                userId: 'me',
                                requestBody: {
                                    ids: batch,
                                    addLabelIds: ['SPAM'],
                                },
                            });

                            return batch.map((messageId) => ({ messageId, success: true }));
                        }
                    );

                    const successCount = successes.length;
                    const failureCount = failures.length;

                    let resultText = `Batch phishing report complete.\n`;
                    resultText += `Successfully processed: ${successCount} messages\n`;
                    resultText += `Behavior: each message was updated with the SPAM label as the closest public Gmail API approximation of reporting phishing.\n`;
                    resultText += `Limitation: the Gmail API does not expose the full native Report phishing workflow.\n`;

                    if (failureCount > 0) {
                        resultText += `Failed to process: ${failureCount} messages\n\n`;
                        resultText += `Failed message IDs:\n`;
                        resultText += failures.map(f => `- ${(f.item as string).substring(0, 16)}... (${f.error.message})`).join('\n');
                    }

                    return {
                        content: [
                            {
                                type: "text",
                                text: resultText,
                            },
                        ],
                    };
                }

                case "batch_delete_emails": {
                    const validatedArgs = BatchDeleteEmailsSchema.parse(args);
                    const messageIds = validatedArgs.messageIds;
                    const batchSize = validatedArgs.batchSize || 50;

                    // Process messages in batches
                    const { successes, failures } = await processBatches(
                        messageIds,
                        batchSize,
                        async (batch) => {
                            const results = await Promise.all(
                                batch.map(async (messageId) => {
                                    await gmail.users.messages.delete({
                                        userId: 'me',
                                        id: messageId,
                                    });
                                    return { messageId, success: true };
                                })
                            );
                            return results;
                        }
                    );

                    // Generate summary of the operation
                    const successCount = successes.length;
                    const failureCount = failures.length;
                    
                    let resultText = `Batch delete operation complete.\n`;
                    resultText += `Successfully deleted: ${successCount} messages\n`;
                    
                    if (failureCount > 0) {
                        resultText += `Failed to delete: ${failureCount} messages\n\n`;
                        resultText += `Failed message IDs:\n`;
                        resultText += failures.map(f => `- ${(f.item as string).substring(0, 16)}... (${f.error.message})`).join('\n');
                    }

                    return {
                        content: [
                            {
                                type: "text",
                                text: resultText,
                            },
                        ],
                    };
                }

                // New label management handlers
                case "create_label": {
                    const validatedArgs = CreateLabelSchema.parse(args);
                    const result = await createLabel(gmail, validatedArgs.name, {
                        messageListVisibility: validatedArgs.messageListVisibility,
                        labelListVisibility: validatedArgs.labelListVisibility,
                    });

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Label created successfully:\nID: ${result.id}\nName: ${result.name}\nType: ${result.type}`,
                            },
                        ],
                    };
                }

                case "update_label": {
                    const validatedArgs = UpdateLabelSchema.parse(args);
                    
                    // Prepare request body with only the fields that were provided
                    const updates: any = {};
                    if (validatedArgs.name) updates.name = validatedArgs.name;
                    if (validatedArgs.messageListVisibility) updates.messageListVisibility = validatedArgs.messageListVisibility;
                    if (validatedArgs.labelListVisibility) updates.labelListVisibility = validatedArgs.labelListVisibility;
                    
                    const result = await updateLabel(gmail, validatedArgs.id, updates);

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Label updated successfully:\nID: ${result.id}\nName: ${result.name}\nType: ${result.type}`,
                            },
                        ],
                    };
                }

                case "delete_label": {
                    const validatedArgs = DeleteLabelSchema.parse(args);
                    const result = await deleteLabel(gmail, validatedArgs.id);

                    return {
                        content: [
                            {
                                type: "text",
                                text: result.message,
                            },
                        ],
                    };
                }

                case "get_or_create_label": {
                    const validatedArgs = GetOrCreateLabelSchema.parse(args);
                    const result = await getOrCreateLabel(gmail, validatedArgs.name, {
                        messageListVisibility: validatedArgs.messageListVisibility,
                        labelListVisibility: validatedArgs.labelListVisibility,
                    });

                    const action = result.type === 'user' && result.name === validatedArgs.name ? 'found existing' : 'created new';
                    
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Successfully ${action} label:\nID: ${result.id}\nName: ${result.name}\nType: ${result.type}`,
                            },
                        ],
                    };
                }


                // Filter management handlers
                case "create_filter": {
                    const validatedArgs = CreateFilterSchema.parse(args);
                    const result = await createFilter(gmail, validatedArgs.criteria, validatedArgs.action);

                    // Format criteria for display
                    const criteriaText = Object.entries(validatedArgs.criteria)
                        .filter(([_, value]) => value !== undefined)
                        .map(([key, value]) => `${key}: ${value}`)
                        .join(', ');

                    // Format actions for display
                    const actionText = Object.entries(validatedArgs.action)
                        .filter(([_, value]) => value !== undefined && (Array.isArray(value) ? value.length > 0 : true))
                        .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
                        .join(', ');

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Filter created successfully:\nID: ${result.id}\nCriteria: ${criteriaText}\nActions: ${actionText}`,
                            },
                        ],
                    };
                }

                case "list_filters": {
                    const result = await listFilters(gmail);
                    const filters = result.filters;

                    if (filters.length === 0) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: "No filters found.",
                                },
                            ],
                        };
                    }

                    const filtersText = filters.map((filter: any) => {
                        const criteriaEntries = Object.entries(filter.criteria || {})
                            .filter(([_, value]) => value !== undefined)
                            .map(([key, value]) => `${key}: ${value}`)
                            .join(', ');
                        
                        const actionEntries = Object.entries(filter.action || {})
                            .filter(([_, value]) => value !== undefined && (Array.isArray(value) ? value.length > 0 : true))
                            .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
                            .join(', ');

                        return `ID: ${filter.id}\nCriteria: ${criteriaEntries}\nActions: ${actionEntries}\n`;
                    }).join('\n');

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Found ${result.count} filters:\n\n${filtersText}`,
                            },
                        ],
                    };
                }

                case "get_filter": {
                    const validatedArgs = GetFilterSchema.parse(args);
                    const result = await getFilter(gmail, validatedArgs.filterId);

                    const criteriaText = Object.entries(result.criteria || {})
                        .filter(([_, value]) => value !== undefined)
                        .map(([key, value]) => `${key}: ${value}`)
                        .join(', ');
                    
                    const actionText = Object.entries(result.action || {})
                        .filter(([_, value]) => value !== undefined && (Array.isArray(value) ? value.length > 0 : true))
                        .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
                        .join(', ');

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Filter details:\nID: ${result.id}\nCriteria: ${criteriaText}\nActions: ${actionText}`,
                            },
                        ],
                    };
                }

                case "delete_filter": {
                    const validatedArgs = DeleteFilterSchema.parse(args);
                    const result = await deleteFilter(gmail, validatedArgs.filterId);

                    return {
                        content: [
                            {
                                type: "text",
                                text: result.message,
                            },
                        ],
                    };
                }

                case "create_filter_from_template": {
                    const validatedArgs = CreateFilterFromTemplateSchema.parse(args);
                    const template = validatedArgs.template;
                    const params = validatedArgs.parameters;

                    let filterConfig;
                    
                    switch (template) {
                        case 'fromSender':
                            if (!params.senderEmail) throw new Error("senderEmail is required for fromSender template");
                            filterConfig = filterTemplates.fromSender(params.senderEmail, params.labelIds, params.archive);
                            break;
                        case 'withSubject':
                            if (!params.subjectText) throw new Error("subjectText is required for withSubject template");
                            filterConfig = filterTemplates.withSubject(params.subjectText, params.labelIds, params.markAsRead);
                            break;
                        case 'withAttachments':
                            filterConfig = filterTemplates.withAttachments(params.labelIds);
                            break;
                        case 'largeEmails':
                            if (!params.sizeInBytes) throw new Error("sizeInBytes is required for largeEmails template");
                            filterConfig = filterTemplates.largeEmails(params.sizeInBytes, params.labelIds);
                            break;
                        case 'containingText':
                            if (!params.searchText) throw new Error("searchText is required for containingText template");
                            filterConfig = filterTemplates.containingText(params.searchText, params.labelIds, params.markImportant);
                            break;
                        case 'mailingList':
                            if (!params.listIdentifier) throw new Error("listIdentifier is required for mailingList template");
                            filterConfig = filterTemplates.mailingList(params.listIdentifier, params.labelIds, params.archive);
                            break;
                        default:
                            throw new Error(`Unknown template: ${template}`);
                    }

                    const result = await createFilter(gmail, filterConfig.criteria, filterConfig.action);

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Filter created from template '${template}':\nID: ${result.id}\nTemplate used: ${template}`,
                            },
                        ],
                    };
                }
                case "download_attachment": {
                    const validatedArgs = DownloadAttachmentSchema.parse(args);

                    try {
                        const messageResponse = await gmail.users.messages.get({
                            userId: 'me',
                            id: validatedArgs.messageId,
                            format: 'full',
                        });
                        const attachments = extractAttachments((messageResponse.data.payload || {}) as GmailMessagePart);
                        const resolved = resolveAttachment(attachments, validatedArgs.attachmentId);
                        // Unmatched may still be a valid id from an earlier read, so let Gmail decide.
                        const attachmentId = resolved?.id ?? validatedArgs.attachmentId;

                        // Get the attachment data from Gmail API
                        const attachmentResponse = await gmail.users.messages.attachments.get({
                            userId: 'me',
                            messageId: validatedArgs.messageId,
                            id: attachmentId,
                        }).catch((error: any) => {
                            if (resolved) throw error;
                            throw new Error(`${error.message}. No attachment matches "${validatedArgs.attachmentId}" by filename or position. Available attachments: ${listAttachments(attachments)}`);
                        });

                        if (!attachmentResponse.data.data) {
                            throw new Error('No attachment data received');
                        }

                        // Decode the base64 data
                        const data = attachmentResponse.data.data;
                        const buffer = Buffer.from(data, 'base64url');

                        // Determine save path and filename
                        const savePath = validatedArgs.savePath || process.cwd();
                        let filename = validatedArgs.filename;

                        if (!filename) {
                            // An id from an earlier read may differ from the ids in this fetch, so
                            // resolve by id, then by size, then sole attachment (see attachment-filename.ts).
                            filename = resolveAttachmentFilename(messageResponse.data.payload, attachmentId, buffer.length)
                                || fallbackAttachmentName(attachmentId);
                        }

                        // Sanitize filename to prevent path traversal
                        filename = sanitizeFilename(filename);

                        // Ensure save directory exists
                        if (!fs.existsSync(savePath)) {
                            fs.mkdirSync(savePath, { recursive: true });
                        }

                        // Resolve and validate final path stays within savePath
                        const resolvedSavePath = path.resolve(savePath);
                        const fullPath = path.resolve(resolvedSavePath, filename);
                        if (!fullPath.startsWith(resolvedSavePath + path.sep) && fullPath !== resolvedSavePath) {
                            throw new Error('Invalid filename: path traversal detected');
                        }
                        fs.writeFileSync(fullPath, buffer);

                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `Attachment downloaded successfully:\nFile: ${filename}\nSize: ${buffer.length} bytes\nSaved to: ${fullPath}`,
                                },
                            ],
                        };
                    } catch (error: any) {
                        return {
                            content: [
                                {
                                    type: "text",
                                    text: `Failed to download attachment: ${error.message}`,
                                },
                            ],
                        };
                    }
                }

                case "get_thread": {
                    const validatedArgs = GetThreadSchema.parse(args);
                    const threadResponse = await gmail.users.threads.get({
                        userId: 'me',
                        id: validatedArgs.threadId,
                        format: validatedArgs.format || 'full',
                    });

                    const threadMessages = threadResponse.data.messages || [];

                    // Process each message in the thread (already chronological from API)
                    const messagesOutput = threadMessages.map((msg) => {
                        const headers = msg.payload?.headers || [];
                        const subject = headers.find(h => h.name?.toLowerCase() === 'subject')?.value || '';
                        const from = headers.find(h => h.name?.toLowerCase() === 'from')?.value || '';
                        const to = headers.find(h => h.name?.toLowerCase() === 'to')?.value || '';
                        const cc = headers.find(h => h.name?.toLowerCase() === 'cc')?.value || '';
                        const bcc = headers.find(h => h.name?.toLowerCase() === 'bcc')?.value || '';
                        const date = headers.find(h => h.name?.toLowerCase() === 'date')?.value || '';

                        // Extract body content
                        let body = '';
                        if (validatedArgs.format !== 'minimal') {
                            const { text, html } = extractEmailContent(msg.payload as GmailMessagePart || {});
                            body = text || html || '';
                        }

                        // Extract attachment metadata
                        const attachments: EmailAttachment[] = [];
                        const processAttachmentParts = (part: GmailMessagePart) => {
                            if (part.body && part.body.attachmentId) {
                                const filename = part.filename || `attachment-${part.body.attachmentId}`;
                                attachments.push({
                                    id: part.body.attachmentId,
                                    filename: filename,
                                    mimeType: part.mimeType || 'application/octet-stream',
                                    size: part.body.size || 0,
                                });
                            }
                            if (part.parts) {
                                part.parts.forEach((subpart: GmailMessagePart) => processAttachmentParts(subpart));
                            }
                        };
                        if (msg.payload) {
                            processAttachmentParts(msg.payload as GmailMessagePart);
                        }

                        return {
                            messageId: msg.id || '',
                            threadId: msg.threadId || '',
                            from,
                            to,
                            cc,
                            bcc,
                            subject,
                            date,
                            body,
                            labelIds: msg.labelIds || [],
                            attachments: attachments.map(a => ({
                                filename: a.filename,
                                mimeType: a.mimeType,
                                size: a.size,
                            })),
                        };
                    });

                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify({
                                    threadId: validatedArgs.threadId,
                                    messageCount: messagesOutput.length,
                                    messages: messagesOutput,
                                }, null, 2),
                            },
                        ],
                    };
                }

                case "list_inbox_threads": {
                    const validatedArgs = ListInboxThreadsSchema.parse(args);
                    // Resolve thread IDs via messages.list: users.threads.list with a
                    // query silently drops threads that contain messages sent by the
                    // user (e.g. any thread you replied to), so we search messages
                    // instead and group them by thread.
                    const threadIds = await resolveThreadIdsFromQuery(
                        gmail,
                        validatedArgs.query || 'in:inbox',
                        validatedArgs.maxResults || 50,
                    );

                    const threads = threadIds.map(id => ({ id, snippet: '', historyId: '' }));

                    // Fetch metadata for each thread to get message count and latest message info
                    const threadDetails = await Promise.all(
                        threads.map(async (thread) => {
                            const detail = await gmail.users.threads.get({
                                userId: 'me',
                                id: thread.id!,
                                format: 'metadata',
                                metadataHeaders: ['Subject', 'From', 'Date'],
                            });

                            const messages = detail.data.messages || [];
                            const latestMessage = messages[messages.length - 1];
                            const latestHeaders = latestMessage?.payload?.headers || [];

                            return {
                                threadId: thread.id || '',
                                snippet: detail.data.snippet || '',
                                historyId: detail.data.historyId || '',
                                messageCount: messages.length,
                                latestMessage: {
                                    from: latestHeaders.find(h => h.name === 'From')?.value || '',
                                    subject: latestHeaders.find(h => h.name === 'Subject')?.value || '',
                                    date: latestHeaders.find(h => h.name === 'Date')?.value || '',
                                },
                            };
                        })
                    );

                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify({
                                    resultCount: threadDetails.length,
                                    threads: threadDetails,
                                }, null, 2),
                            },
                        ],
                    };
                }

                case "get_inbox_with_threads": {
                    const validatedArgs = GetInboxWithThreadsSchema.parse(args);
                    // Same threads.list quirk as list_inbox_threads: resolve via messages.list.
                    const threadIds = await resolveThreadIdsFromQuery(
                        gmail,
                        validatedArgs.query || 'in:inbox',
                        validatedArgs.maxResults || 50,
                    );

                    const threads = threadIds.map(id => ({ id, snippet: '', historyId: '' }));

                    if (!validatedArgs.expandThreads) {
                        // Return basic thread list without expansion (same as list_inbox_threads)
                        const threadSummaries = await Promise.all(
                            threads.map(async (thread) => {
                                const detail = await gmail.users.threads.get({
                                    userId: 'me',
                                    id: thread.id!,
                                    format: 'metadata',
                                    metadataHeaders: ['Subject', 'From', 'Date'],
                                });

                                const messages = detail.data.messages || [];
                                const latestMessage = messages[messages.length - 1];
                                const latestHeaders = latestMessage?.payload?.headers || [];

                                return {
                                    threadId: thread.id || '',
                                    snippet: detail.data.snippet || '',
                                    historyId: detail.data.historyId || '',
                                    messageCount: messages.length,
                                    latestMessage: {
                                        from: latestHeaders.find(h => h.name === 'From')?.value || '',
                                        subject: latestHeaders.find(h => h.name === 'Subject')?.value || '',
                                        date: latestHeaders.find(h => h.name === 'Date')?.value || '',
                                    },
                                };
                            })
                        );

                        return {
                            content: [
                                {
                                    type: "text",
                                    text: JSON.stringify({
                                        resultCount: threadSummaries.length,
                                        threads: threadSummaries,
                                    }, null, 2),
                                },
                            ],
                        };
                    }

                    // Expand each thread with full message content (parallel fetch)
                    const expandedThreads = await Promise.all(
                        threads.map(async (thread) => {
                            const threadDetail = await gmail.users.threads.get({
                                userId: 'me',
                                id: thread.id!,
                                format: 'full',
                            });

                            const threadMessages = threadDetail.data.messages || [];

                            const messages = threadMessages.map((msg) => {
                                const headers = msg.payload?.headers || [];
                                const subject = headers.find(h => h.name?.toLowerCase() === 'subject')?.value || '';
                                const from = headers.find(h => h.name?.toLowerCase() === 'from')?.value || '';
                                const to = headers.find(h => h.name?.toLowerCase() === 'to')?.value || '';
                                const cc = headers.find(h => h.name?.toLowerCase() === 'cc')?.value || '';
                                const bcc = headers.find(h => h.name?.toLowerCase() === 'bcc')?.value || '';
                                const date = headers.find(h => h.name?.toLowerCase() === 'date')?.value || '';

                                const { text, html } = extractEmailContent(msg.payload as GmailMessagePart || {});
                                const body = text || html || '';

                                // Extract attachment metadata
                                const attachments: EmailAttachment[] = [];
                                const processAttachmentParts = (part: GmailMessagePart) => {
                                    if (part.body && part.body.attachmentId) {
                                        const filename = part.filename || `attachment-${part.body.attachmentId}`;
                                        attachments.push({
                                            id: part.body.attachmentId,
                                            filename: filename,
                                            mimeType: part.mimeType || 'application/octet-stream',
                                            size: part.body.size || 0,
                                        });
                                    }
                                    if (part.parts) {
                                        part.parts.forEach((subpart: GmailMessagePart) => processAttachmentParts(subpart));
                                    }
                                };
                                if (msg.payload) {
                                    processAttachmentParts(msg.payload as GmailMessagePart);
                                }

                                return {
                                    messageId: msg.id || '',
                                    threadId: msg.threadId || '',
                                    from,
                                    to,
                                    cc,
                                    bcc,
                                    subject,
                                    date,
                                    body,
                                    labelIds: msg.labelIds || [],
                                    attachments: attachments.map(a => ({
                                        filename: a.filename,
                                        mimeType: a.mimeType,
                                        size: a.size,
                                    })),
                                };
                            });

                            return {
                                threadId: thread.id || '',
                                messageCount: messages.length,
                                messages,
                            };
                        })
                    );

                    return {
                        content: [
                            {
                                type: "text",
                                text: JSON.stringify({
                                    resultCount: expandedThreads.length,
                                    threads: expandedThreads,
                                }, null, 2),
                            },
                        ],
                    };
                }

                case "reply_all": {
                    const validatedArgs = ReplyAllSchema.parse(args);

                    // Fetch the original email to get headers
                    const originalEmail = await gmail.users.messages.get({
                        userId: 'me',
                        id: validatedArgs.messageId,
                        format: 'full',
                    });

                    const headers = originalEmail.data.payload?.headers || [];
                    const threadId = originalEmail.data.threadId || '';

                    // Extract relevant headers
                    const originalFrom = headers.find(h => h.name?.toLowerCase() === 'from')?.value || '';
                    const originalTo = headers.find(h => h.name?.toLowerCase() === 'to')?.value || '';
                    const originalCc = headers.find(h => h.name?.toLowerCase() === 'cc')?.value || '';
                    const originalSubject = headers.find(h => h.name?.toLowerCase() === 'subject')?.value || '';
                    const originalMessageId = headers.find(h => h.name?.toLowerCase() === 'message-id')?.value || '';
                    const originalReferences = headers.find(h => h.name?.toLowerCase() === 'references')?.value || '';

                    // Get authenticated user's email to exclude from recipients
                    const profile = await gmail.users.getProfile({ userId: 'me' });
                    const myEmail = profile.data.emailAddress?.toLowerCase() || '';

                    // Build recipient list using helper functions
                    const { to: replyTo, cc: replyCc } = buildReplyAllRecipients(
                        originalFrom,
                        originalTo,
                        originalCc,
                        myEmail
                    );

                    if (replyTo.length === 0) {
                        throw new Error('Could not determine recipient for reply');
                    }

                    // Build subject with "Re:" prefix if not already present
                    const replySubject = addRePrefix(originalSubject);

                    // Build References header (original References + original Message-ID)
                    const references = buildReferencesHeader(originalReferences, originalMessageId);

                    // Prepare the email arguments for handleEmailAction
                    const emailArgs = {
                        to: replyTo,
                        cc: replyCc.length > 0 ? replyCc : undefined,
                        subject: replySubject,
                        body: validatedArgs.body,
                        htmlBody: validatedArgs.htmlBody,
                        mimeType: validatedArgs.mimeType,
                        threadId: threadId,
                        inReplyTo: originalMessageId,
                        attachments: validatedArgs.attachments,
                        inlineImages: validatedArgs.inlineImages,
                    };

                    // Use the existing handleEmailAction to send the reply
                    const result = await handleEmailAction("send", emailArgs);

                    // Enhance the response with reply-all specific info
                    return {
                        content: [
                            {
                                type: "text",
                                text: `Reply-all sent successfully!\nTo: ${replyTo.join(', ')}${replyCc.length > 0 ? `\nCC: ${replyCc.join(', ')}` : ''}\nSubject: ${replySubject}\nThread ID: ${threadId}`,
                            },
                        ],
                    };
                }

                case "forward_email": {
                    const validatedArgs = ForwardEmailSchema.parse(args);

                    // Fetch the original email: headers, bodies, and the MIME
                    // tree needed to locate attachment parts.
                    const originalEmail = await gmail.users.messages.get({
                        userId: 'me',
                        id: validatedArgs.messageId,
                        format: 'full',
                    });

                    const payload = originalEmail.data.payload;
                    const { subject, from, to, cc, date } = extractHeaders(payload);
                    const { text: originalText, html: originalHtml } = extractEmailContent(
                        payload as GmailMessagePart || {}
                    );

                    const headerFields = { from, date, subject, to, cc: cc || undefined };

                    // Carry attachments and inline images over unless opted out.
                    const rawAttachments: Array<Record<string, unknown>> = [];
                    if (validatedArgs.includeAttachments) {
                        const refs = collectForwardAttachments(payload);
                        assertForwardAttachmentsWithinLimit(refs);

                        for (const ref of refs) {
                            const attachment = await gmail.users.messages.attachments.get({
                                userId: 'me',
                                messageId: validatedArgs.messageId,
                                id: ref.attachmentId,
                            });

                            const data = attachment.data.data;
                            if (!data) continue;

                            rawAttachments.push({
                                filename: ref.filename,
                                // Gmail returns base64url; nodemailer expects standard base64.
                                content: data.replace(/-/g, '+').replace(/_/g, '/'),
                                contentType: ref.mimeType,
                                ...(ref.cid ? { cid: ref.cid } : {}),
                            });
                        }
                    }

                    // Mirror whatever the original message had: an HTML original
                    // is forwarded as HTML so its formatting and any inline
                    // images survive, otherwise plain text.
                    const hasHtml = Boolean(originalHtml);
                    const emailArgs = {
                        to: validatedArgs.to,
                        cc: validatedArgs.cc,
                        bcc: validatedArgs.bcc,
                        from: validatedArgs.from,
                        subject: addFwdPrefix(subject),
                        body: buildForwardedTextBody(headerFields, originalText, validatedArgs.body),
                        htmlBody: hasHtml
                            ? buildForwardedHtmlBody(headerFields, originalHtml, validatedArgs.htmlBody)
                            : undefined,
                        mimeType: hasHtml ? 'multipart/alternative' : 'text/plain',
                        rawAttachments,
                        // Deliberately no threadId / inReplyTo: a forward starts a
                        // new conversation with the new recipients rather than
                        // appending to the original thread.
                    };

                    await handleEmailAction("send", emailArgs);

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Email forwarded successfully!\nTo: ${validatedArgs.to.join(', ')}${validatedArgs.cc?.length ? `\nCC: ${validatedArgs.cc.join(', ')}` : ''}\nSubject: ${addFwdPrefix(subject)}\nAttachments carried over: ${rawAttachments.length}`,
                            },
                        ],
                    };
                }

                case "modify_thread": {
                    const validatedArgs = ModifyThreadSchema.parse(args);

                    // Prepare request body for threads.modify
                    const modifyRequestBody: any = {};

                    if (validatedArgs.addLabelIds) {
                        modifyRequestBody.addLabelIds = validatedArgs.addLabelIds;
                    }

                    if (validatedArgs.removeLabelIds) {
                        modifyRequestBody.removeLabelIds = validatedArgs.removeLabelIds;
                    }

                    await gmail.users.threads.modify({
                        userId: 'me',
                        id: validatedArgs.threadId,
                        requestBody: modifyRequestBody,
                    });

                    return {
                        content: [
                            {
                                type: "text",
                                text: `Thread ${validatedArgs.threadId} labels updated successfully (all messages in thread modified)`,
                            },
                        ],
                    };
                }

                default:
                    throw new Error(`Unknown tool: ${name}`);
            }
        } catch (error: any) {
            return {
                content: [
                    {
                        type: "text",
                        text: `Error: ${error.message}`,
                    },
                ],
            };
        }
    });

    const transport = new StdioServerTransport();
    server.connect(transport);
}

main().catch((error) => {
    console.error('Server error:', error);
    process.exit(1);
});
