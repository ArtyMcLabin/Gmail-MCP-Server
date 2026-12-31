/**
 * Email export utilities for converting Gmail messages to various formats
 */

import emailAddresses from "email-addresses";

// Types
export interface ParsedAddress {
    name: string;
    email: string;
}

export interface EmailAttachment {
    id: string;
    filename: string;
    mimeType: string;
    size: number;
}

export interface EmailJson {
    messageId: string;
    threadId: string;
    subject: string;
    from: ParsedAddress;
    to: ParsedAddress[];
    cc: ParsedAddress[];
    bcc: ParsedAddress[];
    date: string;
    labels: string[];
    snippet: string;
    body: {
        plain: string;
        html: string;
    };
    attachments: EmailAttachment[];
    headers: Record<string, string>;
}

/**
 * Parse email address string into name and email components
 * Uses RFC 5322 compliant parser (email-addresses package)
 */
export function parseEmailAddress(address: string): ParsedAddress {
    if (!address) return { name: "", email: "" };

    const parsed = emailAddresses.parseOneAddress(address);
    if (parsed && parsed.type === "mailbox") {
        return {
            name: parsed.name || "",
            email: parsed.address || "",
        };
    }
    return { name: "", email: address.trim() };
}

/**
 * Parse comma-separated list of email addresses
 * Uses RFC 5322 compliant parser (email-addresses package)
 */
export function parseEmailAddresses(addresses: string | undefined): ParsedAddress[] {
    if (!addresses) return [];

    const parsed = emailAddresses.parseAddressList(addresses);
    if (!parsed) return [];

    return parsed
        .filter((entry): entry is emailAddresses.ParsedMailbox => entry.type === "mailbox")
        .map((entry) => ({
            name: entry.name || "",
            email: entry.address || "",
        }));
}

/**
 * Convert Gmail API message to structured JSON
 */
export function gmailMessageToJson(
    message: any,
    emailContent: { text: string; html: string },
    attachments: EmailAttachment[]
): EmailJson {
    const headers = message.payload?.headers || [];
    const getHeader = (name: string) =>
        headers.find((h: any) => h.name?.toLowerCase() === name.toLowerCase())?.value || "";

    const dateStr = getHeader("date");
    let isoDate = "";
    try {
        isoDate = new Date(dateStr).toISOString();
    } catch {
        isoDate = dateStr; // Keep original if parsing fails
    }

    return {
        messageId: message.id,
        threadId: message.threadId,
        subject: getHeader("subject"),
        from: parseEmailAddress(getHeader("from")),
        to: parseEmailAddresses(getHeader("to")),
        cc: parseEmailAddresses(getHeader("cc")),
        bcc: parseEmailAddresses(getHeader("bcc")),
        date: isoDate,
        labels: message.labelIds || [],
        snippet: message.snippet || "",
        body: {
            plain: emailContent.text,
            html: emailContent.html,
        },
        attachments,
        headers: {
            "Message-ID": getHeader("message-id"),
            "In-Reply-To": getHeader("in-reply-to"),
            References: getHeader("references"),
        },
    };
}

/**
 * Format address for display
 */
function formatAddress(a: ParsedAddress): string {
    return a.name ? `${a.name} <${a.email}>` : a.email;
}

/**
 * Format list of addresses for display
 */
function formatAddresses(addrs: ParsedAddress[]): string {
    return addrs.map(formatAddress).join(", ");
}

/**
 * Convert email to plain text format
 */
export function emailToTxt(
    message: any,
    emailContent: { text: string; html: string },
    attachments: EmailAttachment[]
): string {
    const headers = message.payload?.headers || [];
    const getHeader = (name: string) =>
        headers.find((h: any) => h.name?.toLowerCase() === name.toLowerCase())?.value || "";

    const from = getHeader("from");
    const to = getHeader("to");
    const cc = getHeader("cc");
    const subject = getHeader("subject");
    const date = getHeader("date");

    const lines = [`From: ${from}`, `To: ${to}`];

    if (cc) {
        lines.push(`CC: ${cc}`);
    }

    lines.push(`Subject: ${subject}`);
    lines.push(`Date: ${date}`);
    lines.push("");
    lines.push(emailContent.text || "[No plain text content]");

    if (attachments.length > 0) {
        lines.push("");
        lines.push("---");
        lines.push(`Attachments: ${attachments.map((a) => a.filename).join(", ")}`);
    }

    return lines.join("\n");
}

/**
 * Extract HTML content from email, or throw if none exists
 */
export function emailToHtml(emailContent: { text: string; html: string }): string {
    if (!emailContent.html) {
        throw new Error("This email has no HTML content");
    }
    return emailContent.html;
}

/** Numbered attachment list for error messages, in the order read_email shows them. */
export function listAttachments(attachments: EmailAttachment[]): string {
    return attachments
        .map((a, i) => `${i + 1}: ${a.filename === `attachment-${a.id}` ? `(unnamed ${a.mimeType})` : a.filename}`)
        .join(", ") || "none";
}

/**
 * Find the attachment a caller means by an id, a filename (case-insensitive
 * unless two names differ only in case), or a 1-based position in the message.
 *
 * Returns undefined when nothing matches. That does not make the reference
 * wrong: Gmail issues new attachment ids on every fetch, so an id from an
 * earlier read_email is valid without being in this list.
 *
 * Throws when a filename or number fits several attachments.
 */
export function resolveAttachment(attachments: EmailAttachment[], ref: string): EmailAttachment | undefined {
    const byId = attachments.find((a) => a.id === ref);
    if (byId) return byId;

    const exact = attachments.filter((a) => a.filename === ref);
    const matches = new Set(
        exact.length > 0 ? exact : attachments.filter((a) => a.filename.toLowerCase() === ref.toLowerCase())
    );
    const byPosition = /^\d+$/.test(ref) ? attachments[Number(ref) - 1] : undefined;
    if (byPosition) matches.add(byPosition);

    if (matches.size > 1) {
        throw new Error(
            `"${ref}" matches several attachments. Use the attachment ID, or a position that is not also a filename: ${listAttachments(attachments)}`
        );
    }
    return [...matches][0];
}
