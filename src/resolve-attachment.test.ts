import { describe, it, expect } from "vitest";
import { resolveAttachment } from "./email-export.js";

const attachments = [
  { id: "ANGjdJ_shortid1", filename: "report.pdf", mimeType: "application/pdf", size: 1024 },
  { id: "ANGjdJ_shortid2", filename: "photo.JPG", mimeType: "image/jpeg", size: 2048 },
  { id: "ANGjdJ_a".repeat(400), filename: "1_9521013_20261127_EDI.pdf", mimeType: "application/pdf", size: 690806 },
];

describe("resolveAttachment", () => {
  it("resolves by exact attachment ID (including 400+ char IDs)", () => {
    const longId = "ANGjdJ_a".repeat(400);
    expect(resolveAttachment(attachments, longId)?.filename).toBe("1_9521013_20261127_EDI.pdf");
    expect(resolveAttachment(attachments, "ANGjdJ_shortid1")?.filename).toBe("report.pdf");
  });

  it("resolves by exact filename", () => {
    expect(resolveAttachment(attachments, "report.pdf")?.id).toBe("ANGjdJ_shortid1");
    expect(resolveAttachment(attachments, "1_9521013_20261127_EDI.pdf")?.id).toBe("ANGjdJ_a".repeat(400));
  });

  it("resolves by case-insensitive filename", () => {
    expect(resolveAttachment(attachments, "REPORT.PDF")?.id).toBe("ANGjdJ_shortid1");
    expect(resolveAttachment(attachments, "photo.jpg")?.id).toBe("ANGjdJ_shortid2");
  });

  it("resolves by 1-based index", () => {
    expect(resolveAttachment(attachments, "1")?.id).toBe("ANGjdJ_shortid1");
    expect(resolveAttachment(attachments, "2")?.id).toBe("ANGjdJ_shortid2");
    expect(resolveAttachment(attachments, "3")?.filename).toBe("1_9521013_20261127_EDI.pdf");
  });

  it("returns undefined for out-of-range index", () => {
    expect(resolveAttachment(attachments, "4")).toBeUndefined();
    expect(resolveAttachment(attachments, "0")).toBeUndefined();
  });

  it("returns undefined for unknown reference", () => {
    expect(resolveAttachment(attachments, "missing.zip")).toBeUndefined();
    expect(resolveAttachment(attachments, "")).toBeUndefined();
  });

  it("returns undefined for an empty attachment list", () => {
    expect(resolveAttachment([], "report.pdf")).toBeUndefined();
    expect(resolveAttachment([], "1")).toBeUndefined();
  });

  it("prefers ID over filename and index when they collide", () => {
    // A reference that is literally an attachment's ID must always win,
    // even if another attachment's filename would also match.
    const tricky = [
      { id: "a", filename: "b.txt" },
      { id: "b", filename: "a" },
    ];
    expect(resolveAttachment(tricky, "a")?.id).toBe("a");
  });
});
