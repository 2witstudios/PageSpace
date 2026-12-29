import { DocsMarkdown } from "@/components/DocsContent";
import { createMetadata } from "@/lib/metadata";
import { STORAGE_ADDON, TIER_PLAN_LIMITS, formatTierBytes } from "@pagespace/lib/billing/subscription-tiers";
import { SINGLE_PUT_MAX_BYTES } from "@pagespace/lib/services/multipart-upload-core";

const limitsOf = (tier: keyof typeof TIER_PLAN_LIMITS) => {
  const l = TIER_PLAN_LIMITS[tier];
  return { storage: formatTierBytes(l.quotaBytes, " "), file: formatTierBytes(l.maxFileSize, " "), uploads: l.maxConcurrentUploads };
};
const FREE = limitsOf("free");
const PRO = limitsOf("pro");
const BUSINESS = limitsOf("business");

export const metadata = createMetadata({
  title: "Files & Uploads — How it Works",
  description: "How PageSpace handles file uploads: drag-and-drop into the tree, background text extraction and OCR, image optimisation, and content-addressed deduplication.",
  path: "/docs/page-types/file",
  keywords: ["files", "uploads", "OCR", "text extraction", "deduplication", "how it works"],
});

const content = `
# Files & Uploads

Drop a file into any drive and it becomes a File page alongside your documents, sheets, and channels. A background processor pulls out the text, runs OCR on images, and rewrites images into sizes tuned for your UI and for AI. Identical uploads are stored once.

## What you can do

- Drag and drop one or more files onto the page tree or an empty drive view. Files land where you dropped them, in order.
- Click **Upload files** in an empty drive view to pick from your file browser instead.
- Open a File page to preview it — images, PDFs, Word documents, plain text, and videos open in place; other types, and videos your browser can't play, offer a download button.
- Download the original at any time.
- Convert a File page into a Document page once text has been extracted. The original file stays; you get an editable Document you can rewrite, link, and @-mention.
- Let AI read images and documents you've uploaded. An AI Chat page in the same [drive](/docs/features/drives) can see your files as context.
- Attach files to an AI Chat message with the attach button, or paste an image straight from your clipboard into the chat input.
- Upload a profile picture on your account page; it's optimised the same way.

## How it works

An upload goes in two steps.

**Step 1 — storage.** Each upload is fingerprinted by a SHA-256 hash of its contents, and that hash is the file's address. If the platform has already seen that exact file (from you or anyone else), the upload is deduplicated: only one copy is kept, and your new page simply points at it. Every upload is also checked by a content classifier (Magika) that looks at the file itself, not the extension — executables, HTML, SVG, and scripts are rejected even if they're renamed.

Files larger than ${formatTierBytes(SINGLE_PUT_MAX_BYTES, " ")} go up in parts. If your connection drops, only the parts that were cut off are sent again. When the last part arrives, PageSpace reads the whole file to check it, and the page appears once that's done — for a file of many gigabytes this can take a while.

**Step 2 — processing.** Once the file is stored, jobs are queued based on what the classifier found:

- **PDF, Word (.docx), plain text, Markdown, CSV, JSON** → text extraction. The extracted text is cached next to the file so AI can read it without re-parsing.
- **PNG, JPEG, GIF, WebP, TIFF, BMP** → image optimisation. Each image is re-encoded at several preset sizes: a thumbnail for the tree, a preview for inline display, and two sizes tuned for AI (one for chat context, one for vision models). EXIF rotation is applied; originals are kept untouched.
- **Images** → OCR. Tesseract reads the image and the recognised text is cached alongside the file, so a scanned receipt or a screenshot of a document becomes searchable and readable by AI.

While those jobs run, the File page shows a processing status. Your browser gets live updates over the real-time socket, so the preview and "text available" state appear without a refresh. You can keep working — upload a second file, edit a Document, send an AI message — nothing is blocked on the first file finishing.

Size and concurrency are bounded by your tier. Free gives you ${FREE.storage} of storage and accepts files up to ${FREE.file}, with ${FREE.uploads} uploads in flight at once. Pro is ${PRO.storage} / ${PRO.file} per file / ${PRO.uploads} at once. Business is ${BUSINESS.storage} / ${BUSINESS.file} per file / ${BUSINESS.uploads} at once. Pro and Business can add more storage in ${formatTierBytes(STORAGE_ADDON.blockBytes, " ")} blocks.

## Good to know

- **Not every file type is accepted.** Executables (Windows, macOS, Linux, Android), raw HTML, SVG, and scripts are rejected for security. If the content classifier can't identify a file confidently, the upload is refused rather than stored as an unknown blob.
- **Very large files are kept as they are.** Above a certain size, text isn't extracted and previews aren't made. The file still opens or downloads, but its contents aren't searchable or readable by AI.
- **Not every document format is text-extracted.** Text extraction covers PDF, Word, plain text, Markdown, CSV, and JSON. Rich Text Format, Apple Pages, PowerPoint, Excel, EPUB, and legacy binary formats are stored and downloadable but not indexed for AI.
- **OCR runs locally with Tesseract.** The extracted text is good enough to make scanned pages searchable; handwriting, unusual scripts, and low-contrast scans will miss words. Don't treat OCR output as a transcript.
- **Deduplication is platform-wide and permission-isolated.** Two users uploading the same bytes share one stored blob. Permissions still apply — you can't see each other's files — but storage is shared.

## Related

- [Pages](/docs/features/pages) — File is one of the nine page types; see how it sits in the tree.
- [Drives & Workspaces](/docs/features/drives) — storage quotas are per-drive-owner, and uploads go into a specific drive.
- [AI in your Workspace](/docs/features/ai) — how AI reads extracted text and optimised images from your files.
- [Search](/docs/features/search) — extracted and OCR'd text feeds search, so scanned pages are findable.
- [Sharing & Permissions](/docs/features/sharing) — who can upload into a drive, and who can read what you've uploaded.
`;

export default function HowItWorksFilesPage() {
  return <DocsMarkdown content={content} />;
}
